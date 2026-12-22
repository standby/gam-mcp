import { describe, it, expect } from 'vitest';
import { programmaticRevenueBridgeTool as tool } from '../../src/tools/programmatic_revenue_bridge.js';
import { makeCtx, ok } from '../helpers.js';

// Synthetic revenue only. Channel names are deliberately not GAM's English labels.
const METRICS = [
  'REVENUE', 'AD_EXCHANGE_REVENUE', 'YIELD_GROUP_ESTIMATED_REVENUE', 'AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE',
];
type Nums = (number | null)[];
const channel = (name: string, n: Nums) => ({
  DEMAND_CHANNEL_NAME: name, ...Object.fromEntries(METRICS.map((m, i) => [m, n[i]])),
});
const type = (t: string | number, revenue: number | null) => ({ LINE_ITEM_TYPE: t, REVENUE: revenue });
const rule = (id: number | null, revenue: number | null) => ({ PRICING_RULE_ID: id, AD_EXCHANGE_REVENUE: revenue });
const partner = (name: string, revenue: number) => ({ YIELD_GROUP_BUYER_NAME: name, YIELD_GROUP_ESTIMATED_REVENUE: revenue });

const CHANNELS = [
  channel('channel-x', [500, 0, 0, 0]),
  channel('canal-y', [260, 200, 50, 220]),
  channel('canal-z', [40, 0, 30, 30]),
];
const TYPES = [type('STANDARD', 500), type('AD_EXCHANGE', 180)];
const RULES = [rule(7, 120), rule(8, 30), rule(0, 45), rule(null, 5)];
const PARTNERS = [partner('Partner A', 30), partner('Partner B', 50)];

type World = { channels?: object[]; types?: object[]; rules?: object[]; partners?: object[] };
function world({ channels = CHANNELS, types = TYPES, rules = RULES, partners = PARTNERS }: World = {}) {
  const report = (dimension: string, metrics: string[], rows: object[]) =>
    ({ query: { dimensions: [dimension], metrics }, rows: rows as Record<string, any>[] });
  return makeCtx({
    reports: [
      report('DEMAND_CHANNEL_NAME', METRICS, channels),
      report('LINE_ITEM_TYPE', ['REVENUE'], types),
      report('PRICING_RULE_ID', ['AD_EXCHANGE_REVENUE'], rules),
      report('YIELD_GROUP_BUYER_NAME', ['YIELD_GROUP_ESTIMATED_REVENUE'], partners),
    ],
  });
}
const call = async (ctx: ReturnType<typeof makeCtx>) =>
  ok(await tool.handler(tool.input.parse({ date_range: { start: '2026-09-01', end: '2026-09-07' } }), ctx)) as any;
const run = (w: World = {}) => call(world(w));
const defs = (r: any) => Object.fromEntries(r.rows.filter((x: any) => x.section === 'definition').map((x: any) => [x.definition, x]));
const figures = (r: any) => Object.fromEntries(Object.entries<any>(defs(r))
  .map(([k, x]) => [k, [x.value, x.difference_from_adx, x.difference_pct]]));
const text = (r: any) => r.warnings.join(' ');

// The client announces more rows for one report than it serves.
function short(dimension: string, w: World = {}) {
  const ctx = world(w);
  const inner = ctx.client;
  ctx.client = {
    ...inner,
    fetchRows: async (result, page) => {
      const [report, rows] = [await inner.getReport(result.split('/results/')[0]), await inner.fetchRows(result, page)];
      return String(report!.definition.dimensions) === dimension ? { ...rows, totalRowCount: 99 } : rows;
    },
  };
  return ctx;
}

describe('programmatic_revenue_bridge', () => {
  it('compares each definition with AD_EXCHANGE_REVENUE', async () => {
    const r = await run();
    expect(Object.keys(defs(r))).toEqual([
      'adx_revenue', 'line_item_type_ad_exchange', 'adx_under_pricing_rule', 'adx_no_pricing_rule',
      'yield_group_in_adx_channel', 'yield_group_total', 'adx_plus_yield_group',
    ]);
    expect(figures(r)).toEqual({
      adx_revenue: [200, 0, 0],
      line_item_type_ad_exchange: [180, -20, -10],
      adx_under_pricing_rule: [150, -50, -25],
      adx_no_pricing_rule: [50, -150, -75],
      yield_group_in_adx_channel: [50, -150, -75],
      yield_group_total: [80, -120, -60],
      adx_plus_yield_group: [250, 50, 25],
    });
    expect(defs(r).line_item_type_ad_exchange).toMatchObject({ metric: 'REVENUE', source_tool: 'revenue_summary' });
    for (const row of Object.values<any>(defs(r))) expect(row.includes.length).toBeGreaterThan(0);
    expect(r.provenance.inputs).toHaveLength(4);
    // Yield revenue sits in the AdX channel here, so the warning applies.
    expect(text(r)).toMatch(/can overlap.*do not add/i);
    expect(text(r)).not.toMatch(/is null/);
  });

  it('notes the possible overlap on the yield rows only', async () => {
    const noted = Object.values<any>(defs(await run()))
      .filter((x) => x.includes.some((t: string) => /can overlap.*do not add.*AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE/i.test(t)));
    expect(noted.map((x) => x.definition)).toEqual(['yield_group_in_adx_channel', 'yield_group_total']);
  });

  it('gives no overlap warning when the AdX channel has no yield revenue', async () => {
    const r = await run({ channels: [channel('canal-y', [200, 200, 0, 200]), channel('canal-z', [40, 0, 30, 30])] });
    expect(figures(r).yield_group_in_adx_channel[0]).toBe(0);
    expect(figures(r).adx_plus_yield_group[0]).toBe(230);
    expect(text(r)).not.toMatch(/overlap/i);
  });

  it('rounds away float noise but keeps small differences', async () => {
    const channels = [channel('canal-y', [1, 0.6, 0, 0.6])];
    const exact = await run({ channels, rules: [rule(1, 0.1), rule(2, 0.2), rule(3, 0.3)] });
    expect(figures(exact).adx_under_pricing_rule).toEqual([0.6, 0, 0]);
    const off = await run({ channels, rules: [rule(1, 0.600002)] });
    expect(figures(off).adx_under_pricing_rule.slice(0, 2)).toEqual([0.600002, 0.000002]);
  });

  it('caps the yield partner rows at the largest, leaving the definitions alone', async () => {
    const partners = Array.from({ length: 52 }, (_, i) => partner(`Partner ${i}`, i + 1));
    const r = await run({ partners });
    const listed = r.rows.filter((x: any) => x.section === 'by_yield_partner');
    expect(listed.map((x: any) => x.value)).toEqual(Array.from({ length: 50 }, (_, i) => 52 - i));
    expect(text(r)).toMatch(/50 largest of 52 yield partners/);
    expect(r.total_row_count).toBe(r.rows.length + 2);
    expect(figures(r)).toEqual(figures(await run()));
    expect(text(await run({ partners: partners.slice(0, 50) }))).not.toMatch(/largest of/);
  });

  it.each([
    ['line item type', { types: [type('AD_EXCHANGE', null)] }, 'line_item_type_ad_exchange'],
    ['pricing rule', { rules: [rule(7, null), rule(0, 45)] }, 'adx_under_pricing_rule'],
  ])('warns about a null figure from a null %s cell', async (_, w, name) => {
    const r = await run(w);
    expect(text(r)).toContain(`Null because GAM returned no value for a cell they need: ${name}.`);
  });

  it('lists channels and yield partners in the same columns', async () => {
    const r = await run();
    expect(r.rows.filter((x: any) => x.section === 'by_channel' && x.definition === 'canal-y').map((x: any) => [x.metric, x.value]))
      .toEqual([['REVENUE', 260], ['AD_EXCHANGE_REVENUE', 200], ['YIELD_GROUP_ESTIMATED_REVENUE', 50], ['AD_EXCHANGE_PLUS_YIELD_GROUP_REVENUE', 220]]);
    expect(r.rows.filter((x: any) => x.section === 'by_yield_partner').map((x: any) => [x.definition, x.value]))
      .toEqual([['Partner B', 50], ['Partner A', 30]]);
    const columns = r.schema.map((c: any) => c.name);
    for (const row of r.rows) expect(Object.keys(row)).toEqual(columns);
    expect(r.total_row_count).toBe(r.rows.length);
  });

  it('gives a null percentage against a zero reference', async () => {
    const r = await run({ channels: [channel('canal-z', [40, 0, 30, 30])], rules: [] });
    expect(figures(r).adx_revenue).toEqual([0, 0, null]);
    expect(figures(r).adx_plus_yield_group).toEqual([30, 30, null]);
    // No channel has AdX revenue, so the AdX channel cannot be picked out.
    expect(figures(r).yield_group_in_adx_channel).toEqual([null, null, null]);
    expect(text(r)).toMatch(/no demand channel has AdX revenue/i);
    expect(text(r)).not.toMatch(/no value for a cell/);
  });

  it('gives null when no row has line item type AD_EXCHANGE', async () => {
    const r = await run({ types: [type('STANDARD', 500), type(12, 3)] });
    expect(figures(r).line_item_type_ad_exchange).toEqual([null, null, null]);
    expect(text(r)).toMatch(/No LINE_ITEM_TYPE row is AD_EXCHANGE.*STANDARD, 12/);
    expect(text(r)).not.toMatch(/no value for a cell/);
  });

  it('keeps a missing metric null rather than summing around it', async () => {
    const r = await run({ channels: [...CHANNELS, channel('canal-w', [1, null, 0, 0])] });
    expect(figures(r).adx_revenue).toEqual([null, null, null]);
    // Which channels have AdX revenue is then not fully known.
    expect(figures(r).yield_group_in_adx_channel[0]).toBeNull();
    expect(figures(r).yield_group_total[0]).toBe(80);
    expect(text(r)).toContain(
      'Null because GAM returned no value for a cell they need: adx_revenue, yield_group_in_adx_channel.',
    );
  });

  it('sums yield revenue over every channel that has AdX revenue, and says so', async () => {
    const r = await run({ channels: [channel('canal-y', [260, 200, 50, 220]), channel('canal-z', [40, 10, 5, 15])] });
    expect(figures(r).yield_group_in_adx_channel[0]).toBe(55);
    expect(text(r)).toMatch(/2 demand channels have AdX revenue: canal-y, canal-z/);
  });

  it.each([
    ['DEMAND_CHANNEL_NAME', ['adx_revenue', 'yield_group_in_adx_channel', 'yield_group_total', 'adx_plus_yield_group']],
    ['PRICING_RULE_ID', ['adx_under_pricing_rule', 'adx_no_pricing_rule']],
  ])('gives null totals when the %s report is short', async (dimension, nulled) => {
    const r = await call(short(dimension));
    const values = defs(r);
    expect(Object.keys(values).filter((k) => values[k].value === null)).toEqual(nulled);
    expect(text(r)).toMatch(/totals summed from it are null/);
    expect(text(r)).not.toMatch(/no value for a cell/);
  });

  it('does not claim there is no AdX channel when the channel report is short', async () => {
    const r = await call(short('DEMAND_CHANNEL_NAME', { channels: [channel('channel-x', [500, 0, 0, 0])] }));
    expect(text(r)).not.toMatch(/no demand channel has AdX revenue/i);
  });

  it('does not report a missing line item type as absent when that report is short', async () => {
    const r = await call(short('LINE_ITEM_TYPE', { types: [type('STANDARD', 500)] }));
    expect(figures(r).line_item_type_ad_exchange[0]).toBeNull();
    expect(text(r)).not.toMatch(/No LINE_ITEM_TYPE row|no value for a cell/);
    expect(text(r)).toMatch(/A report is incomplete/);
  });

  it('keeps the line item type figure when its row was served by a short report', async () => {
    expect(figures(await call(short('LINE_ITEM_TYPE'))).line_item_type_ad_exchange[0]).toBe(180);
  });

  it('returns the error of a failed report', async () => {
    const ctx = world();
    ctx.client = { ...ctx.client, pollOperation: async () => ({ state: 'failed', reason: 'mock' }) };
    const r = await tool.handler(tool.input.parse({ date_range: { start: '2026-09-01', end: '2026-09-07' } }), ctx) as any;
    expect(r.error.code).toBe('REPORT_FAILED');
  });

  it('rejects a range that ends today before reading GAM', async () => {
    const r = await tool.handler(tool.input.parse({ date_range: { start: '2026-09-01', end: '2026-09-17' } }), world()) as any;
    expect(r.error.code).toBe('INVALID_DATE_RANGE');
  });
});
