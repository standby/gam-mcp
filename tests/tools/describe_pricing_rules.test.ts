import { describe, it, expect } from 'vitest';
import { describePricingRulesTool, ruleFilter, subrulesOf } from '../../src/tools/describe_pricing_rules.js';
import { createMockGamClient, type GAMClient, type MockState } from '../../src/gam-client.js';
import { GamHttpError } from '../../src/gam-client.js';
import { createRestGamClient } from '../../src/gam-client-rest.js';
import { makeCtx } from '../helpers.js';

// Entirely synthetic network, rules, bidders and categories.
const NET = 'networks/11111';

const RULE_A = {
  name: `${NET}/pricingRules/21`,
  displayName: 'Rule A',
  status: 'ACTIVE',
  targeting: {
    inventoryTargeting: { targetedAdUnits: [{ adUnit: `${NET}/adUnits/700` }] },
    customTargeting: {
      customTargetingClauses: [{ customTargetingLiterals: [{
        customTargetingKey: `${NET}/customTargetingKeys/10`,
        customTargetingValues: [`${NET}/customTargetingValues/101`],
      }] }],
    },
  },
  pricingSubrules: [
    {
      id: '1',
      cpmThresholdType: 'FLOOR',
      cpmThreshold: { currencyCode: 'USD', units: '2', nanos: 500000000 },
      updateTime: '2026-09-01T00:00:00Z',
      candidateSelector: {
        demandSelector: { openBidders: { bidders: [`${NET}/bidders/abc-1`] } },
        categorySelector: { generalCategories: [`${NET}/adCategories/c9`] },
      },
    },
    { id: '2', cpmThresholdType: 'OPTIMIZED' },
  ],
};
const RULE_B = {
  name: `${NET}/pricingRules/22`,
  displayName: 'Rule B',
  status: 'ARCHIVED',
  pricingSubrules: [{ id: '3', cpmThresholdType: 'TARGET', cpmThreshold: { currencyCode: 'EUR', nanos: 750000000 } }],
};

const RESOURCES: Record<string, Record<string, unknown>> = {
  'pricingRules/21': RULE_A,
  'pricingRules/22': RULE_B,
  [`${NET}/adUnits/700`]: { displayName: 'Ad Unit 700' },
  [`${NET}/customTargetingKeys/10`]: { adTagName: 'key_a', displayName: 'Key A' },
  [`${NET}/customTargetingValues/101`]: { adTagName: 'val_1' },
  [`${NET}/bidders/abc-1`]: { displayName: 'Bidder One' },
  [`${NET}/adCategories/c9`]: { displayName: 'Category Nine' },
};

function run(args: Record<string, unknown>, state: MockState = {}, client?: GAMClient) {
  // Filled in place, so a caller can read back what the mock recorded.
  const s = Object.assign(state, { resources: RESOURCES, collections: { pricingRules: [RULE_A, RULE_B] } });
  const ctx = makeCtx({}, { client: client ?? createMockGamClient(s) });
  return describePricingRulesTool.handler(describePricingRulesTool.input.parse(args), ctx) as Promise<any>;
}

describe('describe_pricing_rules', () => {
  it('normalizes money: units + nanos, nanos alone, and a missing threshold as null (never 0)', () => {
    expect(subrulesOf(RULE_A).map((s) => [s.type, s.cpm, s.currency_code])).toEqual([
      ['FLOOR', 2.5, 'USD'],
      ['OPTIMIZED', null, null],
    ]);
    expect(subrulesOf(RULE_B)[0].cpm).toBe(0.75);
  });

  it('builds the AIP-160 list filter', () => {
    expect(ruleFilter({})).toBeUndefined();
    expect(ruleFilter({ query: 'a"b', status: 'ACTIVE' })).toBe('displayName:"a\\"b" AND status = ACTIVE');
  });

  it('describes by id, resolving targeting and selector paths, including non-numeric ids', async () => {
    const r = await run({ ids: [21, 99] });
    expect(r.pricing_rules).toHaveLength(1);
    const rule = r.pricing_rules[0];
    expect(rule.id).toBe('21');
    expect(rule.status).toBe('ACTIVE');
    expect(rule.subrules[0]).toMatchObject({ id: '1', type: 'FLOOR', cpm: 2.5, currency_code: 'USD' });
    expect(rule.custom_targeting[0]).toMatchObject({ key: 'key_a', values: ['val_1'], op: 'IS ANY OF' });
    expect(r.resolved_paths[`${NET}/bidders/abc-1`].name).toBe('Bidder One');
    expect(r.resolved_paths[`${NET}/adCategories/c9`].name).toBe('Category Nine');
    expect(r.resolution).toEqual({ referenced: 5, resolved: 5, missing: 0, failed: 0 });
    expect(r.not_found).toEqual([99]);
    expect(r.total_size).toBeUndefined();
  });

  it('lists with the filter GAM is sent, and reports status per rule', async () => {
    const state: MockState = {};
    const r = await run({ status: 'ARCHIVED', query: 'rule' }, state);
    expect(state.listFilters).toEqual(['displayName:"rule" AND status = ARCHIVED']);
    expect(r.pricing_rules.map((x: any) => [x.id, x.status])).toEqual([['22', 'ARCHIVED']]);
    expect(r).toMatchObject({ total_size: 1, truncated: false, next_page_token: null });
  });

  it('warns about thresholds in a currency other than the network one', async () => {
    const r = await run({ ids: [22] });
    expect(r.warnings.join(' ')).toMatch(/EUR.*not the network currency USD/);
  });

  it('pages: a truncated list hands back a token that continues it', async () => {
    const first = await run({ limit: 1 });
    expect(first.pricing_rules.map((x: any) => x.id)).toEqual(['21']);
    expect(first).toMatchObject({ total_size: 2, truncated: true });
    expect(first.summary).toMatch(/next_page_token/);
    const second = await run({ limit: 1, page_token: first.next_page_token });
    expect(second.pricing_rules.map((x: any) => x.id)).toEqual(['22']);
    expect(second).toMatchObject({ truncated: false, next_page_token: null });
  });

  it('does not claim to resolve companies, which no targeting field holds', () => {
    expect(describePricingRulesTool.description).not.toContain('companies');
  });

  it('refuses control characters in query', () => {
    expect(describePricingRulesTool.input.safeParse({ query: 'a\tb' }).success).toBe(false);
  });

  it('fetches ids in waves of at most 20', async () => {
    const inner = createMockGamClient({ resources: RESOURCES });
    let inFlight = 0; let peak = 0;
    const client: GAMClient = {
      ...inner,
      getResource: async (p) => {
        inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return p.startsWith('pricingRules/') ? null : inner.getResource(p);
      },
    };
    const r = await run({ ids: Array.from({ length: 45 }, (_, i) => i + 1) }, {}, client);
    expect(r.error.code).toBe('ENTITY_NOT_FOUND');
    expect(peak).toBe(20);
  });

  it('refuses page_token with ids', async () => {
    const r = await run({ ids: [21], page_token: 'x' });
    expect(r.error.code).toBe('INVALID_INPUT');
  });

  it('warns when a path cannot be fetched, instead of reading it as absent', async () => {
    const inner = createMockGamClient({ resources: RESOURCES });
    const client: GAMClient = {
      ...inner,
      getResource: async (p) => {
        if (p.includes('/bidders/')) throw new Error('throttled');
        return inner.getResource(p);
      },
    };
    const r = await run({ ids: [21] }, {}, client);
    expect(r.resolution.failed).toBe(1);
    expect(r.warnings.join(' ')).toMatch(/could not be fetched/);
  });

  it('refuses ids combined with a list filter', async () => {
    const r = await run({ ids: [21], status: 'ACTIVE' });
    expect(r.error.code).toBe('INVALID_INPUT');
  });

  it('returns ENTITY_NOT_FOUND when nothing matches', async () => {
    const r = await run({ query: 'nothing like this' });
    expect(r.error.code).toBe('ENTITY_NOT_FOUND');
  });

  it('turns a 403 from GAM into AUTH_FAILED naming the call', async () => {
    const inner = createMockGamClient({});
    const client: GAMClient = {
      ...inner,
      listResources: async () => { throw new GamHttpError('listResources(pricingRules)', 403, 'PERMISSION_DENIED', 'denied'); },
    };
    const r = await run({}, {}, client);
    expect(r.error.code).toBe('AUTH_FAILED');
    expect(r.error.details.call).toBe('listResources(pricingRules)');
  });

  it.each([['ids', { ids: [23] }], ['list', {}]])(
    'substitutes the network code placeholder GAM leaves in bidder paths (by %s)',
    async (_, args) => {
      const rule = {
        name: `${NET}/pricingRules/23`,
        pricingSubrules: [{ id: '4', candidateSelector: {
          demandSelector: { authorizedBuyers: { bidders: ['networks/%network_code%/bidders/7'] } },
        } }],
      };
      const fetchImpl = (async (url: string) => {
        const path = new URL(url).pathname.replace('/v1/', '');
        const body = path === `${NET}/pricingRules/23` ? rule
          : path === `${NET}/pricingRules` ? { pricingRules: [rule] }
          : path === `${NET}/bidders/7` ? { displayName: 'Bidder Seven' }
          : null;
        return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
      }) as unknown as typeof fetch;
      const r = await run(args, {}, createRestGamClient({ networkCode: '11111', fetchImpl }));
      const bidders = [`${NET}/bidders/7`];
      expect(r.pricing_rules[0].pricingSubrules[0].candidateSelector.demandSelector.authorizedBuyers.bidders)
        .toEqual(bidders);
      expect(r.pricing_rules[0].subrules[0].selector.demandSelector.authorizedBuyers.bidders).toEqual(bidders);
      expect(r.resolved_paths[`${NET}/bidders/7`].name).toBe('Bidder Seven');
    },
  );

  it('resolves geo, device, browser, OS, carrier and other technology targeting paths', async () => {
    const geo = [`${NET}/geoTargets/1`, `${NET}/geoTargets/2`];
    const tech = [
      'deviceCategories', 'browsers', 'operatingSystems', 'operatingSystemVersions', 'mobileCarriers',
      'deviceManufacturers', 'deviceCapabilities', 'bandwidthGroups', 'browserLanguages',
      'mobileDevices', 'mobileDeviceSubmodels', 'companies',
    ].map((c) => `${NET}/${c}/5`);
    const rule = {
      name: `${NET}/pricingRules/24`,
      targeting: {
        geoTargeting: { targetedGeos: [geo[0]], excludedGeos: [geo[1]] },
        technologyTargeting: { targeted: tech },
      },
    };
    const resources: Record<string, Record<string, unknown>> = Object.fromEntries(
      [...geo, ...tech].map((p) => [p, { displayName: `Label ${p.slice(NET.length + 1)}` }]),
    );
    // A version with no displayName keeps its id as the label.
    resources[`${NET}/operatingSystemVersions/5`] = {};
    const client = createMockGamClient({ resources: { 'pricingRules/24': rule, ...resources } });
    const r = await run({ ids: [24] }, {}, client);
    for (const p of [...geo, ...tech]) {
      expect(r.resolved_paths[p]?.name, p).toBe(
        p.includes('/operatingSystemVersions/') ? '5' : `Label ${p.slice(NET.length + 1)}`,
      );
    }
  });
});

describe('describe_pricing_rules formats', () => {
  const RAW_KEYS = ['name', 'displayName', 'status', 'targeting', 'pricingSubrules', 'id', 'subrules', 'custom_targeting'];
  const SUMMARY_KEYS = [
    'id', 'displayName', 'status', 'subrule_count', 'lowest_threshold', 'currency_code', 'last_update_time',
    'targeting_summary',
  ];
  const LIST_KEYS = ['summary', 'pricing_rules', 'total_size', 'truncated', 'next_page_token'];
  const PATH_KEYS = ['resolved_paths', 'resolution'];

  // One rule through the summary format.
  async function summarize(rule: Record<string, unknown>) {
    const client = createMockGamClient({ resources: { 'pricingRules/31': { name: `${NET}/pricingRules/31`, ...rule } } });
    return (await run({ ids: [31], format: 'summary' }, {}, client)).pricing_rules[0];
  }
  const money = (type: string, units: number, currencyCode = 'USD') =>
    ({ cpmThresholdType: type, cpmThreshold: { currencyCode, units: String(units) } });

  it('full is the default, with every raw and derived key', async () => {
    const implicit = await run({ status: 'ACTIVE' });
    expect(await run({ status: 'ACTIVE', format: 'full' })).toEqual(implicit);
    expect(Object.keys(implicit).sort()).toEqual([...LIST_KEYS, ...PATH_KEYS].sort());
    expect(Object.keys(implicit.pricing_rules[0])).toEqual(RAW_KEYS);
  });

  it('compact drops only the raw pricingSubrules, and still resolves selector paths', async () => {
    const full = await run({ status: 'ACTIVE' });
    const r = await run({ status: 'ACTIVE', format: 'compact' });
    expect(Object.keys(r.pricing_rules[0])).toEqual(RAW_KEYS.filter((k) => k !== 'pricingSubrules'));
    const { pricingSubrules: _, ...rest } = full.pricing_rules[0];
    expect(r).toEqual({ ...full, pricing_rules: [rest] });
  });

  it('summary returns only its keys, makes no getResource call and omits resolution', async () => {
    const inner = createMockGamClient({ collections: { pricingRules: [RULE_A, RULE_B] } });
    let gets = 0;
    const client: GAMClient = { ...inner, getResource: async (p) => { gets++; return inner.getResource(p); } };
    const r = await run({ format: 'summary' }, {}, client);
    expect(gets).toBe(0);
    expect(Object.keys(r).sort()).toEqual([...LIST_KEYS, 'warnings'].sort());
    expect(r.warnings.join(' ')).toMatch(/EUR.*not the network currency USD/);
    expect(r.summary).not.toMatch(/resolved/);
    expect(Object.keys(r.pricing_rules[0])).toEqual(SUMMARY_KEYS);
    expect(r.pricing_rules[0]).toEqual({
      id: '21', displayName: 'Rule A', status: 'ACTIVE', subrule_count: 2, lowest_threshold: 2.5,
      currency_code: 'USD', last_update_time: '2026-09-01T00:00:00Z',
      targeting_summary: { ad_units_targeted: 1, other: ['customTargeting'] },
    });
  });

  it('summary takes the smallest FLOOR or TARGET, ignoring other types and unset thresholds', async () => {
    const r = await summarize({ pricingSubrules: [
      money('FLOOR', 5), money('TARGET', 3), money('OPTIMIZED', 1), { cpmThresholdType: 'FLOOR' },
    ] });
    expect(r).toMatchObject({ subrule_count: 4, lowest_threshold: 3, currency_code: 'USD', last_update_time: null });
  });

  it('summary leaves the threshold null when there is none, or when currencies are mixed', async () => {
    const none = await summarize({ pricingSubrules: [money('OPTIMIZED', 1)] });
    expect(none).toMatchObject({ lowest_threshold: null, currency_code: null });
    const mixed = await summarize({ pricingSubrules: [money('FLOOR', 5), money('TARGET', 3, 'EUR')] });
    expect(mixed).toMatchObject({ lowest_threshold: null, currency_code: null });
  });

  it('summary reports the latest subrule updateTime, compared as instants', async () => {
    const r = await summarize({ pricingSubrules: [
      { updateTime: '2026-09-02T00:00:00Z' },
      { updateTime: '2026-09-02T00:00:00.500Z' },
      { updateTime: '2026-09-01T00:00:00Z' },
      {},
    ] });
    expect(r.last_update_time).toBe('2026-09-02T00:00:00.500Z');
  });

  it('summary counts targeted and excluded lists apart, and names what it cannot count', async () => {
    const two = ['a', 'b'];
    const r = await summarize({ targeting: {
      geoTargeting: { excludedGeos: ['a'], targetedGeos: [] },
      inventoryTargeting: { targetedAdUnits: two, excludedAdUnits: ['a'], targetedPlacements: two },
      technologyTargeting: {
        deviceCategoryTargeting: { targetedCategories: ['a'] },
        deviceCapabilityTargeting: { excludedCapabilities: two },
        operatingSystemTargeting: { targetedOperatingSystemVersions: ['a'] },
      },
      dateTimeRangeTargeting: { targetedRange: [{}] },
      requestPlatformTargeting: { requestPlatforms: two },
      videoPositionTargeting: { videoPositions: [{}] },
      dayPartTargeting: { targetedDayParts: two, daypartingTimeZone: 'PUBLISHER' },
      mobileApplicationTargeting: { firstPartyTargeting: { excludedApplications: ['a'] } },
      requestFormatTargeting: { bannerEnabled: true, nativeAdvancedEnabled: true },
      customTargeting: { customTargetingClauses: [{}] },
      // Empty families, and false flags, restrict nothing.
      contentTargeting: {},
      userDomainTargeting: { targetedUserDomains: [] },
      dataSegmentTargeting: { hasDataSegmentTargeting: false },
    } });
    expect(r.targeting_summary).toEqual({
      geos_excluded: 1,
      ad_units_targeted: 2,
      ad_units_excluded: 1,
      placements_targeted: 2,
      device_categories_targeted: 1,
      device_capabilities_excluded: 2,
      operating_system_versions_targeted: 1,
      date_time_ranges_targeted: 1,
      request_platforms_targeted: 2,
      video_positions_targeted: 1,
      day_parts_targeted: 2,
      applications_excluded: 1,
      other: ['requestFormatTargeting', 'customTargeting'],
    });
    expect((await summarize({})).targeting_summary).toEqual({});
  });

  it.each([false, true])('summary names a request format flag that is %s', async (flag) => {
    const r = await summarize({ targeting: { requestFormatTargeting: { bannerEnabled: flag } } });
    expect(r.targeting_summary).toEqual({ other: ['requestFormatTargeting'] });
  });

  it('says that above 200 rules come in whole pages of 200', () => {
    expect(describePricingRulesTool.input.shape.limit.description)
      .toMatch(/whole pages of 200.*fewer than `limit`.*next_page_token/);
  });

  it('summary fits 300 rules in under 100,000 characters', async () => {
    const rules = Array.from({ length: 300 }, (_, i) => ({ ...RULE_A, name: `${NET}/pricingRules/${1000 + i}` }));
    const client = createMockGamClient({ collections: { pricingRules: rules } });
    const r = await run({ format: 'summary', limit: 1000 }, {}, client);
    expect(r.pricing_rules).toHaveLength(300);
    expect(JSON.stringify(r).length).toBeLessThan(100_000);
  });

  it.each([{}, { format: 'compact' }])('allows limit above 200 only with format summary (%o)', async (args) => {
    const state: MockState = {};
    const r = await run({ ...args, limit: 201 }, state);
    expect(r.error.code).toBe('INVALID_INPUT');
    expect(r.error.details.reason).toMatch(/limit above 200.*summary/);
    expect(state.listFilters).toBeUndefined();
    expect((await run({ ...args, limit: 200 })).pricing_rules).toHaveLength(2);
    expect((await run({ format: 'summary', limit: 201 })).pricing_rules).toHaveLength(2);
  });

  it('caps limit at 1000', () => {
    expect(describePricingRulesTool.input.safeParse({ limit: 1000, format: 'summary' }).success).toBe(true);
    expect(describePricingRulesTool.input.safeParse({ limit: 1001, format: 'summary' }).success).toBe(false);
  });
});
