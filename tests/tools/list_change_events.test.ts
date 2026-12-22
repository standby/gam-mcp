import { describe, it, expect } from 'vitest';
import { listChangeEventsTool } from '../../src/tools/list_change_events.js';
import { createMockGamClient, type GAMClient, type MockState } from '../../src/gam-client.js';
import { createRestGamClient } from '../../src/gam-client-rest.js';
import { makeCtx } from '../helpers.js';

const NET = 'networks/11111';

const event = (id: number, over: Record<string, unknown> = {}) => ({
  name: `${NET}/changeEvents/${id}`,
  resourceType: 'ORDER',
  operationType: 'UPDATE',
  entityId: '5',
  changeTime: '2026-09-10T03:00:00Z',
  user: `${NET}/users/1`,
  ...over,
});

const RESOURCES: Record<string, Record<string, unknown>> = {
  [`${NET}/users/1`]: { displayName: 'Person One', email: 'one@example.com' },
  [`${NET}/users/2`]: { email: 'two@example.com' },
  [`${NET}/users/3`]: { displayName: 'three@example.com', email: 'three@example.com' },
};

// makeCtx: Asia/Tokyo, 2026-09-17 13:00 local.
function run(args: Record<string, unknown>, state: MockState = {}, over: Parameters<typeof makeCtx>[1] = {}) {
  const s = Object.assign(state, { resources: RESOURCES });
  const ctx = makeCtx({}, { client: createMockGamClient(s), ...over });
  return listChangeEventsTool.handler(listChangeEventsTool.input.parse(args), ctx) as Promise<any>;
}

describe('list_change_events', () => {
  it('sends the exact AIP-160 filter, with day bounds in the date time zone', async () => {
    const state: MockState = {};
    await run({
      resource_type: 'ORDER', operation_type: 'UPDATE', entity_id: 5,
      date_range: { start: '2026-09-01', end: '2026-09-07' },
    }, state);
    expect(state.listFilters).toEqual([
      'resourceType = ORDER AND operationType = UPDATE AND entityId = 5 AND ' +
      'changeTime >= "2026-08-31T15:00:00Z" AND changeTime < "2026-09-07T15:00:00Z"',
    ]);
  });

  it('sends no filter when no input restricts', async () => {
    const state: MockState = {};
    await run({}, state);
    expect(state.listFilters).toEqual([undefined]);
  });

  // Offsets differ on each side of the range, and on 2026-09-06 midnight does
  // not exist in America/Santiago: that day starts at 01:00 local.
  it.each([
    ['America/New_York', '2026-03-08', '2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z'],
    ['Asia/Kolkata', '2026-09-01', '2026-08-31T18:30:00Z', '2026-09-01T18:30:00Z'],
    ['America/Santiago', '2026-09-06', '2026-09-06T04:00:00Z', '2026-09-07T03:00:00Z'],
    ['America/Havana', '2026-11-01', '2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z'],
  ])('bounds a day in %s', async (timezone, day, from, to) => {
    const state: MockState = {};
    await run({ date_range: { start: day, end: day } }, state, { timezone, now: new Date('2026-12-01T12:00:00Z') });
    expect(state.listFilters).toEqual([`changeTime >= "${from}" AND changeTime < "${to}"`]);
  });

  it('allows a range ending today, and refuses one ending tomorrow', async () => {
    const state: MockState = {};
    const today = await run({ date_range: { start: '2026-09-17', end: '2026-09-17' } }, state);
    expect(today.error).toBeUndefined();
    const r = await run({ date_range: { start: '2026-09-17', end: '2026-09-18' } });
    expect(r.error.code).toBe('INVALID_DATE_RANGE');
    expect(r.error.details.reason).toMatch(/after today \(2026-09-17\)/);
  });

  it('returns events with user display names only, never an email', async () => {
    const state: MockState = { collections: { changeEvents: [
      event(1), event(2, { user: `${NET}/users/2` }), event(3, { user: `${NET}/users/3` }),
      event(4, { user: undefined }), event(5),
    ] } };
    const r = await run({}, state);
    expect(r.events[0]).toEqual({
      resource_type: 'ORDER', operation_type: 'UPDATE', entity_id: '5', change_time: '2026-09-10T03:00:00Z',
      user: 'Person One',
    });
    // No usable display name: the resource path stands.
    expect(r.events.map((e: any) => e.user))
      .toEqual(['Person One', `${NET}/users/2`, `${NET}/users/3`, null, 'Person One']);
    expect(JSON.stringify(r)).not.toContain('@');
    expect(r.warnings).toBeUndefined();
  });

  it('warns when a user cannot be fetched', async () => {
    const inner = createMockGamClient({ collections: { changeEvents: [event(1)] } });
    const client: GAMClient = { ...inner, getResource: async () => { throw new Error('throttled'); } };
    const r = await run({}, {}, { client });
    expect(r.events[0].user).toBe(`${NET}/users/1`);
    expect(r.warnings.join(' ')).toMatch(/1 user\(s\) could not be fetched/);
  });

  it.each([
    'person@example.com', 'networks/11111/users/person@example.com', 'networks/11111/users/1/person@example.com',
    'person@example.com/networks/11111/users/1',
  ])('gives no user for the reference %s, and neither looks it up nor repeats it', async (user) => {
    const inner = createMockGamClient({ collections: { changeEvents: [event(1, { user }), event(2, { user })] } });
    const looked: string[] = [];
    const logged: unknown[] = [];
    const log = (...a: unknown[]) => { logged.push(a); };
    const client: GAMClient = { ...inner, getResource: async (p) => { looked.push(p); throw new Error('boom'); } };
    const r = await run({}, {}, { client, logger: { debug: log, info: log, warn: log, error: log } });
    expect(r.events.map((e: any) => e.user)).toEqual([null, null]);
    expect(looked).toEqual([]);
    expect(r.warnings).toEqual(['2 event(s) name their user in an unexpected form, so their user is null.']);
    expect(JSON.stringify([r, logged])).not.toContain('@');
  });

  it('accepts the negative id of a user', async () => {
    const r = await run({}, { collections: { changeEvents: [event(1, { user: `${NET}/users/-1` })] } });
    expect(r.events[0].user).toBe(`${NET}/users/-1`);
    expect(r.warnings).toBeUndefined();
  });

  it('returns the dates it resolved, to page with', async () => {
    const state: MockState = { collections: { changeEvents: [event(1), event(2)] } };
    const first = await run({ date_range: { relative: 'last_7_days' }, limit: 1 }, state);
    expect(first.date_range).toEqual({ start: '2026-09-10', end: '2026-09-16' });
    expect(first.warnings.join(' ')).toMatch(/date_range/);
    // The next day, the returned dates still send the same filter.
    await run({ date_range: first.date_range, limit: 1, page_token: first.next_page_token }, state,
      { now: new Date('2026-09-18T04:00:00Z') });
    expect(state.listFilters![1]).toBe(state.listFilters![0]);
    expect(listChangeEventsTool.input.shape.page_token.description).toMatch(/date_range.*returned/);
    expect((await run({})).date_range).toBeUndefined();
  });

  it('refuses an entity_id that is not a safe integer', () => {
    const ok = (entity_id: number) => listChangeEventsTool.input.safeParse({ entity_id }).success;
    expect([ok(Number.MAX_SAFE_INTEGER), ok(-Number.MAX_SAFE_INTEGER), ok(2 ** 53), ok(-(2 ** 53))])
      .toEqual([true, true, false, false]);
  });

  it('keeps an address in a GAM error body out of the error and the logs', async () => {
    const body = (status: string) => JSON.stringify({ error: { status, message: 'no access for person@example.com here' } });
    const logged: unknown[] = [];
    const log = (...a: unknown[]) => { logged.push(a); };
    const logger = { debug: log, info: log, warn: log, error: log };
    const rest = (answer: (url: string) => Response) => createRestGamClient({
      networkCode: '11111', fetchImpl: (async (url: string) => answer(url)) as unknown as typeof fetch,
    });

    const refused = await run({}, {}, {
      client: rest(() => new Response(body('INVALID_ARGUMENT'), { status: 400 })), logger,
    });
    expect(refused.error.details.reason).toMatch(/no access for \[redacted email\] here/);

    const denied = await run({}, {}, {
      logger,
      client: rest((url) => url.includes('/users/')
        ? new Response(body('PERMISSION_DENIED'), { status: 403 })
        : new Response(JSON.stringify({ changeEvents: [event(1)] }))),
    });
    expect(denied.events[0].user).toBe(`${NET}/users/1`);
    expect(JSON.stringify(logged)).toContain('getResource 403 PERMISSION_DENIED');
    expect(JSON.stringify(logged)).not.toContain('no access');
    expect(JSON.stringify([refused, denied, logged])).not.toContain('person@');
  });

  it('pages', async () => {
    const state: MockState = { collections: { changeEvents: [event(1), event(2, { entityId: '6' })] } };
    const first = await run({ limit: 1 }, state);
    expect(first).toMatchObject({ total_size: 2, truncated: true });
    expect(first.warnings.join(' ')).toMatch(/next_page_token/);
    const second = await run({ limit: 1, page_token: first.next_page_token }, state);
    expect(second.events.map((e: any) => e.entity_id)).toEqual(['6']);
    expect(second).toMatchObject({ truncated: false, next_page_token: null });
  });

  it('reports no events as an empty list, not an error', async () => {
    const r = await run({ resource_type: 'LABEL' });
    expect(r.events).toEqual([]);
    expect(r.summary).toMatch(/^0 change event/);
  });

  it('returns the GAM error for a refused filter, without retrying a wider one', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'bad filter here' } }), { status: 400 });
    }) as unknown as typeof fetch;
    const r = await run({ resource_type: 'ORDER' }, {}, { client: createRestGamClient({ networkCode: '11111', fetchImpl }) });
    expect(r.error.details.reason).toMatch(/400 INVALID_ARGUMENT.*bad filter here/);
    expect(urls).toHaveLength(1);
  });

  it('bounds its inputs', () => {
    const ok = (a: Record<string, unknown>) => listChangeEventsTool.input.safeParse(a).success;
    expect(listChangeEventsTool.input.parse({}).limit).toBe(100);
    expect([ok({ limit: 1000 }), ok({ limit: 1001 }), ok({ resource_type: 'UNSPECIFIED' }), ok({ operation_type: 'DELETE' })])
      .toEqual([true, false, false, true]);
  });

  it('says what change history cannot tell', () => {
    expect(listChangeEventsTool.description).toMatch(/no before\/after values/);
    expect(listChangeEventsTool.description).toMatch(/pricing rules and yield groups are not covered/i);
    expect(listChangeEventsTool.description).toContain('describe_pricing_rules update_time');
  });
});
