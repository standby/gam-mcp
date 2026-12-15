import { z } from 'zod';
import { num, derived } from '../derived.js';
import { resolveDateRange } from '../dates.js';
import { executeReportRows, derivedEnvelope, toGamError } from '../report-exec.js';
import { cellText } from '../values.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { dateRangeInput, HISTORICAL_RANGE } from '../tool-input.js';
import type { ReportQuery } from '../gam-client.js';
import { ruleId, subrulesOf } from './describe_pricing_rules.js';

// Most rules read from GAM for the join. ponytail: one list call capped here;
// a network with more rules gets a warning, page further if one ever shows up.
const RULE_LIMIT = 1000;

const QUERY: ReportQuery = {
  dimensions: ['PRICING_RULE_ID', 'PRICING_RULE_NAME'],
  metrics: ['AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE', 'AD_EXCHANGE_AVERAGE_ECPM'],
};

const METHOD =
  'value = AD_EXCHANGE_AVERAGE_ECPM / lowest_floor, where lowest_floor is the smallest FLOOR or TARGET subrule ' +
  'threshold of the rule in the network currency (OPTIMIZED subrules and thresholds in another currency are ' +
  'skipped). Heuristic: report rows are per rule, not per subrule, and each subrule applies only to the ' +
  'candidates its selector picks, so the rule-level eCPM is compared with its least restrictive threshold.';

const inputSchema = z.object({
  date_range: dateRangeInput(HISTORICAL_RANGE),
  near_floor_pct: z.number().min(0).max(1000).default(10)
    .describe('Flag ecpm_near_floor when AdX eCPM is at most this many percent above the rule\'s lowest floor.'),
  top_n: z.number().int().min(1).max(500).default(100)
    .describe('How many rows to return, 1-500, ranked by AdX revenue.'),
}).strict();

type Flag = 'no_delivery' | 'non_active_with_traffic' | 'ecpm_near_floor' | 'unattributed';

export const pricingRulePerformanceTool: ToolDefinition<typeof inputSchema> = {
  name: 'pricing_rule_performance',
  description:
    'Join each pricing rule\'s configured thresholds (read live, as in describe_pricing_rules) with its Ad Exchange ' +
    'delivery over a date range: AdX impressions, revenue and eCPM per PRICING_RULE_ID, the rule\'s status and ' +
    'lowest FLOOR/TARGET threshold, and flags: `no_delivery` (ACTIVE rule with no AdX impressions in the range), ' +
    '`non_active_with_traffic` (INACTIVE/ARCHIVED rule that still has impressions — status is read today, so it ' +
    'may have changed during the range), `ecpm_near_floor` (eCPM at most near_floor_pct above the lowest floor), ' +
    '`unattributed` (traffic GAM attributed to no pricing rule). derived.value is eCPM ÷ lowest floor ' +
    '(heuristic; derived.method explains why). Ranked by AdX revenue; ACTIVE rules with no delivery follow. ' +
    'Read-only.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const range = resolveDateRange(input.date_range, { timezone: ctx.timezone, now: ctx.now, rule: 'historical' });
    if ('error' in range) return range;

    let rules: Record<string, unknown>[];
    let totalSize: number | undefined;
    let more = false;
    try {
      const listed = await ctx.client.listResources('pricingRules', { limit: RULE_LIMIT });
      rules = listed.items;
      totalSize = listed.totalSize;
      more = listed.nextPageToken !== undefined;
    } catch (e) {
      return toGamError(e);
    }
    const report = await executeReportRows(ctx, QUERY, range, 'pricing_rule_performance');
    if ('error' in report) return report;

    const byId = new Map(rules.map((r) => [ruleId(r), r]));
    const seen = new Set<string>();
    const nearFactor = 1 + input.near_floor_pct / 100;

    const toRow = (id: string, name: string, cells: { imps: number | null; rev: number | null; ecpm: number | null }) => {
      const rule = byId.get(id);
      const status = typeof rule?.status === 'string' ? rule.status : null;
      const floors = rule
        ? subrulesOf(rule)
          .filter((s) => (s.type === 'FLOOR' || s.type === 'TARGET') && s.cpm !== null && s.currency_code === ctx.currencyCode)
          .map((s) => s.cpm as number)
        : [];
      const floor = floors.length ? Math.min(...floors) : null;
      const flags: Flag[] = [];
      const delivered = cells.imps !== null && cells.imps > 0;
      if (id === '' || id === '0') flags.push('unattributed');
      if (status === 'ACTIVE' && !delivered) flags.push('no_delivery');
      if ((status === 'INACTIVE' || status === 'ARCHIVED') && delivered) flags.push('non_active_with_traffic');
      if (floor !== null && floor > 0 && cells.ecpm !== null && delivered && cells.ecpm <= floor * nearFactor) {
        flags.push('ecpm_near_floor');
      }
      const ratio = floor !== null && floor > 0 && cells.ecpm !== null ? cells.ecpm / floor : null;
      return {
        rev: cells.rev,
        row: {
          PRICING_RULE_ID: id,
          PRICING_RULE_NAME: name || (typeof rule?.displayName === 'string' ? rule.displayName : ''),
          status,
          lowest_floor: floor,
          flags,
          derived: derived({
            value: ratio === null ? null : Number(ratio.toFixed(4)),
            method: METHOD,
            heuristic: true,
            inputs: { AD_EXCHANGE_AVERAGE_ECPM: cells.ecpm, lowest_floor: floor },
          }),
          adx_impressions: cells.imps,
          adx_revenue: cells.rev,
          adx_ecpm: cells.ecpm,
        },
      };
    };

    const items = report.rows.map((r) => {
      const id = cellText(r.PRICING_RULE_ID);
      seen.add(id);
      return toRow(id, cellText(r.PRICING_RULE_NAME), {
        imps: num(r.AD_EXCHANGE_IMPRESSIONS),
        rev: num(r.AD_EXCHANGE_REVENUE),
        ecpm: num(r.AD_EXCHANGE_AVERAGE_ECPM),
      });
    });
    items.sort((a, b) => (b.rev ?? -Infinity) - (a.rev ?? -Infinity));
    // ACTIVE rules absent from the report: their delivery in range is none.
    for (const r of rules) {
      const id = ruleId(r);
      if (r.status === 'ACTIVE' && !seen.has(id)) items.push(toRow(id, '', { imps: null, rev: null, ecpm: null }));
    }

    const warnings = [...report.warnings];
    if (more || (totalSize !== undefined && totalSize > rules.length)) {
      warnings.push(
        `The network has ${totalSize ?? 'more than ' + rules.length} pricing rules; only ${rules.length} were read, so the others ` +
        'show status null and no thresholds, and their no_delivery flags are missing.',
      );
    }
    const top = items.slice(0, input.top_n).map((i) => i.row);
    const flagged = items.filter((i) => i.row.flags.length).length;
    return derivedEnvelope(ctx, {
      summary:
        `Pricing rule performance ${range.start}..${range.end}: ${items.length} rule row(s) ` +
        `(${report.rows.length} report row(s), ${rules.length} rule(s) read), ${flagged} flagged; top ${top.length} shown.`,
      inputs: [report.input],
      rows: top,
      total_row_count: items.length,
      warnings,
    });
  },
};
