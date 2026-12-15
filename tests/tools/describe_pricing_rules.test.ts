import { describe, it, expect } from 'vitest';
import { describePricingRulesTool, ruleFilter, subrulesOf } from '../../src/tools/describe_pricing_rules.js';
import { createMockGamClient, type GAMClient, type MockState } from '../../src/gam-client.js';
import { GamHttpError } from '../../src/gam-client.js';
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
});
