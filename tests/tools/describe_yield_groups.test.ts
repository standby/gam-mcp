import { describe, it, expect } from 'vitest';
import { describeYieldGroupsTool } from '../../src/tools/describe_yield_groups.js';
import { createMockGamClient, GamHttpError, type GAMClient, type MockState } from '../../src/gam-client.js';
import { createRestGamClient } from '../../src/gam-client-rest.js';
import { makeCtx } from '../helpers.js';

// Entirely synthetic network, groups and partners.
const NET = 'networks/11111';
const SECRETS = ['secret-value-1', 'secret-value-2'];

const GROUP_A = {
  name: `${NET}/yieldGroups/41`,
  displayName: 'Group A',
  status: 'ACTIVE',
  targeting: {
    inventoryTargeting: { targetedAdUnits: [{ adUnit: `${NET}/adUnits/700` }] },
    customTargeting: { customTargetingClauses: [{ customTargetingLiterals: [{
      customTargetingKey: `${NET}/customTargetingKeys/10`,
      customTargetingValues: [`${NET}/customTargetingValues/101`],
    }] }] },
  },
  adSources: [
    {
      adSourceId: '1',
      status: 'ACTIVE',
      company: `${NET}/companies/90`,
      manualCpm: { currencyCode: 'USD', units: '1', nanos: 250000000 },
      overrideDynamicCpm: true,
      sdkMediationSettings: {
        integrationType: 'SDK_MEDIATION',
        platform: 'ANDROID',
        parameters: { param_a: SECRETS[0], param_b: SECRETS[1] },
      },
    },
    // Money omits a zero field, and proto3 a false flag.
    { adSourceId: '2', company: `${NET}/companies/91`, manualCpm: { currencyCode: 'USD' }, openBiddingSettings: { integrationType: 'OPEN_BIDDING' } },
    { adSourceId: '3' },
  ],
};
const GROUP_B = { name: `${NET}/yieldGroups/42`, displayName: 'Group B', status: 'INACTIVE' };

const RESOURCES: Record<string, Record<string, unknown>> = {
  'yieldGroups/41': GROUP_A,
  'yieldGroups/42': GROUP_B,
  [`${NET}/adUnits/700`]: { displayName: 'Ad Unit 700' },
  [`${NET}/customTargetingKeys/10`]: { adTagName: 'key_a' },
  [`${NET}/customTargetingValues/101`]: { adTagName: 'val_1' },
  [`${NET}/companies/90`]: { displayName: 'Partner Ninety' },
  [`${NET}/companies/91`]: { displayName: 'Partner Ninety One' },
};

function run(args: Record<string, unknown>, state: MockState = {}, client?: GAMClient) {
  const s = Object.assign(state, { resources: RESOURCES, collections: { yieldGroups: [GROUP_A, GROUP_B] } });
  const ctx = makeCtx({}, { client: client ?? createMockGamClient(s) });
  return describeYieldGroupsTool.handler(describeYieldGroupsTool.input.parse(args), ctx) as Promise<any>;
}

describe('describe_yield_groups', () => {
  it('describes partners with resolved companies, Money zero fields and parameter keys only', async () => {
    const r = await run({ ids: [41, 99] });
    expect(r.not_found).toEqual([99]);
    expect(r.total_size).toBeUndefined();
    expect(r.truncated).toBeUndefined();
    const group = r.yield_groups[0];
    expect(Object.keys(group)).toEqual(['id', 'name', 'status', 'partners', 'targeting', 'custom_targeting']);
    expect(group).toMatchObject({ id: '41', name: 'Group A', status: 'ACTIVE', targeting: GROUP_A.targeting });
    expect(group.partners).toEqual([
      {
        ad_source_id: '1', company: 'Partner Ninety', company_id: '90', status: 'ACTIVE',
        integration_type: 'SDK_MEDIATION', platform: 'ANDROID', manual_cpm: 1.25, currency_code: 'USD',
        override_dynamic_cpm: true, parameter_keys: ['param_a', 'param_b'],
      },
      {
        ad_source_id: '2', company: 'Partner Ninety One', company_id: '91', status: null,
        integration_type: 'OPEN_BIDDING', platform: null, manual_cpm: 0, currency_code: 'USD',
        override_dynamic_cpm: false, parameter_keys: [],
      },
      {
        ad_source_id: '3', company: null, company_id: null, status: null, integration_type: null,
        platform: null, manual_cpm: null, currency_code: null, override_dynamic_cpm: false, parameter_keys: [],
      },
    ]);
    expect(group.custom_targeting[0]).toMatchObject({ key: 'key_a', values: ['val_1'] });
    expect(r.resolved_paths[`${NET}/companies/90`].name).toBe('Partner Ninety');
    expect(r.resolved_paths[`${NET}/adUnits/700`].name).toBe('Ad Unit 700');
    expect(r.resolution).toEqual({ referenced: 5, resolved: 5, missing: 0, failed: 0 });
    for (const secret of SECRETS) expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('keeps parameter values out of warnings and logs when lookups fail', async () => {
    const inner = createMockGamClient({ resources: RESOURCES });
    const client: GAMClient = {
      ...inner,
      getResource: async (p) => {
        if (p.includes('/companies/')) throw new Error('throttled');
        return inner.getResource(p);
      },
    };
    const logged: unknown[] = [];
    const log = (...a: unknown[]) => { logged.push(a); };
    const ctx = makeCtx({}, { client, logger: { debug: log, info: log, warn: log, error: log } });
    const r = await describeYieldGroupsTool.handler(describeYieldGroupsTool.input.parse({ ids: [41] }), ctx) as any;
    expect(r.resolution.failed).toBe(2);
    expect(r.warnings.join(' ')).toMatch(/could not be fetched/);
    expect(r.yield_groups[0].partners[0]).toMatchObject({ company: `${NET}/companies/90`, company_id: '90' });
    expect(logged.length).toBeGreaterThan(0);
    for (const secret of SECRETS) expect(JSON.stringify([r, logged])).not.toContain(secret);
  });

  it.each([
    ['a string', 'abc'], ['a list', ['abc']], ['a number', 7], ['null', null],
  ])('reads no parameter keys from %s', async (_, parameters) => {
    const group = { ...GROUP_A, adSources: [{ sdkMediationSettings: { parameters } }] };
    const r = await run({ ids: [41] }, {}, createMockGamClient({ resources: { 'yieldGroups/41': group } }));
    expect(r.yield_groups[0].partners[0].parameter_keys).toEqual([]);
  });

  it.each([
    ['ids', { ids: [41] }, 500, 'INTERNAL_ERROR'], ['list', {}, 500, 'INTERNAL_ERROR'], ['list', {}, 400, 'REQUEST_REJECTED'],
  ])('reports only the call and statuses when GAM fails (%s, %o, %d)', async (_, args, status, code) => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ error: { status: 'INTERNAL', message: SECRETS[0] } }), { status },
    )) as unknown as typeof fetch;
    const r = await run(args, {}, createRestGamClient({ networkCode: '11111', fetchImpl }));
    expect(r.error.code).toBe(code);
    expect(r.error.details.reason).toMatch(new RegExp(`^(getResource|listResources\\(yieldGroups\\)) ${status} INTERNAL$`));
    expect(JSON.stringify(r)).not.toContain(SECRETS[0]);
  });

  it('lists with the filter GAM is sent, and pages', async () => {
    const state: MockState = {};
    const filtered = await run({ status: 'INACTIVE', query: 'group' }, state);
    expect(state.listFilters).toEqual(['displayName:"group" AND status = INACTIVE']);
    expect(filtered.yield_groups.map((g: any) => g.id)).toEqual(['42']);
    expect(filtered).toMatchObject({ total_size: 1, truncated: false, next_page_token: null });
    expect(filtered.warnings).toBeUndefined();

    const first = await run({ limit: 1 });
    expect(first.yield_groups.map((g: any) => g.id)).toEqual(['41']);
    expect(first).toMatchObject({ total_size: 2, truncated: true });
    expect(first.warnings.join(' ')).toMatch(/next_page_token/);
    const second = await run({ limit: 1, page_token: first.next_page_token });
    expect(second.yield_groups.map((g: any) => g.id)).toEqual(['42']);
    expect(second).toMatchObject({ truncated: false, next_page_token: null });
  });

  it.each([{ status: 'ACTIVE' }, { query: 'a' }, { page_token: 'x' }])('refuses ids with %o', async (extra) => {
    const r = await run({ ids: [41], ...extra });
    expect(r.error.code).toBe('INVALID_INPUT');
    expect(r.error.details.reason).toMatch(/ids cannot be combined/);
  });

  it('returns ENTITY_NOT_FOUND when nothing matches', async () => {
    const r = await run({ query: 'nothing like this' });
    expect(r.error).toMatchObject({ code: 'ENTITY_NOT_FOUND', details: { entity_type: 'yield_group' } });
  });

  it('turns a 403 from GAM into AUTH_FAILED', async () => {
    const client: GAMClient = {
      ...createMockGamClient({}),
      listResources: async () => { throw new GamHttpError('listResources(yieldGroups)', 403, 'PERMISSION_DENIED', 'denied'); },
    };
    expect((await run({}, {}, client)).error.code).toBe('AUTH_FAILED');
  });

  it('limits limit to 1-200 and status to the yield group statuses', () => {
    const ok = (a: Record<string, unknown>) => describeYieldGroupsTool.input.safeParse(a).success;
    expect(describeYieldGroupsTool.input.parse({}).limit).toBe(50);
    expect([ok({ limit: 200 }), ok({ limit: 201 }), ok({ status: 'EXPERIMENTING' }), ok({ status: 'UNSPECIFIED' })])
      .toEqual([true, false, true, false]);
  });

  it('says the API has no yield group floor', () => {
    expect(describeYieldGroupsTool.description).toMatch(/no yield group floor/);
  });
});
