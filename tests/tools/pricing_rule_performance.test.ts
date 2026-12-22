import { describe, it, expect } from 'vitest';
import { pricingRulePerformanceTool } from '../../src/tools/pricing_rule_performance.js';
import { createFakeGam, int } from '../fake-gam.js';
import { makeCtx, restCtx } from '../helpers.js';

// Synthetic rules and delivery only.
const NET = 'networks/11111';
const QUERY = {
  dimensions: ['PRICING_RULE_ID', 'PRICING_RULE_NAME'],
  metrics: [
    'AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE', 'AD_EXCHANGE_AVERAGE_ECPM',
    'AD_EXCHANGE_TOTAL_REQUESTS', 'AD_EXCHANGE_MATCH_RATE',
  ],
};
const rule = (id: number, status: string, subrules: unknown[]) => ({
  name: `${NET}/pricingRules/${id}`, displayName: `Rule ${id}`, status, pricingSubrules: subrules,
});
const floor = (units: string, currencyCode = 'USD', type = 'FLOOR') => ({ cpmThresholdType: type, cpmThreshold: { currencyCode, units } });

const RULES = [
  rule(1, 'ACTIVE', [floor('2'), floor('3', 'USD', 'TARGET'), { cpmThresholdType: 'OPTIMIZED' }]), // lowest floor 2
  rule(2, 'ACTIVE', [floor('1')]),                // no delivery
  rule(3, 'INACTIVE', [floor('1')]),              // traffic while inactive
  rule(4, 'ACTIVE', [floor('5', 'EUR')]),         // foreign currency: no comparable floor
];
const ROWS = [
  { PRICING_RULE_ID: 1, PRICING_RULE_NAME: 'Rule 1', AD_EXCHANGE_IMPRESSIONS: 1000, AD_EXCHANGE_REVENUE: 2.1, AD_EXCHANGE_AVERAGE_ECPM: 2.1 },
  { PRICING_RULE_ID: 3, PRICING_RULE_NAME: 'Rule 3', AD_EXCHANGE_IMPRESSIONS: 500, AD_EXCHANGE_REVENUE: 5, AD_EXCHANGE_AVERAGE_ECPM: 10 },
  { PRICING_RULE_ID: 4, PRICING_RULE_NAME: 'Rule 4', AD_EXCHANGE_IMPRESSIONS: 10, AD_EXCHANGE_REVENUE: 0.06, AD_EXCHANGE_AVERAGE_ECPM: 6 },
  { PRICING_RULE_ID: 0, PRICING_RULE_NAME: '', AD_EXCHANGE_IMPRESSIONS: 9000, AD_EXCHANGE_REVENUE: 9, AD_EXCHANGE_AVERAGE_ECPM: 1 },
];

function run(args: Record<string, unknown> = {}) {
  const ctx = makeCtx({ reports: [{ query: QUERY, rows: ROWS }], collections: { pricingRules: RULES } });
  const input = pricingRulePerformanceTool.input.parse({ date_range: { start: '2026-09-01', end: '2026-09-07' }, ...args });
  return pricingRulePerformanceTool.handler(input, ctx) as Promise<any>;
}

describe('pricing_rule_performance', () => {
  it('joins delivery to configured floors and flags each case', async () => {
    const r = await run();
    const byId = Object.fromEntries(r.rows.map((x: any) => [x.PRICING_RULE_ID, x]));
    // Ranked by revenue; the ACTIVE rule with no delivery follows.
    expect(r.rows.map((x: any) => x.PRICING_RULE_ID)).toEqual(['0', '3', '1', '4', '2']);
    expect(byId['1']).toMatchObject({ status: 'ACTIVE', lowest_floor: 2, flags: ['ecpm_near_floor'] });
    expect(byId['1'].derived).toMatchObject({ value: 1.05, heuristic: true });
    expect(byId['2']).toMatchObject({ PRICING_RULE_NAME: 'Rule 2', flags: ['no_delivery'], adx_impressions: null });
    expect(byId['3'].flags).toEqual(['non_active_with_traffic']);
    expect(byId['4']).toMatchObject({ lowest_floor: null, flags: [] });
    expect(byId['0']).toMatchObject({ status: null, flags: ['unattributed'] });
  });

  it('warns when the rule list was cut short, even without a totalSize', async () => {
    const ctx = makeCtx({ reports: [{ query: QUERY, rows: ROWS }] });
    const inner = ctx.client;
    ctx.client = { ...inner, listResources: async () => ({ items: RULES, nextPageToken: 'more' }) };
    const input = pricingRulePerformanceTool.input.parse({ date_range: { start: '2026-09-01', end: '2026-09-07' } });
    const r = await pricingRulePerformanceTool.handler(input, ctx) as any;
    expect(r.warnings.join(' ')).toMatch(/more than 4 pricing rules; only 4 were read/);
  });

  it('honours near_floor_pct', async () => {
    const r = await run({ near_floor_pct: 1 });
    expect(r.rows.find((x: any) => x.PRICING_RULE_ID === '1').flags).toEqual([]);
  });

  it('rejects a range that ends today before reading GAM', async () => {
    const r = await run({ date_range: { start: '2026-09-01', end: '2026-09-17' } });
    expect(r.error.code).toBe('INVALID_DATE_RANGE');
  });
});

// ------------------------ requests, scope and breakdown ----------------------

// Root 1 > section 10 > leaves 100, 101; root 1 > 20.
const N = 'networks/1234';
const unitPath = (id: number) => `${N}/adUnits/${id}`;
const unit = (id: number, parents: number[], over = {}) => ({
  name: unitPath(id), displayName: `Unit ${id}`, status: 'ACTIVE',
  ...(parents.length && {
    parentAdUnit: unitPath(parents.at(-1)!), parentPath: parents.map((p) => ({ parentAdUnit: unitPath(p) })),
  }),
  ...over,
});
const UNITS = [unit(1, []), unit(10, [1]), unit(100, [1, 10]), unit(101, [1, 10]), unit(20, [1])];
const on = (id: number, includeDescendants = false) => ({
  inventoryTargeting: { targetedAdUnits: [{ adUnit: unitPath(id), ...(includeDescendants && { includeDescendants }) }] },
});
const sized = (id: string, cpm: string, sizes: [number, number, string?][] = [], selector = {}, targeted = true) => ({
  ...floor(cpm), id,
  candidateSelector: {
    ...(sizes.length && {
      sizeSelector: { targeted, sizes: sizes.map(([width, height, sizeType]) => ({ width, height, ...(sizeType && { sizeType }) })) },
    }),
    ...selector,
  },
});
const prule = (id: number, over: Record<string, unknown> = {}) => ({
  name: `${N}/pricingRules/${id}`, displayName: `Rule ${id}`, status: 'ACTIVE', pricingSubrules: [sized('1', '1')], ...over,
});

const METRICS = [
  'AD_EXCHANGE_TOTAL_REQUESTS', 'AD_EXCHANGE_MATCH_RATE', 'AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE', 'AD_EXCHANGE_AVERAGE_ECPM',
];
type Nums = (number | null)[];
const metrics = ([requests, rate, impressions, revenue, ecpm]: Nums) => ({
  AD_EXCHANGE_TOTAL_REQUESTS: requests, AD_EXCHANGE_MATCH_RATE: rate, AD_EXCHANGE_IMPRESSIONS: impressions,
  AD_EXCHANGE_REVENUE: revenue, AD_EXCHANGE_AVERAGE_ECPM: ecpm,
});
const SIZE = 'RENDERED_CREATIVE_SIZE';
const ruleRow = (id: number, n: Nums = [100, 1, 90, 1, 11]) => ({ PRICING_RULE_ID: id, PRICING_RULE_NAME: `Rule ${id}`, ...metrics(n) });
const sizeRow = (id: number, size: string, n: Nums) => ({ PRICING_RULE_ID: id, [SIZE]: size, ...metrics(n) });
const UNIT_QUERY = { dimensions: ['AD_UNIT_ID'], metrics: METRICS.slice(0, 2) };

type World = {
  rules: Record<string, unknown>[];
  rows?: Record<string, any>[];
  unitRows?: [number, number | null, number | null][] | null;
  breakdown?: Record<string, any>[];
  units?: Record<string, unknown>[];
  resources?: Record<string, Record<string, unknown>>;
};
function worldCtx({ rules, rows = [], unitRows = [], breakdown, units = UNITS, resources }: World) {
  return makeCtx({
    reports: [
      { query: QUERY, rows },
      ...(unitRows ? [{
        query: UNIT_QUERY,
        rows: unitRows.map(([id, r, m]) => ({ AD_UNIT_ID: id, AD_EXCHANGE_TOTAL_REQUESTS: r, AD_EXCHANGE_MATCH_RATE: m })),
      }] : []),
      ...(breakdown ? [{
        query: { dimensions: Object.keys(breakdown[0]).filter((k) => !METRICS.includes(k)), metrics: METRICS }, rows: breakdown,
      }] : []),
    ],
    collections: { pricingRules: rules, adUnits: units },
    resources: { ...Object.fromEntries(rules.map((r) => [String(r.name).replace(`${N}/`, ''), r])), ...resources },
  });
}
// The same world, but GAM announces `total` rows for the report with these dimensions.
function announcing(w: World, dimensions: string[], total: number) {
  const ctx = worldCtx(w);
  const inner = ctx.client;
  ctx.client = {
    ...inner,
    fetchRows: async (result, page) => {
      const [report, rows] = [await inner.getReport(result.split('/results/')[0]), await inner.fetchRows(result, page)];
      return String(report!.definition.dimensions) === String(dimensions) ? { ...rows, totalRowCount: total } : rows;
    },
  };
  return ctx;
}
const DATES = { date_range: { start: '2026-09-01', end: '2026-09-07' } };
const call = (ctx: ReturnType<typeof makeCtx>, args = {}) =>
  pricingRulePerformanceTool.handler(pricingRulePerformanceTool.input.parse({ ...DATES, ...args }), ctx) as Promise<any>;
const world = (w: World, args = {}) => call(worldCtx(w), args);
const text = (r: any) => r.warnings.join(' ');

const UNKNOWN = { ad_units: null, adx_requests: null, adx_match_rate: null, upper_bound: null };

describe('pricing_rule_performance: requests and scope', () => {
  it('reports the rule row as GAM gives it, and the requests of the ad units in scope with their weighted match rate', async () => {
    const r = await world({
      rules: [prule(5, { targeting: on(10, true) })],
      rows: [ruleRow(5, [100, 1.02, 90, 1, 11])],
      // 10 has a row of zero, with no rate. 20 is out of scope.
      unitRows: [[10, 0, null], [100, 300, 0.5], [101, 100, 0.1], [20, 1000, 0.9]],
    });
    expect(r.rows[0]).toMatchObject({ adx_requests: 100, adx_match_rate: 1.02 });
    expect(r.rows[0].scope).toMatchObject({ ad_units: 3, adx_requests: 400, upper_bound: false });
    expect(r.rows[0].scope.adx_match_rate).toBeCloseTo(0.4);
    expect(text(r)).toMatch(/unmatched requests to no pricing rule.*scope\.adx_match_rate/);
    expect(r.provenance.inputs).toHaveLength(2);
  });

  it('marks scope an upper bound when targeting, every subrule selector or an explicitly targeted unit narrows it', async () => {
    const geo = { geoTargeting: { targetedGeos: [`${N}/geoTargets/1`] } };
    const units = [...UNITS, unit(200, [1, 20], { explicitlyTargeted: true }), unit(201, [1, 20, 200])];
    const r = await world({
      units,
      rules: [
        prule(1, { targeting: { ...on(100), ...geo } }),
        prule(2, { targeting: on(100), pricingSubrules: [sized('1', '1', [[300, 250]])] }),
        prule(3, { targeting: on(100), pricingSubrules: [sized('1', '1', [[300, 250]]), sized('2', '1')] }),
        prule(4, { targeting: on(20, true) }),
        prule(5, { targeting: on(200) }),
        prule(6, { targeting: { inventoryTargeting: {
          targetedAdUnits: [{ adUnit: unitPath(200), includeDescendants: true }], excludedAdUnits: [{ adUnit: unitPath(200) }],
        } } }),
        prule(7, { targeting: { inventoryTargeting: {
          targetedAdUnits: [{ adUnit: unitPath(20), includeDescendants: true }], excludedAdUnits: [{ adUnit: unitPath(201) }],
        } } }),
      ],
    });
    expect(Object.fromEntries(r.rows.map((x: any) => [x.PRICING_RULE_ID, x.scope.upper_bound])))
      .toEqual({ 1: true, 2: true, 3: false, 4: true, 5: false, 6: true, 7: true });
  });

  it('tells a rule with no traffic to price from one whose ad units have requests', async () => {
    const r = await world({
      rules: [
        prule(1, { targeting: on(20) }), prule(2, { targeting: on(100) }),
        prule(3, { targeting: on(20), status: 'INACTIVE' }), prule(4, { targeting: on(100) }),
      ],
      rows: [ruleRow(3, [0, null, 0, 0, null]), ruleRow(4)],
      unitRows: [[100, 300, 0]],
    });
    const byId = Object.fromEntries(r.rows.map((x: any) => [x.PRICING_RULE_ID, x]));
    expect(byId[1].flags).toEqual(['no_delivery', 'no_scope_traffic']);
    expect(byId[1].scope).toEqual({ ad_units: 1, adx_requests: 0, adx_match_rate: null, upper_bound: false });
    expect(byId[2].flags).toEqual(['no_delivery', 'demand_blocked_or_absent']);
    expect(byId[2].scope.adx_match_rate).toBe(0);
    expect(byId[3].flags).toEqual([]);
    expect(byId[4].flags).toEqual([]);
  });

  it('lists no inactive rule without delivery unless asked', async () => {
    const r = await world({ rules: [prule(1, { status: 'INACTIVE' })] });
    expect(r.rows).toEqual([]);
  });

  it('keeps a missing metric unknown', async () => {
    const r = await world({
      rules: [prule(1, { targeting: on(100) }), prule(2, { targeting: on(101) })],
      unitRows: [[100, null, 0.5], [101, 10, null]],
    });
    expect(r.rows[0]).toMatchObject({ flags: ['no_delivery'], scope: { adx_requests: null, adx_match_rate: null } });
    expect(r.rows[1].scope).toMatchObject({ adx_requests: 10, adx_match_rate: null });
  });

  it('gives no scope for unattributed traffic or a rule that was not read', async () => {
    const r = await world({ rules: [], rows: [ruleRow(0), ruleRow(9)] });
    expect(r.rows.map((x: any) => x.scope)).toEqual([null, null]);
  });

  it('leaves scope unknown, with a warning, when ad units or their requests cannot be read in full', async () => {
    const w: World = { rules: [prule(1, { targeting: on(20) })], unitRows: [] };
    const listing = (answer: () => Promise<any>) => {
      const ctx = worldCtx(w);
      const inner = ctx.client;
      ctx.client = { ...inner, listResources: (c, q) => (c === 'adUnits' ? answer() : inner.listResources(c, q)) };
      return call(ctx);
    };
    const results = [
      await listing(async () => ({ items: UNITS, nextPageToken: 'more' })),
      await listing(async () => { throw new Error('ad unit list down'); }),
      await world({ ...w, unitRows: null }), // the mock has no such report
    ];
    for (const r of results) {
      expect(r.rows[0]).toMatchObject({ PRICING_RULE_ID: '1', flags: ['no_delivery'], scope: UNKNOWN });
      expect(text(r)).toMatch(/scope figures are null/);
    }
    expect(text(results[1])).toMatch(/ad unit list down/);
  });

  it('leaves scope unknown when a placement may reach more units than counted', async () => {
    const placed = (id: number, p: number) => prule(id, { targeting: { inventoryTargeting: { targetedPlacements: [`${N}/placements/${p}`] } } });
    const place = (id: number) => ({ status: 'ACTIVE', targetedAdUnits: [unitPath(id)] });
    const r = await world({
      rules: [placed(1, 7), placed(2, 8), placed(3, 9)],
      resources: { [`${N}/placements/8`]: place(10), [`${N}/placements/9`]: place(20) },
    });
    expect(r.rows.map((x: any) => x.scope)).toEqual([
      UNKNOWN, UNKNOWN, { ad_units: 1, adx_requests: 0, adx_match_rate: null, upper_bound: false },
    ]);
    expect(r.rows.map((x: any) => x.flags.length)).toEqual([1, 1, 2]);
    expect(text(r)).toMatch(/2 rule\(s\) shown target a placement/);
  });

  it('does not call demand blocked, or traffic absent, for a rule that matched requests itself', async () => {
    const own = async (requests: number | null, unitRows: World['unitRows']) => (await world({
      rules: [prule(1, { targeting: on(100) })], rows: [ruleRow(1, [requests, 1, 0, 0, null])], unitRows,
    })).rows[0].flags;
    expect(await own(50, [[100, 300, 0.5]])).toEqual(['no_delivery']);
    expect(await own(50, [])).toEqual(['no_delivery']);
    expect(await own(0, [[100, 300, 0.5]])).toEqual(['no_delivery', 'demand_blocked_or_absent']);
    expect(await own(null, [[100, 300, 0.5]])).toEqual(['no_delivery', 'demand_blocked_or_absent']);
  });

  it('does not take a missing impression count for zero', async () => {
    const r = await world({ rules: [prule(1, { targeting: on(100) })], rows: [ruleRow(1, [0, null, null, null, null])], unitRows: [[100, 300, 0.5]] });
    expect(r.rows[0]).toMatchObject({ adx_impressions: null, flags: [] });
  });

  it('warns of ad units in scope with a figure missing', async () => {
    const rules = [prule(1, { targeting: on(10, true) }), prule(2, { targeting: on(10, true) })];
    const r = await world({ rules, unitRows: [[100, 10, null], [101, null, 0.5], [10, 0, null], [20, 5, null]] });
    expect(text(r)).toMatch(/2 ad unit\(s\) in scope have no AdX request count or match rate/);
    expect(text(await world({ rules, unitRows: [[10, 0, null], [20, 5, null]] }))).not.toMatch(/no AdX request count/);
  });

  it('passes on what the ad unit report warns about', async () => {
    const r = await call(announcing({ rules: [prule(1)], unitRows: [[100, 5, 1], [101, 5, 1]] }, ['AD_UNIT_ID'], 1));
    expect(text(r)).toMatch(/GAM reported 1 rows/);
    expect(r.rows[0].scope.adx_requests).toBe(10);
  });

  it('leaves scope unknown when GAM served only part of the ad unit report', async () => {
    const r = await call(announcing({ rules: [prule(1, { targeting: on(20) })], unitRows: [[100, 5, 1]] }, ['AD_UNIT_ID'], 7));
    expect(r.rows[0]).toMatchObject({ flags: ['no_delivery'], scope: UNKNOWN });
    expect(text(r)).toMatch(/scope figures are null: GAM served only 1 row/);
  });

  it('does not explain missing delivery when GAM served only part of the rule report', async () => {
    const r = await call(announcing({
      rules: [prule(1, { targeting: on(20) }), prule(2, { targeting: on(100) }), prule(3, { targeting: on(100) })],
      rows: [ruleRow(3, [0, null, 0, 0, null])], unitRows: [[100, 5, 0]],
    }, QUERY.dimensions, 7));
    expect(r.rows.map((x: any) => [x.PRICING_RULE_ID, x.flags])).toEqual([
      ['3', ['no_delivery', 'demand_blocked_or_absent']], ['1', []], ['2', []],
    ]);
  });

  it('does not claim there is no traffic while requests sit on ad units missing from the list', async () => {
    const rules = [prule(1, { targeting: on(20) })];
    const r = await world({ rules, unitRows: [[999, 50, 0.5]] });
    expect(r.rows[0].flags).toEqual(['no_delivery']);
    expect(text(r)).toMatch(/1 ad unit\(s\) with AdX requests are missing/);
    // Traffic without an ad unit, or a unit without traffic, is no such sign.
    const quiet = await world({ rules, unitRows: [[0, 50, 0.5], [999, 0, null]] });
    expect(quiet.rows[0].flags).toEqual(['no_delivery', 'no_scope_traffic']);
    expect(text(quiet)).not.toMatch(/missing/);
  });
});

describe('pricing_rule_performance: thresholds changed during the range', () => {
  // The range starts 2026-09-01; the report time zone is Asia/Tokyo. eCPM 11 is near a floor of 10.
  const changed = (id: number, updateTime?: string) =>
    prule(id, { pricingSubrules: [{ ...sized('1', '10'), ...(updateTime && { updateTime }) }] });
  const withChange = async (updateTime?: string) => {
    const r = await world({ rules: [changed(1, updateTime)], rows: [ruleRow(1)] });
    return { r, row: r.rows[0], warned: /changed on or after/.test(text(r)) };
  };

  it('says so and does not flag ecpm_near_floor, from the first day of the range on', async () => {
    for (const at of ['2026-08-31T15:00:00Z', '2026-09-03T00:00:00Z', '2026-09-10T00:00:00Z']) {
      const { r, row, warned } = await withChange(at);
      expect(row).toMatchObject({ flags: [], lowest_floor: 10, adx_ecpm: 11 });
      expect(warned).toBe(true);
      expect(text(r)).toMatch(/1 rule\(s\) shown.*changed on or after 2026-09-01.*Rule ids: 1\./);
      expect(r.summary).toMatch(/ 0 flagged/);
    }
  });

  it('still flags when the change came before the range, or its time is not known', async () => {
    for (const at of ['2026-08-31T14:59:59Z', 'not a time', undefined]) {
      expect(await withChange(at)).toMatchObject({ row: { flags: ['ecpm_near_floor'] }, warned: false });
    }
  });

  it('keeps the flags that do not rest on a threshold, and warns only of rules it returns', async () => {
    const at = '2026-09-03T00:00:00Z';
    const r = await world({
      rules: [{ ...changed(1, at), status: 'INACTIVE' }, { ...changed(2, at), targeting: on(100) }, changed(3, at)],
      rows: [ruleRow(1), ruleRow(3, [1, 1, 1, 0.5, 11])], unitRows: [[100, 5, 0]],
    }, { rule_ids: [1, 2] });
    expect(r.rows.map((x: any) => x.flags)).toEqual([['non_active_with_traffic'], ['no_delivery', 'demand_blocked_or_absent']]);
    expect(text(r)).toMatch(/Rule ids: 1, 2\./);
    const first = await world({ rules: [changed(1), changed(2, at)], rows: [ruleRow(1)] }, { top_n: 1 });
    expect(text(first)).not.toMatch(/changed on or after/);
  });
});

describe('pricing_rule_performance: rule_ids', () => {
  it('returns only those rules, whatever their status, and names the ones that do not exist', async () => {
    const r = await world(
      { rules: [prule(1), prule(2, { status: 'INACTIVE' }), prule(3)], rows: [ruleRow(0), ruleRow(3), ruleRow(1), ruleRow(8)] },
      { rule_ids: [1, 2, 2, 8, 9] },
    );
    expect(r.rows.map((x: any) => [x.PRICING_RULE_ID, x.status])).toEqual([['1', 'ACTIVE'], ['8', null], ['2', 'INACTIVE']]);
    expect(r.rows[2].flags).toEqual([]);
    expect(r.total_row_count).toBe(3);
    expect(text(r)).toMatch(/not found: 8, 9\./);
  });

  it('returns the error of a rule that could not be read', async () => {
    const ctx = worldCtx({ rules: [prule(1)] });
    ctx.client = { ...ctx.client, getResource: async () => { throw new Error('rule down'); } };
    expect((await call(ctx, { rule_ids: [1] })).error.message).toMatch(/rule down/);
  });
});

describe('pricing_rule_performance: breakdown', () => {
  const split = [sized('hi', '3', [[300, 250]]), sized('lo', '1')];
  const sizes = [
    sizeRow(5, '300x250', [10, 1, 8, 0.04, 5.1]),
    sizeRow(5, '728x90', [30, 1, 20, 0.02, 1]),
    sizeRow(5, '320x50', [10, 1.4, 10, 0.03, 3]),
  ];
  const base = { rules: [prule(5, { pricingSubrules: split })], rows: [ruleRow(5)] };

  // The rule ids asked for in the breakdown, with the rule report whole and then partly served.
  const inFilter = (w: World) => Promise.all([w.rows!.length, 7].map(async (total) => {
    const ctx = announcing(w, QUERY.dimensions, total);
    const inner = ctx.client;
    let ids: string[] = [];
    ctx.client = {
      ...inner,
      defineReport: (d) => {
        if (d.filters) ids = (d.filters[0] as any).fieldFilter.values.map((v: any) => v.intValue);
        return inner.defineReport(d);
      },
    };
    await call(ctx, { breakdown: ['subrule'] });
    return ids;
  }));

  it('returns 20 rules by default, and says so when that leaves any out', async () => {
    const many = (n: number): World => {
      const ids = Array.from({ length: n }, (_, i) => i + 1);
      return { rules: ids.map((id) => prule(id)), rows: ids.map((id) => ruleRow(id)),
        breakdown: ids.map((id) => sizeRow(id, '300x250', [1, 1, 1, 1, 1])) };
    };
    const said = /breakdown returns \d+ rules by default/;
    const cut = await world(many(21), { breakdown: ['size'] });
    expect(cut.rows).toHaveLength(20);
    expect(cut.total_row_count).toBe(21);
    expect(text(cut)).toMatch(/returns 20 rules by default, of 21 here/);
    const all = await world(many(20), { breakdown: ['size'] });
    expect(all.rows).toHaveLength(20);
    expect(text(all)).not.toMatch(said);
    // The caller's own choice, or no breakdown, is left alone.
    const ids = Array.from({ length: 21 }, (_, i) => i + 1);
    for (const args of [{ breakdown: ['size'], top_n: 21 }, { breakdown: ['size'], rule_ids: ids }, {}]) {
      const r = await world(many(21), args);
      expect(r.rows).toHaveLength(21);
      expect(text(r)).not.toMatch(said);
    }
    expect(text(await world(many(21), { breakdown: ['size'], top_n: 5 }))).not.toMatch(said);
    expect((await world(many(101))).rows).toHaveLength(100);
  });

  it('is absent unless asked for', async () => {
    const r = await world(base);
    expect(r.rows[0]).not.toHaveProperty('breakdown');
    expect(r.rows[0]).not.toHaveProperty('breakdown_omitted');
  });

  it('splits a rule by the subrule its sizes select, merging sizes', async () => {
    const r = await world({ ...base, breakdown: sizes }, { breakdown: ['subrule'] });
    const [lo, hi, ...rest] = r.rows[0].breakdown;
    expect(rest).toEqual([]);
    expect(lo).toMatchObject({ subrule_id: 'lo', subrule_cpm: 1, subrule_currency_code: 'USD', adx_requests: 40, adx_impressions: 30 });
    expect(lo.adx_match_rate).toBeCloseTo(1.1);
    expect(lo.adx_revenue).toBeCloseTo(0.05);
    expect(lo.adx_ecpm).toBeCloseTo(0.05 / 30 * 1000);
    expect(lo).not.toHaveProperty('size');
    // A single report row keeps GAM's own eCPM.
    expect(hi).toEqual({
      subrule_id: 'hi', subrule_cpm: 3, subrule_currency_code: 'USD',
      adx_requests: 10, adx_match_rate: 1, adx_impressions: 8, adx_revenue: 0.04, adx_ecpm: 5.1,
    });
    expect(r.provenance.inputs).toHaveLength(3);
    expect(r.rows[0].breakdown_omitted).toBe(0);
  });

  it('ranks by requests, caps per rule and says so', async () => {
    const r = await world({ ...base, breakdown: sizes }, { breakdown: ['size'], breakdown_top_n: 1 });
    expect(r.rows[0].breakdown).toEqual([expect.objectContaining({ size: '728x90', adx_requests: 30 })]);
    expect(r.rows[0].breakdown[0]).not.toHaveProperty('subrule_id');
    expect(r.rows[0].breakdown_omitted).toBe(2);
    expect(text(r)).toMatch(/1 rule\(s\) have more breakdown rows than breakdown_top_n/);
    expect(text(await world({ ...base, breakdown: sizes }, { breakdown: ['size'] }))).not.toMatch(/breakdown_top_n/);
  });

  const unitSize = (size: string, id: number, name: string, n: Nums) =>
    ({ PRICING_RULE_ID: 5, [SIZE]: size, AD_UNIT_ID: id, AD_UNIT_NAME: name, ...metrics(n) });

  it('combines keys, asking for sizes only when they are needed', async () => {
    const both = [
      unitSize('300x250', 100, 'Unit 100', [5, 1, 5, 0.01, 2]),
      unitSize('728x90', 100, 'Unit 100', [4, 1, 4, 0.01, 2.5]),
      unitSize('320x50', 100, 'Unit 100 renamed', [3, 1, 3, 0.01, 3.3]),
      unitSize('300x250', 101, 'Unit 101', [1, 1, 1, 0.01, 10]),
    ];
    const bySubrule = await world({ ...base, breakdown: both }, { breakdown: ['subrule', 'ad_unit'] });
    expect(bySubrule.rows[0].breakdown.map((b: any) => [b.subrule_id, b.ad_unit_id, b.ad_unit_name, b.adx_requests])).toEqual([
      ['lo', '100', 'Unit 100', 7], ['hi', '100', 'Unit 100', 5], ['hi', '101', 'Unit 101', 1],
    ]);
    const all = await world({ ...base, breakdown: both }, { breakdown: ['ad_unit', 'size', 'subrule'] });
    expect(all.rows[0].breakdown.map((b: any) => [b.subrule_id, b.size, b.ad_unit_id])).toEqual([
      ['hi', '300x250', '100'], ['lo', '728x90', '100'], ['lo', '320x50', '100'], ['hi', '300x250', '101'],
    ]);
    const units = both.slice(0, 1).map(({ [SIZE]: _, ...row }: any) => row);
    const byUnit = await world({ ...base, breakdown: units }, { breakdown: ['ad_unit'] });
    expect(byUnit.rows[0].breakdown).toEqual([{
      ad_unit_id: '100', ad_unit_name: 'Unit 100',
      adx_requests: 5, adx_match_rate: 1, adx_impressions: 5, adx_revenue: 0.01, adx_ecpm: 2,
    }]);
  });

  // The breakdown rows of rule 5 with these subrules and one report row of this size.
  const attributed = async (pricingSubrules: unknown[], size = '300x250') => {
    const r = await world(
      { rules: [prule(5, { pricingSubrules })], rows: [ruleRow(5)], breakdown: [sizeRow(5, size, [10, 1, 8, 0.04, 5])] },
      { breakdown: ['subrule'] },
    );
    return r.rows[0].breakdown.map((b: any) => [b.subrule_id, b.subrule_cpm, ...(b.subrule_candidates ? [b.subrule_candidates] : [])]);
  };

  it('names no subrule when size alone cannot decide, but lists the candidates', async () => {
    const demand = { creativeFormatSelector: 'VIDEO' };
    const open = [null, null, ['a', 'b']];
    // Another selector differs, or matches.
    expect(await attributed([sized('a', '3', [], demand), sized('b', '1')])).toEqual([open]);
    expect((await attributed([sized('a', '3', [], demand), sized('b', '1', [], demand)]))[0]).toEqual(['a', 3]);
    // No threshold to compare, other currencies, a tie.
    expect(await attributed([{ ...sized('a', '3'), cpmThresholdType: 'OPTIMIZED' }, sized('b', '1')])).toEqual([open]);
    expect(await attributed([{ ...sized('a', '3'), ...floor('3', 'EUR') }, sized('b', '1')])).toEqual([open]);
    expect(await attributed([sized('a', '3'), sized('b', '3')])).toEqual([open]);
    // An aspect ratio may take the size in: it matters only when it would win.
    expect(await attributed([sized('a', '3', [[6, 5, 'ASPECT_RATIO']]), sized('b', '1')])).toEqual([open]);
    expect((await attributed([sized('a', '1', [[6, 5, 'ASPECT_RATIO']]), sized('b', '3')]))[0]).toEqual(['b', 3]);
    expect((await attributed([sized('a', '3', [[728, 90]])]))[0]).toEqual([null, null, []]);
  });

  it('attributes to the only candidate even when it has no fixed threshold', async () => {
    expect(await attributed([{ ...sized('a', '3', [], { creativeFormatSelector: 'VIDEO' }), cpmThresholdType: 'OPTIMIZED' }]))
      .toEqual([['a', null]]);
  });

  it('settles a size that is a word only on a selector naming that type', async () => {
    const word = (first: unknown, size = 'Interstitial') => attributed([first, sized('b', '1')], size);
    const open = [[null, null, ['a', 'b']]];
    expect((await word(sized('a', '3', [[1, 1, 'INTERSTITIAL']])))[0]).toEqual(['a', 3]);
    expect((await word(sized('a', '3', [[1, 1, 'INTERSTITIAL']], {}, false)))[0]).toEqual(['b', 1]);
    // Any other selector may or may not take it in. The subrule is a
    // candidate, so it is not listed again as one with no rows.
    expect(await word(sized('a', '5', [[640, 480]]), 'Video/Overlay')).toEqual(open);
    expect(await word(sized('a', '5', [[300, 250]], {}, false))).toEqual(open);
    expect(await word(sized('a', '5', [[300, 250]]), '')).toEqual(open);
    // It matters only when it would win.
    expect((await word(sized('a', '0', [[300, 250]])))[0]).toEqual(['b', 1]);
    expect(await attributed([sized('a', '5', [[300, 250]], {}, false)], 'Interstitial')).toEqual([[null, null, ['a']]]);
  });

  it('identifies a subrule without an id by its position', async () => {
    const { id: _, ...anonymous } = sized('x', '3', [[300, 250]]);
    expect(await attributed([sized('b', '1'), anonymous])).toEqual([['#2', 3], ['b', 1]]);
    expect(await attributed([sized('b', '3'), { ...anonymous }])).toEqual([[null, null, ['b', '#2']]]);
  });

  it('lists subrules with no rows with null figures, even past the cap', async () => {
    const r = await world(
      {
        rules: [prule(5, { pricingSubrules: [...split, sized('none', '9', [[970, 250]])] }), prule(6)],
        rows: [ruleRow(5)], breakdown: sizes,
      },
      { breakdown: ['subrule', 'size'], breakdown_top_n: 1 },
    );
    const empty = { size: null, adx_requests: null, adx_match_rate: null, adx_impressions: null, adx_revenue: null, adx_ecpm: null };
    expect(r.rows[0].breakdown.slice(1)).toEqual([{ subrule_id: 'none', subrule_cpm: 9, subrule_currency_code: 'USD', ...empty }]);
    expect(r.rows[0].breakdown_omitted).toBe(2);
    // A rule with no delivery shows its subrules the same way.
    expect(r.rows[1].breakdown).toEqual([{ subrule_id: '1', subrule_cpm: 1, subrule_currency_code: 'USD', ...empty }]);
  });

  it('leaves unattributed traffic out, and says nothing about the subrules of an unread rule', async () => {
    const r = await world(
      { rules: [], rows: [ruleRow(0), ruleRow(9)], breakdown: [sizeRow(9, '300x250', [10, 1, 8, 0.04, 5])] },
      { breakdown: ['subrule'] },
    );
    expect(r.rows[0]).toMatchObject({ breakdown: null, breakdown_omitted: 0 });
    expect(r.rows[1].breakdown).toEqual([expect.objectContaining({ subrule_id: null, subrule_candidates: null, adx_requests: 10 })]);
  });

  it('lists no subrule as without rows when GAM served only part of the breakdown', async () => {
    const w = { rules: [...base.rules, prule(6)], rows: [ruleRow(5)], breakdown: sizes.slice(0, 1) };
    const r = await call(announcing(w, ['PRICING_RULE_ID', SIZE], 7), { breakdown: ['subrule'] });
    expect(r.rows.map((x: any) => x.breakdown.map((b: any) => b.subrule_id))).toEqual([['hi'], ['1']]);
    expect(text(r)).toMatch(/subrules without rows are not listed/);
  });

  it('breaks down a rule missing from a partly served rule report too', async () => {
    const w = { rules: [...base.rules, prule(6)], rows: [ruleRow(5)], breakdown: [...sizes, sizeRow(6, '300x250', [7, 1, 7, 1, 1])] };
    const r = await call(announcing(w, QUERY.dimensions, 7), { breakdown: ['subrule'] });
    expect(r.rows[1].breakdown).toEqual([expect.objectContaining({ subrule_id: '1', adx_requests: 7 })]);
    expect(await inFilter(w)).toEqual([['5'], ['5', '6']]);
  });

  it('refuses more breakdown rows than one page holds', async () => {
    const ctx = () => Object.assign(worldCtx({ ...base, breakdown: sizes }), { pageRows: 2 });
    expect((await call(ctx(), { breakdown: ['size'] })).error).toMatchObject({
      code: 'RESULT_TOO_LARGE', details: { rows: 3, limit: 2 }, hint: expect.stringMatching(/rule_ids.*shorter date_range/),
    });
    expect((await call(ctx(), { breakdown: ['size'], breakdown_top_n: 2 })).rows[0].breakdown).toHaveLength(2);
  });

  it('defines no breakdown report when no rule shown delivered', async () => {
    const r = await world({ rules: [prule(5)] }, { breakdown: ['size'] });
    expect(r.rows[0]).toMatchObject({ breakdown: [], breakdown_omitted: 0 });
    expect(r.provenance.inputs).toHaveLength(2);
  });

  it('asks GAM only for the delivering rules it returns', async () => {
    const gam = createFakeGam();
    gam.inject('GET', /pricingRules/, { status: 200, body: { pricingRules: [] } });
    gam.setRows({ byColumn: [0, 7, 5, 6].map((id, i) => ({
      PRICING_RULE_ID: int(id), AD_UNIT_ID: int(1), AD_EXCHANGE_REVENUE: int(9 - i), AD_EXCHANGE_IMPRESSIONS: int(1),
    })) });
    expect(await call(restCtx(gam), { breakdown: ['subrule', 'ad_unit'], top_n: 3 })).not.toHaveProperty('error');
    expect(gam.lastDefinition()).toMatchObject({
      dimensions: ['PRICING_RULE_ID', SIZE, 'AD_UNIT_ID', 'AD_UNIT_NAME'],
      filters: [{ fieldFilter: {
        field: { dimension: 'PRICING_RULE_ID' }, operation: 'IN', values: [{ intValue: '5' }, { intValue: '7' }],
      } }],
    });
    expect(gam.reports.size).toBe(3);
  });

  it('says how to narrow a breakdown that is too large, and passes other errors on', async () => {
    const big = Array.from({ length: 50_001 }, (_, i) => sizeRow(5, `${i}x1`, [1, 1, 1, 1, 1]));
    const r = await world({ ...base, breakdown: big }, { breakdown: ['size'] });
    expect(r.error).toMatchObject({ code: 'RESULT_TOO_LARGE', hint: expect.stringMatching(/rule_ids.*shorter date_range/) });
    expect((await world(base, { breakdown: ['size'] })).error).toMatchObject({ code: 'INTERNAL_ERROR', hint: expect.not.stringMatching(/rule_ids/) });
  });

  it('refuses a repeated breakdown key', () => {
    const parse = (breakdown: string[]) => pricingRulePerformanceTool.input.safeParse({ ...DATES, breakdown }).success;
    expect([parse(['size', 'size']), parse(['size', 'subrule', 'ad_unit']), parse([])]).toEqual([false, true, false]);
  });
});
