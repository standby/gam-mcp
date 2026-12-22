import { describe, it, expect } from 'vitest';
import { pricingRuleOverlapsTool } from '../../src/tools/pricing_rule_overlaps.js';
import type { GAMClient, MockState } from '../../src/gam-client.js';
import { makeCtx } from '../helpers.js';

// Entirely synthetic network, rules, geos and devices.
const NET = 'networks/1234';
const path = (collection: string, id: string | number) => `${NET}/${collection}/${id}`;

// Root 1 > section 10 > 100, 101; root 1 > 20 (inactive).
const unit = (id: number, parents: number[], over = {}) => ({
  name: path('adUnits', id), displayName: `Unit ${id}`, status: 'ACTIVE',
  parentPath: parents.map((p) => ({ parentAdUnit: path('adUnits', p) })), ...over,
});
const AD_UNITS = [
  unit(1, []), unit(10, [1]), unit(100, [1, 10]), unit(101, [1, 10]), unit(20, [1], { status: 'INACTIVE' }),
];

const sub = (type: string, cpm: number | null, candidateSelector?: unknown, currencyCode = 'USD') => ({
  cpmThresholdType: type,
  ...(cpm !== null && {
    cpmThreshold: { currencyCode, units: String(Math.trunc(cpm)), nanos: Math.round((cpm % 1) * 1e9) },
  }),
  ...(candidateSelector !== undefined && { candidateSelector }),
});
const FLOOR = (cpm: number, selector?: unknown) => sub('FLOOR', cpm, selector);
const TARGET = (cpm: number) => sub('TARGET', cpm);
const sizes = (...s: string[]) => ({ sizeSelector: { targeted: true, sizes: s.map((x) => {
  const [width, height] = x.split('x').map(Number);
  return { width, height, sizeType: 'PIXEL' };
}) } });

const inv = (targeted: number[], excluded: number[] = [], includeDescendants = true) => ({ inventoryTargeting: {
  targetedAdUnits: targeted.map((id) => ({ adUnit: path('adUnits', id), includeDescendants })),
  ...(excluded.length && { excludedAdUnits: excluded.map((id) => ({ adUnit: path('adUnits', id), includeDescendants })) }),
} });
const ROOT = inv([1]);
const geo = (targeted: number[], excluded: number[] = []) => ({ geoTargeting: {
  targetedGeos: targeted.map((i) => path('geoTargets', i)), excludedGeos: excluded.map((i) => path('geoTargets', i)),
} });
const device = (...ids: number[]) => ({ deviceCategoryTargeting: { targetedCategories: ids.map((i) => path('deviceCategories', i)) } });
const browser = (kind: 'targeted' | 'excluded', ...ids: number[]) =>
  ({ browserTargeting: { [`${kind}Browsers`]: ids.map((i) => path('browsers', i)) } });
const tech = (...parts: object[]) => ({ technologyTargeting: Object.assign({}, ...parts) });
const kv = (value: string) => ({ customTargeting: { customTargetingClauses: [{ customTargetingLiterals: [{
  customTargetingKey: path('customTargetingKeys', 1), customTargetingValues: [path('customTargetingValues', value)],
}] }] } });

const rule = (id: number, targeting: object, ...pricingSubrules: object[]) =>
  ({ name: path('pricingRules', id), displayName: `Rule ${id}`, status: 'ACTIVE', targeting, pricingSubrules });

// Country 1 > region 2 > city 3; country 4; two places named alike.
const GEOS = [
  { name: path('geoTargets', 1), displayName: 'Country One', type: 'Country', regionCode: 'AA' },
  { name: path('geoTargets', 2), displayName: 'Region Two', type: 'Region', regionCode: 'AA', parentNames: [path('geoTargets', 1)] },
  { name: path('geoTargets', 3), displayName: 'City Three', type: 'City', regionCode: 'AA', parentNames: [path('geoTargets', 2), path('geoTargets', 1)] },
  { name: path('geoTargets', 4), displayName: 'Country Four', type: 'Country', regionCode: 'CC' },
  { name: path('geoTargets', 5), displayName: 'Twin', type: 'City', regionCode: 'AA' },
  { name: path('geoTargets', 6), displayName: 'Twin', type: 'City', regionCode: 'BB' },
  // Beside each other under country 1: neither contains the other, but they may share ground.
  { name: path('geoTargets', 8), displayName: 'Metro Eight', type: 'Metro', regionCode: 'AA', parentNames: [path('geoTargets', 1)] },
  { name: path('geoTargets', 9), displayName: 'County Nine', type: 'County', regionCode: 'AA', parentNames: [path('geoTargets', 1)] },
];
const DEVICES = [1, 2, 3].map((i) => ({ name: path('deviceCategories', i), displayName: `Device ${i}` }));

async function run(
  pricingRules: object[],
  args: Record<string, unknown> = {},
  { adUnits = AD_UNITS as object[], resources = {} as MockState['resources'], wrap = (c: GAMClient) => c } = {},
) {
  const ctx = makeCtx({
    collections: { pricingRules, adUnits, geoTargets: GEOS, deviceCategories: DEVICES } as MockState['collections'],
    resources: {
      ...Object.fromEntries([...GEOS, ...DEVICES].map((r) => [r.name, r])),
      [path('browsers', 7)]: { displayName: 'Browser Seven' },
      ...resources,
    },
  });
  ctx.client = wrap(ctx.client);
  return pricingRuleOverlapsTool.handler(pricingRuleOverlapsTool.input.parse(args), ctx) as Promise<any>;
}
// { rule id: flags } and { 'a,b': pair }.
const flagsOf = (r: any) => Object.fromEntries(r.rules.map((x: any) => [x.rule_id, x.flags]));
const pairOf = (r: any, a: number, b: number) =>
  r.overlaps.find((o: any) => o.rules.map((x: any) => x.rule_id).sort().join() === [a, b].map(String).sort().join());

describe('pricing_rule_overlaps: acceptance cases', () => {
  it('two higher rules split by browser shadow a later rule together', async () => {
    const r = await run([
      rule(1, { ...inv([100]), ...tech(device(1, 2), browser('targeted', 7)) }, TARGET(90)),
      rule(2, { ...inv([100]), ...tech(device(1, 2), browser('excluded', 7)) }, TARGET(90)),
      rule(3, { ...inv([100]), ...tech(device(1)) }, TARGET(60)),
    ]);
    expect(r.rules).toEqual([{
      rule_id: '3', name: 'Rule 3', flags: ['shadowed'], shadowed_by: ['1', '2'], shadowed_by_count: 2,
      active_ad_units: 1, shadowed_ad_units: 1,
    }]);
    // The two halves never meet, so only their overlaps with rule 3 are listed.
    expect(r.overlap_count).toBe(2);
    expect(pairOf(r, 1, 3)).toEqual({
      rules: [
        { rule_id: '1', name: 'Rule 1', types: ['TARGET'], lowest_cpm: 90, highest_cpm: 90, currency_code: 'USD' },
        { rule_id: '3', name: 'Rule 3', types: ['TARGET'], lowest_cpm: 60, highest_cpm: 60, currency_code: 'USD' },
      ],
      shared: {
        ad_unit_count: 1,
        ad_unit_sample: [{ id: '100', name: 'Unit 100' }],
        criteria: {
          device_category: { include: { count: 1, sample: ['Device 1'] } },
          browser: { include: { count: 1, sample: ['Browser Seven'] } },
        },
      },
      effective: { rule_id: '1', reason: expect.stringMatching(/GAM adjusts target/), confidence: 'low' },
      flags: ['shadowed'],
    });
    expect(r.warnings).toBeUndefined();
  });

  it('one half of the split, a gap between the halves, or a cheaper half does not shadow', async () => {
    const half = (id: number, kind: 'targeted' | 'excluded', b: number, cpm = 90, dev = [1, 2]) =>
      rule(id, { ...inv([100]), ...tech(device(...dev), browser(kind, b)) }, TARGET(cpm));
    const os = { operatingSystemTargeting: { excludedOperatingSystems: [path('operatingSystems', 1)] } };
    const later = rule(3, { ...inv([100]), ...tech(device(1)) }, TARGET(60));
    for (const others of [
      [half(1, 'targeted', 7)],
      [half(1, 'targeted', 7), half(2, 'excluded', 8)],
      [half(1, 'targeted', 7), half(2, 'excluded', 7, 50)],
      // The second half also fails on another criterion.
      [half(1, 'targeted', 7), rule(2, { ...inv([100]), ...tech(browser('excluded', 7), os) }, TARGET(90))],
    ]) expect(flagsOf(await run([...others, later]))).toMatchObject({ 3: ['partially_shadowed'] });
  });

  it('the split shadows only the ad units both halves reach', async () => {
    const half = (id: number, kind: 'targeted' | 'excluded', units: number[]) =>
      rule(id, { ...inv(units), ...tech(browser(kind, 7)) }, TARGET(90));
    for (const [a, b] of [[[100], [100, 101]], [[100, 101], [100]]]) {
      const r = await run([half(1, 'targeted', a), half(2, 'excluded', b), rule(3, inv([100, 101]), TARGET(60))]);
      expect(r.rules).toMatchObject([{ rule_id: '3', flags: ['partially_shadowed'], shadowed_ad_units: 1 }]);
    }
  });

  it('the split also shadows a rule for another browser, which either half may match', async () => {
    const r = await run([
      rule(1, { ...ROOT, ...tech(browser('targeted', 7)) }, TARGET(90)),
      rule(2, { ...ROOT, ...tech(browser('excluded', 7)) }, TARGET(90)),
      rule(3, { ...ROOT, ...tech(browser('targeted', 8)) }, TARGET(60)),
    ]);
    expect(r.rules).toMatchObject([{ rule_id: '3', flags: ['shadowed'], shadowed_by: ['1', '2'] }]);
  });

  it('a rule whose ACTIVE units all sit in a higher rule is shadowed, whatever its inactive ones do', async () => {
    const higher = rule(1, inv([100, 101]), FLOOR(5));
    const r = await run([higher, rule(2, inv([100, 101, 20]), FLOOR(4))]);
    expect(r.rules).toMatchObject([
      { rule_id: '2', flags: ['shadowed'], shadowed_by: ['1'], active_ad_units: 2, shadowed_ad_units: 2 },
    ]);
    const missesOne = await run([higher, rule(2, inv([100, 10], [], false), FLOOR(4))]);
    expect(missesOne.rules).toMatchObject([
      { rule_id: '2', flags: ['partially_shadowed'], shadowed_by: ['1'], active_ad_units: 2, shadowed_ad_units: 1 },
    ]);
  });

  it('an all-platform root floor shadows lower floors per platform, with high confidence', async () => {
    const r = await run([
      rule(1, ROOT, FLOOR(2.4)),
      rule(2, { ...ROOT, ...tech(device(1)) }, FLOOR(1.6)),
      rule(3, { ...ROOT, ...tech(device(2)) }, FLOOR(1.6)),
    ]);
    expect(flagsOf(r)).toEqual({ 2: ['shadowed'], 3: ['shadowed'] });
    expect(r.overlap_count).toBe(2);
    expect(pairOf(r, 1, 2)).toMatchObject({
      shared: { ad_unit_count: 5 }, effective: { rule_id: '1', confidence: 'high' }, flags: ['shadowed'],
    });
  });

  it('the same units with two target CPMs', async () => {
    const r = await run([rule(1, inv([100]), TARGET(20)), rule(2, inv([100]), TARGET(12))]);
    expect(flagsOf(r)).toEqual({ 2: ['shadowed'] });
    expect(pairOf(r, 1, 2).effective).toMatchObject({ rule_id: '1', confidence: 'low' });
  });
});

describe('pricing_rule_overlaps: scope', () => {
  it('an excluded geo makes two rules disjoint', async () => {
    const r = await run([rule(1, { ...ROOT, ...geo([], [2]) }, FLOOR(5)), rule(2, { ...ROOT, ...geo([3]) }, FLOOR(1))]);
    expect(r).toMatchObject({ rules: [], overlap_count: 0, overlaps: [], truncated: false });
  });

  it('a city inside a country is covered by it, and not the reverse', async () => {
    const country = (cpm: number) => rule(1, { ...ROOT, ...geo([1]) }, FLOOR(cpm));
    const city = rule(2, { ...ROOT, ...geo([3]) }, FLOOR(3));
    const r = await run([country(5), city]);
    expect(flagsOf(r)).toEqual({ 2: ['shadowed'] });
    expect(r.overlaps[0].shared.criteria).toEqual({ geo: { include: { count: 1, sample: ['City Three'] } } });
    const reversed = await run([country(1), city]);
    expect(flagsOf(reversed)).toEqual({ 1: ['partially_shadowed'] });
    expect(reversed.overlaps[0].effective).toMatchObject({ rule_id: '2', confidence: 'high' });
  });

  it('an excluded geo that may share ground with the rule stops shadowed', async () => {
    const rules = (excluded: number) =>
      [rule(1, { ...ROOT, ...geo([], [excluded]) }, FLOOR(5)), rule(2, { ...ROOT, ...geo([9]) }, FLOOR(1))];
    expect(flagsOf(await run(rules(8)))).toEqual({ 2: ['partially_shadowed'] });
    expect(flagsOf(await run(rules(4)))).toEqual({ 2: ['shadowed'] });
  });

  it('an excluded browser that may take in the rule browser stops shadowed', async () => {
    const r = await run([
      rule(1, { ...ROOT, ...tech(browser('excluded', 7)) }, FLOOR(5)),
      rule(2, { ...ROOT, ...tech(browser('targeted', 8)) }, FLOOR(1)),
    ]);
    expect(flagsOf(r)).toEqual({ 2: ['partially_shadowed'] });
  });

  it.each(['OperatingSystems', 'OperatingSystemVersions'])(
    'an excluded entry of %s that may take in the rule entry stops shadowed; a split on it still shadows', async (list) => {
      const os = (kind: 'targeted' | 'excluded', id: number) =>
        tech({ operatingSystemTargeting: { [`${kind}${list}`]: [path('operatingSystemVersions', id)] } });
      const low = rule(3, { ...ROOT, ...os('targeted', 8) }, FLOOR(1));
      const alone = await run([rule(1, { ...ROOT, ...os('excluded', 7) }, FLOOR(5)), low]);
      expect(flagsOf(alone)).toEqual({ 3: ['partially_shadowed'] });
      const split = await run([
        rule(1, { ...ROOT, ...os('targeted', 7) }, FLOOR(5)), rule(2, { ...ROOT, ...os('excluded', 7) }, FLOOR(5)), low,
      ]);
      expect(split.rules).toMatchObject([{ rule_id: '3', flags: ['shadowed'], shadowed_by: ['1', '2'] }]);
    });

  it('an excluded child ad unit is outside the rule', async () => {
    const r = await run([rule(1, inv([10], [101]), FLOOR(5)), rule(2, inv([10]), FLOOR(1))]);
    expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['partially_shadowed'], active_ad_units: 3, shadowed_ad_units: 2 }]);
  });

  it('different rules can cover different units', async () => {
    const r = await run([rule(1, inv([100]), FLOOR(5)), rule(2, inv([101]), FLOOR(6)), rule(3, inv([100, 101]), FLOOR(1))]);
    expect(r.rules).toMatchObject([{ rule_id: '3', flags: ['shadowed'], shadowed_by: ['1', '2'] }]);
  });

  it('shadowed_by lists the rule sharing most units first', async () => {
    const r = await run([rule(1, inv([100]), FLOOR(5)), rule(2, inv([10]), FLOOR(6)), rule(3, inv([10]), FLOOR(1))]);
    expect(r.rules.find((x: any) => x.rule_id === '3').shadowed_by).toEqual(['2', '1']);
  });

  it('a pair is flagged shadowed only when its higher rule does the shadowing', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5)), rule(2, ROOT, FLOOR(1)), rule(3, { ...ROOT, ...kv('1') }, FLOOR(9))]);
    expect(r.rules.find((x: any) => x.rule_id === '2')).toMatchObject({ flags: ['shadowed'], shadowed_by: ['1'] });
    expect(pairOf(r, 1, 2).flags).toEqual(['shadowed']);
    expect(pairOf(r, 2, 3).flags).toEqual(['partially_shadowed']);
  });

  it('differing key-values neither cover nor separate; identical ones cover', async () => {
    const pair = (a: string, b: string) => [rule(1, { ...ROOT, ...kv(a) }, FLOOR(5)), rule(2, { ...ROOT, ...kv(b) }, FLOOR(1))];
    const differ = await run(pair('1', '2'));
    expect(flagsOf(differ)).toEqual({ 2: ['partially_shadowed'] });
    expect(differ.overlaps[0]).toMatchObject({
      shared: { criteria: { customTargeting: { compared: false, identical: false } } },
      effective: { rule_id: '1', confidence: 'low' },
    });
    const same = await run(pair('1', '1'));
    expect(flagsOf(same)).toEqual({ 2: ['shadowed'] });
    expect(same.overlaps[0].effective.confidence).toBe('high');
  });

  it('nothing is called outpriced on an ad unit that must be targeted explicitly', async () => {
    const adUnits = [unit(1, []), unit(10, [1], { explicitlyTargeted: true })];
    const r = await run([rule(1, ROOT, FLOOR(5)), rule(2, inv([10]), FLOOR(1))], {}, { adUnits });
    expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['partially_shadowed'], shadowed_ad_units: 0 }]);
    expect(r.warnings.join(' ')).toMatch(/explicitly/);
    // The same goes for a unit below one, and there is no warning when it changes nothing.
    const below = [unit(1, []), unit(10, [1], { explicitlyTargeted: true }), unit(100, [1, 10]), unit(30, [1])];
    const child = await run([rule(1, ROOT, FLOOR(5)), rule(2, inv([100]), FLOOR(1))], {}, { adUnits: below });
    expect(child.rules).toMatchObject([{ rule_id: '2', flags: ['partially_shadowed'], shadowed_ad_units: 0 }]);
    const beside = await run([rule(1, inv([30]), FLOOR(5)), rule(2, inv([30, 100]), FLOOR(1))], {}, { adUnits: below });
    expect(beside.rules).toMatchObject([{ flags: ['partially_shadowed'] }]);
    expect(beside.warnings).toBeUndefined();
  });

  it('a rule with no active units, or no subrules, is not shadowed', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5)), rule(2, inv([20]), FLOOR(1)), rule(3, inv([100]))]);
    expect(r.rules).toEqual([]);
    expect(r.overlap_count).toBe(1);
  });
});

describe('pricing_rule_overlaps: thresholds', () => {
  it('equal thresholds tie', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5)), rule(2, inv([100]), FLOOR(5))]);
    expect(r.rules).toEqual([]);
    expect(r.overlaps[0]).toMatchObject({ effective: { rule_id: null, reason: expect.stringMatching(/equal/) }, flags: [] });
  });

  it('a FLOOR is shadowed by a higher FLOOR, never by a TARGET alone', async () => {
    const two = async (high: object, low: object) =>
      flagsOf(await run([rule(1, ROOT, high), rule(2, inv([100]), low)]))[2][0];
    expect(await two(TARGET(5), FLOOR(1))).toBe('partially_shadowed');
    expect(await two(FLOOR(5), TARGET(1))).toBe('shadowed');
    expect(await two(TARGET(5), TARGET(1))).toBe('shadowed');
    const both = await run([rule(1, ROOT, TARGET(5)), rule(2, inv([100]), FLOOR(1)), rule(3, ROOT, FLOOR(4))]);
    expect(both.rules.find((x: any) => x.rule_id === '2')).toMatchObject({ shadowed_by: ['3'] });
    expect(flagsOf(both)[2]).toContain('shadowed');
  });

  it('a split into two TARGET halves does not shadow a FLOOR either', async () => {
    const half = (id: number, kind: 'targeted' | 'excluded') => rule(id, { ...ROOT, ...tech(browser(kind, 7)) }, TARGET(90));
    const r = await run([half(1, 'targeted'), half(2, 'excluded'), rule(3, ROOT, FLOOR(60))]);
    expect(flagsOf(r)[3]).toContain('partially_shadowed');
  });

  it('OPTIMIZED is never compared, and conflicts with other types', async () => {
    const r = await run([rule(1, ROOT, sub('OPTIMIZED', 50)), rule(2, inv([100]), FLOOR(1))]);
    expect(flagsOf(r)).toEqual({ 1: ['conflicting_types'], 2: ['conflicting_types'] });
    expect(r.overlaps[0]).toMatchObject({
      rules: [{ types: ['OPTIMIZED'], lowest_cpm: null, highest_cpm: null, currency_code: null }, { lowest_cpm: 1 }],
      effective: { rule_id: null, reason: expect.stringMatching(/OPTIMIZED/), confidence: 'low' },
      flags: ['conflicting_types'],
    });
  });

  it.each([
    ['another currency', sub('FLOOR', 50, undefined, 'EUR'), /currencies/],
    ['no threshold', sub('FLOOR', null), /no threshold/],
  ])('never compares %s', async (_, other, reason) => {
    const r = await run([rule(1, ROOT, other), rule(2, inv([100]), FLOOR(1))]);
    expect(r.rules).toEqual([]);
    expect(r.overlaps[0].effective).toMatchObject({ rule_id: null, reason: expect.stringMatching(reason) });
  });

  it('gives no lowest or highest cpm for a rule in two currencies', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5), sub('FLOOR', 9, undefined, 'EUR')), rule(2, ROOT, FLOOR(1))]);
    expect(pairOf(r, 1, 2).rules[0]).toMatchObject({ lowest_cpm: null, highest_cpm: null, currency_code: null });
  });

  it('a size subrule that is not outpriced stops shadowed', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5)), rule(2, inv([100]), FLOOR(1), FLOOR(30, sizes('300x600')))]);
    expect(flagsOf(r)).toMatchObject({ 2: ['partially_shadowed'] });
    expect(r.overlaps[0].effective).toMatchObject({ rule_id: null, reason: expect.stringMatching(/depends on the subrule/) });
  });

  it('a higher subrule for one size outprices only that size', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5, sizes('300x600'))), rule(2, inv([100]), FLOOR(1))]);
    expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['partially_shadowed'], shadowed_ad_units: 0 }]);
  });

  it('subrules that never pick the same candidate do not overlap', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5, sizes('300x600'))), rule(2, ROOT, FLOOR(1, sizes('300x250')))]);
    expect(r.overlap_count).toBe(0);
  });
});

describe('pricing_rule_overlaps: filters', () => {
  it('ad_unit_ids judges only those units, says so, and names unknown ids', async () => {
    const rules = [rule(1, inv([100]), FLOOR(5)), rule(2, inv([10]), FLOOR(1)), rule(3, inv([101]), FLOOR(9))];
    const r = await run(rules, { ad_unit_ids: [100, 555] });
    expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['shadowed'], shadowed_by: ['1'], active_ad_units: 1 }]);
    expect(r.warnings.join(' ')).toMatch(/555/);
    expect(r.warnings.join(' ')).toMatch(/only inside the requested filters/);
  });

  it('device_category keeps rules that can apply, by id or name, and drops the criterion', async () => {
    const rules = [
      rule(1, { ...ROOT, ...tech(device(1)) }, FLOOR(5)),
      rule(2, ROOT, FLOOR(1)),
      rule(3, { ...ROOT, ...tech(device(2)) }, FLOOR(9)),
      rule(4, { ...ROOT, ...tech({ deviceCategoryTargeting: { excludedCategories: [path('deviceCategories', 1)] } }) }, FLOOR(9)),
    ];
    for (const device_category of ['1', 'dEVICE 1']) {
      const r = await run(rules, { device_category });
      expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['shadowed'], shadowed_by: ['1'] }]);
      expect(r.overlaps[0].shared.criteria).toEqual({});
    }
    // A request has one device, so another excluded device stops mattering.
    const other = tech({ deviceCategoryTargeting: { excludedCategories: [path('deviceCategories', 2)] } });
    expect(flagsOf(await run([rule(1, { ...ROOT, ...other }, FLOOR(5)), rule(2, ROOT, FLOOR(1))], { device_category: '1' })))
      .toEqual({ 2: ['shadowed'] });
    expect((await run(rules, { device_category: 'nope' })).error)
      .toMatchObject({ code: 'ENTITY_NOT_FOUND', hint: expect.stringMatching(/Device 1 \(1\)/) });
  });

  it('geo keeps rules that can apply, and drops the criterion only when it holds for all of the request', async () => {
    const rules = [
      rule(1, { ...ROOT, ...geo([1]) }, FLOOR(5)),
      rule(2, ROOT, FLOOR(1)),
      rule(3, { ...ROOT, ...geo([4]) }, FLOOR(9)),
      rule(4, { ...ROOT, ...geo([], [1]) }, FLOOR(9)),
    ];
    for (const g of ['2', 'Region Two']) {
      expect((await run(rules, { geo: g })).rules).toMatchObject([{ rule_id: '2', flags: ['shadowed'], shadowed_by: ['1'] }]);
    }
    // Rules limited to, or leaving out, a part of the requested region.
    for (const part of [geo([3]), geo([1], [3])]) {
      const r = await run([rule(5, { ...ROOT, ...part }, FLOOR(5)), rule(2, ROOT, FLOOR(1))], { geo: '2' });
      expect(flagsOf(r)).toEqual({ 2: ['partially_shadowed'] });
      expect(r.overlaps[0].shared.criteria).toHaveProperty('geo');
    }
  });

  it('an unknown geo is not found, and a shared name returns the candidates', async () => {
    for (const g of ['99', 'Nowhere']) expect((await run([], { geo: g })).error.code).toBe('ENTITY_NOT_FOUND');
    const r = await run([], { geo: 'Twin' });
    expect(r.error.code).toBe('AMBIGUOUS_NAME');
    expect(r.error.details.candidates).toEqual([
      { id: '5', name: 'Twin', type: 'City', region_code: 'AA' }, { id: '6', name: 'Twin', type: 'City', region_code: 'BB' },
    ]);
  });

  it('does not accept a wildcard match on a geo name', async () => {
    const wrap = (c: GAMClient): GAMClient => ({
      ...c,
      listResources: async (col, q) => (col === 'geoTargets' ? { items: [GEOS[0]] } : c.listResources(col, q)),
    });
    expect((await run([], { geo: 'Country*' }, { wrap })).error.code).toBe('ENTITY_NOT_FOUND');
  });

  it('asks for the geo ID when GAM has more matches than were read', async () => {
    for (const items of [[GEOS[0]], []]) {
      const wrap = (c: GAMClient): GAMClient => ({
        ...c,
        listResources: async (col, q) => (col === 'geoTargets' ? { items, nextPageToken: 'more' } : c.listResources(col, q)),
      });
      const { error } = await run([], { geo: 'Country One' }, { wrap });
      expect(error.code).toBe('AMBIGUOUS_NAME');
      expect(error.hint).toMatch(/numeric geo target ID/);
    }
  });

  it('size drops rules and subrules that cannot match it', async () => {
    const inventorySize = (...s: string[]) => ({ inventorySizeTargeting: { targetedInventorySizes: sizes(...s).sizeSelector.sizes } });
    const r = await run([
      rule(1, ROOT, FLOOR(5, sizes('300x250', '1x2'))),
      rule(2, ROOT, FLOOR(1), FLOOR(30, sizes('300x600'))),
      rule(3, ROOT, FLOOR(99, sizes('300x600'))),
      rule(4, { ...ROOT, ...inventorySize('300x600') }, FLOOR(99)),
      rule(5, { ...ROOT, ...inventorySize('300x250') }, FLOOR(2)),
    ], { size: '300x250' });
    expect(flagsOf(r)).toEqual({ 2: ['shadowed'], 5: ['shadowed'] });
    expect(pairOf(r, 1, 2).rules[1]).toMatchObject({ rule_id: '2', highest_cpm: 1 });
    expect(r.summary).toMatch(/^3 of 5 /);
  });

  it('size keeps an inventory size exclusion, which can still remove a request', async () => {
    const excludes = (...s: string[]) => ({ inventorySizeTargeting: { excludedInventorySizes: sizes(...s).sizeSelector.sizes } });
    const at = async (s: object) =>
      flagsOf(await run([rule(1, { ...ROOT, ...s }, FLOOR(5)), rule(2, ROOT, FLOOR(1))], { size: '300x250' }));
    expect(await at(excludes('728x90'))).toEqual({ 2: ['partially_shadowed'] });
    expect(await at(excludes('300x250'))).toEqual({});
    const mixed = { inventorySizeTargeting: {
      targetedInventorySizes: sizes('300x250').sizeSelector.sizes, ...excludes('728x90').inventorySizeTargeting,
    } };
    const r = await run([rule(1, { ...ROOT, ...mixed }, FLOOR(5)), rule(2, ROOT, FLOOR(1))], { size: '300x250' });
    expect(r.overlaps[0].shared.criteria).toEqual({ inventory_size: { exclude: { count: 1, sample: ['728x90'] } } });
  });

  it('size keeps a subrule on a size type it cannot rule out', async () => {
    const ratio = (targeted: boolean) =>
      ({ sizeSelector: { targeted, sizes: [{ width: 6, height: 5, sizeType: 'ASPECT_RATIO' }] } });
    const onRatio = await run(
      [rule(1, ROOT, FLOOR(5)), rule(2, ROOT, FLOOR(1), FLOOR(30, ratio(true)))], { size: '300x250' });
    expect(flagsOf(onRatio)[2]).toEqual(['partially_shadowed']);
    const offRatio = await run([rule(1, ROOT, FLOOR(5, ratio(false))), rule(2, ROOT, FLOOR(1))], { size: '300x250' });
    expect(flagsOf(offRatio)).toEqual({ 2: ['partially_shadowed'] });
    // Without the filter the two size types still count as able to meet.
    const meet = await run([rule(1, ROOT, FLOOR(5, ratio(true))), rule(2, ROOT, FLOOR(1, sizes('300x250')))]);
    expect(meet.overlap_count).toBe(1);
  });

  it('geo keeps a rule whose exclusion may share ground with the request', async () => {
    const r = await run([rule(1, { ...ROOT, ...geo([], [8]) }, FLOOR(5)), rule(2, ROOT, FLOOR(1))], { geo: 'County Nine' });
    expect(flagsOf(r)).toEqual({ 2: ['partially_shadowed'] });
  });

  it('status selects the rules, ACTIVE by default', async () => {
    const off = [rule(1, ROOT, FLOOR(5)), rule(2, ROOT, FLOOR(1))].map((r) => ({ ...r, status: 'INACTIVE' }));
    expect(await run(off)).toMatchObject({ overlap_count: 0 });
    const r = await run(off, { status: 'INACTIVE' });
    expect(flagsOf(r)).toEqual({ 2: ['shadowed'] });
    expect(r.warnings.join(' ')).toMatch(/price no requests/);
  });

  it('top_n caps pairs and flagged rules, shadowed first, and says so', async () => {
    const rules = [rule(1, inv([100]), FLOOR(5)), rule(2, inv([100]), FLOOR(1)), rule(3, ROOT, sub('OPTIMIZED', null)),
      rule(4, ROOT, TARGET(1))];
    const r = await run(rules, { top_n: 1 });
    expect(r).toMatchObject({ truncated: true, rules: [{ rule_id: '2' }], overlaps: [{ flags: ['shadowed'] }] });
    expect(r.overlap_count).toBe(6);
    expect(r.flagged_rule_count).toBe(4);
    expect(r.warnings.join(' ')).toMatch(/4 rules are flagged/);
    const all = await run(rules);
    expect(all.truncated).toBe(false);
    // Within one severity, more shared units first.
    const conflicts = all.overlaps.filter((o: any) => o.flags[0] === 'conflicting_types').map((o: any) => o.shared.ad_unit_count);
    expect(conflicts).toEqual([...conflicts].sort((x: number, y: number) => y - x));
    expect(conflicts[0]).toBe(5);
  });

  it('is truncated when either list is cut', async () => {
    const morePairs = await run([rule(1, ROOT, FLOOR(5)), rule(2, ROOT, FLOOR(5)), rule(3, ROOT, FLOOR(1))], { top_n: 1 });
    expect(morePairs).toMatchObject({ overlap_count: 3, flagged_rule_count: 1, truncated: true });
    const moreRules = await run([rule(1, ROOT, FLOOR(5)), rule(2, ROOT, TARGET(5))], { top_n: 1 });
    expect(moreRules).toMatchObject({ overlap_count: 1, flagged_rule_count: 2, truncated: true });
  });

  it('caps shadowed_by and says so', async () => {
    const r = await run([...Array.from({ length: 21 }, (_, i) => rule(i + 10, ROOT, FLOOR(5))), rule(1, ROOT, FLOOR(1))]);
    expect(r.rules[0]).toMatchObject({ rule_id: '1', shadowed_by_count: 21 });
    expect(r.rules[0].shadowed_by).toHaveLength(20);
    expect(r.warnings.join(' ')).toMatch(/at most 20/);
  });
});

describe('pricing_rule_overlaps: what could not be read', () => {
  const rules = [rule(1, ROOT, FLOOR(5)), rule(2, inv([100]), FLOOR(1))];
  const more = (collection: string) => (c: GAMClient): GAMClient => ({
    ...c,
    listResources: async (col, q) => ({ ...await c.listResources(col, q), ...(col === collection && { nextPageToken: 'x' }) }),
  });

  it.each([['adUnits', /ad units were read/], ['pricingRules', /pricing rules were read/]])(
    'an incomplete %s list never gives shadowed', async (collection, warning) => {
      const r = await run(rules, {}, { wrap: more(collection) });
      expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['partially_shadowed'], shadowed_by: ['1'] }]);
      expect(r.overlaps[0].flags).toEqual(['partially_shadowed']);
      expect(r.warnings.join(' ')).toMatch(warning);
    });

  it('a placement that cannot be read leaves its rule at most partially shadowed', async () => {
    const placed = { inventoryTargeting: { ...inv([100]).inventoryTargeting, targetedPlacements: [path('placements', 3)] } };
    const both = [rule(1, inv([10]), FLOOR(5)), rule(2, placed, FLOOR(1))];
    const gone = await run(both);
    expect(flagsOf(gone)).toEqual({ 2: ['partially_shadowed'] });
    expect(gone.warnings.join(' ')).toMatch(/1 targeted placement/);
    const read = await run(both, {}, { resources: { [path('placements', 3)]: { status: 'ACTIVE', targetedAdUnits: [path('adUnits', 101)] } } });
    expect(read.rules).toMatchObject([{ rule_id: '2', flags: ['shadowed'], active_ad_units: 2 }]);
  });

  it('a rule targeting only a placement that is unread or not active is reported, not dropped in silence', async () => {
    const placed = { inventoryTargeting: { targetedPlacements: [path('placements', 3)] } };
    const both = [rule(1, ROOT, FLOOR(5)), rule(2, placed, FLOOR(1))];
    expect((await run(both)).warnings.join(' ')).toMatch(/1 targeted placement/);
    const archived = { [path('placements', 3)]: { status: 'ARCHIVED', targetedAdUnits: [path('adUnits', 100)] } };
    const r = await run(both, {}, { resources: archived });
    expect(r.rules).toEqual([]);
    expect(r.warnings.join(' ')).toMatch(/1 targeted placement.*not active/);
  });

  it('a placement whose reach is unclear leaves its rule at most partially shadowed', async () => {
    const place = (unitId: number, excluded: object[] = [], targeted: number[] = [101]) => [
      rule(1, ROOT, FLOOR(5)),
      rule(2, { inventoryTargeting: {
        ...inv(targeted).inventoryTargeting, targetedPlacements: [path('placements', 3)], excludedAdUnits: excluded,
      } }, FLOOR(1)),
      { resources: { [path('placements', 3)]: { status: 'ACTIVE', targetedAdUnits: [path('adUnits', unitId)] } } },
    ] as const;
    const flags = async ([a, b, over]: ReturnType<typeof place>) => {
      const r = await run([a, b], {}, over);
      return [r.rules[0].flags[0], /placement/.test((r.warnings ?? []).join(' '))];
    };
    // Unit 10 has a child, 100, the rule does not otherwise reach.
    expect(await flags(place(10))).toEqual(['partially_shadowed', true]);
    expect(await flags(place(10, [], [100, 101]))).toEqual(['shadowed', false]);
    // A child that is not ACTIVE is never judged, so it changes nothing.
    const archived = AD_UNITS.map((u) => (u === AD_UNITS[2] ? { ...u, status: 'ARCHIVED' } : u));
    const [a, b, over] = place(10);
    const r = await run([a, b], {}, { ...over, adUnits: archived });
    expect(r.rules).toMatchObject([{ rule_id: '2', flags: ['shadowed'] }]);
    expect(r.warnings).toBeUndefined();
    // Unit 100 is lost through its excluded parent, or excluded by itself.
    const drop = (id: number, includeDescendants: boolean) => [{ adUnit: path('adUnits', id), includeDescendants }];
    expect(await flags(place(100, drop(10, true), [1]))).toEqual(['partially_shadowed', true]);
    expect(await flags(place(100, drop(100, false)))).toEqual(['shadowed', false]);
  });

  it('a targeted unit missing from the list leaves its rule at most partially shadowed', async () => {
    const r = await run([rule(1, ROOT, FLOOR(5)), rule(2, inv([100, 888]), FLOOR(1))]);
    expect(flagsOf(r)).toEqual({ 2: ['partially_shadowed'] });
    expect(r.warnings.join(' ')).toMatch(/missing from the ad unit list/);
  });

  it('a geo that cannot be read is assumed to overlap, with a warning', async () => {
    const r = await run([rule(1, { ...ROOT, ...geo([98]) }, FLOOR(5)), rule(2, { ...ROOT, ...geo([4]) }, FLOOR(1))]);
    expect(flagsOf(r)).toEqual({ 2: ['partially_shadowed'] });
    expect(r.warnings.join(' ')).toMatch(/1 geo target/);
  });

  it('a failed list is an error', async () => {
    const wrap = (c: GAMClient): GAMClient => ({ ...c, listResources: async () => { throw new Error('down'); } });
    expect((await run(rules, {}, { wrap })).error.code).toBe('INTERNAL_ERROR');
  });
});

it('still gives shadowed at 10,001 ad units, and only above 100,000 is the tree cut', async () => {
  const rules = [rule(1, ROOT, FLOOR(5)), rule(2, inv([100]), FLOOR(1))];
  const network = (n: number) => [...AD_UNITS, ...Array.from({ length: n - AD_UNITS.length }, (_, i) => unit(1000 + i, [1]))];
  for (const n of [10_001, 100_000]) {
    const r = await run(rules, {}, { adUnits: network(n) });
    expect(flagsOf(r)).toEqual({ 2: ['shadowed'] });
    expect(r.warnings).toBeUndefined();
  }
  const over = await run(rules, {}, { adUnits: network(100_001) });
  expect(flagsOf(over)).toEqual({ 2: ['partially_shadowed'] });
  expect(over.warnings.join(' ')).toMatch(/Only the first 100000 ad units were read, so no rule is flagged shadowed/);
}, 30_000);

it('compares 1,000 rules over 10,000 ad units in seconds', async () => {
  const adUnits = [unit(1, []), ...Array.from({ length: 9_999 }, (_, i) => {
    const section = 2 + (i % 100);
    return i < 100 ? unit(i + 2, [1]) : unit(i + 2, [1, section]);
  })];
  // Every rule reaches nearly the whole tree, each leaving out another unit.
  const rules = Array.from({ length: 1_000 }, (_, i) => rule(i + 1, {
    ...inv([1], [200 + i], true),
    ...tech(browser(i % 2 ? 'targeted' : 'excluded', i % 20, (i % 20) + 1), device(1 + (i % 3))),
    ...(i % 5 === 0 && kv(String(i))),
  }, FLOOR(1 + (i % 50)), FLOOR(60, sizes('300x600'))));
  const start = performance.now();
  const r = await run(rules, {}, { adUnits });
  const ms = performance.now() - start;
  expect(r.overlap_count).toBeGreaterThan(50_000);
  // Generous: it guards against per-unit work for every pair, not against a slow machine.
  expect(ms).toBeLessThan(20_000);
}, 30_000);
