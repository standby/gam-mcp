import { describe, it, expect } from 'vitest';
import { runReportTool } from '../../src/tools/run_report.js';
import { createMockGamClient } from '../../src/gam-client.js';
import { makeCtx } from '../helpers.js';
import type { GAMClient } from '../../src/gam-client.js';
import { unverifiedWarnings } from '../../src/refuse-incompatible.js';
import { GamHttpError } from '../../src/gam-client.js';
import type { ReportDefinition } from '../../src/report-definition.js';

describe('run_report', () => {
  it('runs a valid query', async () => {
    const ctx = makeCtx(
      {
        reports: [{
          query: { dimensions: ['ADVERTISER_NAME'], metrics: ['REVENUE'] },
          rows: [{ ADVERTISER_NAME: 'Acme', REVENUE: 1000 }],
        }],
      },
      { timezone: 'America/Los_Angeles', now: new Date('2026-04-30T12:00:00Z') },
    );
    const r = await runReportTool.handler(
      {
        dimensions: ['ADVERTISER_NAME'],
        metrics: ['REVENUE'],
        date_range: { relative: 'last_7_days' as const },
      },
      ctx,
    );
    if ('error' in r) throw new Error(JSON.stringify(r));
    expect(r.total_row_count).toBe(1);
  });

  it('rejects unknown dimension', async () => {
    const ctx = makeCtx({}, { timezone: 'America/Los_Angeles', now: new Date('2026-04-30T12:00:00Z') });
    const r = await runReportTool.handler(
      {
        dimensions: ['NOT_A_DIMENSION'],
        metrics: ['REVENUE'],
        date_range: { relative: 'yesterday' as const },
      },
      ctx,
    );
    expect('error' in r).toBe(true);
    if ('error' in r) {
      expect((r.error as { code: string }).code).toBe('INVALID_INPUT');
    }
  });

  it('rewrites the CREATIVE_SIZE alias to RENDERED_CREATIVE_SIZE and warns', async () => {
    let captured: ReportDefinition | null = null;
    const mock = createMockGamClient({
      reports: [{
        query: { dimensions: ['AD_UNIT_NAME', 'RENDERED_CREATIVE_SIZE'], metrics: ['AVERAGE_ECPM'] },
        rows: [{ AD_UNIT_NAME: 'Homepage', RENDERED_CREATIVE_SIZE: '300x250', AVERAGE_ECPM: 2.5 }],
      }],
    });
    const client: GAMClient = {
      ...mock,
      defineReport: (definition) => {
        captured = definition;
        return mock.defineReport(definition);
      },
    };

    const r = await runReportTool.handler(
      {
        dimensions: ['AD_UNIT_NAME', 'CREATIVE_SIZE'],
        metrics: ['AVERAGE_ECPM'],
        date_range: { relative: 'last_7_days' as const },
      },
      makeCtx({}, { client, timezone: 'America/Los_Angeles', now: new Date('2026-04-30T12:00:00Z') }),
    );
    if ('error' in r) throw new Error(JSON.stringify(r));
    expect(captured).not.toBeNull();
    expect(captured!.dimensions).toEqual(['AD_UNIT_NAME', 'RENDERED_CREATIVE_SIZE']);
    expect(r.warnings.some((w) => w.includes('RENDERED_CREATIVE_SIZE'))).toBe(true);
  });

  it('rewrites a filter field spelled the same as its aliased dimension, and warns', async () => {
    let captured: ReportDefinition | null = null;
    const mock = createMockGamClient({
      reports: [{
        query: { dimensions: ['RENDERED_CREATIVE_SIZE'], metrics: ['IMPRESSIONS'] },
        rows: [{ RENDERED_CREATIVE_SIZE: '300x250', IMPRESSIONS: 42 }],
      }],
    });
    const client: GAMClient = {
      ...mock,
      defineReport: (definition) => {
        captured = definition;
        return mock.defineReport(definition);
      },
    };

    const r = await runReportTool.handler(
      {
        dimensions: ['CREATIVE_SIZE'],
        metrics: ['IMPRESSIONS'],
        date_range: { start: '2026-09-01', end: '2026-09-07' },
        filters: [{ field: 'CREATIVE_SIZE', op: '=', value: '300x250' }],
      },
      makeCtx({}, { client, timezone: 'America/Los_Angeles', now: new Date('2026-09-17T04:00:00Z') }),
    );
    if ('error' in r) throw new Error(JSON.stringify(r));
    expect(captured).not.toBeNull();
    expect(captured!.dimensions).toEqual(['RENDERED_CREATIVE_SIZE']);
    expect(JSON.stringify(captured!.filters)).toContain('RENDERED_CREATIVE_SIZE');
    expect(r.warnings.join(' ')).toMatch(/CREATIVE_SIZE.*RENDERED_CREATIVE_SIZE/);
  });

  it('returns the first page with a cursor instead of a file path', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ AD_UNIT_ID: i + 1, IMPRESSIONS: i }));
    const ctx = makeCtx(
      { reports: [{ query: { dimensions: ['AD_UNIT_ID'], metrics: ['IMPRESSIONS'] }, rows }] },
      { pageRows: 5, now: new Date('2026-04-30T12:00:00Z') },
    );
    const r = await runReportTool.handler(
      runReportTool.input.parse({
        dimensions: ['AD_UNIT_ID'], metrics: ['IMPRESSIONS'],
        date_range: { start: '2026-04-01', end: '2026-04-02' },
      }),
      ctx,
    );
    expect(r).toMatchObject({ total_row_count: 7, returned_row_count: 5, truncated: true });
    expect(r).not.toHaveProperty('file_path');
    expect(typeof (r as { next_cursor: unknown }).next_cursor).toBe('string');
  });


  it('does not call the ID twins measured', () => {
    expect(runReportTool.description).toMatch(/measured to reject, or the ID twin of one \(not measured itself\)/);
  });

  describe('KEY_VALUES_NAME filters are sent unchanged or refused', () => {
    const DATES = { start: '2026-09-01', end: '2026-09-07' };
    const KEYS = [{ id: 11, name: 'tier' }, { id: 12, name: 'section' }, { id: 13, name: 'section' }];

    function world(client?: Partial<GAMClient>) {
      const mock = createMockGamClient({
        entities: { custom_targeting_key: KEYS },
        reports: [{ query: { dimensions: ['DATE'], metrics: ['IMPRESSIONS'] }, rows: [] }],
      });
      const sent: ReportDefinition[] = [];
      const ctx = makeCtx({}, {
        client: { ...mock, defineReport: (d) => { sent.push(d); return mock.defineReport(d); }, ...client },
      });
      return { ctx, sent };
    }
    const run = (ctx: ReturnType<typeof world>['ctx'], over: Record<string, unknown>) =>
      runReportTool.handler(runReportTool.input.parse({ dimensions: ['DATE'], metrics: ['IMPRESSIONS'], date_range: DATES, ...over }), ctx) as Promise<any>;

    it.each([
      ['!=', 'tier=gold', 'NOT_IN', ['tier=gold']],
      ['IN', ['tier=gold', 'tier=silver'], 'IN', ['tier=gold', 'tier=silver']],
      ['CONTAINS', 'tier=', 'CONTAINS', ['tier=']],
    ])('sends %s as asked', async (op, value, operation, values) => {
      const { ctx, sent } = world();
      const r = await run(ctx, { filters: [{ field: 'KEY_VALUES_NAME', op, value }] });
      expect(r.error).toBeUndefined();
      expect(sent[0].filters).toEqual([
        { fieldFilter: { field: { dimension: 'KEY_VALUES_NAME' }, operation, values: values.map((v) => ({ stringValue: v })) } },
      ]);
      expect(sent[0]).not.toHaveProperty('customDimensionKeyIds');
    });

    it.each([
      ['!=', 'tier=gold'], ['IN', ['tier=gold', 'tier=silver']], ['CONTAINS', 'tier=go'],
    ])('refuses %s with AD_REQUESTS, defining no report, and names the key ID', async (op, value) => {
      const { ctx, sent } = world();
      const r = await run(ctx, { metrics: ['AD_REQUESTS', 'IMPRESSIONS'], filters: [{ field: 'KEY_VALUES_NAME', op, value }] });
      expect(sent).toEqual([]);
      expect(r.error.code).toBe('INVALID_INPUT');
      expect(r.error.message).toBe('Invalid input: GAM cannot combine these in one report: AD_REQUESTS with KEY_VALUES_NAME.');
      expect(r.error.hint).toContain('CUSTOM_DIMENSION_<N>_VALUE');
      expect(r.error.hint).toContain('custom_dimension_key_ids');
      expect(r.error.hint).toContain('details.custom_targeting_keys');
      expect(r.error.hint).toContain('Requested metrics with no recorded conflict: IMPRESSIONS.');
      expect(r.error.details.conflicts).toEqual([{ a: 'AD_REQUESTS', b: 'KEY_VALUES_NAME' }]);
      expect(r.error.details.custom_targeting_keys).toEqual([{ key: 'tier', custom_targeting_key_id: 11 }]);
    });

    it('reports an unknown and an ambiguous key beside the refusal', async () => {
      const { ctx } = world();
      const r = await run(ctx, {
        metrics: ['AD_REQUESTS'],
        filters: [{ field: 'KEY_VALUES_NAME', op: 'IN', value: ['mystery=1', 'section=news', 'no_pair'] }],
      });
      expect(r.error.code).toBe('INVALID_INPUT');
      expect(r.error.details.custom_targeting_keys).toEqual([
        { key: 'mystery', unresolved: 'no custom targeting key has this name' },
        { key: 'section', candidates: [{ id: 12, name: 'section' }, { id: 13, name: 'section' }] },
      ]);
    });

    it('keeps the refusal when the key lookup fails', async () => {
      const { ctx } = world({ listEntities: async () => { throw new Error('throttled'); } });
      const r = await run(ctx, { metrics: ['AD_REQUESTS'], filters: [{ field: 'KEY_VALUES_NAME', op: '=', value: 'tier=gold' }] });
      expect(r.error.code).toBe('INVALID_INPUT');
      expect(r.error.details.custom_targeting_keys).toEqual([{ key: 'tier', unresolved: 'the lookup failed' }]);
      expect(r.error.hint).not.toContain('has the key IDs');
      expect(r.error.hint).toContain('details.custom_targeting_keys shows what looking up');
    });

    it.each([
      ['IN', ['tier=a', 'section=b'], true], ['CONTAINS', ['tier=a', 'section=b'], true], ['=', ['tier=a', 'section=b'], true],
      ['IN', ['tier=a', 'tier=b'], false], ['!=', ['tier=a', 'section=b'], false], ['NOT_CONTAINS', ['tier=a', 'section=b'], false],
    ])('%s %j says several keys cannot be split into separate filters: %s', async (op, value, said) => {
      const { ctx } = world();
      const r = await run(ctx, { metrics: ['AD_REQUESTS'], filters: [{ field: 'KEY_VALUES_NAME', op, value }] });
      expect(r.error.hint.includes('run one report per key')).toBe(said);
    });

    it('does not say it for two filters on different keys, which already both apply', async () => {
      const { ctx } = world();
      const filters = ['tier=a', 'section=b'].map((value) => ({ field: 'KEY_VALUES_NAME', op: '=', value }));
      const r = await run(ctx, { metrics: ['AD_REQUESTS'], filters });
      expect(r.error.hint).not.toContain('run one report per key');
    });

    it('looks up at most ten keys', async () => {
      const { ctx } = world();
      const value = Array.from({ length: 12 }, (_, i) => `k${i}=v`);
      const r = await run(ctx, { metrics: ['AD_REQUESTS'], filters: [{ field: 'KEY_VALUES_NAME', op: 'IN', value }] });
      expect(r.error.details.custom_targeting_keys).toHaveLength(10);
      expect(r.error.hint).toContain('first 10 of 12');
    });

    it('lists every pair, and offers no key alternative when none is a key-value field', async () => {
      const { ctx, sent } = world();
      const r = await run(ctx, { metrics: ['AD_REQUESTS', 'REVENUE'], dimensions: ['APP_VERSION', 'PRESENTED_SECURE_SIGNAL_NAME'] });
      expect(sent).toEqual([]);
      expect(r.error.message).toContain('APP_VERSION with AD_REQUESTS; PRESENTED_SECURE_SIGNAL_NAME with REVENUE');
      expect(r.error.hint).not.toContain('CUSTOM_DIMENSION');
      expect(r.error.hint).toContain('No requested metric is free of a conflict.');
      expect(r.error.hint).toContain('split');
      expect(r.error.details).not.toHaveProperty('custom_targeting_keys');
    });
  });

  describe('pairs on the older, unverified list', () => {
    it('do not include a measured pair in the warning', () => {
      expect(unverifiedWarnings({ dimensions: ['APP_VERSION', 'LINE_ITEM_ID'], metrics: ['AD_REQUESTS'] })).toEqual([WARNING]);
    });

    it('are not offered as clean beside a refusal', async () => {
      const r = await runReportTool.handler(runReportTool.input.parse({
        dimensions: ['LINE_ITEM_ID', 'APP_VERSION'], metrics: ['AD_REQUESTS', 'AD_EXCHANGE_REVENUE', 'IMPRESSIONS'],
        date_range: { start: '2026-09-01', end: '2026-09-07' },
      }), makeCtx({})) as any;
      expect(r.error.details.conflicts).toEqual([{ a: 'APP_VERSION', b: 'AD_REQUESTS' }]);
      expect(r.error.hint).toContain('Requested metrics with no recorded conflict: IMPRESSIONS.');
    });

    const WARNING = 'GAM may refuse this: AD_REQUESTS with LINE_ITEM_ID is on an older, unverified incompatibility list.';
    const query = { dimensions: ['LINE_ITEM_ID'], metrics: ['AD_REQUESTS'] };
    const args = () => runReportTool.input.parse({
      ...query, date_range: { start: '2026-09-01', end: '2026-09-07' },
      filters: [{ field: 'LINE_ITEM_ID', op: '!=', value: 1 }],
    });

    it('are sent unchanged, with a warning naming them', async () => {
      const mock = createMockGamClient({ reports: [{ query, rows: [] }] });
      const sent: ReportDefinition[] = [];
      const ctx = makeCtx({}, { client: { ...mock, defineReport: (d) => { sent.push(d); return mock.defineReport(d); } } });
      const r = await runReportTool.handler(args(), ctx) as any;
      expect(r.warnings).toContain(WARNING);
      expect(sent[0]).toMatchObject(query);
      expect(sent[0].filters).toEqual([
        { fieldFilter: { field: { dimension: 'LINE_ITEM_ID' }, operation: 'NOT_IN', values: [{ intValue: '1' }] } },
      ]);
    });

    it.each([[400, 'REQUEST_REJECTED', true], [500, 'INTERNAL_ERROR', false]])(
      'are named when GAM answers %d only if it refused the request', async (status, code, named) => {
        const ctx = makeCtx({});
        ctx.client = { ...ctx.client, defineReport: async () => { throw new GamHttpError('defineReport', status, undefined, ''); } };
        const r = await runReportTool.handler(args(), ctx) as any;
        expect(r.error.code).toBe(code);
        expect(r.error.hint.includes(WARNING)).toBe(named);
        expect(r.error.details.unverified_pairs).toEqual(named ? [{ a: 'AD_REQUESTS', b: 'LINE_ITEM_ID' }] : undefined);
      },
    );

    it('add nothing to a refusal of a query that has none', async () => {
      const ctx = makeCtx({});
      ctx.client = { ...ctx.client, defineReport: async () => { throw new GamHttpError('defineReport', 400, undefined, ''); } };
      const r = await runReportTool.handler(
        runReportTool.input.parse({ dimensions: ['DATE'], metrics: ['IMPRESSIONS'], date_range: { start: '2026-09-01', end: '2026-09-07' } }),
        ctx,
      ) as any;
      expect(r.error.hint).not.toContain('unverified');
      expect(r.error.details).not.toHaveProperty('unverified_pairs');
    });
  });
});
