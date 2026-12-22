// What the config tools share: fetching a collection by ids or by list filter,
// reporting on lookups and paging, and reading google.type.Money.
import { gamError, type GamErrorEnvelope } from './errors.js';
import type { ToolContext } from './report-tool-builder.js';

type ListQuery = { ids?: number[]; query?: string; status?: string; limit: number; page_token?: string };

// ids name their resources outright, so a list filter or token beside them
// would be ignored.
export function exclusivityError(input: Omit<ListQuery, 'limit'>): GamErrorEnvelope | null {
  if (!input.ids || (input.query === undefined && input.status === undefined && input.page_token === undefined)) {
    return null;
  }
  return gamError('INVALID_INPUT', {
    reason: 'ids cannot be combined with query, status or page_token',
    hint: 'Pass ids alone to describe specific resources, or query/status alone to list.',
  });
}

// The AIP-160 filter for a list call, or undefined for everything.
export function listFilter(q: { query?: string; status?: string }): string | undefined {
  const clauses = [
    ...(q.query !== undefined ? [`displayName:${JSON.stringify(q.query)}`] : []),
    ...(q.status !== undefined ? [`status = ${q.status}`] : []),
  ];
  return clauses.length ? clauses.join(' AND ') : undefined;
}

// The resources of one collection with these ids, and the ids GAM has none
// for. Any other failure throws.
export async function fetchByIds(
  ctx: ToolContext,
  collection: string,
  ids: number[],
): Promise<{ items: Record<string, unknown>[]; notFound: number[] }> {
  // RESOLVE_BATCH-sized waves, like resolvePaths: 50 GETs at once get throttled.
  const fetched: { id: number; raw: Record<string, unknown> | null }[] = [];
  for (let i = 0; i < ids.length; i += 20) {
    fetched.push(...await Promise.all(ids.slice(i, i + 20)
      .map(async (id) => ({ id, raw: await ctx.client.getResource(`${collection}/${id}`) }))));
  }
  return {
    items: fetched.flatMap((f) => (f.raw ? [f.raw] : [])),
    notFound: fetched.filter((f) => f.raw === null).map((f) => f.id),
  };
}

export async function fetchIdsOrList(
  ctx: ToolContext,
  collection: string,
  input: ListQuery,
): Promise<{ items: Record<string, unknown>[]; notFound: number[]; totalSize?: number; nextPageToken?: string }> {
  if (input.ids) return fetchByIds(ctx, collection, input.ids);
  const listed = await ctx.client.listResources(collection, {
    filter: listFilter(input),
    limit: input.limit,
    pageToken: input.page_token,
  });
  return { ...listed, notFound: [] };
}

// The warning for resource paths whose lookup failed.
export function failedLookupWarning(failed: number, what = 'resource'): string {
  return `${failed} ${what} path(s) could not be fetched (rate limit or permission), so their labels fall back to ` +
    'the raw resource path. Those labels are unknown, not absent — re-run for complete output.';
}

export function resolutionOf(referenced: number, resolved: number, failed: number) {
  return { referenced, resolved, missing: referenced - resolved - failed, failed };
}

// The paging fields of a list call; a call by ids has none.
export function pagingFields(ids: number[] | undefined, totalSize: number | undefined, nextPageToken: string | undefined) {
  return ids ? {} : {
    ...(totalSize !== undefined && { total_size: totalSize }),
    truncated: nextPageToken !== undefined,
    next_page_token: nextPageToken ?? null,
  };
}

// google.type.Money as a decimal. proto3 JSON omits a zero field, so inside a
// present amount a missing units or nanos IS zero. A missing amount is
// unknown, and stays null.
export function moneyOf(value: unknown): { amount: number | null; currencyCode: string | null } {
  const money = value as { currencyCode?: unknown; units?: string | number; nanos?: number } | undefined;
  return {
    amount: money ? Number(money.units ?? 0) + (money.nanos ?? 0) / 1e9 : null,
    currencyCode: typeof money?.currencyCode === 'string' ? money.currencyCode : null,
  };
}
