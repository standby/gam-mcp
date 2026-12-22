import { describe, it, expect } from 'vitest';
import { pricingRuleChangeImpactTool as tool } from '../../src/tools/pricing_rule_change_impact.js';
import { pricingRulePerformanceTool } from '../../src/tools/pricing_rule_performance.js';
import { addDays } from '../../src/dates.js';
import { matched, sum } from '../../src/derived.js';
import { makeCtx } from '../helpers.js';

// Synthetic ad units, rules and delivery only. makeCtx: today is 2026-09-17 in
// Asia/Tokyo.
const N = 'networks/1234';
const unitPath = (id: number) => `${N}/adUnits/${id}`;
const unit = (id: number, parents: number[]) => ({
  name: unitPath(id), displayName: `Unit ${id}`, status: 'ACTIVE',
  ...(parents.length && {
    parentAdUnit: unitPath(parents.at(-1)!), parentPath: parents.map((p) => ({ parentAdUnit: unitPath(p) })),
  }),
});
// Root 1 > section 10 > leaves 100, 101; root 1 > 20.
const UNITS = [unit(1, []), unit(10, [1]), unit(100, [1, 10]), unit(101, [1, 10]), unit(20, [1])];
const on = (id: number, includeDescendants = false) => ({
  inventoryTargeting: { targetedAdUnits: [{ adUnit: unitPath(id), ...(includeDescendants && { includeDescendants }) }] },
});
const subrule = (updateTime?: string) => ({
  id: '1', cpmThresholdType: 'FLOOR', cpmThreshold: { currencyCode: 'USD', units: '1' }, ...(updateTime && { updateTime }),
});
const rule = (over: Record<string, unknown> = {}) => ({
  name: `${N}/pricingRules/5`, displayName: 'Rule 5', status: 'ACTIVE', targeting: on(100), pricingSubrules: [subrule()], ...over,
});

const CHANGE = '2026-09-08';
const METRICS = [
  'AD_EXCHANGE_TOTAL_REQUESTS', 'AD_EXCHANGE_MATCH_RATE', 'AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE',
];
const RULE_DIMENSIONS = ['DATE', 'PRICING_RULE_ID'];
const UNIT_DIMENSIONS = ['DATE', 'AD_UNIT_ID'];
const SCOPE_DIMENSIONS = ['DATE'];

type Row = Record<string, any>;
// What one day holds, before or after the change: [rule id, impressions,
// revenue] and [unit id, requests, match rate].
type Day = { rules: [number, number | null, number | null][]; units: [number, number | null, number | null][] };
const BEFORE: Day = {
  rules: [[5, 1000, 2], [0, 1000, 1], [9, 1000, 3]],
  units: [[100, 1000, 0.8], [101, 3000, 0.5], [20, 1000, 0.9]],
};
const AFTER: Day = {
  rules: [[5, 500, 1.5], [0, 1000, 1], [9, 1000, 3]],
  units: [[100, 1000, 0.4], [101, 3000, 0.5], [20, 1000, 0.9]],
};

// Every day from 30 before the change to 30 after it, the change day included
// with figures that would show in any window that took it.
function delivery(before: (i: number) => Day, after: (i: number) => Day) {
  const byRule: Row[] = [];
  const byUnit: Row[] = [];
  const add = (DATE: string, day: Day) => {
    for (const [id, imps, rev] of day.rules) {
      byRule.push({ DATE, PRICING_RULE_ID: id, AD_EXCHANGE_TOTAL_REQUESTS: 1, AD_EXCHANGE_MATCH_RATE: 1,
        AD_EXCHANGE_IMPRESSIONS: imps, AD_EXCHANGE_REVENUE: rev });
    }
    for (const [id, requests, rate] of day.units) {
      byUnit.push({ DATE, AD_UNIT_ID: id, AD_EXCHANGE_TOTAL_REQUESTS: requests, AD_EXCHANGE_MATCH_RATE: rate,
        AD_EXCHANGE_IMPRESSIONS: 1, AD_EXCHANGE_REVENUE: 1 });
    }
  };
  // i counts from the far end of each window: 0 is 7 days from the change.
  for (let k = 1; k <= 30; k++) add(addDays(CHANGE, -k), before(7 - k));
  add(CHANGE, { rules: [[5, 999_999, 999], [0, 1, 999]], units: [[100, 999_999, 0.01], [20, 1, 0.01]] });
  for (let k = 1; k <= 30; k++) add(addDays(CHANGE, k), after(k - 1));
  return { byRule, byUnit };
}
const SHIFT = delivery(() => BEFORE, () => AFTER);

const REQUESTS = 'AD_EXCHANGE_TOTAL_REQUESTS', RATE = 'AD_EXCHANGE_MATCH_RATE';
// Requests and match rate of several rows, as one row would hold them.
function pooled(rows: Row[]): Row {
  const requests = sum(rows.map((x) => x[REQUESTS]));
  const matches = sum(rows.map((x) => matched(x[REQUESTS], x[RATE])));
  return { [REQUESTS]: requests, [RATE]: requests && matches !== null ? matches / requests : null };
}
const onDate = (rows: Row[], date: string) => rows.filter((x) => x.DATE === date);
// The rule rows with what the unit rows hold beyond them booked to rule 0, as
// GAM does with unmatched requests, so that both reports have one total a day.
function balanced(byRule: Row[], byUnit: Row[]): Row[] {
  return [...byRule, ...[...new Set(byRule.map((x) => x.DATE))].flatMap((DATE) => {
    const units = onDate(byUnit, DATE);
    const less = onDate(byRule, DATE).map((x) => ({ ...x, [REQUESTS]: -x[REQUESTS] }));
    return units.length ? [{ DATE, PRICING_RULE_ID: 0, ...pooled([...units, ...less]),
      AD_EXCHANGE_IMPRESSIONS: 0, AD_EXCHANGE_REVENUE: 0 }] : [];
  })];
}

type World = {
  byRule?: Row[];
  byUnit?: Row[] | null;
  rule?: Record<string, unknown>;
  units?: Record<string, unknown>[];
  announced?: { dimensions: string[]; total: number };
  // Leaves the two reports with the totals they were given.
  unbalanced?: true;
};
function worldCtx({
  byRule = SHIFT.byRule, byUnit = SHIFT.byUnit, rule: r = rule(), units = UNITS, announced, unbalanced,
}: World = {}) {
  const reports = [
    { query: { dimensions: RULE_DIMENSIONS, metrics: METRICS }, rows: byUnit && !unbalanced ? balanced(byRule, byUnit) : byRule },
    ...(byUnit ? [{ query: { dimensions: UNIT_DIMENSIONS, metrics: METRICS }, rows: byUnit }] : []),
  ];
  const ctx = makeCtx({ reports, collections: { adUnits: units }, resources: { 'pricingRules/5': r } });
  const inner = ctx.client;
  const ranges: unknown[] = [];
  const definitions: any[] = [];
  ctx.client = {
    ...inner,
    defineReport: (d) => {
      ranges.push(d.dateRange);
      definitions.push(d);
      if (byUnit && String(d.dimensions) === 'DATE') {
        // The mock ignores filters, so the filtered rows are worked out here.
        // GAM leaves out a date on which every figure is zero.
        const ids = (d.filters![0] as any).fieldFilter.values.map((v: any) => Number(v.intValue));
        const rows = byUnit.filter((x) => ids.includes(x.AD_UNIT_ID));
        reports.push({ query: { dimensions: SCOPE_DIMENSIONS, metrics: d.metrics },
          rows: [...new Set(rows.map((x) => x.DATE))].map((DATE) => ({ DATE, ...pooled(onDate(rows, DATE)) }))
            .filter((x: Row) => x[REQUESTS] !== 0) });
      }
      return inner.defineReport(d);
    },
    fetchRows: async (result, page) => {
      const [report, rows] = [await inner.getReport(result.split('/results/')[0]), await inner.fetchRows(result, page)];
      return String(report!.definition.dimensions) === String(announced?.dimensions)
        ? { ...rows, totalRowCount: announced!.total } : rows;
    },
  };
  return Object.assign(ctx, { ranges, definitions });
}
// The same world with `count` ad units without traffic added to the rule's
// scope, which holds one or more already.
function padded(w: World, count: number): World {
  const { targetedAdUnits } = ((w.rule ?? rule()) as any).targeting.inventoryTargeting;
  return {
    ...w,
    units: [...(w.units ?? UNITS), ...Array.from({ length: count }, (_, i) => unit(1000 + i, [1, 30]))],
    rule: { ...(w.rule ?? rule()), targeting: { inventoryTargeting: {
      targetedAdUnits: [...targetedAdUnits, ...Array.from({ length: count }, (_, i) => ({ adUnit: unitPath(1000 + i) }))],
    } } },
  };
}
// Enough units that the tool reads the DATE x AD_UNIT_ID report.
const large = (w: World = {}) => padded(w, 500);
const call = (w: World = {}, args: Record<string, unknown> = {}, ctx = worldCtx(w)) =>
  tool.handler(tool.input.parse({ rule_id: 5, change_date: CHANGE, days: 7, ...args }), ctx) as Promise<any>;
const byMetric = (r: any) => Object.fromEntries(r.rows.map((x: any) => [x.metric, x]));
const text = (r: any) => r.warnings.join(' ');

const row = (
  metric: string, before: number | null, after: number | null, change_pct: number | null,
  control_before: number | null, control_after: number | null, control_change_pct: number | null,
  net_change_pct: number | null, outside_normal_variation: boolean | null,
) => ({
  metric, before, after, change_pct, control_before, control_after, control_change_pct, net_change_pct,
  outside_normal_variation,
});
const NO_CONTROL = [null, null, null, null, null] as const;
const empty = (metric: string) => row(metric, null, null, null, ...NO_CONTROL);
const SCOPE_ROWS = [
  row('scope_requests', 1000, 1000, 0, 4000, 4000, 0, 0, false),
  // Control: (3000 * 0.5 + 1000 * 0.9) / 4000; a mean of the two rates would be 0.7.
  row('scope_match_rate', 0.8, 0.4, -50, 0.6, 0.6, 0, -50, true),
];
const RULE_ROWS = [
  row('impressions', 1000, 500, -50, 2000, 2000, 0, -50, true),
  row('ecpm', 2, 3, 50, 2, 2, 0, 50, true),
  row('revenue', 2, 1.5, -25, 4, 4, 0, -25, true),
];
const EMPTY_SCOPE = [empty('scope_requests'), empty('scope_match_rate')];
const EMPTY_RULE = [empty('impressions'), empty('ecpm'), empty('revenue')];

describe('pricing_rule_change_impact', () => {
  it('compares the rule and its scope with the rest of the network, leaving out the change date', async () => {
    const ctx = worldCtx();
    const r = await call({}, {}, ctx);
    expect(r.rows).toEqual([...SCOPE_ROWS, ...RULE_ROWS]);
    expect(r.summary).toContain('2026-09-01..2026-09-07');
    expect(r.summary).toContain('2026-09-09..2026-09-15');
    expect(ctx.ranges).toHaveLength(2);
    expect(ctx.ranges[0]).toEqual(ctx.ranges[1]);
    expect(r.provenance.inputs.map((i: any) => i.date_range)).toEqual(
      Array(2).fill({ start: '2026-09-01', end: '2026-09-15' }),
    );
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/heuristic/i);
    expect(r.warnings[0]).toMatch(/not proof|does not show/i);
    expect(r.warnings[0]).toMatch(/moves? (from|between)/);
  });

  it('nets out a change the whole network shares', async () => {
    const half: Day = {
      rules: BEFORE.rules.map(([id, i, v]) => [id, i! / 2, v! / 4]),
      units: BEFORE.units.map(([id, q, m]) => [id, q! / 2, m! / 2]),
    };
    const r = await call(delivery(() => BEFORE, () => half));
    expect(r.rows).toEqual([
      row('scope_requests', 1000, 500, -50, 4000, 2000, -50, 0, false),
      row('scope_match_rate', 0.8, 0.4, -50, 0.6, 0.3, -50, 0, false),
      row('impressions', 1000, 500, -50, 2000, 1000, -50, 0, false),
      row('ecpm', 2, 1, -50, 2, 1, -50, 0, false),
      row('revenue', 2, 0.5, -75, 4, 1, -75, 0, false),
    ]);
  });

  it('divides the rule change by the control change', async () => {
    // Control revenue halves (4 to 2) while the rule's falls by a quarter.
    const halved: Day = { rules: [AFTER.rules[0], [0, 1000, 0.5], [9, 1000, 1.5]], units: AFTER.units };
    const r = await call(delivery(() => BEFORE, () => halved));
    expect(byMetric(r).revenue).toEqual(row('revenue', 2, 1.5, -25, 4, 2, -50, 50, true));
  });

  it('pools the match rate over days as a ratio of sums', async () => {
    const byUnit = SHIFT.byUnit.map((x) => (x.DATE === '2026-09-02' && x.AD_UNIT_ID === 100
      ? { ...x, AD_EXCHANGE_TOTAL_REQUESTS: 3000, AD_EXCHANGE_MATCH_RATE: 0.1 } : x));
    // (6 * 800 + 300) / 9000; a mean of the daily rates would be 0.7.
    expect(byMetric(await call({ byUnit })).scope_match_rate.before).toBeCloseTo(5100 / 9000, 5);
  });

  // Daily revenue 10,14,10,14,10,14,12 (mean 12, sample variance 4) against a
  // flat control of 100: two standard errors of the ratio are 0.02138.
  const noisy = (shift: number) => delivery(
    (i) => ({ rules: [[5, 1000, [10, 14, 10, 14, 10, 14, 12][i] ?? 12], [0, 1000, 100]], units: BEFORE.units }),
    (i) => ({ rules: [[5, 1000, ([10, 14, 10, 14, 10, 14, 12][i] ?? 12) + shift], [0, 1000, 100]], units: BEFORE.units }),
  );
  it('calls a difference within two standard errors normal variation', async () => {
    const r = await call(noisy(2.05));
    expect(byMetric(r).revenue).toEqual(row('revenue', 12, 14.05, 17.08, 100, 100, 0, 17.08, false));
  });
  it('flags a difference beyond two standard errors', async () => {
    expect(byMetric(await call(noisy(2.5))).revenue.outside_normal_variation).toBe(true);
  });

  it('does not flag rounding noise between ratios that are equal', async () => {
    // Both ratios are 1, but 0.1 + 0.2 is not 0.3 in floating point.
    const day = (rows: [number, number][]): Day => ({
      rules: [[5, 1000, 0.3], ...rows.map(([id, rev]): [number, number, number] => [id, 1000, rev])], units: BEFORE.units,
    });
    const r = await call(delivery(() => day([[0, 0.3]]), () => day([[0, 0.1], [9, 0.2]])));
    expect(byMetric(r).revenue.outside_normal_variation).toBe(false);
  });

  it('needs 7 days on each side for outside_normal_variation', async () => {
    const r = await call({}, { days: 6 });
    expect(r.rows.map((x: any) => x.outside_normal_variation)).toEqual([null, null, null, null, null]);
    expect(byMetric(r).revenue).toMatchObject({ before: 2, after: 1.5 });
    expect(text(r)).toMatch(/fewer than 7 usable days/);
  });

  it.each([['before', -1], ['after', 1]])('counts a zero control day %s the change against the 7 days', async (_side, k) => {
    const day = addDays(CHANGE, k);
    const byRule = SHIFT.byRule.filter((x) => x.DATE !== day || x.PRICING_RULE_ID === 5);
    const r = await call({ byRule }, { days: 7 });
    expect(byMetric(r).revenue.outside_normal_variation).toBeNull();
    // 6 days of 4 and a zero.
    expect(byMetric(r).revenue[k < 0 ? 'control_before' : 'control_after']).toBeCloseTo(24 / 7, 5);
    expect(byMetric(await call({ byRule }, { days: 8 })).revenue.outside_normal_variation).toBe(true);
  });

  it('keeps a missing cell unknown, leaving that day out of the variation test', async () => {
    const byRule = SHIFT.byRule.map((x) => (x.DATE === '2026-09-10' && x.PRICING_RULE_ID === 9
      ? { ...x, AD_EXCHANGE_REVENUE: null } : x));
    const r = await call({ byRule });
    expect(byMetric(r).revenue).toEqual(row('revenue', 2, 1.5, -25, 4, null, null, null, null));
    expect(byMetric(r).ecpm).toMatchObject({ after: 3, control_after: null, net_change_pct: null });
    expect(byMetric(r).impressions).toEqual(RULE_ROWS[0]);
    expect(text(r)).toMatch(/1 report row\(s\) lack a value/);
    expect(byMetric(await call({ byRule }, { days: 8 })).revenue.outside_normal_variation).toBe(true);
  });

  it('ignores a missing value on the change date', async () => {
    const byRule = SHIFT.byRule.map((x) => (x.DATE === CHANGE ? { ...x, AD_EXCHANGE_REVENUE: null } : x));
    expect(text(await call({ byRule }))).not.toMatch(/lack a value/);
  });

  it('keeps a match rate unknown when a unit with requests has none, and needs no rate without requests', async () => {
    const at = (id: number, over: Row) => SHIFT.byUnit.map((x) => (x.DATE === '2026-09-02' && x.AD_UNIT_ID === id
      ? { ...x, ...over } : x));
    const unknown = await call({ byUnit: at(101, { AD_EXCHANGE_MATCH_RATE: null }) });
    expect(byMetric(unknown).scope_match_rate).toMatchObject({ before: 0.8, control_before: null, control_change_pct: null });
    expect(byMetric(unknown).scope_requests).toEqual(SCOPE_ROWS[0]);
    expect(text(unknown)).toMatch(/1 report row\(s\) lack a value/);
    const own = await call(large({ byUnit: at(100, { AD_EXCHANGE_MATCH_RATE: null }) }));
    expect(byMetric(own).scope_match_rate).toMatchObject({ before: null, control_before: 0.6 });
    expect(text(own)).toMatch(/1 report row\(s\) lack a value/);
    const idle = await call({ byUnit: at(101, { AD_EXCHANGE_MATCH_RATE: null, AD_EXCHANGE_TOTAL_REQUESTS: 0 }) });
    expect(byMetric(idle).scope_match_rate.control_before).not.toBeNull();
    expect(text(idle)).not.toMatch(/lack a value/);
  });

  it('counts a date without the rule as zero only when the date has other rows', async () => {
    const without = (keep: (x: Row) => boolean) =>
      SHIFT.byRule.filter((x) => x.DATE !== '2026-09-02' || keep(x));
    const zero = await call({ byRule: without((x) => x.PRICING_RULE_ID !== 5) });
    expect(byMetric(zero).revenue.before).toBeCloseTo(12 / 7, 5);
    expect(byMetric(zero).revenue.control_before).toBe(4);
    expect(text(zero)).not.toMatch(/no rows at all/);

    const unknown = await call({ byRule: without(() => false) });
    expect(byMetric(unknown).revenue).toMatchObject({ before: 2, control_before: 4, outside_normal_variation: null });
    // The network's requests that day are unknown too.
    expect(byMetric(unknown).scope_requests).toEqual({ ...SCOPE_ROWS[0], outside_normal_variation: null });
    expect(byMetric(await call(large({ byRule: without(() => false) }))).scope_requests).toEqual(SCOPE_ROWS[0]);
    expect(text(unknown)).toMatch(/DATE x PRICING_RULE_ID report has no rows at all on 1 day\(s\).*2026-09-02/);
    // The scope lacks that day for the same reason, so it is said once.
    expect(text(unknown)).not.toMatch(/DATE x AD_UNIT_ID/);
  });

  it('gives null, not zero, for a window with no reported day', async () => {
    const r = await call({ byRule: SHIFT.byRule.filter((x) => x.DATE < CHANGE) });
    expect(byMetric(r).revenue).toEqual(row('revenue', 2, null, null, 4, null, null, null, null));
  });

  it('has no rule figures and no network control from a short rule report', async () => {
    const r = await call({ announced: { dimensions: RULE_DIMENSIONS, total: 1000 } });
    // The scope's own figures come from the other report.
    expect(r.rows).toEqual([
      row('scope_requests', 1000, 1000, 0, ...NO_CONTROL), row('scope_match_rate', 0.8, 0.4, -50, ...NO_CONTROL), ...EMPTY_RULE,
    ]);
    expect(text(r)).toMatch(/DATE x PRICING_RULE_ID report is incomplete/);
    expect(text(r)).toMatch(/scope_requests and scope_match_rate have no control/);
    // Read per ad unit, the scope has a control of its own.
    const perUnit = await call(large({ announced: { dimensions: RULE_DIMENSIONS, total: 1000 } }));
    expect(perUnit.rows).toEqual([...SCOPE_ROWS, ...EMPTY_RULE]);
    expect(text(perUnit)).not.toMatch(/scope_requests and scope_match_rate have no control/);
    // For the whole network it is the only source.
    const whole = await call({ rule: rule({ targeting: {} }), announced: { dimensions: RULE_DIMENSIONS, total: 1000 } });
    expect(whole.rows).toEqual([...EMPTY_SCOPE, ...EMPTY_RULE]);
  });

  it.each([
    ['short', {}, SCOPE_DIMENSIONS, 1000, /scope.*fewer than it announced/i],
    ['short, per ad unit', large(), UNIT_DIMENSIONS, 1000, /scope.*fewer than it announced/i],
    ['over the row limit', large(), UNIT_DIMENSIONS, 60_000, /scope.*60000 rows.*lower days/i],
  ])('has no scope figures from an ad unit report that is %s', async (_label, w, dimensions, total, warning) => {
    const r = await call({ ...w, announced: { dimensions, total } });
    expect(r.rows).toEqual([...EMPTY_SCOPE, ...RULE_ROWS]);
    expect(text(r)).toMatch(warning);
    expect(r.provenance.inputs).toHaveLength(1);
  });

  it('fails when the rule report is over the row limit', async () => {
    const r = await call({ announced: { dimensions: RULE_DIMENSIONS, total: 60_000 } });
    expect(r.error.code).toBe('RESULT_TOO_LARGE');
    expect(r.error.hint).toMatch(/days/);
  });

  it('returns a failure of the rule report', async () => {
    const ctx = worldCtx();
    const inner = ctx.client;
    ctx.client = {
      ...inner,
      defineReport: (d) => (d.dimensions.includes('PRICING_RULE_ID')
        ? Promise.reject(new Error('rule report down')) : inner.defineReport(d)),
    };
    expect((await call({}, {}, ctx)).error.message).toMatch(/rule report down/);
  });

  it.each([
    ['the ad unit report fails', () => worldCtx({ byUnit: null }), /ad unit report failed/],
    ['the ad unit list fails', () => {
      const ctx = worldCtx();
      const inner = ctx.client;
      ctx.client = { ...inner, listResources: async () => { throw new Error('ad unit list down'); } };
      return ctx;
    }, /ad units could not be read.*ad unit list down/],
    ['the ad unit list is cut', () => {
      const ctx = worldCtx();
      const inner = ctx.client;
      ctx.client = { ...inner, listResources: async () => ({ items: UNITS, nextPageToken: 'more' }) };
      return ctx;
    }, /only the first 5 ad units/],
    ['a targeted placement cannot be read', () => worldCtx({
      rule: rule({ targeting: { inventoryTargeting: { targetedPlacements: [`${N}/placements/7`] } } }),
    }), /placement/],
    ['a placement may reach more than it lists', () => {
      const ctx = worldCtx({ rule: rule({ targeting: { inventoryTargeting: { targetedPlacements: [`${N}/placements/7`] } } }) });
      const inner = ctx.client;
      ctx.client = {
        ...inner,
        getResource: async (p) => (p.endsWith('placements/7')
          ? { status: 'ACTIVE', targetedAdUnits: [unitPath(10)] } : inner.getResource(p)),
      };
      return ctx;
    }, /placement/],
  ])('has no scope figures when %s', async (_label, ctx, warning) => {
    const r = await call({}, {}, ctx());
    expect(r.rows).toEqual([...EMPTY_SCOPE, ...RULE_ROWS]);
    expect(text(r)).toMatch(warning);
  });

  it.each([
    ['names no inventory', {}],
    ['targets the root and everything below it', on(1, true)],
  ])('has no scope control when the rule %s', async (_label, targeting) => {
    // Traffic with no ad unit is part of the whole network too.
    const byUnit = [...SHIFT.byUnit, ...SHIFT.byUnit.filter((x) => x.AD_UNIT_ID === 100)
      .map((x) => ({ ...x, AD_UNIT_ID: 0 }))];
    const ctx = worldCtx({ rule: rule({ targeting }), byUnit });
    const r = await call({}, {}, ctx);
    // The rule report holds the whole network, so no other is needed.
    expect(ctx.definitions.map((d) => d.dimensions)).toEqual([RULE_DIMENSIONS]);
    expect(r.provenance.inputs).toHaveLength(1);
    expect(byMetric(r).scope_match_rate).toEqual(row('scope_match_rate', 0.666667, 0.533333, -20, ...NO_CONTROL));
    expect(byMetric(r).scope_requests).toEqual(row('scope_requests', 6000, 6000, 0, ...NO_CONTROL));
    expect(text(r)).toMatch(/inventory targeting covers every listed ad unit \(other targeting.*may narrow.*no control/);
    expect(text(r)).not.toMatch(/whole network|may not reach/);
  });

  it('says when explicitly targeted units are among those the inventory targeting covers', async () => {
    const units = UNITS.map((u) => (u.name === unitPath(20) ? { ...u, explicitlyTargeted: true } : u));
    const through = await call({ units, rule: rule({ targeting: on(1, true) }) });
    expect(text(through)).toMatch(/1 of them are explicitly targeted ad units or below one, which the rule may not reach/);
    // Named outright, it is certainly reached.
    const targetedAdUnits = [{ adUnit: unitPath(1), includeDescendants: true }, { adUnit: unitPath(20) }];
    const named = await call({ units, rule: rule({ targeting: { inventoryTargeting: { targetedAdUnits } } }) });
    expect(text(named)).not.toMatch(/may not reach/);
  });

  it('takes descendants into the scope', async () => {
    const r = await call({ rule: rule({ targeting: on(10, true) }) });
    expect(byMetric(r).scope_requests).toMatchObject({ before: 4000, control_before: 1000 });
  });

  it('gives the same figures from the filtered report as from the one per ad unit', async () => {
    // Uneven days, a day without the scope, a unit without requests, and
    // traffic with no ad unit.
    const byUnit = SHIFT.byUnit.flatMap((x, i) => {
      const n = 900 + ((i * 37) % 211);
      if (x.DATE === '2026-09-03' && x.AD_UNIT_ID === 100) return [];
      return [{ ...x, [REQUESTS]: x.AD_UNIT_ID === 101 && i % 4 === 0 ? 0 : n, [RATE]: (i % 9) / 10 },
        ...(x.AD_UNIT_ID === 20 ? [{ ...x, AD_UNIT_ID: 0, [REQUESTS]: n }] : [])];
    });
    for (const targeting of [on(100), on(10, true)]) {
      const w = { byUnit, rule: rule({ targeting }) };
      const [small, per] = [worldCtx(w), worldCtx(large(w))];
      const [a, b] = [await call({}, {}, small), await call({}, {}, per)];
      expect(small.definitions.map((d) => d.dimensions)).toEqual([RULE_DIMENSIONS, SCOPE_DIMENSIONS]);
      expect(per.definitions.map((d) => d.dimensions)).toEqual(expect.arrayContaining([RULE_DIMENSIONS, UNIT_DIMENSIONS]));
      expect(a.rows).toEqual(b.rows);
      expect(a.warnings).toEqual(b.warnings);
      expect(byMetric(a).scope_requests.net_change_pct).not.toBe(0);
    }
  });

  it('asks GAM for the scope alone up to 500 ad units, and per ad unit above', async () => {
    const asked = async (count: number) => {
      const ctx = worldCtx(padded({ rule: rule({ targeting: on(10, true) }) }, count));
      await call({}, {}, ctx);
      return ctx.definitions.find((d) => !d.dimensions.includes('PRICING_RULE_ID'));
    };
    // Units 10, 100 and 101, and the added ones.
    expect(await asked(0)).toMatchObject({
      dimensions: ['DATE'],
      metrics: [REQUESTS, RATE],
      filters: [{ fieldFilter: {
        field: { dimension: 'AD_UNIT_ID' }, operation: 'IN', values: [{ intValue: '10' }, { intValue: '100' }, { intValue: '101' }],
      } }],
    });
    expect((await asked(497)).filters[0].fieldFilter.values).toHaveLength(500);
    const above = await asked(498);
    expect(above.dimensions).toEqual(UNIT_DIMENSIONS);
    expect(above).not.toHaveProperty('filters');
  });

  it('counts a day without scope traffic as zero when the network had some', async () => {
    const byUnit = SHIFT.byUnit.filter((x) => x.DATE !== '2026-09-02' || x.AD_UNIT_ID !== 100);
    const r = await call({ byUnit });
    expect(byMetric(r).scope_requests.before).toBeCloseTo(6000 / 7, 5);
    expect(byMetric(r).scope_requests.control_before).toBe(4000);
    expect(text(r)).not.toMatch(/no rows at all/);
  });

  it('asks for no scope report when the rule reaches no ad unit', async () => {
    const excluded = { inventoryTargeting: { ...on(100).inventoryTargeting, excludedAdUnits: [{ adUnit: unitPath(100) }] } };
    const ctx = worldCtx({ rule: rule({ targeting: excluded }) });
    const r = await call({}, {}, ctx);
    expect(ctx.ranges).toHaveLength(1);
    expect(byMetric(r).scope_requests).toEqual(row('scope_requests', 0, 0, null, 5000, 5000, 0, null, false));
  });

  it('has no control on days when the scope outnumbers the network', async () => {
    // Three rule rows of one request each a day, against 1000 on the scope.
    const r = await call({ unbalanced: true });
    expect(byMetric(r).scope_requests).toEqual(row('scope_requests', 1000, 1000, 0, ...NO_CONTROL));
    expect(text(r)).toMatch(/reports disagree on 14 day\(s\)/);
    // Requests may agree where matched requests do not.
    const rates = await call({
      unbalanced: true,
      byRule: SHIFT.byRule.map((x) => ({ ...x, [REQUESTS]: 5000, [RATE]: 0.01 })),
    });
    expect(byMetric(rates).scope_requests).toMatchObject({ control_before: 14_000 });
    expect(byMetric(rates).scope_match_rate).toMatchObject({ before: 0.8, control_before: null });
    expect(text(rates)).toMatch(/reports disagree on 14 day\(s\)/);
    expect(text(await call())).not.toMatch(/disagree/);
  });

  it('takes a control left with no matched requests as zero, not as rounding noise', async () => {
    // 0.1 + 0.2 is not 0.3 in floating point, so the difference is not quite 0.
    const day: Day = { rules: BEFORE.rules, units: [[100, 1, 0.1], [101, 1, 0.2], [20, 1000, 0]] };
    const byRule = delivery(() => day, () => day).byRule.map((x) => ({
      ...x, [REQUESTS]: x.PRICING_RULE_ID === 0 ? 1001 : x.PRICING_RULE_ID === 5 ? 1 : 0, [RATE]: x.PRICING_RULE_ID === 5 ? 0.3 : 0,
    }));
    const r = await call({ ...delivery(() => day, () => day), byRule, unbalanced: true, rule: rule({ targeting: on(10, true) }) });
    expect(byMetric(r).scope_match_rate).toMatchObject({ before: 0.15, control_before: 0, control_change_pct: null });
    expect(text(r)).not.toMatch(/disagree/);
  });

  it('counts traffic with no ad unit for a rule covering the whole network, as pricing_rule_performance does', async () => {
    const day: Day = { rules: [[5, 10, 1]], units: [[100, 900, 0.5], [0, 100, 0.5]] };
    const w = delivery(() => day, () => day);
    for (const [targeting, expected] of [[{}, 1000], [on(1, true), 1000], [on(10, true), 900]] as const) {
      const r = rule({ targeting });
      expect(byMetric(await call({ ...w, rule: r })).scope_requests.before).toBe(expected);
      const metrics = ['AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE', 'AD_EXCHANGE_AVERAGE_ECPM', REQUESTS, RATE];
      const ctx = makeCtx({
        reports: [
          { query: { dimensions: ['PRICING_RULE_ID', 'PRICING_RULE_NAME'], metrics }, rows: [] },
          { query: { dimensions: ['AD_UNIT_ID'], metrics: [REQUESTS, RATE] }, rows: onDate(w.byUnit, '2026-09-07') },
        ],
        collections: { pricingRules: [r], adUnits: UNITS },
      });
      const input = pricingRulePerformanceTool.input.parse({ date_range: { start: '2026-09-07', end: '2026-09-07' } });
      const p = await pricingRulePerformanceTool.handler(input, ctx) as any;
      expect(p.rows[0].scope).toMatchObject({ adx_requests: expected, adx_match_rate: 0.5 });
    }
  });

  it('puts traffic with no ad unit in the control, and units missing from the list in neither', async () => {
    const extra = SHIFT.byUnit.filter((x) => x.AD_UNIT_ID === 20)
      .flatMap((x) => [{ ...x, AD_UNIT_ID: 0 }, { ...x, AD_UNIT_ID: 777 }, { ...x, AD_UNIT_ID: 888, AD_EXCHANGE_TOTAL_REQUESTS: 0 }]);
    const w = { byUnit: [...SHIFT.byUnit, ...extra] };
    const r = await call(large(w));
    expect(byMetric(r).scope_requests).toMatchObject({ before: 1000, control_before: 5000 });
    // The network total cannot tell them apart: all that is not the scope's is control.
    expect(byMetric(await call(w)).scope_requests).toMatchObject({ before: 1000, control_before: 6000 });
    expect(text(r)).toMatch(/1 ad unit\(s\) with AdX requests are missing from the ad unit list/);
  });

  // Every top-level unit named: only traffic on the root is left as control.
  const nearlyAll = rule({ targeting: { inventoryTargeting: { targetedAdUnits: [10, 20]
    .map((id) => ({ adUnit: unitPath(id), includeDescendants: true })) } } });
  const rootTraffic = (before: number, after: number) => [...SHIFT.byUnit, ...SHIFT.byUnit
    .filter((x) => x.AD_UNIT_ID === 100)
    .map((x) => ({ ...x, AD_UNIT_ID: 1, AD_EXCHANGE_TOTAL_REQUESTS: x.DATE < CHANGE ? before : after }))];
  it.each([
    ['before', 249, 250, true],
    ['after', 250, 249, true],
    ['neither side of', 250, 250, false],
  ])('warns when the scope control is under 5%% of the scope %s the change', async (_side, before, after, warned) => {
    // The scope has 5000 requests a day.
    const r = await call({ rule: nearlyAll, byUnit: rootTraffic(before, after) });
    expect(byMetric(r).scope_requests).toMatchObject({ before: 5000, control_before: before, control_after: after });
    expect(/scope control is under 5% of the scope/.test(text(r))).toBe(warned);
  });

  it.each([
    ['before', 49, 50, true],
    ['after', 50, 49, true],
    ['neither side of', 50, 50, false],
  ])('warns when the rule control is under 5%% of the rule in impressions %s the change', async (_side, before, after, warned) => {
    const day = (control: number): Day => ({ rules: [[5, 1000, 2], [0, control, 1]], units: BEFORE.units });
    const r = await call(delivery(() => day(before), () => day(after)));
    expect(byMetric(r).impressions).toMatchObject({ before: 1000, control_before: before, control_after: after });
    expect(/under 5% of the rule in impressions.*impressions, ecpm and revenue/.test(text(r))).toBe(warned);
    expect(text(r)).not.toMatch(/scope control is under/);
  });

  it('counts only the rows it uses as lacking a value', async () => {
    const stray = SHIFT.byUnit.filter((x) => x.AD_UNIT_ID === 20)
      .map((x) => ({ ...x, AD_UNIT_ID: 777, AD_EXCHANGE_MATCH_RATE: null }));
    const r = await call(large({ byUnit: [...SHIFT.byUnit, ...stray] }));
    expect(r.rows).toEqual([...SCOPE_ROWS, ...RULE_ROWS]);
    expect(text(r)).not.toMatch(/lack a value/);
  });

  it('does not call an unknown scope control small', async () => {
    const byUnit = SHIFT.byUnit.map((x) => (x.DATE === '2026-09-02' && x.AD_UNIT_ID === 101
      ? { ...x, AD_EXCHANGE_TOTAL_REQUESTS: null } : x));
    const r = await call({ byUnit });
    expect(byMetric(r).scope_requests.control_before).toBeNull();
    expect(text(r)).not.toMatch(/scope control is under/);
  });

  it('keeps the flag from the usable days when a cell of the rule itself is missing', async () => {
    const byRule = SHIFT.byRule.map((x) => (x.DATE === '2026-09-10' && x.PRICING_RULE_ID === 5
      ? { ...x, AD_EXCHANGE_REVENUE: null } : x));
    const r = await call({ byRule }, { days: 8 });
    expect(byMetric(r).revenue).toEqual(row('revenue', 2, null, null, 4, 4, 0, null, true));
    expect(r.warnings[0]).toMatch(/only the usable days.*can be given when .* is null/);
  });

  it('warns when the rule has no rows', async () => {
    const r = await call({ byRule: SHIFT.byRule.filter((x) => x.PRICING_RULE_ID !== 5) });
    expect(byMetric(r).impressions).toEqual(row('impressions', 0, 0, null, 2000, 2000, 0, null, false));
    expect(text(r)).toMatch(/no row for this rule in either window/);
    expect(text(r)).toMatch(/no percentage change.*impressions, revenue\./);
  });

  it('looks for the rule\'s rows outside the change date, and only in a complete report', async () => {
    const onTheDay = await call({ byRule: SHIFT.byRule.filter((x) => x.PRICING_RULE_ID !== 5 || x.DATE === CHANGE) });
    expect(text(onTheDay)).toMatch(/no row for this rule/);
    const short = await call({
      byRule: SHIFT.byRule.filter((x) => x.PRICING_RULE_ID !== 5), announced: { dimensions: RULE_DIMENSIONS, total: 1000 },
    });
    expect(text(short)).not.toMatch(/no row for this rule/);
  });

  it('warns that a rule starting after the change has no percentage change', async () => {
    const byRule = SHIFT.byRule.filter((x) => x.PRICING_RULE_ID !== 5 || x.DATE > CHANGE);
    const r = await call({ byRule });
    expect(byMetric(r).impressions).toEqual(row('impressions', 0, 500, null, 2000, 2000, 0, null, true));
    expect(text(r)).not.toMatch(/no row for this rule/);
    expect(text(r)).toMatch(/no percentage change.*impressions, revenue\./);
    expect(text(r)).toMatch(/ecpm is null in a window where the rule or its control has no impressions/);
  });

  it('warns that ecpm is null when the rule stops delivering', async () => {
    const byRule = SHIFT.byRule.filter((x) => x.PRICING_RULE_ID !== 5 || x.DATE < CHANGE);
    const r = await call({ byRule });
    expect(byMetric(r).ecpm).toMatchObject({ before: 2, after: null });
    expect(text(r)).toMatch(/ecpm is null in a window where the rule or its control has no impressions/);
    expect(text(r)).not.toMatch(/no percentage change/);
  });

  it('warns when the control falls to zero for the whole after window', async () => {
    const byRule = SHIFT.byRule.filter((x) => x.PRICING_RULE_ID === 5 || x.DATE < CHANGE);
    const r = await call({ byRule });
    expect(byMetric(r).revenue).toEqual(row('revenue', 2, 1.5, -25, 4, 0, -100, null, null));
    expect(text(r)).toMatch(/no net change.*impressions, revenue\./);
    expect(text(r)).toMatch(/outside_normal_variation is null for impressions, revenue:/);
    expect(text(r)).toMatch(/ecpm is null in a window where the rule or its control has no impressions/);
  });

  it('warns when the control only starts after the change', async () => {
    const byRule = SHIFT.byRule.filter((x) => x.PRICING_RULE_ID === 5 || x.DATE > CHANGE);
    const r = await call({ byRule });
    expect(byMetric(r).revenue).toEqual(row('revenue', 2, 1.5, -25, 0, 4, null, null, null));
    expect(text(r)).toMatch(/no net change where the control is 0: impressions, revenue\./);
    expect(text(r)).toMatch(/ecpm is null in a window where the rule or its control has no impressions/);
  });

  it.each([['today', '2026-09-17'], ['a later day', '2026-09-30']])(
    'refuses a change_date of %s, reading nothing', async (_label, change_date) => {
      const ctx = worldCtx();
      const r = await call({}, { change_date }, ctx);
      expect(r.error).toMatchObject({ code: 'INVALID_INPUT' });
      expect(r.error.message).toMatch(/no complete day after/);
      expect(ctx.ranges).toEqual([]);
    },
  );

  it('cuts the after window at yesterday, with a warning', async () => {
    const r = await call({}, { change_date: '2026-09-14' });
    expect(r.summary).toContain('2026-09-15..2026-09-16');
    expect(text(r)).toMatch(/after window ends yesterday.*2 of 7 day\(s\)/);
    expect(r.provenance.inputs[0].date_range).toEqual({ start: '2026-09-07', end: '2026-09-16' });
    expect(byMetric(r).revenue.outside_normal_variation).toBeNull();
  });

  it('needs one complete day after the change', async () => {
    const ctx = worldCtx();
    const r = await call({}, { change_date: '2026-09-16' }, ctx);
    expect(r.error.code).toBe('INVALID_INPUT');
    expect(r.error.message).toMatch(/no complete day after 2026-09-16/);
    expect(ctx.ranges).toEqual([]);
    expect((await call({}, { change_date: '2026-09-15' })).error).toBeUndefined();
  });

  it('refuses a change_date that is not a real date', async () => {
    const r = await call({}, { change_date: '2026-02-30' });
    expect(r.error).toMatchObject({ code: 'INVALID_DATE_RANGE', details: { field: 'change_date' } });
  });

  it('takes 3 to 60 days, 14 by default', () => {
    const base = { rule_id: 5, change_date: CHANGE };
    expect(tool.input.parse(base).days).toBe(14);
    for (const days of [2, 61, 7.5]) expect(tool.input.safeParse({ ...base, days }).success).toBe(false);
    for (const days of [3, 60]) expect(tool.input.safeParse({ ...base, days }).success).toBe(true);
  });

  it('says when the rule is unknown, and defines no report', async () => {
    const ctx = worldCtx();
    const r = await call({}, { rule_id: 6 }, ctx);
    expect(r.error.code).toBe('ENTITY_NOT_FOUND');
    expect(r.error.hint).toMatch(/describe_pricing_rules/);
    expect(ctx.ranges).toEqual([]);
  });

  it('reports a failure to read the rule', async () => {
    const ctx = worldCtx();
    ctx.client = { ...ctx.client, getResource: async () => { throw new Error('rules down'); } };
    expect((await call({}, {}, ctx)).error.message).toMatch(/rules down/);
  });

  it('warns when the rule was last changed on another day, judged in the report time zone', async () => {
    const at = (...times: string[]) => call({ rule: rule({ pricingSubrules: times.map(subrule) }) });
    // 05:00 on 2026-09-08 in Asia/Tokyo; the older subrule does not count.
    expect(text(await at('2026-09-01T00:00:00Z', '2026-09-07T20:00:00Z'))).not.toMatch(/last changed/);
    expect(text(await at('2026-09-12T00:00:00Z', '2026-09-07T20:00:00Z'))).toMatch(/last changed on 2026-09-12 .*Asia\/Tokyo/);
    expect(text(await at('not a time'))).not.toMatch(/last changed/);
  });

  it('warns when the two windows hold different weekdays', async () => {
    expect(text(await call({}, { days: 8 }))).toMatch(/same number of each weekday/);
    // 6 days, a change day, 6 days: the same weekdays.
    expect(text(await call({}, { days: 6 }))).not.toMatch(/weekday/);
  });

  it('carries the report warnings, the zone warning among them', async () => {
    // Without the ad unit report, only the rule report can bring it.
    const ctx = worldCtx({ byUnit: null });
    ctx.timezone = 'UTC';
    expect(text(await call({}, {}, ctx))).toMatch(/Dates were chosen in UTC/);
  });
});
