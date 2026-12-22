import { describe, it, expect } from 'vitest';
import {
  criteriaComparer, loadAdUnitTree, loadGeos, loadPlacementUnits, ruleScope, selectorCovers, selectorOf, selectorsMeet,
  thresholds, type Geo, type RawRule,
} from '../src/pricing-scope.js';
import { subrulesOf } from '../src/tools/describe_pricing_rules.js';
import { makeCtx } from './helpers.js';

// Entirely synthetic network. Root 1 > section 10 > leaves 100, 101; root 1 > 20.
const NET = 'networks/1234';
const path = (collection: string, id: string | number) => `${NET}/${collection}/${id}`;
const unit = (id: number, parents: number[], over = {}) => ({
  name: path('adUnits', id), displayName: `Unit ${id}`, status: 'ACTIVE',
  ...(parents.length && {
    parentAdUnit: path('adUnits', parents.at(-1)!),
    parentPath: parents.map((p) => ({ parentAdUnit: path('adUnits', p) })),
  }),
  ...over,
});
const UNITS = [
  unit(1, []), unit(10, [1]), unit(100, [1, 10]), unit(101, [1, 10], { status: 'INACTIVE' }), unit(20, [1]),
];
const target = (id: number, includeDescendants?: boolean) =>
  ({ adUnit: path('adUnits', id), ...(includeDescendants && { includeDescendants }) });

const treeOf = (adUnits: Record<string, unknown>[]) => loadAdUnitTree(makeCtx({ collections: { adUnits } }));
const ruleWith = (targeting: Record<string, unknown>, id = 5): RawRule => ({ name: path('pricingRules', id), targeting });
async function unitsOf(inventoryTargeting: Record<string, unknown>, placements = new Map<string, string[]>()) {
  const tree = await treeOf(UNITS);
  return [...ruleScope(ruleWith({ inventoryTargeting }), tree, placements).units].sort();
}
async function criteriaOf(targeting: Record<string, unknown>, id?: number) {
  return ruleScope(ruleWith(targeting, id), await treeOf([]), new Map()).criteria;
}

describe('loadAdUnitTree', () => {
  it('reads ancestry from parentPath, or by walking parentAdUnit when it is absent', async () => {
    const walked = UNITS.map(({ parentPath: _, ...u }: any) => u);
    for (const units of [UNITS, walked]) {
      const tree = await treeOf(units);
      expect(tree.units.get('100')).toEqual({ id: '100', name: 'Unit 100', status: 'ACTIVE', ancestors: ['1', '10'] });
      expect(tree.units.get('1')!.ancestors).toEqual([]);
      expect(tree.complete).toBe(true);
    }
  });

  it('ends on a cycle, and keeps the id of a parent that was not read', async () => {
    const tree = await treeOf([
      { name: path('adUnits', 1), parentAdUnit: path('adUnits', 2) },
      { name: path('adUnits', 2), parentAdUnit: path('adUnits', 1) },
      { name: path('adUnits', 3), parentAdUnit: path('adUnits', 99) },
    ]);
    expect(tree.units.get('3')).toEqual({ id: '3', name: '3', status: null, ancestors: ['99'] });
    expect(tree.units.get('1')!.ancestors).toContain('2');
  });

  it('is incomplete when more pages remain or GAM counts more', async () => {
    for (const extra of [{ nextPageToken: 'x' }, { totalSize: 2 }]) {
      const ctx = makeCtx();
      ctx.client = { ...ctx.client, listResources: async () => ({ items: [UNITS[0]], ...extra }) };
      expect((await loadAdUnitTree(ctx)).complete).toBe(false);
    }
  });
});

describe('ruleScope units', () => {
  it('reaches descendants only when asked, and everything from the root', async () => {
    expect(await unitsOf({ targetedAdUnits: [target(10)] })).toEqual(['10']);
    expect(await unitsOf({ targetedAdUnits: [target(10, true)] })).toEqual(['10', '100', '101']);
    expect(await unitsOf({ targetedAdUnits: [target(1, true)] })).toEqual(['1', '10', '100', '101', '20']);
  });

  it('reaches every unit without inventory targeting, or with exclusions alone', async () => {
    expect(await unitsOf({})).toEqual(['1', '10', '100', '101', '20']);
    expect(await unitsOf({ excludedAdUnits: [target(10)] })).toEqual(['1', '100', '101', '20']);
  });

  it('lets an exclusion win, with its own includeDescendants', async () => {
    const all = [target(1, true)];
    expect(await unitsOf({ targetedAdUnits: all, excludedAdUnits: [target(10)] })).toEqual(['1', '100', '101', '20']);
    expect(await unitsOf({ targetedAdUnits: all, excludedAdUnits: [target(10, true)] })).toEqual(['1', '20']);
  });

  it('keeps a targeted unit the tree does not have', async () => {
    expect(await unitsOf({ targetedAdUnits: [target(777, true)] })).toEqual(['777']);
  });

  it('adds placement units as themselves; an unread placement reaches nothing', async () => {
    const targetedPlacements = [path('placements', 3)];
    expect(await unitsOf({ targetedPlacements }, new Map([[targetedPlacements[0], ['10']]]))).toEqual(['10']);
    expect(await unitsOf({ targetedPlacements })).toEqual([]);
  });

  it('loads placement units by path, leaving out one that cannot be read or is not active', async () => {
    const ctx = makeCtx({ resources: { [path('placements', 3)]: { status: 'ACTIVE', targetedAdUnits: [path('adUnits', 10)] },
      [path('placements', 6)]: { status: 'ARCHIVED', targetedAdUnits: [path('adUnits', 10)] },
    } });
    const inner = ctx.client.getResource;
    ctx.client = { ...ctx.client, getResource: async (p) => { if (p.endsWith('/5')) throw new Error('throttled'); return inner(p); } };
    const rule = ruleWith({ inventoryTargeting: { targetedPlacements: [3, 4, 5, 6].map((i) => path('placements', i)) } });
    expect(await loadPlacementUnits(ctx, [rule])).toEqual(new Map([[path('placements', 3), ['10']]]));
  });
});

describe('ruleScope criteria', () => {
  it('splits include/exclude lists by criterion', async () => {
    const criteria = await criteriaOf({
      geoTargeting: { targetedGeos: ['b', 'a'], excludedGeos: ['c'] },
      technologyTargeting: {
        deviceCategoryTargeting: { targetedCategories: ['d'] },
        operatingSystemTargeting: { targetedOperatingSystems: ['o'], excludedOperatingSystemVersions: ['v'] },
        browserTargeting: { excludedBrowsers: ['x'] },
      },
      inventorySizeTargeting: { targetedInventorySizes: [
        { width: 300, height: 250, sizeType: 'PIXEL' }, { width: 1, height: 1, sizeType: 'FLUID' },
      ] },
      requestPlatformTargeting: { requestPlatforms: ['BROWSER'] },
    });
    expect(Object.fromEntries(criteria)).toEqual({
      geo: { include: ['a', 'b'], exclude: ['c'] },
      device_category: { include: ['d'], exclude: [] },
      operating_system: { include: ['o'], exclude: [] },
      operating_system_version: { include: [], exclude: ['v'] },
      browser: { include: [], exclude: ['x'] },
      inventory_size: { include: ['1x1 FLUID', '300x250'], exclude: [] },
      request_platform: { include: ['BROWSER'], exclude: [] },
    });
  });

  it('treats empty families and flags that restrict nothing as absent', async () => {
    const scope = ruleScope(ruleWith({
      geoTargeting: {}, customTargeting: { customTargetingClauses: [] },
      dataSegmentTargeting: { hasDataSegmentTargeting: false },
      dayPartTargeting: { daypartingTimeZone: 'PUBLISHER' },
    }), await treeOf([]), new Map());
    expect(scope.criteria.size).toBe(0);
    expect(scope.restricted).toBe(false);
  });

  it('keeps every other family opaque, with list order ignored and a false format flag kept', async () => {
    const clause = (values: string[]) => ({ customTargeting: { customTargetingClauses: [
      { customTargetingLiterals: [{ customTargetingKey: 'k', customTargetingValues: values }] },
    ] } });
    const a = await criteriaOf(clause(['1', '2']));
    expect(a.get('customTargeting')).toHaveProperty('opaque');
    expect(await criteriaOf(clause(['2', '1']))).toEqual(a);
    expect(await criteriaOf(clause(['3']))).not.toEqual(a);
    expect((await criteriaOf({ requestFormatTargeting: { bannerEnabled: false } })).has('requestFormatTargeting')).toBe(true);
    expect(await criteriaOf({ inventoryTargeting: { laterField: ['x'] } })).toHaveProperty('size', 1);
  });

  it('does not split two include lists of one family, or lists it does not know', async () => {
    const os = { targetedOperatingSystems: ['o'], targetedOperatingSystemVersions: ['v'] };
    expect([...(await criteriaOf({ technologyTargeting: { operatingSystemTargeting: os } })).keys()])
      .toEqual(['operatingSystemTargeting']);
    const maker = { targetedDeviceManufacturers: ['m'], excludedMobileDevices: ['d'] };
    expect([...(await criteriaOf({ technologyTargeting: { deviceManufacturerTargeting: maker } })).keys()])
      .toEqual(['deviceManufacturerTargeting']);
  });

  it('never makes two rules equal on targeting GAM does not spell out', async () => {
    const hidden = { dataSegmentTargeting: { hasDataSegmentTargeting: true } };
    expect(await criteriaOf(hidden, 1)).not.toEqual(await criteriaOf(hidden, 2));
  });
});

describe('criteriaComparer', () => {
  const g = (id: string) => path('geoTargets', id);
  const GEOS = new Map<string, Geo>([
    [g('country'), { name: 'Country', parents: [], regionCode: 'AA', type: 'Country' }],
    [g('region'), { name: 'Region', parents: [g('country')], regionCode: 'AA', type: 'Region' }],
    [g('city'), { name: 'City', parents: [g('region'), g('country')], regionCode: 'AA', type: 'City' }],
    [g('city2'), { name: 'City 2', parents: [g('country')], regionCode: 'AA', type: 'City' }],
    [g('metro'), { name: 'Metro', parents: [g('country')], regionCode: 'AA', type: 'Metro' }],
    [g('far'), { name: 'Far', parents: [], regionCode: 'BB', type: 'Region' }],
    [g('bare'), { name: 'Bare', parents: [] }],
  ]);
  const cmp = criteriaComparer(GEOS);
  const make = (name: string, include: string[], exclude: string[] = []) => cmp.prepare(name, { include, exclude });
  const geo = (include: string[], exclude: string[] = []) => make('geo', include.map(g), exclude.map(g));

  it('covers a geo inside another, not the reverse', () => {
    expect(cmp.covers(geo(['country']), geo(['city']))).toBe(true);
    expect(cmp.covers(geo(['city']), geo(['country']))).toBe(false);
    expect(cmp.covers(geo(['country']), undefined)).toBe(false);
    expect(cmp.covers(geo(['country']), geo([], ['far']))).toBe(false);
  });

  it.each([
    ['related above', ['region'], ['city'], [], false],
    ['related below', ['city'], ['region'], [], false],
    ['in another country', ['far'], ['city'], [], true],
    ['another place of the same type', ['city2'], ['city'], [], true],
    ['of another type in the same country', ['metro'], ['city'], [], false],
    ['harmless to one include only', ['metro'], ['far', 'city'], [], false],
    ['without a type or region code', ['bare'], ['city'], [], false],
    ['also excluded', ['city'], ['country'], ['region'], true],
    ['no includes to compare with', ['far'], [], ['city'], false],
  ])('an exclusion that is %s', (_, sExclude, rInclude, rExclude, covered) => {
    expect(cmp.covers(geo([], sExclude), geo(rInclude, rExclude))).toBe(covered);
  });

  it('claims neither coverage nor separation for a geo it could not read', () => {
    expect(cmp.covers(geo([], ['unread']), geo(['city']))).toBe(false);
    expect(cmp.covers(geo([], ['far']), geo(['unread']))).toBe(false);
    expect(cmp.disjoint(geo(['unread']), geo(['far']))).toBe(false);
    expect(cmp.disjoint(geo(['far']), geo(['unread']))).toBe(false);
  });

  it('finds disjoint includes, and includes shut out by the other exclusions', () => {
    expect(cmp.disjoint(geo(['city']), geo(['far']))).toBe(true);
    expect(cmp.disjoint(geo(['city']), geo(['country']))).toBe(false);
    expect(cmp.disjoint(geo(['city']), geo(['city2']))).toBe(true);
    expect(cmp.disjoint(geo(['city']), geo(['metro']))).toBe(false);
    expect(cmp.disjoint(geo(['bare']), geo(['far']))).toBe(false);
    expect(cmp.disjoint(geo(['city']), geo([], ['region']))).toBe(true);
    expect(cmp.disjoint(geo([], ['region']), geo(['city']))).toBe(true);
    expect(cmp.disjoint(geo(['region']), geo([], ['city']))).toBe(false);
  });

  it('does not count an unrelated exclusion as harmless where two values may both apply', () => {
    expect(cmp.covers(make('device_category', [], ['b2']), make('device_category', ['b1']))).toBe(true);
    expect(cmp.covers(make('browser', [], ['b2']), make('browser', ['b1']))).toBe(false);
    expect(cmp.covers(make('browser', [], ['b2']), make('browser', ['b1'], ['b2']))).toBe(true);
    expect(cmp.covers(make('device_capability', [], ['b2']), make('device_capability', ['b1']))).toBe(false);
  });

  it('compares opaque criteria by identity only', () => {
    const a = cmp.prepare('x', { opaque: '1' });
    const b = cmp.prepare('x', { opaque: '2' });
    expect([cmp.covers(a, cmp.prepare('x', { opaque: '1' })), cmp.covers(a, b), cmp.disjoint(a, b)])
      .toEqual([true, false, false]);
  });

  it('pairs an include-only list with an exclude-only list it contains', () => {
    const p = make('browser', ['b1', 'b2']);
    expect(cmp.complementary(p, make('browser', [], ['b1']))).toBe(true);
    expect(cmp.complementary(p, make('browser', [], ['b3']))).toBe(false);
    expect(cmp.complementary(make('browser', ['b1'], ['b2']), make('browser', [], ['b1']))).toBe(false);
    expect(cmp.complementary(p, make('browser', ['b4'], ['b1']))).toBe(false);
  });

  it('loads the geos the scopes name', async () => {
    const ctx = makeCtx({ resources: { [g('city')]: { displayName: 'City', parentNames: [g('region')], regionCode: 'AA', type: 'City' } } });
    const scope = ruleScope(ruleWith({ geoTargeting: { targetedGeos: [g('city')], excludedGeos: [g('gone')] } }),
      await treeOf([]), new Map());
    expect(await loadGeos(ctx, [scope])).toEqual(new Map([[g('city'), { name: 'City', parents: [g('region')], regionCode: 'AA', type: 'City' }]]));
  });
});

const money = (units: number, currencyCode = 'USD') => ({ currencyCode, units: String(units) });

describe('subrule selectors', () => {
  const sel = (candidateSelector?: unknown) => selectorOf(subrulesOf({ pricingSubrules: [{ candidateSelector }] })[0]);
  const px = (...sizes: string[]) => sizes.map((s) => ({ width: +s.split('x')[0], height: +s.split('x')[1], sizeType: 'PIXEL' }));
  const sizes = (targeted: boolean | undefined, ...s: string[]) =>
    sel({ sizeSelector: { ...(targeted !== undefined && { targeted }), sizes: px(...s) } });

  it('treats empty selectors, no sizes and an unselected remnant flag as everything', () => {
    for (const s of [sel(), sel({ categorySelector: {}, sizeSelector: { targeted: true } }),
      sel({ demandSelector: { openBidders: {}, remnantLineItemsSelected: false } })]) {
      expect(selectorCovers(s, sizes(true, '1x2'))).toBe(true);
    }
  });

  it('compares sizes as sets, honouring targeted: false (or absent) as an exclusion', () => {
    const [a, ab] = [sizes(true, '1x2'), sizes(true, '1x2', '3x4')];
    const [notA, notAb] = [sizes(false, '1x2'), sizes(undefined, '1x2', '3x4')];
    expect([selectorCovers(ab, a), selectorCovers(a, ab), selectorCovers(a, sel())]).toEqual([true, false, false]);
    expect([selectorCovers(notA, notAb), selectorCovers(notAb, notA), selectorCovers(a, notA)]).toEqual([true, false, false]);
    expect([selectorCovers(notA, sizes(true, '3x4')), selectorCovers(notA, ab)]).toEqual([true, false]);
    expect([selectorsMeet(a, notA), selectorsMeet(notA, ab), selectorsMeet(a, sizes(true, '3x4')), selectorsMeet(notA, notA)])
      .toEqual([false, true, false, true]);
  });

  it('does not take a size type it cannot compare as different', () => {
    const notRatio = sel({ sizeSelector: { targeted: false, sizes: [{ width: 4, height: 1, sizeType: 'ASPECT_RATIO' }] } });
    expect(selectorCovers(notRatio, sizes(true, '100x25'))).toBe(false);
    const ratio = sel({ sizeSelector: { targeted: true, sizes: [{ width: 4, height: 1, sizeType: 'ASPECT_RATIO' }] } });
    expect(selectorsMeet(ratio, sizes(true, '100x25'))).toBe(true);
    expect(selectorsMeet(sizes(true, '100x25'), ratio)).toBe(true);
    expect(selectorsMeet(ratio, notRatio)).toBe(false);
  });

  it('covers other selectors only when they are equal', () => {
    const cat = (...ids: string[]) => sel({ categorySelector: { generalCategories: ids } });
    expect([selectorCovers(cat('1', '2'), cat('2', '1')), selectorCovers(cat('1', '2'), cat('1')), selectorCovers(cat('1'), sel())])
      .toEqual([true, false, false]);
  });

  it('separates different formats, skippability and advertisers', () => {
    const format = (creativeFormat: string) => sel({ creativeFormatSelector: { creativeFormat } });
    const skip = (skipSelectType: string) => sel({ skippabilitySelector: { skipSelectType } });
    const adv = (...ids: string[]) => sel({ advertiserBrandSelectors: ids.map((exchangeAdvertiser) => ({ exchangeAdvertiser })) });
    expect(selectorsMeet(format('DISPLAY'), format('VIDEO'))).toBe(false);
    expect(selectorsMeet(skip('SKIPPABLE'), skip('NOT_SKIPPABLE'))).toBe(false);
    expect(selectorsMeet(format('VIDEO'), skip('SKIPPABLE'))).toBe(true);
    expect([selectorsMeet(adv('1'), adv('2')), selectorsMeet(adv('1', '2'), adv('2'))]).toEqual([false, true]);
  });
});

describe('thresholds', () => {
  const t = async (...subs: Record<string, unknown>[]) => thresholds(
    ruleScope({ name: path('pricingRules', 1), pricingSubrules: subs }, await treeOf([]), new Map()), 'USD');
  const floor = (u: number, c?: string) => ({ cpmThresholdType: 'FLOOR', cpmThreshold: money(u, c) });

  it('spans FLOOR and TARGET in the currency', async () => {
    expect(await t(floor(2), { cpmThresholdType: 'TARGET', cpmThreshold: money(7) }))
      .toEqual({ lowest: 2, highest: 7, comparable: true });
    expect(await t()).toEqual({ lowest: null, highest: null, comparable: true });
  });

  it.each([
    ['OPTIMIZED', { cpmThresholdType: 'OPTIMIZED', cpmThreshold: money(9) }],
    ['no cpm', { cpmThresholdType: 'FLOOR' }],
    ['another currency', floor(9, 'EUR')],
  ])('is not comparable with %s', async (_, other) => {
    expect(await t(floor(2), other)).toEqual({ lowest: 2, highest: 2, comparable: false });
  });
});
