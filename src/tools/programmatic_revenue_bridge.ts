import { z } from 'zod';
import { num, ratio, sum } from '../derived.js';
import { resolveDateRange } from '../dates.js';
import { executeReportRows, derivedEnvelope, type ReportRows } from '../report-exec.js';
import { cellText, type Cell } from '../values.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { dateRangeInput, HISTORICAL_RANGE } from '../tool-input.js';
import type { ReportQuery } from '../gam-client.js';

const TOOL = 'programmatic_revenue_bridge';

// Most by_yield_partner rows listed, largest first.
const PARTNER_LIMIT = 50;

// Six decimals is GAM's money precision (micros): drops float noise from sums
// and differences. Adding 0 turns -0 into 0.
const money = (n: number | null) => (n === null ? null : Number(n.toFixed(6)) + 0);

const CHANNEL_METRICS = [
  'REVENUE', 'AD_EXCHANGE_REVENUE', 'YIELD_GROUP_ESTIMATED_REVENUE', 'AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE',
];
const QUERIES: ReportQuery[] = [
  { dimensions: ['DEMAND_CHANNEL_NAME'], metrics: CHANNEL_METRICS },
  { dimensions: ['LINE_ITEM_TYPE'], metrics: ['REVENUE'] },
  { dimensions: ['PRICING_RULE_ID'], metrics: ['AD_EXCHANGE_REVENUE'] },
  { dimensions: ['YIELD_GROUP_BUYER_NAME'], metrics: ['YIELD_GROUP_ESTIMATED_REVENUE'] },
];

const ADX = 'AD_EXCHANGE_REVENUE: revenue generated from Ad Exchange through line item dynamic allocation.';
const YIELD = 'YIELD_GROUP_ESTIMATED_REVENUE: net revenue of yield groups, estimated from yield group CPM and impressions.';
const OVERLAP =
  'Can overlap AD_EXCHANGE_REVENUE (GAM can report yield group revenue in the channel that has AdX revenue), so do ' +
  'not add the two; for programmatic use AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE.';

const inputSchema = z.object({
  date_range: dateRangeInput(HISTORICAL_RANGE),
}).strict();

export const programmaticRevenueBridgeTool: ToolDefinition<typeof inputSchema> = {
  name: TOOL,
  description:
    'Explain why "Ad Exchange revenue" differs between reports over a date range. Which number to use: ' +
    'AD_EXCHANGE_REVENUE for Ad Exchange (AdX), AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE for programmatic (AdX plus ' +
    'yield groups). Never add AD_EXCHANGE_REVENUE and YIELD_GROUP_ESTIMATED_REVENUE: they can overlap, as GAM can ' +
    'report yield group revenue in the channel that has AdX revenue. Rows with ' +
    'section `definition` give one figure per definition (metric, the tool that reports it, what it includes) and ' +
    'its difference from AD_EXCHANGE_REVENUE, the reference adx_revenue: the LINE_ITEM_TYPE AD_EXCHANGE revenue, ' +
    'AdX revenue under a pricing rule and under none, yield group revenue in the channel(s) with AdX revenue and in ' +
    'total, and AdX plus yield group revenue. difference_pct is null when the reference is zero. Rows with section ' +
    '`by_channel` (definition = demand channel name) and `by_yield_partner` (definition = yield partner name) list ' +
    'the figures behind them. A figure that cannot be established is null, with a warning. Runs four reports. ' +
    'Read-only.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const range = resolveDateRange(input.date_range, { timezone: ctx.timezone, now: ctx.now, rule: 'historical' });
    if ('error' in range) return range;

    const results = await Promise.all(QUERIES.map((q) => executeReportRows(ctx, q, range, TOOL)));
    const reports: ReportRows[] = [];
    for (const r of results) {
      if ('error' in r) return r;
      reports.push(r);
    }
    const [channels, types, rules, partners] = reports;

    const warnings = reports.flatMap((r) => r.warnings);
    if (reports.some((r) => !r.complete)) {
      warnings.push('A report is incomplete, so totals summed from it are null and rows may be missing.');
    }

    // A short report has no total. In a complete one, no row means zero:
    // GAM omits rows that are all zero.
    const total = (report: ReportRows, metric: string, rows: Record<string, Cell>[] = report.rows) =>
      report.complete ? money(sum(rows.map((r) => num(r[metric])))) : null;
    // Definitions whose null another warning already explains.
    const explained = new Set([
      ...(channels.complete ? [] : ['adx_revenue', 'yield_group_in_adx_channel', 'yield_group_total', 'adx_plus_yield_group']),
      ...(rules.complete ? [] : ['adx_under_pricing_rule', 'adx_no_pricing_rule']),
    ]);

    const adx = total(channels, 'AD_EXCHANGE_REVENUE');

    // Channel names are localized, so the AdX channel is the one with AdX revenue.
    const adxChannels = channels.rows.filter((r) => num(r.AD_EXCHANGE_REVENUE) !== 0);
    const known = channels.complete && adxChannels.every((r) => num(r.AD_EXCHANGE_REVENUE) !== null);
    let yieldInAdx: number | null = null;
    if (known && adxChannels.length) {
      yieldInAdx = total(channels, 'YIELD_GROUP_ESTIMATED_REVENUE', adxChannels);
      if (adxChannels.length > 1) {
        warnings.push(
          `${adxChannels.length} demand channels have AdX revenue: ` +
          `${adxChannels.map((r) => cellText(r.DEMAND_CHANNEL_NAME)).join(', ')}. yield_group_in_adx_channel sums them.`,
        );
      }
    } else if (known) {
      explained.add('yield_group_in_adx_channel');
      warnings.push('No demand channel has AdX revenue, so yield_group_in_adx_channel is null.');
    }

    const typeRow = types.rows.find((r) => cellText(r.LINE_ITEM_TYPE) === 'AD_EXCHANGE');
    if (!typeRow) {
      explained.add('line_item_type_ad_exchange');
    }
    // A short report may simply not have served the row.
    if (!typeRow && types.complete) {
      const seen = types.rows.map((r) => cellText(r.LINE_ITEM_TYPE)).join(', ') || 'none';
      warnings.push(`No LINE_ITEM_TYPE row is AD_EXCHANGE (values returned: ${seen}), so that figure is null.`);
    }

    // PRICING_RULE_ID 0 or empty is "no pricing rule".
    const unruled = (r: Record<string, Cell>) => ['', '0'].includes(cellText(r.PRICING_RULE_ID));

    const definition = (
      name: string, metric: string, source_tool: string, value: number | null, includes: string[],
    ) => {
      const difference = value === null || adx === null ? null : money(value - adx);
      const share = ratio(difference, adx);
      return {
        section: 'definition', definition: name, metric, source_tool, includes, value,
        difference_from_adx: difference,
        difference_pct: share === null ? null : Number((share * 100).toFixed(2)),
      };
    };
    const listed = (section: string, name: Cell, metric: string, source_tool: string, value: number | null) => ({
      section, definition: cellText(name), metric, source_tool, includes: [] as string[], value,
      difference_from_adx: null, difference_pct: null,
    });

    const definitions = [
      definition('adx_revenue', 'AD_EXCHANGE_REVENUE', 'run_report', adx, [ADX]),
      definition('line_item_type_ad_exchange', 'REVENUE', 'revenue_summary', typeRow ? num(typeRow.REVENUE) : null, [
        'REVENUE (total CPM, CPC and CPD revenue) of line item type AD_EXCHANGE only.',
      ]),
      definition(
        'adx_under_pricing_rule', 'AD_EXCHANGE_REVENUE', 'pricing_rule_performance',
        total(rules, 'AD_EXCHANGE_REVENUE', rules.rows.filter((r) => !unruled(r))),
        [ADX, 'Only what GAM attributes to a pricing rule.'],
      ),
      definition(
        'adx_no_pricing_rule', 'AD_EXCHANGE_REVENUE', 'pricing_rule_performance',
        total(rules, 'AD_EXCHANGE_REVENUE', rules.rows.filter(unruled)),
        [ADX, 'Only what GAM attributes to no pricing rule (PRICING_RULE_ID 0 or empty).'],
      ),
      definition('yield_group_in_adx_channel', 'YIELD_GROUP_ESTIMATED_REVENUE', 'run_report', yieldInAdx, [
        YIELD, 'Only the demand channel(s) with AdX revenue.', OVERLAP,
      ]),
      definition(
        'yield_group_total', 'YIELD_GROUP_ESTIMATED_REVENUE', 'yield_breakdown',
        total(channels, 'YIELD_GROUP_ESTIMATED_REVENUE'), [YIELD, 'Every demand channel.', OVERLAP],
      ),
      definition(
        'adx_plus_yield_group', 'AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE', 'run_report',
        total(channels, 'AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE'),
        ['AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE: GAM\'s own figure for revenue from Ad Exchange and yield groups.'],
      ),
    ];
    const unexplained = definitions.filter((d) => d.value === null && !explained.has(d.definition));
    if (unexplained.length) {
      warnings.push(
        `Null because GAM returned no value for a cell they need: ${unexplained.map((d) => d.definition).join(', ')}.`,
      );
    }
    if ((yieldInAdx ?? 0) > 0) warnings.push(`Yield group revenue in the AdX channel: ${OVERLAP}`);

    const byPartner = partners.rows
      .map((r) => listed(
        'by_yield_partner', r.YIELD_GROUP_BUYER_NAME, 'YIELD_GROUP_ESTIMATED_REVENUE', 'yield_breakdown',
        num(r.YIELD_GROUP_ESTIMATED_REVENUE),
      ))
      .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
    const omitted = Math.max(byPartner.length - PARTNER_LIMIT, 0);
    if (omitted) {
      warnings.push(
        `The by_yield_partner rows list only the ${PARTNER_LIMIT} largest of ${byPartner.length} yield partners; ` +
        'the definition rows are not affected.',
      );
    }
    const rows = [
      ...definitions,
      ...channels.rows.flatMap((r) => CHANNEL_METRICS.map((m) =>
        listed('by_channel', r.DEMAND_CHANNEL_NAME, m, 'run_report', num(r[m])))),
      ...byPartner.slice(0, PARTNER_LIMIT),
    ];

    return derivedEnvelope(ctx, {
      summary: `Programmatic revenue bridge ${range.start}..${range.end}: AD_EXCHANGE_REVENUE ${adx ?? 'unknown'}.`,
      inputs: reports.map((r) => r.input),
      rows,
      total_row_count: rows.length + omitted,
      warnings: [...new Set(warnings)],
    });
  },
};
