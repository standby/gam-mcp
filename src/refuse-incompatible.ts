import { gamError, isGamError, type GamErrorEnvelope } from './errors.js';
import type { GAMClient, ReportQuery } from './gam-client.js';
import { candidatesOf, makeKvResolver, parseKvPair } from './kv-rewrite.js';
import { findIncompatibilities } from './schema.js';
import { MEASURED_REJECTIONS } from './schema-overrides.js';

const KV_FIELDS = new Set(['KEY_VALUES_NAME', 'KEY_VALUES_ID']);
// GAM has ten custom dimension slots, so more key IDs could not be used at once.
const MAX_KEY_LOOKUPS = 10;

type Pair = { a: string; b: string };

const isMeasured = ({ a, b }: Pair) =>
  MEASURED_REJECTIONS.some(([d, m]) => (a === d && b === m) || (a === m && b === d));

const listed = (pairs: Pair[]) => pairs.map((c) => `${c.a} with ${c.b}`).join('; ');

const unverifiedText = (pairs: Pair[]) =>
  `GAM may refuse this: ${listed(pairs)} is on an older, unverified incompatibility list.`;

const unverifiedPairs = (q: ReportQuery) => findIncompatibilities(q).filter((c) => !isMeasured(c));

// The warning for a query holding pairs that are listed but not measured. Such
// a query is sent as asked.
export function unverifiedWarnings(q: ReportQuery): string[] {
  const pairs = unverifiedPairs(q);
  return pairs.length > 0 ? [unverifiedText(pairs)] : [];
}

// When GAM refuses a query, the unverified pairs in it are the likely reason.
export function nameUnverifiedPairs<T extends object>(q: ReportQuery, result: T): T | GamErrorEnvelope {
  if (!isGamError(result) || result.error.code !== 'REQUEST_REJECTED') return result;
  const pairs = unverifiedPairs(q);
  if (pairs.length === 0) return result;
  const { hint, details } = result.error;
  return {
    error: { ...result.error, hint: `${hint} ${unverifiedText(pairs)}`, details: { ...details, unverified_pairs: pairs } },
  };
}

// The distinct keys a KEY_VALUES_NAME filter's values name.
const keysOf = (f: NonNullable<ReportQuery['filters']>[number]): string[] =>
  [...new Set([f.value].flat().flatMap((v) => parseKvPair(String(v))?.key ?? []))];

// The refusal for a query holding a pair GAM was measured to reject, or null.
// Every tool that takes dimensions, metrics or filter fields from its caller
// asks this before a report is defined. The query is never changed to fit.
// With a client, the keys named by KEY_VALUES_NAME filters are looked up so
// the caller can move them to a custom dimension.
export async function refuseIncompatible(q: ReportQuery, client?: GAMClient): Promise<GamErrorEnvelope | null> {
  const all = findIncompatibilities(q);
  const conflicts = all.filter(isMeasured);
  if (conflicts.length === 0) return null;
  const involved = new Set(conflicts.flatMap((c) => [c.a, c.b]));

  const hints: string[] = [];
  if ([...involved].some((f) => KV_FIELDS.has(f))) {
    hints.push(
      'Instead of the key-value field, use run_report with CUSTOM_DIMENSION_<N>_VALUE as the dimension or filter ' +
      "field and the custom targeting key's ID at custom_dimension_key_ids[N]; filter values are then the value " +
      'alone, without "key=".',
    );
  }

  // Every metric with a measured rejection rejects KEY_VALUES_NAME too, so a
  // filter on it is always part of the refusal.
  const keys = [...new Set((q.filters ?? []).filter((f) => f.field === 'KEY_VALUES_NAME').flatMap(keysOf))];
  // Values of one filter are alternatives unless it excludes them.
  const eitherKey = (q.filters ?? []).some(
    (f) => f.field === 'KEY_VALUES_NAME' && f.op !== '!=' && f.op !== 'NOT_CONTAINS' && keysOf(f).length > 1,
  );
  if (eitherKey) {
    hints.push(
      'A key-value filter over several keys keeps rows matching any of them, but filters on separate custom ' +
      'dimensions must all match: run one report per key instead.',
    );
  }
  const found = client && keys.length > 0
    ? await Promise.all(keys.slice(0, MAX_KEY_LOOKUPS).map((key) => lookUp(client, key)))
    : undefined;
  if (found) {
    hints.push('details.custom_targeting_keys shows what looking up the keys in your filters found.');
    if (keys.length > MAX_KEY_LOOKUPS) {
      hints.push(`Only the first ${MAX_KEY_LOOKUPS} of ${keys.length} keys were looked up.`);
    }
  }

  // Unverified pairs count here: their metrics are not ones to recommend.
  const clean = q.metrics.filter((m) => !all.some((c) => c.a === m || c.b === m));
  hints.push(
    clean.length > 0
      ? `Requested metrics with no recorded conflict: ${clean.join(', ')}.`
      : 'No requested metric is free of a conflict.',
    'Otherwise remove one side of each pair, or split them into separate reports.',
  );

  return gamError('INVALID_INPUT', {
    reason: `GAM cannot combine these in one report: ${listed(conflicts)}`,
    hint: hints.join(' '),
    conflicts,
    ...(found && { custom_targeting_keys: found }),
  });
}

// A failed or unsettled lookup is reported beside the refusal, never in place of it.
async function lookUp(client: GAMClient, key: string): Promise<Record<string, unknown>> {
  try {
    const match = await makeKvResolver(client)(key);
    if (!match) return { key, unresolved: 'no custom targeting key has this name' };
    if ('ambiguous' in match) return { key, candidates: candidatesOf(match.ambiguous) };
    return { key, custom_targeting_key_id: match.id };
  } catch {
    return { key, unresolved: 'the lookup failed' };
  }
}
