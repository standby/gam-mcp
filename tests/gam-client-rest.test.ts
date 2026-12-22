import { describe, it, expect, vi } from 'vitest';
import { createRestGamClient, withRetries } from '../src/gam-client-rest.js';
import type { GamHttpError } from '../src/gam-client.js';
import { createFakeGam } from './fake-gam.js';
import { definitionFor } from './helpers.js';
import { definitionHash, reportName } from '../src/report-key.js';

describe('REST GAM client', () => {
  it('listEntities GETs the right path and maps fields', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = typeof url === 'string' ? url : url.toString();
      expect(u).toContain('/networks/12345/orders');
      return new Response(JSON.stringify({
        orders: [
          { orderId: '111', name: 'Order A' },
          { orderId: '222', name: 'Order B' },
        ],
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listEntities({ entity_type: 'order' });
    expect(r).toEqual([
      { id: 111, name: 'Order A' },
      { id: 222, name: 'Order B' },
    ]);
  });

  it('listEntities carries status and parentAdUnit for ad_unit only (find_unused_ad_units needs them)', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/adUnits')) {
        return new Response(JSON.stringify({
          adUnits: [
            { adUnitId: '1', displayName: 'Parent', status: 'ACTIVE', name: 'networks/12345/adUnits/1' },
            {
              adUnitId: '2',
              displayName: 'Child',
              status: 'ACTIVE',
              parentAdUnit: 'networks/12345/adUnits/1',
              name: 'networks/12345/adUnits/2',
            },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        orders: [{ orderId: '1', displayName: 'Order A', status: 'ACTIVE' }],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });

    const adUnits = await client.listEntities({ entity_type: 'ad_unit' });
    expect(adUnits).toEqual([
      { id: 1, name: 'Parent', status: 'ACTIVE' },
      { id: 2, name: 'Child', status: 'ACTIVE', parentAdUnit: 'networks/12345/adUnits/1' },
    ]);

    // Other entity types keep the old id/name/displayName-only shape --
    // `status` on the raw order is dropped, not carried through.
    const orders = await client.listEntities({ entity_type: 'order' });
    expect(orders).toEqual([{ id: 1, name: 'Order A' }]);
  });

  it('defineReport POSTs exactly the definition it is given; runReport POSTs :run', async () => {
    const gam = createFakeGam();
    const client = createRestGamClient({ networkCode: '1234', fetchImpl: gam.fetch });
    const definition = definitionFor(
      { dimensions: ['ADVERTISER_NAME'], metrics: ['IMPRESSIONS'] },
      { start: '2026-04-01', end: '2026-04-29' },
    );
    const { report } = await client.defineReport(definition);
    expect(report).toBe('networks/1234/reports/1');
    expect(gam.requests.at(-1)).toEqual({
      method: 'POST',
      path: 'networks/1234/reports',
      body: { displayName: reportName(definitionHash(definition)), reportDefinition: definition },
    });
    const { operation } = await client.runReport(report);
    expect(operation).toBe('networks/1234/operations/reports/runs/1');
    expect(gam.requests.at(-1)).toEqual({ method: 'POST', path: `${report}:run`, body: {} });
  });

  it('listEntities query emits AIP-160 has-operator on displayName (no CONTAINS keyword)', async () => {
    // Regression: previous wire shape was `name:CONTAINS:"foo"` which GAM
    // rejects as a parse error — the Reports API has a CONTAINS enum, but
    // list filters do not, and `name` is the resource path, not the
    // user-visible label. The fix uses `displayName:"foo"` (has-operator).
    let capturedUrl = '';
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response(JSON.stringify({ orders: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    await client.listEntities({ entity_type: 'order', query: 'back_to_school_2026' });
    // Decode the filter param off the URL and assert exact shape.
    const params = new URL(capturedUrl).searchParams;
    expect(params.get('filter')).toBe('displayName:"back_to_school_2026"');
    expect(params.get('filter')).not.toMatch(/CONTAINS/);
  });

  it('listEntities pages through GAM transparently up to limit', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      calls++;
      const u = String(url);
      // Page 1: 200 items + nextPageToken
      if (calls === 1) {
        expect(u).not.toContain('pageToken=');
        return new Response(JSON.stringify({
          orders: Array.from({ length: 200 }, (_, i) => ({ orderId: String(i + 1), displayName: `O${i + 1}` })),
          nextPageToken: 'tok-2',
        }), { status: 200 });
      }
      // Page 2: 50 items, no nextPageToken
      expect(u).toContain('pageToken=tok-2');
      return new Response(JSON.stringify({
        orders: Array.from({ length: 50 }, (_, i) => ({ orderId: String(201 + i), displayName: `O${201 + i}` })),
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listEntities({ entity_type: 'order', limit: 250 });
    expect(r.length).toBe(250);
    expect(r[0].id).toBe(1);
    expect(r[249].id).toBe(250);
    expect(calls).toBe(2);
  });

  it('withRetries retries on 429 then succeeds, surfaces non-retryable 4xx immediately', async () => {
    let calls = 0;
    const flakyFetch = (async () => {
      calls++;
      if (calls === 1) return new Response('quota', { status: 429 });
      if (calls === 2) return new Response('ok', { status: 200 });
      throw new Error('unexpected call');
    }) as unknown as typeof fetch;
    const wrapped = withRetries(flakyFetch, { baseDelayMs: 1, maxAttempts: 3 });
    const res = await wrapped('https://example.test');
    expect(res.status).toBe(200);
    expect(calls).toBe(2);

    let calls404 = 0;
    const notFoundFetch = (async () => {
      calls404++;
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;
    const wrapped404 = withRetries(notFoundFetch, { baseDelayMs: 1, maxAttempts: 3 });
    const res404 = await wrapped404('https://example.test');
    expect(res404.status).toBe(404);
    expect(calls404).toBe(1); // 4xx (not 429) is not retried
  });

  it('listEntities supports custom_targeting_key path, exposing both adTagName (as name) and displayName', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain('/networks/12345/customTargetingKeys');
      return new Response(JSON.stringify({
        customTargetingKeys: [
          { customTargetingKeyId: '111', adTagName: 'channel_id', displayName: 'Channel ID', name: 'networks/12345/customTargetingKeys/111' },
          { customTargetingKeyId: '222', adTagName: 'tier',       displayName: 'Tier',       name: 'networks/12345/customTargetingKeys/222' },
          // older fixtures without adTagName still resolve cleanly (fallback to displayName).
          { customTargetingKeyId: '333', displayName: 'section',  name: 'networks/12345/customTargetingKeys/333' },
        ],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listEntities({ entity_type: 'custom_targeting_key' });
    expect(r).toEqual([
      { id: 111, name: 'channel_id', displayName: 'Channel ID' },
      { id: 222, name: 'tier',       displayName: 'Tier' },
      // adTagName missing → name = displayName, displayName field omitted (would be redundant).
      { id: 333, name: 'section' },
    ]);
  });

  it('listEntities match="exact" on custom_targeting_key uses `name = "..."` filter (GAM rejects substring on this attribute)', async () => {
    let capturedFilter: string | null = null;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      capturedFilter = new URL(String(url)).searchParams.get('filter');
      return new Response(JSON.stringify({ customTargetingKeys: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    await client.listEntities({
      entity_type: 'custom_targeting_key',
      query: 'channel_id',
      match: 'exact',
    });
    expect(capturedFilter).toBe('name = "channel_id"');
  });

  it('listEntities by ids uses per-id direct GETs, never a list filter', async () => {
    // Regression: previous wire shape filtered with
    // `customTargetingKeyId=<n>` which GAM rejects ("Field is not supported
    // for filtering"). Fix routes by-id lookups for this resource through
    // GET /networks/{n}/customTargetingKeys/{id}.
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      seen.push(u);
      // No URL we hit should construct a list filter for this resource.
      expect(u).not.toContain('filter=');
      if (u.endsWith('/customTargetingKeys/11002726')) {
        return new Response(JSON.stringify({
          customTargetingKeyId: '11002726',
          adTagName: 'main_category_id',
          displayName: 'Main Category ID',
          name: 'networks/12345/customTargetingKeys/11002726',
        }), { status: 200 });
      }
      if (u.endsWith('/customTargetingKeys/11002727')) {
        return new Response(JSON.stringify({
          customTargetingKeyId: '11002727',
          adTagName: 'section',
          displayName: 'Section',
          name: 'networks/12345/customTargetingKeys/11002727',
        }), { status: 200 });
      }
      // 404s drop silently (resource deleted between list and get).
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listEntities({
      entity_type: 'custom_targeting_key',
      ids: [11002726, 11002727, 99999],
    });
    expect(r).toEqual([
      { id: 11002726, name: 'main_category_id', displayName: 'Main Category ID' },
      { id: 11002727, name: 'section', displayName: 'Section' },
    ]);
    expect(seen).toHaveLength(3);
  });

  // GAM answers `?filter=lineItemId=<n>` with
  // `400 Field lineItemId is not supported for filtering.` — same for adUnits,
  // placements and customTargetingKeys. Only companies/orders accept it, which
  // is not worth a second code path, so every type takes the direct-GET route.
  it.each([
    ['line_item', 'lineItems', 'lineItemId'],
    ['ad_unit', 'adUnits', 'adUnitId'],
    ['placement', 'placements', 'placementId'],
    ['order', 'orders', 'orderId'],
  ] as const)('listEntities by ids for %s GETs each id directly', async (entity_type, collection, idField) => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      seen.push(u);
      // A list filter here would 400 against the live API.
      expect(u).not.toContain('filter=');
      const id = u.split('/').pop();
      return new Response(JSON.stringify({
        [idField]: id,
        displayName: `Entity ${id}`,
        name: `networks/12345/${collection}/${id}`,
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listEntities({ entity_type, ids: [111, 222] });
    expect(seen).toEqual([
      `https://admanager.googleapis.com/v1/networks/12345/${collection}/111`,
      `https://admanager.googleapis.com/v1/networks/12345/${collection}/222`,
    ]);
    expect(r).toEqual([
      { id: 111, name: 'Entity 111' },
      { id: 222, name: 'Entity 222' },
    ]);
  });

  it('getResource returns the raw resource and null on 404', async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      seen.push(u);
      if (u.endsWith('/lineItems/1')) {
        return new Response(JSON.stringify({ name: 'networks/12345/lineItems/1', status: 'DELIVERING' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    expect(await client.getResource('lineItems/1')).toEqual({
      name: 'networks/12345/lineItems/1',
      status: 'DELIVERING',
    });
    // Absolute resource names (the shape GAM embeds inside targeting) are not
    // re-prefixed with the network path.
    expect(await client.getResource('networks/12345/customTargetingValues/9')).toBeNull();
    expect(seen).toEqual([
      'https://admanager.googleapis.com/v1/networks/12345/lineItems/1',
      'https://admanager.googleapis.com/v1/networks/12345/customTargetingValues/9',
    ]);
  });

  it('listEntities substring query on custom_targeting_key auto-retries with `name = "..."` after a 400 parse error', async () => {
    // GAM may reject `displayName:"<key>"` substring on this resource. The
    // REST client falls back to exact-equality on `name` so the call
    // succeeds without the caller knowing.
    let calls = 0;
    const seenFilters: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      calls++;
      const u = String(url);
      const f = new URL(u).searchParams.get('filter') ?? '';
      seenFilters.push(f);
      if (calls === 1) {
        // First attempt: substring. GAM rejects.
        expect(f).toBe('displayName:"main_category_id"');
        return new Response('{"error":{"code":400,"message":"Filter failed to parse"}}', { status: 400 });
      }
      // Second attempt: exact equality on `name`. GAM accepts.
      expect(f).toBe('name = "main_category_id"');
      return new Response(JSON.stringify({
        customTargetingKeys: [{
          customTargetingKeyId: '11002726',
          adTagName: 'main_category_id',
          displayName: 'Main Category ID',
          name: 'networks/12345/customTargetingKeys/11002726',
        }],
      }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listEntities({
      entity_type: 'custom_targeting_key',
      query: 'main_category_id',
    });
    expect(calls).toBe(2);
    expect(r).toEqual([
      { id: 11002726, name: 'main_category_id', displayName: 'Main Category ID' },
    ]);
  });

  it('listEntities match="exact" on entities other than custom_targeting_key falls back to `displayName = "..."`', async () => {
    let capturedFilter: string | null = null;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      capturedFilter = new URL(String(url)).searchParams.get('filter');
      return new Response(JSON.stringify({ orders: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    await client.listEntities({ entity_type: 'order', query: 'Q1 Brand', match: 'exact' });
    expect(capturedFilter).toBe('displayName = "Q1 Brand"');
  });
});

describe('listResources', () => {
  it('pages with one pageSize and the filter, never trims, and keeps GAM\'s totalSize', async () => {
    const urls: URL[] = [];
    let n = 0;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      const u = new URL(String(url));
      urls.push(u);
      const size = Number(u.searchParams.get('pageSize'));
      const pricingRules = Array.from({ length: size }, () => ({ name: `networks/12345/pricingRules/${++n}` }));
      return new Response(JSON.stringify({ pricingRules, nextPageToken: `p${n}`, totalSize: 999 }), { status: 200 });
    });
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    // 450 = two full pages of 200; a third page would overshoot, so it stops with a token.
    const r = await client.listResources('pricingRules', { filter: 'status = ACTIVE', limit: 450 });
    expect(r.items).toHaveLength(400);
    expect(r.totalSize).toBe(999);
    expect(r.nextPageToken).toBe('p400');
    expect(urls.map((u) => u.pathname)).toEqual(['/v1/networks/12345/pricingRules', '/v1/networks/12345/pricingRules']);
    expect(urls.map((u) => [u.searchParams.get('pageSize'), u.searchParams.get('filter')]))
      .toEqual([['200', 'status = ACTIVE'], ['200', 'status = ACTIVE']]);
  });

  it('uses pages of 1,000 only for a limit above 1,000, so no smaller list gets shorter', async () => {
    const walk = async (limit: number, total: number, page = Infinity) => {
      const sizes: number[] = [];
      const client = createRestGamClient({ networkCode: '12345', fetchImpl: vi.fn(async (url: string | URL | Request) => {
        const { searchParams } = new URL(String(url));
        const [size, from] = [Number(searchParams.get('pageSize')), Number(searchParams.get('pageToken') ?? 0)];
        sizes.push(size);
        const end = Math.min(total, from + Math.min(size, page));
        return new Response(JSON.stringify({
          adUnits: Array.from({ length: end - from }, (_, i) => ({ name: `u${from + i}` })),
          ...(end < total && { nextPageToken: String(end) }),
        }), { status: 200 });
      }) });
      const { items, nextPageToken } = await client.listResources('adUnits', { limit });
      return { sizes, count: new Set(items.map((u) => u.name)).size, nextPageToken };
    };
    expect(await walk(1000, 5000)).toEqual({ sizes: Array(5).fill(200), count: 1000, nextPageToken: '1000' });
    expect(await walk(100_000, 2500)).toEqual({ sizes: [1000, 1000, 1000], count: 2500, nextPageToken: undefined });
    expect(await walk(3000, 3001)).toEqual({ sizes: [1000, 1000, 1000], count: 3000, nextPageToken: '3000' });
    // Pages shorter than asked for do not end the walk early.
    expect(await walk(100_000, 900, 300)).toEqual({ sizes: [1000, 1000, 1000], count: 900, nextPageToken: undefined });
  });

  it('throws GamHttpError naming the collection on a non-2xx answer', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"error":{"status":"PERMISSION_DENIED"}}', { status: 403 }));
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    await expect(client.listResources('pricingRules', { limit: 10 }))
      .rejects.toMatchObject({ call: 'listResources(pricingRules)', status: 403, gamStatus: 'PERMISSION_DENIED' });
  });

  it('starts from the page token it is given', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      expect(new URL(String(url)).searchParams.get('pageToken')).toBe('p7');
      return new Response(JSON.stringify({ pricingRules: [{ name: 'networks/12345/pricingRules/8' }] }), { status: 200 });
    });
    const client = createRestGamClient({ networkCode: '12345', fetchImpl });
    const r = await client.listResources('pricingRules', { limit: 10, pageToken: 'p7' });
    expect(r.items).toHaveLength(1);
    expect(r.nextPageToken).toBeUndefined();
  });
});

describe('a response that is not JSON', () => {
  // A JSON parse error quotes the text around it, and a resource can hold
  // partner credentials or an email address.
  it('raises an error that quotes none of the body', async () => {
    const fetchImpl = (async () => new Response('{"a": secret-value', { status: 200 })) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '1234', fetchImpl });
    const e = await client.getResource('yieldGroups/1').catch((x: Error) => x);
    expect((e as Error).message).toBe('GAM answered with a body that is not valid JSON');
  });
});

describe('email addresses in a GAM error body', () => {
  const failure = async (body: string) => {
    const fetchImpl = (async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '1234', fetchImpl });
    return await client.getResource('users/1').catch((e: unknown) => e) as GamHttpError;
  };

  it.each([
    "o'brien+ads@mail.example.co", 'person@localhost', 'person%40example.com', 'person\\u0040example.com',
    'first\\u002btag@example.com', 'first\\u002Btag\\u0040example.com', 'person%2540example.com', 'person&#64;example.com',
    'person&#x40;example.com',
    'person\\\\u0040example.com', 'person%252540example.com', 'person&#064;example.com', 'person&#x040;example.com',
    'person&commat;example.com', 'first\\\\u002btag@example.com', 'o\\u0027brien@example.com', 'o\\\\u0027brien@example.com',
  ])('are redacted: %s', async (address) => {
    const e = await failure(`bad user "${address}" in networks/1234/users/${address} here`);
    expect(e.detail).toBe('bad user "[redacted email]" in networks/1234/users/[redacted email] here');
    expect(e.message).toBe(`getResource 400: ${e.detail}`);
  });

  it('are redacted before the body is cut, leaving no part of one', async () => {
    const e = await failure(`${'x'.repeat(490)} person@example.com`);
    expect(e.detail).toHaveLength(500);
    expect(e.detail).not.toContain('person');
  });
});

describe('redaction cost and operation errors', () => {
  it.each([
    ['a long word', 'a'], ['escapes', '\\u002b'], ['near-escapes', '\\u002'], ['at signs', 'a@'], ['entities', '&#6'], ['percents', '%254'],
    ['backslashes', '\\'], ['words', 'word '],
  ])('a 1 MB body of %s is redacted quickly', async (_, unit) => {
    const body = unit.repeat(Math.ceil(1_000_000 / unit.length));
    const fetchImpl = (async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
    const started = Date.now();
    await createRestGamClient({ networkCode: '1234', fetchImpl }).getResource('users/1').catch(() => {});
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('a 1 MB JSON body with a long reason is redacted quickly', async () => {
    const body = JSON.stringify({ error: {
      status: 'INVALID_ARGUMENT', message: 'a'.repeat(500_000),
      details: [{ fieldViolations: [{ description: 'a'.repeat(500_000) }] }],
    } });
    const fetchImpl = (async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
    const started = Date.now();
    await createRestGamClient({ networkCode: '1234', fetchImpl }).getResource('users/1').catch(() => {});
    expect(Date.now() - started).toBeLessThan(500);
  });

  // A long address shrinks to almost nothing when redacted, which brings the end
  // of what is scanned into what is kept. The bound must not leave half of the
  // address it falls in.
  it.each(['@', '%40', '&#64;', '\\u0040', '&commat;'])('leaves no part of an address the bound falls in (%s)', async (at) => {
    for (let pad = 3_960; pad < 4_000; pad++) {
      const body = `a${at}${'d'.repeat(pad)} secretname${at}example.com tail`;
      const fetchImpl = (async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
      const e = await createRestGamClient({ networkCode: '1234', fetchImpl }).getResource('users/1').catch((x: unknown) => x) as GamHttpError;
      expect(e.detail).not.toContain('secr');
    }
  });

  it('an operation error message is redacted', async () => {
    const fetchImpl = (async () => new Response(
      JSON.stringify({ done: true, error: { message: 'no access for person@example.com' } }), { status: 200 },
    )) as unknown as typeof fetch;
    const client = createRestGamClient({ networkCode: '1234', fetchImpl });
    expect(await client.pollOperation('networks/1234/operations/reports/runs/1'))
      .toEqual({ state: 'failed', reason: 'no access for [redacted email]' });
  });
});

describe('the useful part of a long GAM error body', () => {
  const body = (details: unknown) => JSON.stringify(
    { error: { code: 400, message: 'An error has occurred. '.repeat(30), status: 'INVALID_ARGUMENT', details } }, null, 2,
  );
  const failure = async (text: string) => {
    const fetchImpl = (async () => new Response(text, { status: 400 })) as unknown as typeof fetch;
    return await createRestGamClient({ networkCode: '1234', fetchImpl }).getResource('users/1').catch((e: unknown) => e) as GamHttpError;
  };

  it('leads with the ErrorInfo reason and the field violations, redacted and cut', async () => {
    const text = body([
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SYNTHETIC_REASON', domain: 'example.com' },
      null,
      { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [
        { field: 'report.report_definition', description: 'Field A cannot go with field B.' },
        null,
        { field: 'x', description: 'Ask person@example.com.' },
      ] },
    ]);
    const e = await failure(text);
    expect(e.detail.startsWith('SYNTHETIC_REASON; Field A cannot go with field B.; Ask [redacted email] {')).toBe(true);
    expect(e.detail).toHaveLength(500);
    expect(e.gamStatus).toBe('INVALID_ARGUMENT');
  });

  it('redacts an escaped address in a reason and in its copy in the body', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ error: {
      details: [{ fieldViolations: [{ description: 'Ask person\\u0040example.com.' }] }],
    } }), { status: 400 })) as unknown as typeof fetch;
    const e = await createRestGamClient({ networkCode: '1234', fetchImpl }).getResource('users/1').catch((x: unknown) => x) as GamHttpError;
    expect(e.detail).not.toContain('person');
    expect(e.detail.match(/\[redacted email\]/g)).toHaveLength(2);
  });

  it.each([['none', undefined], ['not a list', 'x'], ['without either', [{ other: 1 }]]])(
    'is the body itself when details are %s', async (_, details) => {
      const text = body(details);
      expect((await failure(text)).detail).toBe(text.slice(0, 500));
    },
  );

  it('fills in %network_code% only in strings that are resource paths', async () => {
    const text = 'see networks/%network_code%/bidders/7';
    const client = createRestGamClient({ networkCode: '12345', fetchImpl: vi.fn(async () => new Response(JSON.stringify({
      pricingRules: [{ displayName: text, bidders: ['networks/%network_code%/bidders/7'] }],
    }), { status: 200 })) });
    const { items } = await client.listResources('pricingRules', { limit: 10 });
    expect(items).toEqual([{ displayName: text, bidders: ['networks/12345/bidders/7'] }]);
  });
});
