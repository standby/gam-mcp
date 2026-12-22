import { z } from 'zod';
import { num, pct, derived } from '../derived.js';
import { lastDays } from '../dates.js';
import { executeReportRows, derivedEnvelope, toGamError, caughtError } from '../report-exec.js';
import { cellText } from '../values.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import type { ReportQuery } from '../gam-client.js';
import {
  changedSince, explicitReach, idList, isWholeList, loadAdUnitTree, loadPlacementUnits, namedUnits, placementsOf,
  ruleScope, thresholds,
  type AdUnitTree, type RawRule,
} from '../pricing-scope.js';
import { tailId } from '../targeting.js';
import { ruleFilter } from './describe_pricing_rules.js';

// Floor-pricing verdict per ad unit, INFERRED from the relationship between
// AdX match rate and eCPM relative to the network. The configured thresholds of
// the ACTIVE pricing rules reaching the unit only veto a floor_likely_high: no
// attempt is made to work out which rule or subrule GAM would apply to a
// request, so every one that may apply must be far below the unit's eCPM.
type Verdict =
  | 'floor_likely_high'  // low match + high eCPM: sacrificing fills for price
  | 'floor_likely_low'   // high match + low eCPM: sacrificing price for fills
  | 'weak_demand'        // low match, not a floor problem: low eCPM, or high
  //                        eCPM with no configured threshold near it
  | 'balanced';          // high match + high eCPM: healthy

// est_opportunity is an estimate, and which of the two formulas applies
// depends on the verdict -- so the method that names the formula is chosen
// per row, not one constant reused everywhere (spec §4.6).
const FLOOR_METHOD_HIGH =
  'est_opportunity is an upper-bound estimate in publisher currency for floor_likely_high: ' +
  "(AD_EXCHANGE_TOTAL_REQUESTS * (1 - AD_EXCHANGE_MATCH_RATE) / 1000) * the network median eCPM -- the unmatched " +
  "requests' fills, valued conservatively at the median rather than this ad unit's own above-median eCPM. Verdict " +
  'rule: AD_EXCHANGE_MATCH_RATE below the network median with AD_EXCHANGE_AVERAGE_ECPM at/above it. Floors are ' +
  "inferred from match-rate x eCPM; read the configured floors with describe_pricing_rules.";
const FLOOR_METHOD_LOW =
  'est_opportunity is an upper-bound estimate in publisher currency for floor_likely_low: ' +
  '(AD_EXCHANGE_IMPRESSIONS / 1000) * max(0, network median eCPM - AD_EXCHANGE_AVERAGE_ECPM) -- lifting eCPM to ' +
  'the median on current impressions, ignoring the fill that would be lost by raising the floor. Verdict rule: ' +
  'AD_EXCHANGE_MATCH_RATE at/above the network median with AD_EXCHANGE_AVERAGE_ECPM below it. Floors are inferred ' +
  "from match-rate x eCPM; read the configured floors with describe_pricing_rules.";
const FLOOR_METHOD_NEUTRAL =
  'est_opportunity is 0: AD_EXCHANGE_MATCH_RATE and AD_EXCHANGE_AVERAGE_ECPM are on the same side of the network ' +
  'median (weak_demand: both below; balanced: both at/above), so this is not read as a floor-pricing mispricing. ' +
  "Floors are inferred from match-rate x eCPM; read the configured floors with describe_pricing_rules.";
const FLOOR_METHOD_NOT_BINDING =
  'est_opportunity is 0: match rate and eCPM alone read as floor_likely_high, but no FLOOR or TARGET threshold of an ' +
  'ACTIVE pricing rule reaching this ad unit is as high as binding_ratio * AD_EXCHANGE_AVERAGE_ECPM (or no rule ' +
  'reaches it), so a floor is unlikely to be what leaves requests unmatched: read as weak_demand. The thresholds ' +
  'are the ones configured now; a rule changed or deactivated during the window may have had another effect.';
const FLOOR_METHOD_MISSING =
  'est_opportunity cannot be computed: a floor-pricing verdict needs both AD_EXCHANGE_MATCH_RATE and ' +
  'AD_EXCHANGE_AVERAGE_ECPM, and GAM did not report at least one of them for this ad unit.';

// Most ACTIVE rules read, and most listed on one row.
const RULE_LIMIT = 1000;
const RULES_PER_ROW = 20;

const inputSchema = z.object({
  ad_unit_query: z.string().min(1).optional()
    .describe('Substring match on AD_UNIT_NAME to scope the analysis.'),
  ad_unit_ids: z.array(z.number().int().positive()).max(500).optional()
    .describe('Restrict to specific ad unit IDs.'),
  lookback_days: z.number().int().min(1).max(90).default(7)
    .describe('Window length in days, ending yesterday.'),
  // Ad units below this AdX request volume are skipped — thin inventory makes
  // match rate / eCPM noisy and the benchmark unstable.
  min_requests: z.number().int().min(0).default(1000)
    .describe('Skip ad units with fewer than this many AdX requests.'),
  top_n: z.number().int().min(1).max(200).default(25)
    .describe('Maximum rows to surface, ranked by estimated opportunity.'),
  binding_ratio: z.number().min(0).max(1).default(0.5)
    .describe('A configured pricing rule threshold below this fraction of the ad unit\'s AdX eCPM is read as not ' +
      'binding, 0-1. When none reaches it, floor_likely_high becomes weak_demand.'),
}).strict();

export const diagnoseFloorPricingTool: ToolDefinition<typeof inputSchema> = {
  name: 'diagnose_floor_pricing',
  description:
    'Diagnose AdX floor-price effectiveness per ad unit by the match-rate × eCPM relationship. ' +
    'Adds the eCPM axis that diagnose_fill_rate lacks, so it can tell apart the two situations that tool collapses into "low_match_rate": ' +
    'floors set too high vs genuinely weak demand. Compares each ad unit to the network median (of qualifying ad units) and emits a verdict: ' +
    '`floor_likely_high` (match rate below median but eCPM above — you are sacrificing fills for price), ' +
    '`floor_likely_low` (match rate above median but eCPM below — sacrificing price for fills), ' +
    '`weak_demand` (both below median — not a floor problem, see diagnose_fill_rate; also a floor_likely_high whose ' +
    'configured thresholds do not bind), ' +
    '`balanced` (both at/above median), or ' +
    'null (AdX match rate or eCPM was not reported for this ad unit — no verdict is guessed). ' +
    'Each row carries derived.value (est_opportunity, publisher currency, UPPER-BOUND estimate), derived.method naming ' +
    'which formula was used, derived.inputs, and the raw signals so the verdict is auditable. ' +
    'The verdict is INFERRED, then checked against the configured thresholds: pricing_rules lists the ACTIVE pricing rules ' +
    `reaching the ad unit (at most ${RULES_PER_ROW}; conditional means other targeting narrows the rule), highest_threshold ` +
    'is the highest FLOOR/TARGET cpm in the network currency among all of them, and threshold_not_binding is true when ' +
    'each is below binding_ratio × eCPM or no rule applies; floor_likely_high then becomes weak_demand. These are the ' +
    'thresholds configured now; a rule changed or deactivated during the window may have had another effect. It is null when ' +
    'that cannot be told (a threshold that cannot be compared, such as OPTIMIZED or another currency; rules or ad units ' +
    'not fully read; uncertain reach; a rule with no subrules; a threshold updated since the window started; no eCPM), and the verdict stands: check such rules with describe_pricing_rules ' +
    '(and their delivery with pricing_rule_performance) before acting. Scope with ad_unit_query / ad_unit_ids; without either it analyzes network-wide top inventory. Output is long when many rules reach each ad unit: narrow with top_n.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    try {
      const range = lastDays(input.lookback_days, ctx.timezone, ctx.now);

      const filters: ReportQuery['filters'] = [];
      if (input.ad_unit_query) filters.push({ field: 'AD_UNIT_NAME', op: 'CONTAINS', value: input.ad_unit_query });
      if (input.ad_unit_ids?.length) filters.push({ field: 'AD_UNIT_ID', op: 'IN', value: input.ad_unit_ids });

      const query: ReportQuery = {
        dimensions: ['AD_UNIT_ID', 'AD_UNIT_NAME'],
        metrics: [
          'AD_EXCHANGE_TOTAL_REQUESTS',
          'AD_EXCHANGE_MATCH_RATE',
          'AD_EXCHANGE_AVERAGE_ECPM',
          'AD_EXCHANGE_IMPRESSIONS',
          'AD_EXCHANGE_REVENUE',
        ],
        ...(filters.length && { filters }),
      };

      const result = await executeReportRows(ctx, query, range, 'diagnose_floor_pricing');
      if ('error' in result) return result;

      const candidates = result.rows.map((r) => ({
        id: cellText(r.AD_UNIT_ID),
        name: cellText(r.AD_UNIT_NAME),
        requests: num(r.AD_EXCHANGE_TOTAL_REQUESTS),
        matchRate: num(r.AD_EXCHANGE_MATCH_RATE), // already 0..1
        ecpm: num(r.AD_EXCHANGE_AVERAGE_ECPM),
        impressions: num(r.AD_EXCHANGE_IMPRESSIONS),
        revenue: num(r.AD_EXCHANGE_REVENUE),
      }));

      // Qualifying: enough AdX volume for a stable signal. An unknown
      // request count is not known to meet that bar, so it doesn't qualify.
      const qualifying = candidates.filter(
        (r): r is typeof r & { requests: number } => r.requests !== null && r.requests >= input.min_requests,
      );

      if (qualifying.length === 0) {
        return derivedEnvelope(ctx, {
          summary: `Floor-pricing diagnosis (${range.start}..${range.end}): no ad units with >= ${input.min_requests} AdX requests.`,
          inputs: [result.input],
          rows: [],
          // No slicing happened above: qualifying is empty, so the rows
          // handed over already are the whole (empty) total.
          total_row_count: 0,
          warnings: result.warnings,
        });
      }

      // Network benchmark: median match rate / eCPM across qualifying ad
      // units that actually reported the signal. A row's own missing match
      // rate or eCPM is excluded from the benchmark, not folded in as 0.
      const medMatch = median(qualifying.map((r) => r.matchRate).filter((x): x is number => x !== null));
      const medEcpm = median(qualifying.map((r) => r.ecpm).filter((x): x is number => x !== null));

      const floors = await loadFloors(ctx, range.start, qualifying.map((r) => r.id));
      let downgraded = 0;

      // Every row's outcome (verdict, opportunity, method) is decided first,
      // in one place, then turned into a row and counted from that outcome --
      // not from a second, separately-maintained list of "which inputs are
      // required" predicates. Two different formulas need different inputs
      // (floor_likely_low alone needs AD_EXCHANGE_IMPRESSIONS on top of match
      // rate/eCPM), so a hand-maintained predicate list drifts the moment a
      // new way to produce a null value is added; reading the count off
      // opportunity === null cannot drift, because that's the same value the
      // row's own derived.value is built from.
      const items = qualifying.map((r) => {
        let verdict: Verdict | null;
        let opportunity: number | null;
        let method: string;
        const applied = floors.of(r.id);
        const notBinding = !applied.certain || r.ecpm === null
          ? null
          : applied.highest === null || applied.highest < input.binding_ratio * r.ecpm;
        let thresholdInputs: Record<string, number | null> = {};

        if (r.matchRate === null || r.ecpm === null) {
          verdict = null;
          opportunity = null;
          method = FLOOR_METHOD_MISSING;
        } else {
          const matchRate = r.matchRate;
          const ecpm = r.ecpm;
          const highMatch = matchRate >= medMatch;
          const highEcpm = ecpm >= medEcpm;
          if (!highMatch && highEcpm && notBinding) {
            verdict = 'weak_demand';
            method = FLOOR_METHOD_NOT_BINDING;
            opportunity = 0;
            thresholdInputs = { highest_threshold: applied.highest, binding_ratio: input.binding_ratio };
            downgraded++;
          } else if (!highMatch && highEcpm) {
            verdict = 'floor_likely_high';
            method = FLOOR_METHOD_HIGH;
            // Revenue from the fills you're not getting, valued conservatively
            // at the network median eCPM (they'd likely clear below this unit's
            // above-median eCPM).
            const unmatched = r.requests * (1 - matchRate);
            opportunity = (unmatched / 1000) * medEcpm;
          } else if (highMatch && !highEcpm) {
            verdict = 'floor_likely_low';
            method = FLOOR_METHOD_LOW;
            // Upper bound: lifting eCPM to the network median on current
            // impressions (ignores the fill you'd lose by raising the floor).
            // Needs AD_EXCHANGE_IMPRESSIONS, which -- unlike match rate/eCPM --
            // isn't required to reach a verdict, only to size this estimate.
            opportunity = r.impressions === null ? null : (r.impressions / 1000) * Math.max(0, medEcpm - ecpm);
          } else if (!highMatch && !highEcpm) {
            verdict = 'weak_demand';
            method = FLOOR_METHOD_NEUTRAL;
            opportunity = 0;
          } else {
            verdict = 'balanced';
            method = FLOOR_METHOD_NEUTRAL;
            opportunity = 0;
          }
        }

        return {
          opp: opportunity,
          row: {
            AD_UNIT_ID: r.id,
            AD_UNIT_NAME: r.name,
            verdict,
            derived: derived({
              value: opportunity === null ? null : Number(opportunity.toFixed(2)),
              method,
              heuristic: true,
              inputs: {
                AD_EXCHANGE_TOTAL_REQUESTS: r.requests,
                AD_EXCHANGE_MATCH_RATE: r.matchRate,
                AD_EXCHANGE_AVERAGE_ECPM: r.ecpm,
                AD_EXCHANGE_IMPRESSIONS: r.impressions,
                network_median_match_rate: medMatch,
                network_median_ecpm: medEcpm,
                ...thresholdInputs,
              },
            }),
            adx_match_rate_pct: r.matchRate === null ? null : pct(r.matchRate),
            adx_ecpm: r.ecpm === null ? null : r.ecpm.toFixed(2),
            adx_requests: String(r.requests),
            adx_impressions: r.impressions === null ? null : String(r.impressions),
            adx_revenue: r.revenue === null ? null : r.revenue.toFixed(2),
            pricing_rules: applied.rules && applied.rules.slice(0, RULES_PER_ROW),
            highest_threshold: applied.highest,
            threshold_not_binding: notBinding,
          },
        };
      });
      // Counted from the outcome, once per row: exactly the rows whose
      // derived.value came out null because an input was missing.
      const nullInputRows = items.filter((i) => i.opp === null).length;

      // Rank by estimated opportunity so the biggest mispricings surface
      // first; balanced/weak_demand rows (opportunity 0) sink, and rows
      // whose opportunity couldn't be computed sink below even those.
      items.sort((a, b) => sortKey(b.opp) - sortKey(a.opp));
      const top = items.slice(0, input.top_n).map((i) => i.row);
      const warnings = [...result.warnings, ...floors.warnings()];
      const cut = top.filter((row) => floors.of(row.AD_UNIT_ID).rules?.[RULES_PER_ROW]).length;
      if (cut) {
        warnings.push(`${cut} ad unit(s) have more than ${RULES_PER_ROW} pricing rules; the ${RULES_PER_ROW} listed are those ` +
          'with thresholds that cannot be compared, then the highest.');
      }
      const summary =
        `Floor-pricing diagnosis (${range.start}..${range.end}): ${qualifying.length} ad units examined ` +
        `(min_requests=${input.min_requests}; network median match=${pct(medMatch)}%, median eCPM=${medEcpm.toFixed(2)}), ` +
        `top ${top.length} by estimated opportunity. est_opportunity is an upper-bound estimate in publisher currency — ` +
        `floors are inferred from match-rate × eCPM; see describe_pricing_rules for configured floors.` +
        (downgraded ? ` ${downgraded} floor_likely_high read as weak_demand: no configured threshold binds.` : '');
      return derivedEnvelope(ctx, {
        summary,
        inputs: [result.input],
        rows: top,
        total_row_count: items.length,
        warnings,
        null_input_rows: nullInputRows,
      });
    } catch (e) {
      return caughtError(e);
    }
  },
};

type AppliedRule = {
  rule_id: string; name: string; lowest_cpm: number | null; highest_cpm: number | null; conditional: boolean;
};
type UnitRules = {
  // null when the unit's rules could not be worked out at all.
  rules: AppliedRule[] | null;
  highest: number | null;
  // Whether these are all the rules that may apply and every threshold of
  // theirs is accounted for.
  certain: boolean;
};
const UNKNOWN_RULES: UnitRules = { rules: null, highest: null, certain: false };

// How a rule relates to an ad unit; 0 when it does not reach it.
const REACHES = 1;
const MAY_REACH = 2;

// Whether a rule may reach ad units its RuleScope.units lacks: at or below a
// unit a placement lists (whether GAM adds those is unverified), or a targeted
// unit lost to an excluded ancestor. A unit excluded by name is out for certain.
function reachBeyond(rule: RawRule, units: Set<string>, tree: AdUnitTree, placements: Map<string, string[]>) {
  const inventory = (rule.targeting as any)?.inventoryTargeting;
  const excluded = new Set<string>((inventory?.excludedAdUnits ?? []).map((e: any) => tailId(String(e?.adUnit))));
  const entries: { id: string; deep: boolean }[] = [
    ...placementsOf(rule).flatMap((p) => placements.get(p) ?? []).map((id) => ({ id, deep: true })),
    ...(inventory?.targetedAdUnits ?? [])
      .map((e: any) => ({ id: tailId(String(e?.adUnit)), deep: e?.includeDescendants === true }))
      .filter((e: { id: string }) => !units.has(e.id) && !excluded.has(e.id)),
  ];
  const unread = placementsOf(rule).some((p) => !placements.has(p));
  // Sets: this runs for every rule on every ad unit.
  const exact = new Set(entries.map((e) => e.id));
  const deep = new Set(entries.filter((e) => e.deep).map((e) => e.id));
  return (id: string): boolean => !units.has(id) && (unread || (!excluded.has(id) &&
    (exact.has(id) || tree.units.get(id)!.ancestors.some((a) => deep.has(a)))));
}

// The ACTIVE pricing rules reaching each of these ad units. A failed read only costs the
// threshold check, so it is a warning and every unit stays unknown.
// `warnings` covers the units asked about through `of` so far.
async function loadFloors(
  ctx: ToolContext,
  windowStart: string,
  unitIds: string[],
): Promise<{ of: (unitId: string) => UnitRules; warnings: () => string[] }> {
  try {
    const [listed, tree] = await Promise.all([
      ctx.client.listResources('pricingRules', { filter: ruleFilter({ status: 'ACTIVE' }), limit: RULE_LIMIT }),
      loadAdUnitTree(ctx),
    ]);
    const placements = await loadPlacementUnits(ctx, listed.items);
    const position = new Map(unitIds.map((id, i) => [id, i]));
    const rules = listed.items.map((rule) => {
      const scope = ruleScope(rule, tree, placements);
      const mayReach = reachBeyond(rule, scope.units, tree, placements);
      const { lowest, highest, comparable } = thresholds(scope, ctx.currencyCode);
      return {
        // One byte per ad unit asked about: keeping every rule's whole unit set
        // took over 1 GB for 300 rules on 100,000 ad units.
        reach: Uint8Array.from(unitIds, (id) =>
          (!tree.units.has(id) ? 0 : scope.units.has(id) ? REACHES : mayReach(id) ? MAY_REACH : 0)),
        named: new Set(namedUnits(rule, placements)),
        // No subrules says nothing about what the rule asks for.
        comparable: comparable && scope.subrules.length > 0,
        updated: changedSince(scope.subrules, windowStart, ctx.reportTimeZone),
        applied: { rule_id: scope.id, name: scope.name, lowest_cpm: lowest, highest_cpm: highest, conditional: scope.restricted },
      };
    });
    // Those that cannot be compared first, then the highest.
    rules.sort((a, b) => Number(a.comparable) - Number(b.comparable) ||
      (b.applied.highest_cpm ?? -1) - (a.applied.highest_cpm ?? -1));

    const explicit = explicitReach(tree);
    const whole = isWholeList(listed);
    const vague = new Set<string>();
    const updated = new Set<string>();

    const cache = new Map<string, UnitRules>();
    const of = (id: string): UnitRules => {
      let known = cache.get(id);
      if (!known) {
        const at = position.get(id);
        if (at === undefined || !tree.units.has(id)) return UNKNOWN_RULES;
        const reaching = rules.filter((r) => r.reach[at] === REACHES);
        const beyond = rules.filter((r) => r.reach[at] === MAY_REACH);
        const changed = reaching.filter((r) => r.updated);
        for (const r of beyond) vague.add(r.applied.rule_id);
        for (const r of changed) updated.add(r.applied.rule_id);
        const cpms = reaching.flatMap((r) => r.applied.highest_cpm ?? []);
        known = {
          rules: reaching.map((r) => r.applied),
          highest: cpms.length ? Math.max(...cpms) : null,
          certain: whole && tree.complete &&
            reaching.every((r) => r.comparable && (!explicit.has(id) || r.named.has(id))) &&
            !beyond.length && !changed.length,
        };
        cache.set(id, known);
      }
      return known;
    };
    const warnings = () => [
      ...(whole ? [] : [`Only ${listed.items.length} pricing rules were read, so threshold_not_binding is null.`]),
      ...(tree.complete ? [] : [`Only ${tree.units.size} ad units were read, so threshold_not_binding is null.`]),
      ...(vague.size ? [
        `${vague.size} pricing rule(s) may reach ad units their targeting does not certainly include (a placement that ` +
        'could not be read, is not active or may reach more units than it lists, or an exclusion that conflicts with ' +
        `a targeted unit), so threshold_not_binding is null there. Rule ids: ${idList(vague)}.`,
      ] : []),
      ...(updated.size ? [
        `${updated.size} pricing rule(s) had a threshold updated on or after ${windowStart}, the start of the window, ` +
        `so threshold_not_binding is null where they apply. Rule ids: ${idList(updated)}.`,
      ] : []),
    ];
    return { of, warnings };
  } catch (e) {
    return {
      of: () => UNKNOWN_RULES,
      warnings: () => [`threshold_not_binding is null: pricing rules or ad units could not be read: ${toGamError(e).error.message}`],
    };
  }
}

// Median of a numeric list (returns 0 for empty).
function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

// Ranking key for a nullable opportunity: unknown sinks below every known
// value, including a genuine 0, without pretending the unknown value is 0.
function sortKey(x: number | null): number {
  return x === null ? -1 : x;
}
