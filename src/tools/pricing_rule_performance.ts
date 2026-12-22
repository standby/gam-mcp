import { z } from 'zod';
import { num, ratio, sum, matched, derived } from '../derived.js';
import { resolveDateRange } from '../dates.js';
import { gamError } from '../errors.js';
import { executeReportRows, derivedEnvelope, pageRows, toGamError } from '../report-exec.js';
import { cellText, type Cell } from '../values.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { dateRangeInput, HISTORICAL_RANGE } from '../tool-input.js';
import type { DateRange, ReportQuery } from '../gam-client.js';
import type { InputReport } from '../envelope.js';
import {
  changedSince, coversNetwork, explicitReach, fixedCpm, idList, loadAdUnitTree, loadPlacementUnits, namedUnits, picksSize,
  placementReachUnclear, placementsOf, ruleScope, selectorOf, type AdUnitTree, type RawRule, type Selector,
} from '../pricing-scope.js';
import { fetchRules, ruleId, subrulesOf, type Subrule } from './describe_pricing_rules.js';

// Most rules read from GAM for the join. ponytail: one list call capped here;
// a network with more rules gets a warning, page further if one ever shows up.
const RULE_LIMIT = 1000;

const QUERY: ReportQuery = {
  dimensions: ['PRICING_RULE_ID', 'PRICING_RULE_NAME'],
  metrics: [
    'AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE', 'AD_EXCHANGE_AVERAGE_ECPM',
    'AD_EXCHANGE_TOTAL_REQUESTS', 'AD_EXCHANGE_MATCH_RATE',
  ],
};
const UNIT_QUERY: ReportQuery = {
  dimensions: ['AD_UNIT_ID'],
  metrics: ['AD_EXCHANGE_TOTAL_REQUESTS', 'AD_EXCHANGE_MATCH_RATE'],
};

const TOOL = 'pricing_rule_performance';

const MATCH_RATE_WARNING =
  'GAM books unmatched requests to no pricing rule, so adx_match_rate of a rule is about 1 whether or not it blocks ' +
  'demand. Read scope.adx_match_rate instead.';

// Rows returned when the caller names neither top_n nor rule_ids. A breakdown
// makes every row many times longer.
const DEFAULT_TOP_N = 100;
const DEFAULT_BREAKDOWN_TOP_N = 20;

const NARROW = 'Pass rule_ids to break down fewer rules, lower top_n, or use a shorter date_range.';

const METHOD =
  'value = AD_EXCHANGE_AVERAGE_ECPM / lowest_floor, where lowest_floor is the smallest FLOOR or TARGET subrule ' +
  'threshold of the rule in the network currency (OPTIMIZED subrules and thresholds in another currency are ' +
  'skipped). Heuristic: report rows are per rule, not per subrule, and each subrule applies only to the ' +
  'candidates its selector picks, so the rule-level eCPM is compared with its least restrictive threshold.';

const inputSchema = z.object({
  date_range: dateRangeInput(HISTORICAL_RANGE),
  near_floor_pct: z.number().min(0).max(1000).default(10)
    .describe('Flag ecpm_near_floor when AdX eCPM is at most this many percent above the rule\'s lowest floor.'),
  top_n: z.number().int().min(1).max(500).optional()
    .describe(`How many rows to return, 1-500, ranked by AdX revenue. Default ${DEFAULT_TOP_N}, or ` +
      `${DEFAULT_BREAKDOWN_TOP_N} with breakdown and no rule_ids.`),
  rule_ids: z.array(z.number().int().positive()).min(1).max(50).optional()
    .describe('Return only these pricing rules, 1-50 IDs, whatever their status. Omit for every rule.'),
  breakdown: z.array(z.enum(['subrule', 'size', 'ad_unit'])).min(1).max(3)
    .refine((keys) => new Set(keys).size === keys.length, 'each key at most once').optional()
    .describe('Split each rule\'s delivery by any of subrule, size (rendered creative size) and ad_unit, each at most ' +
      'once; several are combined into one key. Runs one more report. Omit for no breakdown.'),
  breakdown_top_n: z.number().int().min(1).max(200).default(20)
    .describe('Most breakdown rows per rule, 1-200, ranked by AdX requests. Only used with breakdown.'),
}).strict();

type Flag = 'no_scope_traffic' | 'demand_blocked_or_absent' | 'no_delivery' | 'non_active_with_traffic' | 'ecpm_near_floor' | 'unattributed';

export const pricingRulePerformanceTool: ToolDefinition<typeof inputSchema> = {
  name: 'pricing_rule_performance',
  description:
    'Join each pricing rule\'s configured thresholds (read live, as in describe_pricing_rules) with its Ad Exchange ' +
    'delivery over a date range: AdX impressions, revenue and eCPM per PRICING_RULE_ID, the rule\'s status and ' +
    'lowest FLOOR/TARGET threshold, and flags: `no_delivery` (ACTIVE rule with no AdX impressions in the range; ' +
    'left off when the count is missing, or the rule has no row in an incomplete report), ' +
    '`no_scope_traffic` (no_delivery, and its ad units had no AdX requests either), `demand_blocked_or_absent` ' +
    '(no_delivery and no matched requests of its own, although its ad units had AdX requests: the threshold may ' +
    'block demand, there may be none, or ' +
    'other rules or targeting may keep this one from applying), ' +
    '`non_active_with_traffic` (INACTIVE/ARCHIVED rule that still has impressions — status is read today, so it ' +
    'may have changed during the range), `ecpm_near_floor` (eCPM at most near_floor_pct above the lowest floor), ' +
    '`unattributed` (traffic GAM attributed to no pricing rule). Thresholds are read as configured now: a warning names ' +
    'the rules shown whose thresholds changed since the range started, and they get no ecpm_near_floor. ' +
    'derived.value is eCPM ÷ lowest floor ' +
    '(heuristic; derived.method explains why). Ranked by AdX revenue; ACTIVE rules with no delivery follow. ' +
    'GAM books unmatched requests to no pricing rule, so a rule\'s own adx_match_rate is about 1 (above 1 when one ' +
    'request returns several ads) and says nothing about blocked demand; read scope.adx_match_rate instead. ' +
    '`scope` { ad_units, adx_requests, adx_match_rate, upper_bound } covers all AdX requests on the ad units the rule ' +
    'targets, whichever rule priced them; upper_bound is true when other targeting (geo, device, key-values), ' +
    'subrule selectors or explicitly targeted ad units may narrow the rule to fewer. scope is null for unattributed ' +
    'traffic and rules that could not be read, and its fields are null when the rule\'s ad units are not fully known. ' +
    '`breakdown` adds breakdown[] per rule, with breakdown_omitted counting the rows cut by breakdown_top_n; it is ' +
    'null for unattributed traffic. Output is long for many rules: narrow with rule_ids or top_n (default ' +
    `${DEFAULT_TOP_N}, or ${DEFAULT_BREAKDOWN_TOP_N} with breakdown and no rule_ids). ` +
    'GAM has no subrule dimension, so subrule is inferred from the rendered size and ' +
    'the subrules as configured now: the highest cpm among the subrules whose size selector admits the size. ' +
    'When those differ in another selector, their thresholds cannot be compared, or the size match is uncertain, ' +
    'subrule_id is null and subrule_candidates lists them (empty when none fits, null when the rule could not be ' +
    'read). The match is uncertain when GAM reports the size as a word (Interstitial, Video/Overlay) and the ' +
    'selector does not name that size type. GAM adjusts target CPMs, so a TARGET subrule chosen over a FLOOR one is ' +
    'less certain. A subrule without an ID is shown as #N, its position in the rule. Subrules with no rows are ' +
    'listed last with null figures, beyond the cap. adx_revenue is AD_EXCHANGE_REVENUE, Ad Exchange revenue through ' +
    'line item dynamic allocation; yield group estimated revenue is a separate metric that can overlap it (see ' +
    'programmatic_revenue_bridge). Read-only.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const range = resolveDateRange(input.date_range, { timezone: ctx.timezone, now: ctx.now, rule: 'historical' });
    if ('error' in range) return range;

    let rules: Record<string, unknown>[];
    let totalSize: number | undefined;
    let more = false;
    let notFound: number[] = [];
    const wanted = input.rule_ids && new Set(input.rule_ids.map(String));
    try {
      if (wanted) {
        ({ rules, notFound } = await fetchRules(ctx, [...wanted].map(Number)));
      } else {
        const listed = await ctx.client.listResources('pricingRules', { limit: RULE_LIMIT });
        rules = listed.items;
        totalSize = listed.totalSize;
        more = listed.nextPageToken !== undefined;
      }
    } catch (e) {
      return toGamError(e);
    }
    const [report, traffic] = await Promise.all([
      executeReportRows(ctx, QUERY, range, TOOL),
      loadUnitTraffic(ctx, range),
    ]);
    if ('error' in report) return report;
    // Filtered here, not in GAM, so that every rule_ids shares one report.
    const reportRows = report.rows.filter((r) => !wanted || wanted.has(cellText(r.PRICING_RULE_ID)));

    const byId = new Map(rules.map((r) => [ruleId(r), r]));
    const seen = new Set<string>();
    const nearFactor = 1 + input.near_floor_pct / 100;
    // Their current threshold cannot explain all of the range.
    const changed = new Set(rules.filter((r) => changedSince(subrulesOf(r), range.start, ctx.reportTimeZone)).map(ruleId));

    const toRow = (id: string, name: string, cells: Figures) => {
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
      if (isUnattributed(id)) flags.push('unattributed');
      // An empty cell, or no row in a cut-short report, leaves delivery unknown.
      const undelivered = cells.imps === 0 || (!seen.has(id) && report.complete);
      if (status === 'ACTIVE' && undelivered) flags.push('no_delivery');
      if ((status === 'INACTIVE' || status === 'ARCHIVED') && delivered) flags.push('non_active_with_traffic');
      if (floor !== null && floor > 0 && cells.ecpm !== null && delivered && cells.ecpm <= floor * nearFactor &&
        !changed.has(id)) {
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
          adx_requests: cells.requests,
          adx_match_rate: cells.rate,
        },
      };
    };

    const items = reportRows.map((r) => {
      const id = cellText(r.PRICING_RULE_ID);
      seen.add(id);
      return toRow(id, cellText(r.PRICING_RULE_NAME), figuresOf(r));
    });
    items.sort((a, b) => (b.rev ?? -Infinity) - (a.rev ?? -Infinity));
    // ACTIVE or requested rules absent from the report.
    for (const r of rules) {
      const id = ruleId(r);
      if ((wanted || r.status === 'ACTIVE') && !seen.has(id)) items.push(toRow(id, '', NO_FIGURES));
    }

    const warnings = [...report.warnings, MATCH_RATE_WARNING];
    if (notFound.length) warnings.push(`Pricing rule(s) not found: ${notFound.join(', ')}.`);
    if (more || (totalSize !== undefined && totalSize > rules.length)) {
      warnings.push(
        `The network has ${totalSize ?? 'more than ' + rules.length} pricing rules; only ${rules.length} were read, so the others ` +
        'show status null and no thresholds, and their no_delivery flags are missing.',
      );
    }
    const byDefault = input.top_n === undefined && input.breakdown !== undefined && !wanted;
    const limit = input.top_n ?? (byDefault ? DEFAULT_BREAKDOWN_TOP_N : DEFAULT_TOP_N);
    const top = items.slice(0, limit).map((i) => i.row);
    if (byDefault && items.length > limit) {
      warnings.push(`A breakdown returns ${limit} rules by default, of ${items.length} here. Pass top_n or rule_ids to choose.`);
    }
    const shownIds = new Set(top.map((row) => row.PRICING_RULE_ID));
    const shownChanged = [...changed].filter((id) => shownIds.has(id));
    if (shownChanged.length) {
      warnings.push(
        `${shownChanged.length} rule(s) shown had a threshold changed on or after ${range.start}, the start of the range, so ` +
        'lowest_floor, derived.value and the subrules in breakdown may not be what applied to all of the traffic, and ' +
        `ecpm_near_floor is not flagged for them. Rule ids: ${idList(shownChanged)}.`,
      );
    }
    const scopes = await scopesOf(ctx, rules.filter((r) => shownIds.has(ruleId(r))), traffic);
    warnings.push(...scopes.warnings);
    const inputs = [report.input, ...('error' in traffic ? [] : [traffic.input])];

    let breakdowns: Map<string, Breakdown> | undefined;
    if (input.breakdown) {
      const keys = new Set(input.breakdown);
      // Rule 0 holds what no rule priced, unmatched requests included. It has
      // no subrules, and its rows alone could exceed the row limit. A rule with
      // no row did not deliver, unless rows are missing.
      const ids = top.map((row) => row.PRICING_RULE_ID).filter((id) => (seen.has(id) || !report.complete) && !isUnattributed(id));
      let rows: Record<string, Cell>[] = [];
      let partial = new Set<string>();
      if (ids.length) {
        const split = await executeReportRows(ctx, breakdownQuery(keys, ids), range, TOOL);
        if ('error' in split) {
          return split.error.code !== 'RESULT_TOO_LARGE' ? split
            : { error: { ...split.error, hint: NARROW } };
        }
        rows = split.rows;
        inputs.push(split.input);
        warnings.push(...split.warnings);
        if (!split.complete) {
          partial = new Set(ids);
          if (keys.has('subrule')) warnings.push('The breakdown report is incomplete, so subrules without rows are not listed.');
        }
      }
      breakdowns = breakDown(rows, keys, top.map((row) => row.PRICING_RULE_ID), byId, partial, input.breakdown_top_n);
      const nested = [...breakdowns.values()].reduce((n, b) => n + b.breakdown.length, 0);
      if (nested > pageRows(ctx)) {
        const { error } = gamError('RESULT_TOO_LARGE', { rows: nested, limit: pageRows(ctx), what: 'breakdown' });
        return { error: { ...error, hint: `${NARROW} A lower breakdown_top_n also helps.` } };
      }
      const cut = [...breakdowns.values()].filter((b) => b.breakdown_omitted).length;
      if (cut) warnings.push(`${cut} rule(s) have more breakdown rows than breakdown_top_n (${input.breakdown_top_n}); see breakdown_omitted.`);
    }
    const rows = top.map((row) => {
      const id = row.PRICING_RULE_ID;
      const scope = scopes.byId.get(id) ?? null;
      // Its own requests were matched, so demand did reach it.
      const reached = (row.adx_requests ?? 0) > 0;
      const quiet: Flag[] = !row.flags.includes('no_delivery') || reached || !scope || scope.adx_requests === null ? []
        : scope.adx_requests > 0 ? ['demand_blocked_or_absent']
          : scopes.mayMissUnits ? [] : ['no_scope_traffic'];
      return {
        ...row,
        flags: [...row.flags, ...quiet],
        scope,
        ...(breakdowns && (breakdowns.get(id) ?? { breakdown: null, breakdown_omitted: 0 })),
      };
    });
    // The added flags only join no_delivery, so this count is final.
    const flagged = items.filter((i) => i.row.flags.length).length;
    return derivedEnvelope(ctx, {
      summary:
        `Pricing rule performance ${range.start}..${range.end}: ${items.length} rule row(s) ` +
        `(${reportRows.length} report row(s), ${rules.length} rule(s) read), ${flagged} flagged; top ${top.length} shown.`,
      inputs,
      rows,
      total_row_count: items.length,
      warnings: [...new Set(warnings)],
    });
  },
};

const isUnattributed = (id: string) => id === '' || id === '0';

// ---------------------------------- figures ---------------------------------

type Figures = {
  imps: number | null; rev: number | null; ecpm: number | null; requests: number | null; rate: number | null;
};
const NO_FIGURES: Figures = { imps: null, rev: null, ecpm: null, requests: null, rate: null };

const figuresOf = (r: Record<string, Cell>): Figures => ({
  imps: num(r.AD_EXCHANGE_IMPRESSIONS),
  rev: num(r.AD_EXCHANGE_REVENUE),
  ecpm: num(r.AD_EXCHANGE_AVERAGE_ECPM),
  requests: num(r.AD_EXCHANGE_TOTAL_REQUESTS),
  rate: num(r.AD_EXCHANGE_MATCH_RATE),
});

// Match rate over several report rows, weighted by requests. A row without
// requests has no rate and no weight.
const pooledRate = (parts: Pick<Figures, 'requests' | 'rate'>[]): number | null => ratio(
  sum(parts.map((p) => matched(p.requests, p.rate))),
  sum(parts.map((p) => p.requests)),
);

function merged(parts: Figures[]): Figures {
  // A single row keeps GAM's own figures.
  if (parts.length === 1) return parts[0];
  const [imps, rev] = [sum(parts.map((p) => p.imps)), sum(parts.map((p) => p.rev))];
  return {
    imps,
    rev,
    ecpm: ratio(rev === null ? null : rev * 1000, imps),
    requests: sum(parts.map((p) => p.requests)),
    rate: pooledRate(parts),
  };
}

// ----------------------------------- scope ----------------------------------

type UnitTraffic = {
  tree: AdUnitTree; byUnit: Map<string, Pick<Figures, 'requests' | 'rate'>>; input: InputReport; warnings: string[];
};

// AdX requests per ad unit and the ad unit tree, or why there are none: the
// delivery figures do not depend on them, so a failure here is only a warning.
async function loadUnitTraffic(ctx: ToolContext, range: DateRange): Promise<UnitTraffic | { error: string }> {
  try {
    const [tree, report] = await Promise.all([loadAdUnitTree(ctx), executeReportRows(ctx, UNIT_QUERY, range, TOOL)]);
    if ('error' in report) return { error: `the ad unit report failed: ${report.error.message}` };
    if (!report.complete) return { error: `GAM served only ${report.rows.length} row(s) of the ad unit report, fewer than it announced.` };
    if (!tree.complete) return { error: `only the first ${tree.units.size} ad units were read.` };
    const byUnit = new Map(report.rows.map((r) => [cellText(r.AD_UNIT_ID), figuresOf(r)]));
    return { tree, byUnit, input: report.input, warnings: report.warnings };
  } catch (e) {
    return { error: `the ad units could not be read: ${toGamError(e).error.message}` };
  }
}

type Scope = { ad_units: number | null; adx_requests: number | null; adx_match_rate: number | null; upper_bound: boolean | null };
const UNKNOWN_SCOPE: Scope = { ad_units: null, adx_requests: null, adx_match_rate: null, upper_bound: null };

// The AdX requests on each rule's ad units, by rule id. `mayMissUnits` when
// requests sit on ad units whose place in the tree is unknown.
async function scopesOf(
  ctx: ToolContext,
  rules: RawRule[],
  traffic: UnitTraffic | { error: string },
): Promise<{ byId: Map<string, Scope>; warnings: string[]; mayMissUnits: boolean }> {
  if ('error' in traffic) {
    return {
      byId: new Map(rules.map((r) => [ruleId(r), UNKNOWN_SCOPE])),
      warnings: [`All scope figures are null: ${traffic.error}`],
      mayMissUnits: true,
    };
  }
  const { tree, byUnit } = traffic;
  const placements = await loadPlacementUnits(ctx, rules);
  const explicit = explicitReach(tree);
  let unclear = 0;
  const missing = new Set<string>();
  const byId = new Map(rules.map((rule): [string, Scope] => {
    const { id, units, restricted, subrules } = ruleScope(rule, tree, placements);
    if (placementsOf(rule).some((p) => !placements.has(p)) || placementReachUnclear(rule, units, tree, placements)) {
      unclear++;
      return [id, UNKNOWN_SCOPE];
    }
    const named = new Set(namedUnits(rule, placements));
    // GAM omits rows that are all zero, so a unit without one had no requests.
    const parts = [...(coversNetwork(tree, units) ? byUnit.keys() : units)].flatMap((u) => {
      const t = byUnit.get(u);
      if (t && t.requests !== 0 && (t.requests === null || t.rate === null)) missing.add(u);
      return t ?? [];
    });
    return [id, {
      ad_units: units.size,
      adx_requests: sum(parts.map((p) => p.requests)),
      adx_match_rate: pooledRate(parts),
      upper_bound: restricted || subrules.every((s) => narrows(selectorOf(s))) ||
        [...explicit].some((u) => units.has(u) && !named.has(u)),
    }];
  }));
  // Traffic with no ad unit is in the scope of whole-network rules only, and
  // is no sign of a missing unit.
  const unlisted = [...byUnit].filter(([id, u]) => id !== '' && id !== '0' && !tree.units.has(id) && u.requests !== 0).length;
  return {
    byId,
    mayMissUnits: unlisted > 0,
    warnings: [
      ...traffic.warnings,
      ...(unclear ? [
        `${unclear} rule(s) shown target a placement that could not be read, is not active, or may reach more ad units ` +
        'than it lists, so their scope figures are null.',
      ] : []),
      ...(missing.size ? [
        `${missing.size} ad unit(s) in scope have no AdX request count or match rate in the report, so the scope ` +
        'figures that need it are null.',
      ] : []),
      ...(unlisted ? [
        `${unlisted} ad unit(s) with AdX requests are missing from the ad unit list, so scope figures may be too low ` +
        'and no_scope_traffic is not flagged.',
      ] : []),
    ],
  };
}

const narrows = (s: Selector) => s.size !== null || s.rest.size > 0;

// --------------------------------- breakdown --------------------------------

type Key = 'subrule' | 'size' | 'ad_unit';
type Breakdown = { breakdown: Record<string, unknown>[]; breakdown_omitted: number };

function breakdownQuery(keys: Set<Key>, ids: string[]): ReportQuery {
  return {
    dimensions: [
      'PRICING_RULE_ID',
      ...(keys.has('subrule') || keys.has('size') ? ['RENDERED_CREATIVE_SIZE'] : []),
      ...(keys.has('ad_unit') ? ['AD_UNIT_ID', 'AD_UNIT_NAME'] : []),
    ],
    metrics: QUERY.metrics,
    filters: [{ field: 'PRICING_RULE_ID', op: 'IN', value: ids.map(Number).sort((a, b) => a - b) }],
  };
}

// Each rule's breakdown rows, by rule id; none for unattributed traffic. Rows
// of the rules in `partial` may be missing.
function breakDown(
  rows: Record<string, Cell>[],
  keys: Set<Key>,
  ids: string[],
  rules: Map<string, RawRule>,
  partial: Set<string>,
  limit: number,
): Map<string, Breakdown> {
  const byRule = new Map<string, Record<string, Cell>[]>();
  for (const r of rows) {
    const id = cellText(r.PRICING_RULE_ID);
    const known = byRule.get(id);
    if (known) known.push(r);
    else byRule.set(id, [r]);
  }
  return new Map(ids.filter((id) => !isUnattributed(id)).map((id) => {
    const rule = rules.get(id);
    const subrules = (rule ? subrulesOf(rule) : []).map((raw) => ({ raw, selector: selectorOf(raw) }));
    const label = (i: number) => subrules[i].raw.id ?? `#${i + 1}`;
    const output = ({ picked, settled }: Attribution, size: string | null, unit: [string, string] | null, f: Figures) => {
      const only = settled ? subrules[picked[0]].raw : null;
      return {
        ...(keys.has('subrule') && {
          subrule_id: only ? label(picked[0]) : null,
          subrule_cpm: only && fixedCpm(only),
          subrule_currency_code: only?.currency_code ?? null,
          ...(!only && { subrule_candidates: rule ? picked.map(label) : null }),
        }),
        ...(keys.has('size') && { size }),
        ...(keys.has('ad_unit') && { ad_unit_id: unit?.[0] ?? null, ad_unit_name: unit?.[1] ?? null }),
        adx_requests: f.requests,
        adx_match_rate: f.rate,
        adx_impressions: f.imps,
        adx_revenue: f.rev,
        adx_ecpm: f.ecpm,
      };
    };

    type Group = { pick: Attribution; size: string; unit: [string, string]; parts: Figures[] };
    const groups = new Map<string, Group>();
    for (const r of byRule.get(id) ?? []) {
      const size = cellText(r.RENDERED_CREATIVE_SIZE);
      const unit: [string, string] = [cellText(r.AD_UNIT_ID), cellText(r.AD_UNIT_NAME)];
      const pick = keys.has('subrule') ? subrulesFor(subrules, size) : { picked: [], settled: false };
      const key = JSON.stringify([pick, keys.has('size') && size, unit[0]]);
      const group = groups.get(key);
      if (group) group.parts.push(figuresOf(r));
      else groups.set(key, { pick, size, unit, parts: [figuresOf(r)] });
    }
    const ranked = [...groups.values()].map((g) => ({ ...g, figures: merged(g.parts) }))
      .sort((a, b) => (b.figures.requests ?? -1) - (a.figures.requests ?? -1));
    const used = new Set(ranked.flatMap((g) => g.pick.picked));
    const unused = keys.has('subrule') && !partial.has(id) ? [...subrules.keys()].filter((i) => !used.has(i)) : [];
    return [id, {
      breakdown: [
        ...ranked.slice(0, limit).map((g) => output(g.pick, g.size, g.unit, g.figures)),
        ...unused.map((i) => output({ picked: [i], settled: true }, null, null, NO_FIGURES)),
      ],
      breakdown_omitted: Math.max(0, ranked.length - limit),
    }];
  }));
}

type Candidate = { raw: Subrule; selector: Selector };

// Which subrule (by position) priced creatives of this size: one when `settled`,
// otherwise every subrule that may have, or none.
type Attribution = { picked: number[]; settled: boolean };

function subrulesFor(subrules: Candidate[], size: string): Attribution {
  const candidates = subrules.map((s, i) => ({ ...s, i, picks: picksReported(s.selector, size) })).filter((c) => c.picks !== 'no');
  const all = { picked: candidates.map((c) => c.i), settled: false };
  if (candidates.length === 1) return { ...all, settled: candidates[0].picks === 'yes' };
  const distinct = (of: (c: Candidate) => unknown) => new Set(candidates.map(of)).size;
  if (distinct((c) => JSON.stringify([...c.selector.rest].sort())) > 1) return all;
  if (candidates.some((c) => fixedCpm(c.raw) === null) || distinct((c) => c.raw.currency_code) > 1) return all;
  const highest = Math.max(...candidates.map((c) => fixedCpm(c.raw)!));
  const winners = candidates.filter((c) => fixedCpm(c.raw) === highest);
  return winners.length === 1 && winners[0].picks === 'yes' ? { picked: [winners[0].i], settled: true } : all;
}

// picksSize for a size as the report writes it. A word (`Interstitial`) names
// a size type without dimensions, so only a selector naming that type settles
// it; a missing size settles nothing.
function picksReported(selector: Selector, size: string): 'yes' | 'no' | 'maybe' {
  if (/^\d+x\d+$/.test(size) || !selector.size) return picksSize(selector, size);
  const { targeted, sizes } = selector.size;
  const named = [...sizes].some((s) => s.split(' ')[1] === size.toUpperCase());
  return named ? (targeted ? 'yes' : 'no') : 'maybe';
}
