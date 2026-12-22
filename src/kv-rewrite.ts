import type { Entity, GAMClient } from './gam-client.js';
import { gamError, type GamErrorEnvelope } from './errors.js';

// Key-value helpers: parsing `key=value` and resolving a key name to its ID.

// Parses `<key>=<value>` → { key, value }. Trims
// whitespace and rejects strings without an `=` since CUSTOM_DIMENSION needs
// both halves.
export function parseKvPair(s: string): { key: string; value: string } | null {
  const idx = s.indexOf('=');
  if (idx <= 0 || idx === s.length - 1) return null;
  const key = s.slice(0, idx).trim();
  const value = s.slice(idx + 1).trim();
  if (!key || !value) return null;
  return { key, value };
}

// An entity a name could mean, as AMBIGUOUS_NAME lists it.
export type Candidate = { id: number; name: string; displayName?: string };

export function candidatesOf(entities: Entity[]): Candidate[] {
  return entities.map((e) => ({
    id: e.id,
    name: e.name,
    ...(e.displayName !== undefined && e.displayName !== e.name && { displayName: e.displayName }),
  }));
}

// The error for a name that matches more than one entity (spec §3.3).
export function ambiguousName(entityType: string, query: string, entities: Entity[], hint: string): GamErrorEnvelope {
  return gamError('AMBIGUOUS_NAME', { entity_type: entityType, query, candidates: candidatesOf(entities), hint });
}

export const AMBIGUOUS_KEY_HINT =
  'Pick a key from details.candidates and pass its ID: run_report with custom_dimension_key_ids and ' +
  'CUSTOM_DIMENSION_0_VALUE, or kv_breakdown with custom_targeting_key_id.';

// The key a name resolves to: exactly one, several, or none.
export type KeyMatch = { id: number } | { ambiguous: Entity[] } | null;

export type KvResolver = (keyName: string) => Promise<KeyMatch>;

// Resolves a custom_targeting_key by API name (the adTagName) to its ID.
// More than one key with that name is reported, never settled by picking
// the first (spec §3.3); the caller turns null and `ambiguous` into errors.
export function makeKvResolver(client: GAMClient): KvResolver {
  return async (keyName: string) => {
    const matches = await client.listEntities({
      entity_type: 'custom_targeting_key',
      query: keyName,
      match: 'exact',
      limit: 5,
    });
    const named = matches.filter((m) => m.name === keyName);
    const keys = named.length > 0 ? named : matches;
    if (keys.length === 0) return null;
    return keys.length === 1 ? { id: keys[0].id } : { ambiguous: keys };
  };
}
