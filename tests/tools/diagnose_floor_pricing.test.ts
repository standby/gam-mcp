import { describe, it, expect } from 'vitest';
import { diagnoseFloorPricingTool } from '../../src/tools/diagnose_floor_pricing.js';
import { makeCtx, NETWORK } from '../helpers.js';
import type { GAMClient } from '../../src/gam-client.js';

const QUERY = {
  dimensions: ['AD_UNIT_ID', 'AD_UNIT_NAME'],
  metrics: [
    'AD_EXCHANGE_TOTAL_REQUESTS',
    'AD_EXCHANGE_MATCH_RATE',
    'AD_EXCHANGE_AVERAGE_ECPM',
    'AD_EXCHANGE_IMPRESSIONS',
    'AD_EXCHANGE_REVENUE',
  ],
};

const HEADER = [
  'AD_UNIT_ID',
  'AD_UNIT_NAME',
  'AD_EXCHANGE_TOTAL_REQUESTS',
  'AD_EXCHANGE_MATCH_RATE',
  'AD_EXCHANGE_AVERAGE_ECPM',
  'AD_EXCHANGE_IMPRESSIONS',
  'AD_EXCHANGE_REVENUE',
] as const;

// Zips a HEADER-ordered value tuple into a typed fixture row.
function row(vals: (string | number)[]): Record<string, string | number> {
  return Object.fromEntries(HEADER.map((h, i) => [h, vals[i]]));
}

function run(rows: Record<string, string | number>[], args: Record<string, unknown> = {}) {
  const ctx = makeCtx({ reports: [{ query: QUERY, rows }] }, {
    timezone: 'UTC',
    now: new Date('2026-05-01T12:00:00Z'),
  });
  return diagnoseFloorPricingTool.handler(diagnoseFloorPricingTool.input.parse(args), ctx);
}

describe('diagnose_floor_pricing', () => {
  it('classifies low-match/high-eCPM as floor_likely_high and high-match/low-eCPM as floor_likely_low', async () => {
    // Two units straddle the medians (match median = 0.5, eCPM median = 2.0).
    const rows = [
      row([1, 'HighFloor', 1000000, 0.30, 3.00, 300000, 900]), // low match, high eCPM
      row([2, 'LowFloor', 1000000, 0.80, 1.00, 800000, 800]),  // high match, low eCPM
    ];
    const r = await run(rows);
    if ('error' in r) throw new Error(JSON.stringify(r));
    const byName = Object.fromEntries(r.rows!.map((row) => [row.AD_UNIT_NAME, row.verdict]));
    expect(byName.HighFloor).toBe('floor_likely_high');
    expect(byName.LowFloor).toBe('floor_likely_low');
  });

  it('skips ad units below min_requests', async () => {
    const rows = [
      row([1, 'Busy', 1000000, 0.50, 2.00, 500000, 1000]),
      row([2, 'Thin', 100, 0.10, 5.00, 10, 5]),
    ];
    const r = await run(rows, { min_requests: 1000 });
    if ('error' in r) throw new Error(JSON.stringify(r));
    expect(r.total_row_count).toBe(1);
    expect(r.rows![0].AD_UNIT_NAME).toBe('Busy');
  });

  it('ranks by estimated opportunity (floor_likely_high first)', async () => {
    // medians (3 rows): match=0.50, eCPM=2.00
    const rows = [
      row([1, 'HighFloor', 2000000, 0.20, 5.00, 400000, 2000]),  // low match, high eCPM, big unmatched volume → big opportunity
      row([2, 'Mid', 1000000, 0.50, 2.00, 500000, 1000]),        // at both medians → balanced, opp 0
      row([3, 'LowFloorBig', 1000000, 0.90, 1.00, 900000, 900]), // high match, low eCPM → floor_likely_low, smaller opp
    ];
    const r = await run(rows);
    if ('error' in r) throw new Error(JSON.stringify(r));
    expect(r.rows![0].AD_UNIT_NAME).toBe('HighFloor');
    expect(r.rows![0].verdict).toBe('floor_likely_high');
    const d = r.rows![0].derived as Record<string, any>;
    expect(d.heuristic).toBe(true);
    expect(typeof d.method).toBe('string');
    expect(d.method).toContain('floor_likely_high');
    expect(Number(d.value)).toBeGreaterThan(0);
  });

  it('a missing AD_EXCHANGE_MATCH_RATE gives a null verdict and a null est_opportunity, not a guess', async () => {
    // Real, present values everywhere except AD_EXCHANGE_MATCH_RATE, so a
    // gating bug (treating the missing rate as 0) would be observable as a
    // concrete wrong verdict instead of null.
    const rows = [
      { AD_UNIT_ID: 1, AD_UNIT_NAME: 'Gappy', AD_EXCHANGE_TOTAL_REQUESTS: 1_000_000, AD_EXCHANGE_AVERAGE_ECPM: 3.0, AD_EXCHANGE_IMPRESSIONS: 300_000, AD_EXCHANGE_REVENUE: 900 },
      { AD_UNIT_ID: 2, AD_UNIT_NAME: 'Complete', AD_EXCHANGE_TOTAL_REQUESTS: 1_000_000, AD_EXCHANGE_MATCH_RATE: 0.5, AD_EXCHANGE_AVERAGE_ECPM: 2.0, AD_EXCHANGE_IMPRESSIONS: 500_000, AD_EXCHANGE_REVENUE: 1000 },
    ];
    const r = await run(rows);
    if ('error' in r) throw new Error(JSON.stringify(r));
    const gappy = r.rows!.find((row) => row.AD_UNIT_NAME === 'Gappy')!;
    expect(gappy.verdict).toBeNull();
    const d = gappy.derived as Record<string, any>;
    expect(d.value).toBeNull();
    expect(d.heuristic).toBe(true);
    expect(gappy.adx_match_rate_pct).toBeNull();
    expect((r as { warnings: string[] }).warnings).toContain('1 row(s) had a null input to a computed field; such a row may appear in the results with a null value, or be excluded from the results entirely, depending on the tool.');
  });

  // Fix round 1, Important 1: a row can reach a real (non-null) verdict --
  // floor_likely_low needs only match rate/eCPM to classify -- while its
  // est_opportunity still comes out null because the formula for THAT
  // verdict needs a further input (AD_EXCHANGE_IMPRESSIONS) that wasn't
  // reported. This must still be counted in null_input_rows: the counter
  // reads the outcome (did derived.value come out null?), not a hand-written
  // "which inputs are required for a verdict" list, so it can't miss a case
  // like this one where the missing input only matters to the estimate.
  it('a missing AD_EXCHANGE_IMPRESSIONS on a floor_likely_low row gives a real verdict but a null est_opportunity, counted as a null input', async () => {
    const rows = [
      // matchRate/ecpm present and real; AD_EXCHANGE_IMPRESSIONS omitted.
      { AD_UNIT_ID: 1, AD_UNIT_NAME: 'Gappy', AD_EXCHANGE_TOTAL_REQUESTS: 1_000_000, AD_EXCHANGE_MATCH_RATE: 0.80, AD_EXCHANGE_AVERAGE_ECPM: 1.00, AD_EXCHANGE_REVENUE: 800 },
      // Complete counterpart, sets the medians (match=0.65, eCPM=1.50) and
      // itself lands on floor_likely_high, where impressions isn't needed.
      { AD_UNIT_ID: 2, AD_UNIT_NAME: 'Complete', AD_EXCHANGE_TOTAL_REQUESTS: 1_000_000, AD_EXCHANGE_MATCH_RATE: 0.50, AD_EXCHANGE_AVERAGE_ECPM: 2.00, AD_EXCHANGE_IMPRESSIONS: 500_000, AD_EXCHANGE_REVENUE: 1000 },
    ];
    const r = await run(rows);
    if ('error' in r) throw new Error(JSON.stringify(r));
    const gappy = r.rows!.find((row) => row.AD_UNIT_NAME === 'Gappy')!;
    // Real verdict: match rate/eCPM were both known, so classification ran.
    expect(gappy.verdict).toBe('floor_likely_low');
    expect(gappy.adx_match_rate_pct).not.toBeNull();
    expect(gappy.adx_ecpm).not.toBeNull();
    // But the estimate itself is null -- it needed impressions, which GAM
    // didn't report -- not a guessed or zeroed number.
    const d = gappy.derived as Record<string, any>;
    expect(d.value).toBeNull();
    expect(d.heuristic).toBe(true);
    expect(gappy.adx_impressions).toBeNull();
    expect((r as { warnings: string[] }).warnings).toContain('1 row(s) had a null input to a computed field; such a row may appear in the results with a null value, or be excluded from the results entirely, depending on the tool.');
  });

  it('names the single input report in provenance', async () => {
    const rows = [row([1, 'Busy', 1000000, 0.50, 2.00, 500000, 1000])];
    const r = await run(rows);
    if ('error' in r) throw new Error(JSON.stringify(r));
    const inputs = (r as { provenance: { inputs: unknown[] } }).provenance.inputs;
    expect(inputs).toHaveLength(1);
  });
});

// ---------------------------- configured thresholds --------------------------

// Root 1 > section 10 > leaf 100; root 1 > 20.
const N = `networks/${NETWORK}`;
const unitPath = (id: number) => `${N}/adUnits/${id}`;
const unit = (id: number, parents: number[], over = {}) => ({
  name: unitPath(id), displayName: `Unit ${id}`, status: 'ACTIVE',
  ...(parents.length && {
    parentAdUnit: unitPath(parents.at(-1)!), parentPath: parents.map((p) => ({ parentAdUnit: unitPath(p) })),
  }),
  ...over,
});
const UNITS = [unit(1, []), unit(10, [1]), unit(100, [1, 10]), unit(20, [1])];
const floor = (units: number, over = {}) => ({
  cpmThresholdType: 'FLOOR', cpmThreshold: { currencyCode: 'USD', units: String(Math.trunc(units)), nanos: Math.round((units % 1) * 1e9) }, ...over,
});
const on = (...ids: number[]) => ({ inventoryTargeting: { targetedAdUnits: ids.map((id) => ({ adUnit: unitPath(id), includeDescendants: true })) } });
const prule = (id: number, subrules: unknown[], over = {}) => ({
  name: `${N}/pricingRules/${id}`, displayName: `Rule ${id}`, status: 'ACTIVE', pricingSubrules: subrules, ...over,
});
const placed = (id: number, placement: number, subrules: unknown[] = [floor(1)]) =>
  prule(id, subrules, { targeting: { inventoryTargeting: { targetedPlacements: [`${N}/placements/${placement}`] } } });
const placement = (...ids: number[]) => ({ status: 'ACTIVE', targetedAdUnits: ids.map(unitPath) });

// Medians: match 0.5, eCPM 4.5. Unit 100 is floor_likely_high at eCPM 7,
// unit 20 floor_likely_low.
const PAIR = [
  row([100, 'Leaf', 1_000_000, 0.2, 7.0, 200_000, 1400]),
  row([20, 'Other', 1_000_000, 0.8, 2.0, 800_000, 1600]),
];

type Floors = {
  rules?: Record<string, unknown>[];
  units?: Record<string, unknown>[];
  resources?: Record<string, Record<string, unknown>>;
  rows?: Record<string, string | number>[];
  args?: Record<string, unknown>;
  client?: (inner: GAMClient) => Partial<GAMClient>;
};
async function check({ rules = [], units = UNITS, resources, rows = PAIR, args = {}, client }: Floors = {}) {
  const ctx = makeCtx(
    { reports: [{ query: QUERY, rows }], collections: { pricingRules: rules, adUnits: units }, resources },
    { timezone: 'UTC', now: new Date('2026-05-01T12:00:00Z') },
  );
  if (client) ctx.client = { ...ctx.client, ...client(ctx.client) };
  const r = await diagnoseFloorPricingTool.handler(diagnoseFloorPricingTool.input.parse(args), ctx) as any;
  if ('error' in r) throw new Error(JSON.stringify(r));
  const by = Object.fromEntries(r.rows.map((x: any) => [x.AD_UNIT_ID, x]));
  return { r, leaf: by['100'], other: by['20'], warnings: r.warnings.join(' ') };
}
const UNKNOWN = { threshold_not_binding: null, verdict: 'floor_likely_high' };

describe('diagnose_floor_pricing configured thresholds', () => {
  it('reads a threshold far below eCPM as not binding: weak_demand, no opportunity, ranked accordingly', async () => {
    const { r, leaf, other } = await check({ rules: [prule(1, [floor(2.9)])] });
    expect(leaf).toMatchObject({
      verdict: 'weak_demand',
      pricing_rules: [{ rule_id: '1', name: 'Rule 1', lowest_cpm: 2.9, highest_cpm: 2.9, conditional: false }],
      highest_threshold: 2.9,
      threshold_not_binding: true,
    });
    expect(leaf.derived.value).toBe(0);
    expect(leaf.derived.method).toContain('binding_ratio');
    expect(leaf.derived.inputs).toMatchObject({ highest_threshold: 2.9, binding_ratio: 0.5 });
    // floor_likely_low is left alone even when nothing binds there either.
    expect(other).toMatchObject({ verdict: 'floor_likely_low', threshold_not_binding: false });
    expect(r.rows.map((x: any) => x.AD_UNIT_ID)).toEqual(['20', '100']);
    expect(r.summary).toContain('1 floor_likely_high');
  });

  it('keeps floor_likely_high when the threshold is near eCPM', async () => {
    const { leaf } = await check({ rules: [prule(1, [floor(5)])] });
    expect(leaf).toMatchObject({ verdict: 'floor_likely_high', threshold_not_binding: false, highest_threshold: 5 });
    expect(leaf.derived.value).toBeGreaterThan(0);
    expect(Object.keys(leaf.derived.inputs)).not.toContain('binding_ratio');
  });

  it('honours binding_ratio, and a threshold exactly at the limit binds', async () => {
    const low = await check({ rules: [prule(1, [floor(2.9)])], args: { binding_ratio: 0.4 } });
    expect(low.leaf.threshold_not_binding).toBe(false);
    const at = await check({ rules: [prule(1, [floor(3.5)])] });
    expect(at.leaf.threshold_not_binding).toBe(false);
  });

  it('takes the highest subrule, size subrules included', async () => {
    const sized = floor(20, { candidateSelector: { sizeSelector: { targeted: true, sizes: [{ width: 1, height: 2 }] } } });
    const { leaf } = await check({ rules: [prule(1, [floor(3), sized]), prule(2, [floor(1)])] });
    expect(leaf).toMatchObject({ verdict: 'floor_likely_high', threshold_not_binding: false, highest_threshold: 20 });
    expect(leaf.pricing_rules.map((x: any) => [x.rule_id, x.lowest_cpm, x.highest_cpm])).toEqual([['1', 3, 20], ['2', 1, 1]]);
  });

  it('is unknown when a rule holds a threshold that cannot be compared', async () => {
    const { leaf } = await check({ rules: [prule(1, [floor(3), { cpmThresholdType: 'OPTIMIZED' }])] });
    expect(leaf).toMatchObject(UNKNOWN);
    expect(leaf.highest_threshold).toBe(3);
    expect(leaf.derived.value).toBeGreaterThan(0);
  });

  it('counts only ACTIVE rules that reach the unit, and no rule means nothing binds', async () => {
    const conditional = { ...on(1), geoTargeting: { targetedGeos: [`${N}/geoTargets/1`] } };
    const { leaf, other } = await check({
      rules: [
        prule(1, [floor(50)], { targeting: on(20) }),
        prule(2, [floor(50)], { status: 'INACTIVE' }),
      ],
    });
    expect(leaf).toMatchObject({ verdict: 'weak_demand', pricing_rules: [], highest_threshold: null, threshold_not_binding: true });
    expect(other.pricing_rules).toHaveLength(1);
    const cond = await check({ rules: [prule(1, [floor(5)], { targeting: conditional })] });
    expect(cond.leaf.pricing_rules[0].conditional).toBe(true);
  });

  it('keeps the old verdicts and warns when rules or ad units cannot be read', async () => {
    for (const failing of ['pricingRules', 'adUnits']) {
      const { leaf, other, warnings } = await check({
        client: (inner) => ({
          listResources: async (collection, q) => {
            if (collection === failing) throw new Error('boom');
            return inner.listResources(collection, q);
          },
        }),
      });
      expect(leaf).toMatchObject({ ...UNKNOWN, pricing_rules: null, highest_threshold: null });
      expect(other.verdict).toBe('floor_likely_low');
      expect(warnings).toMatch(/threshold_not_binding is null.*boom/);
    }
  });

  it('is unknown everywhere when the rule list or the ad unit tree was cut short', async () => {
    for (const [cut, said] of [['pricingRules', /pricing rules/], ['adUnits', /ad units/]] as const) {
      const { leaf, warnings } = await check({
        client: (inner) => ({
          listResources: async (collection, q) => ({
            ...await inner.listResources(collection, q), ...(collection === cut && { nextPageToken: 'more' }),
          }),
        }),
      });
      expect(leaf).toMatchObject(UNKNOWN);
      expect(warnings).toMatch(said);
    }
  });

  it('is unknown for an ad unit missing from the tree', async () => {
    // The placement makes the rule's reach depend on a unit's ancestors, unknown here.
    const { leaf, other } = await check({
      units: UNITS.filter((u) => !u.name.endsWith('/100')),
      rules: [placed(1, 7, [floor(3)])], resources: { [`${N}/placements/7`]: placement(20) },
    });
    expect(leaf).toMatchObject({ ...UNKNOWN, pricing_rules: null });
    expect(other.threshold_not_binding).toBe(false);
  });

  it('is unknown without an eCPM', async () => {
    const { leaf } = await check({
      rows: [{ AD_UNIT_ID: 100, AD_UNIT_NAME: 'Leaf', AD_EXCHANGE_TOTAL_REQUESTS: 5000, AD_EXCHANGE_MATCH_RATE: 0.2 }],
    });
    expect(leaf).toMatchObject({ verdict: null, threshold_not_binding: null });
  });

  it('is unknown when a rule targets a placement that could not be read', async () => {
    const { leaf, other, warnings } = await check({ rules: [placed(1, 7)] });
    expect(leaf).toMatchObject(UNKNOWN);
    expect(other.threshold_not_binding).toBeNull();
    expect(warnings).toMatch(/placement/);
    // Another targeted ad unit is reached for certain.
    const both = prule(1, [floor(1)], {
      targeting: { inventoryTargeting: { ...on(100).inventoryTargeting, targetedPlacements: [`${N}/placements/7`] } },
    });
    expect((await check({ rules: [both] })).leaf.threshold_not_binding).toBe(true);
  });

  it('is unknown below a placement unit, and still decided elsewhere', async () => {
    const run = (ids: number[]) => check({ rules: [placed(1, 7, [floor(3)])], resources: { [`${N}/placements/7`]: placement(...ids) } });
    const below = await run([10]);
    expect(below.leaf).toMatchObject({ ...UNKNOWN, pricing_rules: [] });
    expect(below.other).toMatchObject({ threshold_not_binding: true, pricing_rules: [] });
    // Nothing below the listed unit, and 100 is not under it: certain.
    const elsewhere = await run([20]);
    expect(elsewhere.leaf.threshold_not_binding).toBe(true);
    // A listed unit lost to an excluded ancestor may still be reached.
    const excluded = prule(1, [floor(3)], {
      targeting: { inventoryTargeting: {
        excludedAdUnits: [{ adUnit: unitPath(10), includeDescendants: true }], targetedPlacements: [`${N}/placements/7`],
      } },
    });
    const lost = await check({ rules: [excluded], resources: { [`${N}/placements/7`]: placement(100) } });
    expect(lost.leaf).toMatchObject(UNKNOWN);
  });

  it('is unknown when a rule reaches an explicitly targeted unit only through a parent', async () => {
    const units = [unit(1, []), unit(10, [1], { explicitlyTargeted: true }), unit(100, [1, 10]), unit(20, [1])];
    const parent = await check({ units, rules: [prule(1, [floor(3)], { targeting: on(1) })] });
    expect(parent.leaf).toMatchObject(UNKNOWN);
    expect(parent.leaf.pricing_rules).toHaveLength(1);
    const named = await check({ units, rules: [prule(1, [floor(3)], { targeting: on(100) })] });
    expect(named.leaf.threshold_not_binding).toBe(true);
  });

  it('lists at most 20 rules per row, highest first, and says so', async () => {
    const rules = Array.from({ length: 21 }, (_, i) => prule(i + 1, [floor((i + 1) / 100)]));
    const { leaf, warnings } = await check({ rules });
    expect(leaf.pricing_rules).toHaveLength(20);
    expect(leaf.pricing_rules[0].rule_id).toBe('21');
    expect(leaf.highest_threshold).toBe(0.21);
    expect(warnings).toMatch(/more than 20/);
    // A rule that makes the answer unknown is never the one cut.
    const opaque = await check({ rules: [...rules, prule(22, [{ cpmThresholdType: 'OPTIMIZED' }])] });
    expect(opaque.leaf.pricing_rules[0].rule_id).toBe('22');
  });

  it('still counts units below a placement unit that are no longer active', async () => {
    for (const status of ['INACTIVE', 'ARCHIVED']) {
      const units = [unit(1, []), unit(10, [1]), unit(100, [1, 10], { status }), unit(20, [1])];
      const { leaf, warnings } = await check({
        units, rules: [placed(1, 7, [floor(50)])], resources: { [`${N}/placements/7`]: placement(10) },
      });
      expect(leaf).toMatchObject({ ...UNKNOWN, pricing_rules: [] });
      expect(warnings).toMatch(/placement.*\b1\b/);
    }
  });

  it('is unknown where an exclusion conflicts with a targeted unit', async () => {
    const excluded = (ids: number, includeDescendants: boolean) => [{ adUnit: unitPath(ids), includeDescendants }];
    const rule = (inventoryTargeting: object) => prule(1, [floor(50)], { targeting: { inventoryTargeting } });
    for (const includeDescendants of [false, true]) {
      // Unit 100, or 10 with everything below, named under an excluded ancestor.
      for (const id of [100, 10]) {
        const named = await check({ rules: [rule({
          targetedAdUnits: [{ adUnit: unitPath(id), includeDescendants }],
          excludedAdUnits: excluded(id === 100 ? 10 : 1, true),
        })] });
        expect(named.leaf.threshold_not_binding).toBe(id === 10 && !includeDescendants ? true : null);
      }
    }
    const resources = { [`${N}/placements/7`]: placement(10) };
    const listed = rule({ targetedPlacements: [`${N}/placements/7`], excludedAdUnits: excluded(10, false) });
    expect((await check({ rules: [listed], resources })).leaf).toMatchObject(UNKNOWN);
    // Excluding the unit itself is certain, and so is an ordinary exclusion.
    for (const inventory of [
      { targetedPlacements: [`${N}/placements/7`], excludedAdUnits: excluded(100, false) },
      { targetedAdUnits: [{ adUnit: unitPath(100) }], excludedAdUnits: excluded(100, false) },
      { targetedAdUnits: [{ adUnit: unitPath(1), includeDescendants: true }], excludedAdUnits: excluded(10, true) },
      { targetedAdUnits: [{ adUnit: unitPath(10), includeDescendants: true }], excludedAdUnits: excluded(10, true) },
    ]) {
      expect((await check({ rules: [rule(inventory)], resources })).leaf.threshold_not_binding).toBe(true);
    }
  });

  it('names at most 10 of the rules whose reach is uncertain', async () => {
    const { warnings } = await check({ rules: Array.from({ length: 11 }, (_, i) => placed(i + 1, 7)) });
    expect(warnings).toContain('1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 1 more');
    expect(warnings).not.toContain('10, 11');
  });

  it('is unknown when a threshold was updated since the window started', async () => {
    // The window starts 2026-04-24; the report time zone is Asia/Tokyo.
    const run = (updateTime: string) => check({ rules: [prule(1, [floor(1), floor(2, { updateTime })])] });
    expect((await run('2026-04-23T14:59:59Z')).leaf.threshold_not_binding).toBe(true);
    for (const when of ['2026-04-23T15:00:00Z', '2026-04-30T00:00:00Z']) {
      const { leaf, warnings } = await run(when);
      expect(leaf).toMatchObject({ ...UNKNOWN, highest_threshold: 2 });
      expect(warnings).toMatch(/1 pricing rule\(s\).*updated.*2026-04-24.*Rule ids: 1\./);
    }
    expect((await run('not a time')).leaf.threshold_not_binding).toBe(true);
  });

  it('names at most 10 of the rules whose thresholds were updated', async () => {
    const rules = Array.from({ length: 11 }, (_, i) => prule(i + 1, [floor(1, { updateTime: '2026-04-30T00:00:00Z' })]));
    expect((await check({ rules })).warnings).toContain('Rule ids: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 1 more.');
  });

  it('says the thresholds are the ones configured now', async () => {
    const { leaf } = await check({ rules: [prule(1, [floor(1)])] });
    expect(leaf.derived.method).toMatch(/configured now.*during the window/);
    expect(diagnoseFloorPricingTool.description).toMatch(/configured now.*during the window/);
  });

  it('is unknown for a rule with no subrules', async () => {
    const { leaf } = await check({ rules: [prule(1, [])] });
    expect(leaf).toMatchObject({ ...UNKNOWN, highest_threshold: null });
    expect(leaf.pricing_rules).toHaveLength(1);
  });
});
