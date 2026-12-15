import { describe, it, expect } from 'vitest';
import { pricingRulePerformanceTool } from '../../src/tools/pricing_rule_performance.js';
import { makeCtx } from '../helpers.js';

// Synthetic rules and delivery only.
const NET = 'networks/11111';
const QUERY = {
  dimensions: ['PRICING_RULE_ID', 'PRICING_RULE_NAME'],
  metrics: ['AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE', 'AD_EXCHANGE_AVERAGE_ECPM'],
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
