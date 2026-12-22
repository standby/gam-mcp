import { z } from 'zod';
import { matched, num, ratio, sum } from '../derived.js';
import { addDays, isCalendarDate, lastDays, todayIn, type ResolvedRange } from '../dates.js';
import { gamError, type GamErrorEnvelope } from '../errors.js';
import { executeReportRows, derivedEnvelope, toGamError, type ReportRows } from '../report-exec.js';
import { cellText, type Cell } from '../values.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { dateField } from '../tool-input.js';
import type { ReportQuery } from '../gam-client.js';
import type { InputReport } from '../envelope.js';
import {
  coversNetwork, explicitReach, loadAdUnitTree, loadPlacementUnits, namedUnits, placementReachUnclear, placementsOf, ruleScope,
  type RawRule,
} from '../pricing-scope.js';
import { fetchRules, subrulesOf } from './describe_pricing_rules.js';

const TOOL = 'pricing_rule_change_impact';

// Fewest usable days on each side for outside_normal_variation.
const MIN_DAYS = 7;

// A control with less traffic than this share of what it is compared with is
// warned about: so little traffic swings widely. The figure is a judgement.
const MIN_CONTROL_SHARE = 0.05;

const METRICS = [
  'AD_EXCHANGE_TOTAL_REQUESTS', 'AD_EXCHANGE_MATCH_RATE', 'AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE',
];
const RULE_QUERY: ReportQuery = { dimensions: ['DATE', 'PRICING_RULE_ID'], metrics: METRICS };
const UNIT_QUERY: ReportQuery = { dimensions: ['DATE', 'AD_UNIT_ID'], metrics: METRICS };
// Most ad units named in a filter. A larger scope is picked out of a report per
// date and ad unit, which can be too large.
const FILTER_LIMIT = 500;
const scopeQuery = (units: Set<string>): ReportQuery => ({
  dimensions: ['DATE'],
  metrics: METRICS.slice(0, 2),
  filters: [{ field: 'AD_UNIT_ID', op: 'IN', value: [...units].map(Number).sort((a, b) => a - b) }],
});

const METHOD =
  'Heuristic comparison, not proof of cause: it does not show that the change made the difference. Other changes at ' +
  'the same time, or traffic moving between pricing rules, can produce the same picture, and the control itself moves ' +
  'when traffic moves from this rule to other rules. impressions, ecpm and revenue are the rule\'s, with all other ' +
  'PRICING_RULE_ID rows (no rule included) as control. scope_requests and scope_match_rate are the AdX requests, ' +
  'whichever rule priced them, on the ad units the rule\'s inventory targeting reaches as configured now (other ' +
  'targeting may narrow the rule to fewer), with the rest of the network as control. before and after are daily means, ' +
  'except ecpm and scope_match_rate, which are ratios of sums. net_change_pct = (1 + change) / (1 + control change) ' +
  '- 1. outside_normal_variation is true when the mean daily rule/control ratio moved by more than 2 standard errors. ' +
  'It uses only the usable days (both known, control not zero), so it can be given when before, after or a control ' +
  `figure is null; it is null with fewer than ${MIN_DAYS} usable days on either side, as when there is no control.`;

const inputSchema = z.object({
  rule_id: z.number().int().positive().describe('The pricing rule ID, as describe_pricing_rules returns it.'),
  change_date: dateField(
    'The day the rule was changed, as YYYY-MM-DD, in the network\'s report time zone. It is left out of both windows.',
  ),
  days: z.number().int().min(3).max(60).default(14)
    .describe('Days in each window, 3-60: this many before change_date and this many after it, cut at yesterday.'),
}).strict();

export const pricingRuleChangeImpactTool: ToolDefinition<typeof inputSchema> = {
  name: TOOL,
  description:
    'Compare a pricing rule\'s Ad Exchange delivery before and after a change date, against the rest of the network ' +
    'as a control. A heuristic comparison, not proof that the change caused anything. One row per metric ' +
    '(scope_requests, scope_match_rate, impressions, ecpm, revenue): { metric, before, after, change_pct, ' +
    'control_before, control_after, control_change_pct, net_change_pct, outside_normal_variation }. scope_* rows ' +
    'cover the ad units the rule targets; a fall in scope_match_rate may mean the rule blocks demand, but other rules ' +
    'and changes on those ad units move it too. Daily means ' +
    '(ecpm and match rate are ratios of sums); revenue and ecpm are in the network currency. ' +
    `outside_normal_variation needs ${MIN_DAYS} days on each side. A figure that cannot be established is null, ` +
    'with a warning; warnings[0] explains the method. Runs two reports, or one when the rule\'s ad units are the whole ' +
    `network or none. For a rule reaching more than ${FILTER_LIMIT} ad units the second is per date and ad unit and can ` +
    'be too large, which leaves the scope rows null: lower days then. Read-only.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const { rule_id, change_date, days } = input;
    if (!isCalendarDate(change_date)) {
      return gamError('INVALID_DATE_RANGE', {
        field: 'change_date', reason: `change_date: ${JSON.stringify(change_date)} is not a real date in YYYY-MM-DD form`,
      });
    }
    // "Yesterday" is judged in the date time zone, as for every report. The
    // windows' dates are then compared with GAM's report days as they are;
    // executeReportRows warns when the two zones' days differ.
    const yesterday = lastDays(1, ctx.timezone, ctx.now).end;
    const before = { start: addDays(change_date, -days), end: addDays(change_date, -1) };
    const full = addDays(change_date, days);
    const after = { start: addDays(change_date, 1), end: full < yesterday ? full : yesterday };
    if (after.end < after.start) {
      return gamError('INVALID_INPUT', {
        reason: `there is no complete day after ${change_date}: yesterday is ${yesterday} in ${ctx.timezone}`,
        hint: 'Pass a change_date before yesterday.',
      });
    }

    let rule: RawRule;
    try {
      const { rules } = await fetchRules(ctx, [rule_id]);
      if (!rules.length) {
        return gamError('ENTITY_NOT_FOUND', {
          entity_type: 'pricing_rule', query: rule_id, hint: 'List the pricing rules with describe_pricing_rules.',
        });
      }
      rule = rules[0];
    } catch (e) {
      return toGamError(e);
    }

    const range = { start: before.start, end: after.end };
    const network = executeReportRows(ctx, RULE_QUERY, range, TOOL); // never rejects
    const [report, scope] = await Promise.all([network, loadScope(ctx, rule, range, network)]);
    if ('error' in report) {
      return report.error.code !== 'RESULT_TOO_LARGE' ? report
        : { error: { ...report.error, hint: 'Lower days.' } };
    }

    const warnings = [METHOD, ...report.warnings, ...scope.warnings];
    const inputs: InputReport[] = [report.input];
    const afterDays = dates(after).length;
    if (full > yesterday) {
      warnings.push(`The after window ends yesterday (${yesterday}), so it has ${afterDays} of ${days} day(s).`);
    }
    if (String(weekdays(before)) !== String(weekdays(after))) {
      warnings.push(
        'The two windows do not hold the same number of each weekday, so weekend effects can look like a change; ' +
        'the control absorbs only what it shares.',
      );
    }
    const updated = lastUpdateDay(rule, ctx.reportTimeZone);
    if (updated && updated !== change_date) {
      warnings.push(
        `The rule was last changed on ${updated} (its latest subrule update, as a day in ${ctx.reportTimeZone}), ` +
        `not on ${change_date}. Targeting changes may not show there.`,
      );
    }

    let ruleSides: Sides | null = null;
    if (report.complete) {
      ruleSides = split(report.rows, (r) => (cellText(r.PRICING_RULE_ID) === String(rule_id) ? 'own' : 'control'));
    } else {
      warnings.push(
        'The DATE x PRICING_RULE_ID report is incomplete, so impressions, ecpm and revenue and their control are null.',
      );
    }
    const wanted = [...dates(before), ...dates(after)];
    const { found } = scope;
    let scopeSides: Sides | null = null;
    if (found) {
      scopeSides = found.sides;
      if (found.input) inputs.push(found.input);
      const odd = wanted.filter((d) => found.disagree.has(d)).length;
      if (odd) {
        warnings.push(
          `The two reports disagree on ${odd} day(s): the scope has more requests or matched requests than the whole ` +
          'network, so the control of scope_requests or scope_match_rate is unknown on those days.',
        );
      }
    }
    warnings.push(
      ...gaps(RULE_QUERY, ruleSides, wanted),
      // Every date of a scope taken from the rule report's totals is one of its dates.
      ...gaps(found?.fromTotals ? RULE_QUERY : UNIT_QUERY, scopeSides, wanted),
    );
    const lacking =
      lackingRows(report.complete ? report.rows : [], change_date,
        (t) => [t.imps, t.rev, ...(found?.fromTotals ? [t.requests, t.matched] : [])]) +
      lackingRows(found?.rows ?? [], change_date, (t) => [t.requests, t.matched]);
    if (lacking) {
      warnings.push(
        `${lacking} report row(s) lack a value; figures that need it are null, and those days are left out of ` +
        'outside_normal_variation.',
      );
    }

    const rows = MEASURES.map(({ metric, fromScope, of }) =>
      compare(metric, of, fromScope ? scopeSides : ruleSides, !(fromScope && found?.whole), before, after));
    if (report.complete && !report.rows.some((r) =>
      cellText(r.PRICING_RULE_ID) === String(rule_id) && cellText(r.DATE) !== change_date)) {
      warnings.push(
        'The DATE x PRICING_RULE_ID report has no row for this rule in either window, so no delivery of it can be compared.',
      );
    }
    const zero = rows.filter((r) => r.before === 0 || r.control_before === 0 || r.control_after === 0);
    if (zero.length) {
      warnings.push(
        'There is no percentage change where the before figure is 0, and no net change where the control is 0: ' +
        `${zero.map((r) => r.metric).join(', ')}.`,
      );
    }
    const imps = rows.find((r) => r.metric === 'impressions')!;
    if ([imps.before, imps.after, imps.control_before, imps.control_after].includes(0)) {
      warnings.push('ecpm is null in a window where the rule or its control has no impressions.');
    }
    const requests = rows.find((r) => r.metric === 'scope_requests')!;
    const small = (control: number | null, own: number | null) =>
      control !== null && control < MIN_CONTROL_SHARE * (own ?? 0);
    if (small(requests.control_before, requests.before) || small(requests.control_after, requests.after)) {
      warnings.push(
        `The scope control is under ${MIN_CONTROL_SHARE * 100}% of the scope in AdX requests, so the control change and ` +
        'net_change_pct of scope_requests and scope_match_rate can swing widely.',
      );
    }
    if (small(imps.control_before, imps.before) || small(imps.control_after, imps.after)) {
      warnings.push(
        `The rule's control is under ${MIN_CONTROL_SHARE * 100}% of the rule in impressions, so the control change and ` +
        'net_change_pct of impressions, ecpm and revenue can swing widely.',
      );
    }
    const short = rows.filter((r) =>
      r.control_before !== null && r.control_after !== null && r.outside_normal_variation === null);
    if (short.length) {
      warnings.push(
        `outside_normal_variation is null for ${short.map((r) => r.metric).join(', ')}: fewer than ${MIN_DAYS} usable ` +
        'days (rule and control known, control not zero) on a side.',
      );
    }

    return derivedEnvelope(ctx, {
      summary:
        `Pricing rule ${rule_id} change on ${change_date}: ${before.start}..${before.end} against ` +
        `${after.start}..${after.end}, with the rest of the network as control.`,
      inputs,
      rows,
      total_row_count: rows.length,
      warnings: [...new Set(warnings)],
    });
  },
};

// ---------------------------------- figures ---------------------------------

type Totals = { requests: number | null; matched: number | null; imps: number | null; rev: number | null };
const ZERO: Totals = { requests: 0, matched: 0, imps: 0, rev: 0 };

const totalsOf = (r: Record<string, Cell>): Totals => ({
  requests: num(r.AD_EXCHANGE_TOTAL_REQUESTS),
  matched: matched(num(r.AD_EXCHANGE_TOTAL_REQUESTS), num(r.AD_EXCHANGE_MATCH_RATE)),
  imps: num(r.AD_EXCHANGE_IMPRESSIONS),
  rev: num(r.AD_EXCHANGE_REVENUE),
});

const add = (a: Totals, b: Totals): Totals => ({
  requests: sum([a.requests, b.requests]),
  matched: sum([a.matched, b.matched]),
  imps: sum([a.imps, b.imps]),
  rev: sum([a.rev, b.rev]),
});

type Side = 'own' | 'control';
// Each reported date's totals. A date with any row is reported, so a side
// without one had nothing that day (GAM omits rows that are all zero).
type Sides = Map<string, Record<Side, Totals>>;

function split(rows: Record<string, Cell>[], sideOf: (r: Record<string, Cell>) => Side | null): Sides {
  const sides: Sides = new Map();
  for (const r of rows) {
    const date = cellText(r.DATE);
    let day = sides.get(date);
    if (!day) sides.set(date, day = { own: ZERO, control: ZERO });
    const side = sideOf(r);
    if (side) day[side] = add(day[side], totalsOf(r));
  }
  return sides;
}

// A metric over some days: a daily mean, or a ratio of sums.
type Measure = (days: Totals[]) => number | null;
const mean = (of: (t: Totals) => number | null): Measure => (days) => ratio(sum(days.map(of)), days.length);
const pooled = (over: (t: Totals) => number | null, under: (t: Totals) => number | null, scale = 1): Measure =>
  (days) => {
    const top = sum(days.map(over));
    return ratio(top === null ? null : top * scale, sum(days.map(under)));
  };

const MEASURES: { metric: string; fromScope: boolean; of: Measure }[] = [
  { metric: 'scope_requests', fromScope: true, of: mean((t) => t.requests) },
  { metric: 'scope_match_rate', fromScope: true, of: pooled((t) => t.matched, (t) => t.requests) },
  { metric: 'impressions', fromScope: false, of: mean((t) => t.imps) },
  { metric: 'ecpm', fromScope: false, of: pooled((t) => t.rev, (t) => t.imps, 1000) },
  { metric: 'revenue', fromScope: false, of: mean((t) => t.rev) },
];

// One output row. `sides` is null when the figures cannot be established.
function compare(
  metric: string, of: Measure, sides: Sides | null, hasControl: boolean, before: ResolvedRange, after: ResolvedRange,
) {
  const window = (range: ResolvedRange) => {
    const reported = dates(range).flatMap((d) => sides?.get(d) ?? []);
    return {
      own: of(reported.map((d) => d.own)),
      control: hasControl ? of(reported.map((d) => d.control)) : null,
      // A day whose control is zero or unknown, or whose own figure is, has no ratio.
      ratios: hasControl ? reported.flatMap((d) => ratio(of([d.own]), of([d.control])) ?? []) : [],
    };
  };
  const [b, a] = [window(before), window(after)];
  const [own, control] = [ratio(a.own, b.own), ratio(a.control, b.control)];
  const net = ratio(own, control);
  return {
    metric,
    before: round(b.own),
    after: round(a.own),
    change_pct: percent(own),
    control_before: round(b.control),
    control_after: round(a.control),
    control_change_pct: percent(control),
    net_change_pct: percent(net),
    outside_normal_variation: outsideNormalVariation(b.ratios, a.ratios),
  };
}

function outsideNormalVariation(before: number[], after: number[]): boolean | null {
  if (before.length < MIN_DAYS || after.length < MIN_DAYS) return null;
  const stats = (xs: number[]) => {
    const m = xs.reduce((a, x) => a + x, 0) / xs.length;
    return { m, squaredError: xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1) / xs.length };
  };
  const [b, a] = [stats(before), stats(after)];
  // With no variance on either side any real difference is outside it. The
  // floor keeps floating point noise between equal ratios from counting as one.
  const limit = Math.max(2 * Math.sqrt(b.squaredError + a.squaredError), 1e-9 * Math.max(Math.abs(b.m), Math.abs(a.m)));
  return Math.abs(a.m - b.m) > limit;
}

// Six decimals is GAM's money precision; adding 0 turns -0 into 0.
const round = (n: number | null, digits = 6) => (n === null ? null : Number(n.toFixed(digits)) + 0);
// A ratio of after to before as a percentage change.
const percent = (r: number | null) => (r === null ? null : round((r - 1) * 100, 2));

// ----------------------------------- dates ----------------------------------

function dates({ start, end }: ResolvedRange): string[] {
  const out: string[] = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

// How many of each weekday a range holds, Sunday first.
function weekdays(range: ResolvedRange): number[] {
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (const d of dates(range)) counts[new Date(`${d}T00:00:00Z`).getUTCDay()]++;
  return counts;
}

// The day of the rule's latest subrule update, in the zone GAM counts report
// days in, which is what change_date is compared with; null when none is known.
function lastUpdateDay(rule: RawRule, zone: string): string | null {
  const times = subrulesOf(rule).map((s) => Date.parse(s.update_time ?? '')).filter((t) => !Number.isNaN(t));
  return times.length ? todayIn(zone, new Date(Math.max(...times))) : null;
}

// ---------------------------------- warnings --------------------------------

function gaps(query: ReportQuery, sides: Sides | null, wanted: string[]): string[] {
  const absent = sides ? wanted.filter((d) => !sides.has(d)) : [];
  return absent.length ? [
    `The ${query.dimensions.join(' x ')} report has no rows at all on ${absent.length} day(s) (first: ${absent[0]}); ` +
    'they are unknown and left out.',
  ] : [];
}

// Rows of the two windows (every date but the change date) missing a value the
// figures use.
function lackingRows(
  rows: Record<string, Cell>[], changeDate: string, used: (t: Totals) => (number | null)[],
): number {
  return rows.filter((r) => cellText(r.DATE) !== changeDate && used(totalsOf(r)).includes(null)).length;
}

// ----------------------------------- scope ----------------------------------

type Scope = {
  warnings: string[];
  // Absent when the rule's ad units or their requests cannot be established.
  found?: {
    sides: Sides;
    // The rows `sides` was summed from, besides the rule report's.
    rows: Record<string, Cell>[];
    // Absent when no report was needed besides the rule report.
    input?: InputReport;
    // The rule's inventory targeting leaves no listed ad unit as a control.
    whole: boolean;
    // `sides` rests on the network totals of the rule report.
    fromTotals: boolean;
    // Dates on which the scope exceeds those totals.
    disagree: Set<string>;
  };
};

// The AdX requests of the rule's ad units and of the rest of the network. The
// network per date is the sum of the rule report (`network`) over all rules,
// so only a large scope needs a row per ad unit. A failure here is only a
// warning: the rule rows do not depend on it.
async function loadScope(
  ctx: ToolContext, rule: RawRule, range: ResolvedRange, network: Promise<ReportRows | GamErrorEnvelope>,
): Promise<Scope> {
  const none = (why: string): Scope => ({ warnings: [`All scope figures are null: ${why}`] });
  try {
    const [tree, placements] = await Promise.all([loadAdUnitTree(ctx), loadPlacementUnits(ctx, [rule])]);
    if (!tree.complete) return none(`only the first ${tree.units.size} ad units were read.`);
    const { units } = ruleScope(rule, tree, placements);
    if (placementsOf(rule).some((p) => !placements.has(p)) || placementReachUnclear(rule, units, tree, placements)) {
      return none('the rule targets a placement that could not be read, is not active, or may reach more ad units than it lists.');
    }

    if (coversNetwork(tree, units)) {
      const totals = await network;
      if ('error' in totals || !totals.complete) return none('the DATE x PRICING_RULE_ID report is incomplete.');
      // As pricing_rule_performance's upper_bound: the rule may not reach an
      // explicitly targeted unit it does not name.
      const named = new Set(namedUnits(rule, placements));
      const doubtful = [...explicitReach(tree)].filter((u) => !named.has(u)).length;
      return {
        warnings: [
          'The rule\'s inventory targeting covers every listed ad unit (other targeting may narrow it), so ' +
          'scope_requests and scope_match_rate have no control.' +
          (doubtful ? ` ${doubtful} of them are explicitly targeted ad units or below one, which the rule may not reach.` : ''),
        ],
        found: { sides: split(totals.rows, () => 'own'), rows: [], whole: true, fromTotals: true, disagree: new Set() },
      };
    }

    const filtered = units.size <= FILTER_LIMIT;
    // No ad unit at all is no requests, and a filter cannot be empty.
    const report = units.size ? await executeReportRows(ctx, filtered ? scopeQuery(units) : UNIT_QUERY, range, TOOL) : null;
    if (report && 'error' in report) {
      return none(`the ad unit report failed: ${report.error.message}` +
        (report.error.code === 'RESULT_TOO_LARGE' ? ' Lower days.' : ''));
    }
    if (report && !report.complete) {
      return none(`GAM served only ${report.rows.length} row(s) of the ad unit report, fewer than it announced.`);
    }

    if (filtered) {
      const totals = await network;
      if ('error' in totals) return none('the DATE x PRICING_RULE_ID report failed.');
      const rows = report?.rows ?? [];
      const { sides, disagree } = againstTotals(split(rows, () => 'own'), split(totals.rows, () => 'own'), totals.complete);
      return {
        warnings: [
          ...(report?.warnings ?? []),
          ...(totals.complete ? [] : [
            'scope_requests and scope_match_rate have no control, because the DATE x PRICING_RULE_ID report is incomplete.',
          ]),
        ],
        found: { sides, rows, input: report?.input, whole: false, fromTotals: true, disagree },
      };
    }

    const unlisted = new Set<string>();
    const sideOf = (r: Record<string, Cell>): Side | null => {
      const id = cellText(r.AD_UNIT_ID);
      if (units.has(id)) return 'own';
      // Traffic with no ad unit is in no rule's inventory targeting; a unit
      // the list lacks may or may not be in this one's.
      if (id === '' || id === '0' || tree.units.has(id)) return 'control';
      if (num(r.AD_EXCHANGE_TOTAL_REQUESTS) !== 0) unlisted.add(id);
      return null;
    };
    const { rows, input, warnings } = report!; // over FILTER_LIMIT units, so there is one
    const sides = split(rows, sideOf); // fills `unlisted` for the warning below
    return {
      warnings: [
        ...warnings,
        ...(unlisted.size ? [
          `${unlisted.size} ad unit(s) with AdX requests are missing from the ad unit list, so they are in neither ` +
          'the scope nor its control, and the scope figures may cover only part of the scope.',
        ] : []),
      ],
      found: { sides, rows: rows.filter(sideOf), input, whole: false, fromTotals: false, disagree: new Set() },
    };
  } catch (e) {
    return none(`the ad units could not be read: ${toGamError(e).error.message}`);
  }
}

// The scope's days with the rest of the network as control. A date only the
// network has is zero for the scope; one the network lacks is left out.
function againstTotals(scope: Sides, network: Sides, complete: boolean): { sides: Sides; disagree: Set<string> } {
  const disagree = new Set<string>();
  const sides: Sides = new Map([...network].map(([date, { own: total }]) => {
    const own = scope.get(date)?.own ?? ZERO;
    const rest = (of: (t: Totals) => number | null): number | null => {
      const [all, part] = [of(total), of(own)];
      if (!complete || all === null || part === null) return null;
      const left = all - part;
      // Matched requests are products, so equal sums can differ by a rounding error.
      if (Math.abs(left) <= 1e-9 * all) return 0;
      if (left > 0) return left;
      disagree.add(date);
      return null;
    };
    const control = { requests: rest((t) => t.requests), matched: rest((t) => t.matched), imps: null, rev: null };
    return [date, { own, control }];
  }));
  return { sides, disagree };
}
