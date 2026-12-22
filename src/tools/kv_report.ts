import { z } from 'zod';
import { gamError } from '../errors.js';
import { resolveDateRange } from '../dates.js';
import { validateCombo } from '../schema.js';
import { executeReport } from '../report-exec.js';
import { nameUnverifiedPairs, refuseIncompatible, unverifiedWarnings } from '../refuse-incompatible.js';
import { AMBIGUOUS_KEY_HINT, ambiguousName, makeKvResolver, parseKvPair } from '../kv-rewrite.js';
import { READS_GAM, type ToolDefinition } from '../report-tool-builder.js';
import type { ReportQuery } from '../gam-client.js';
import { dateRangeInput, HISTORICAL_RANGE } from '../tool-input.js';

const inputSchema = z.object({
  // KV pair to slice on, in `<key>=<value>` form. The
  // key is resolved to a custom_targeting_key ID via lookup, then plugged
  // into CUSTOM_DIMENSION_<N>_VALUE, so metrics GAM rejects beside
  // KEY_VALUES_NAME (AD_REQUESTS, REVENUE) can be asked for.
  kv: z.string().regex(/^[^=]+=[^=]+$/, 'must be in key=value form')
    .describe("The key-value pair to report on, as key=value, where key is the custom targeting key's API code."),
  date_range: dateRangeInput(HISTORICAL_RANGE),
  metrics: z.array(z.string()).min(1).max(20)
    .describe('1-20 metric names from describe_schema; request-time metrics such as AD_REQUESTS are allowed.'),
  // Optional narrowing. ad_unit_id is preferred; ad_unit_name does an exact
  // displayName lookup first. order_id and line_item_id apply AND filters
  // alongside the KV filter.
  ad_unit_id: z.number().int().positive().optional()
    .describe('Only this ad unit.'),
  ad_unit_name: z.string().optional()
    .describe('Only the ad unit with exactly this name; ignored when ad_unit_id is given.'),
  order_id: z.number().int().positive().optional()
    .describe('Only this order.'),
  line_item_id: z.number().int().positive().optional()
    .describe('Only this line item.'),
  // Extra dimensions to group by, on top of the KV slot. Default: just the
  // slot itself (one row per KV value). Pass e.g. ['DATE'] for a daily trend.
  dimensions: z.array(z.string()).max(9).default([])
    .describe('Up to 9 more dimensions to split each value by, e.g. ["DATE"] for a daily trend.'),
}).strict();

export const kvReportTool: ToolDefinition<typeof inputSchema> = {
  name: 'kv_report',
  description:
    "High-level KV-narrowed report. Accepts kv='<key>=<value>', date_range, and metrics; internally resolves the key via lookup and filters on CUSTOM_DIMENSION_0_VALUE, so it can ask for AD_REQUESTS and REVENUE, which GAM rejects alongside KEY_VALUES_NAME. Optionally narrows by ad_unit_id, ad_unit_name (exact displayName match), order_id, or line_item_id.",
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx) {
    const parsed = parseKvPair(input.kv);
    if (!parsed) {
      return gamError('INVALID_INPUT', {
        reason: `kv must be in 'key=value' form; got ${JSON.stringify(input.kv)}`,
        hint: "Pass kv='<key>=<value>', where <key> is the custom targeting key's API code.",
      });
    }

    const comboError = validateCombo({
      dimensions: input.dimensions,
      metrics: input.metrics,
    });
    if (comboError) {
      return gamError('INVALID_INPUT', { reason: comboError, hint: 'Call describe_schema for valid names.' });
    }

    const dateRange = resolveDateRange(input.date_range, { timezone: ctx.timezone, now: ctx.now, rule: 'historical' });
    if ('error' in dateRange) return dateRange;

    // Resolve the KV key → ID
    const key = await makeKvResolver(ctx.client)(parsed.key);
    if (!key) {
      return gamError('ENTITY_NOT_FOUND', {
        entity_type: 'custom_targeting_key',
        query: parsed.key,
      });
    }
    if ('ambiguous' in key) return ambiguousName('custom_targeting_key', parsed.key, key.ambiguous, AMBIGUOUS_KEY_HINT);
    const keyId = key.id;

    // Resolve ad_unit_name if given
    let adUnitId = input.ad_unit_id;
    if (adUnitId === undefined && input.ad_unit_name) {
      const matches = await ctx.client.listEntities({
        entity_type: 'ad_unit',
        query: input.ad_unit_name,
        match: 'exact',
        limit: 5,
      });
      if (matches.length === 0) {
        return gamError('ENTITY_NOT_FOUND', {
          entity_type: 'ad_unit',
          query: input.ad_unit_name,
        });
      }
      if (matches.length > 1) {
        return ambiguousName('ad_unit', input.ad_unit_name, matches, 'Pick an ad unit from details.candidates and pass its ID as ad_unit_id.');
      }
      adUnitId = matches[0].id;
    }

    // Slot 0 is fine; we own the whole report. The CUSTOM_DIMENSION_0_VALUE
    // is the filter target; the caller's `dimensions` are appended for
    // grouping.
    const filters: NonNullable<ReportQuery['filters']> = [
      { field: 'CUSTOM_DIMENSION_0_VALUE', op: '=', value: parsed.value },
    ];
    if (adUnitId !== undefined) filters.push({ field: 'AD_UNIT_ID', op: '=', value: adUnitId });
    if (input.order_id !== undefined) filters.push({ field: 'ORDER_ID', op: '=', value: input.order_id });
    if (input.line_item_id !== undefined) filters.push({ field: 'LINE_ITEM_ID', op: '=', value: input.line_item_id });

    const dimensions = ['CUSTOM_DIMENSION_0_VALUE', ...input.dimensions];

    const query: ReportQuery = {
      dimensions,
      metrics: input.metrics,
      filters,
      custom_dimension_key_ids: [keyId],
    };
    // Its own narrowing filters can conflict with the metrics asked for.
    const refusal = await refuseIncompatible(query, ctx.client);
    if (refusal) return refusal;

    const scopeParts: string[] = [`kv=${parsed.key}=${parsed.value}`];
    if (adUnitId !== undefined) scopeParts.push(`ad_unit=${adUnitId}`);
    if (input.order_id !== undefined) scopeParts.push(`order=${input.order_id}`);
    if (input.line_item_id !== undefined) scopeParts.push(`line_item=${input.line_item_id}`);
    const summary =
      `kv_report (${scopeParts.join(', ')}) metrics=[${input.metrics.join(',')}] ` +
      `${dateRange.start}..${dateRange.end}`;
    const warnings = [
      `Resolved '${parsed.key}' to custom_targeting_key_id=${keyId}; filtering on CUSTOM_DIMENSION_0_VALUE='${parsed.value}'.`,
      ...unverifiedWarnings(query),
    ];

    // The summary above already names every filter in friendlier terms than
    // a generic clause could: `kv=<key>=<value>` carries the human key name
    // the CUSTOM_DIMENSION_0_VALUE filter's wire dimension name
    // does not, since the slot→key mapping is per-query. describesFilters
    // stops pageEnvelope adding a second "(filtered by ...)" describing the
    // same filters again, less legibly (spec §4.7's own precedent in
    // top_line_items: one clause, not two adjacent ones).
    return nameUnverifiedPairs(query, await executeReport(ctx, { tool: 'kv_report', query, dateRange, summary, warnings, describesFilters: true }));
  },
};
