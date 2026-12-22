// Helpers for reading GAM targeting: find the resource paths it references,
// resolve them to labels, and flatten custom targeting into readable clauses.
import { withoutBody } from './gam-client.js';
import type { ToolContext } from './report-tool-builder.js';

// Resource paths GAM embeds inside targeting (line items, pricing rules, yield
// groups), pricing-rule candidate selectors and yield group ad sources. Only these collections carry a label worth
// resolving; every other string passes through untouched. The selector and
// geo/technology collections' ids are not assumed to be numbers: the API types
// the selector ones only as [^/]+.
const RESOLVABLE_PATH = new RegExp(
  '^networks/\\d+/(?:(?:customTargetingKeys|customTargetingValues|adUnits|placements)/\\d+' +
  '|(?:bidders|adCategories|exchangeAdvertisers|exchangeBrands' +
  '|geoTargets|deviceCategories|browsers|operatingSystems|operatingSystemVersions|mobileCarriers' +
  '|deviceManufacturers|deviceCapabilities|bandwidthGroups|browserLanguages' +
  '|mobileDevices|mobileDeviceSubmodels|companies)/[^/]+)$',
);

export type Resolved = { id: string; name: string; displayName?: string };

// Resolve this many paths at a time. A handful of line items can reference
// hundreds of value ids; firing them all at once throttles the whole batch,
// and every throttled path then degrades to a raw label — which reads exactly
// like a deleted resource. Measured: 229 paths in one shot lost 124 of them.
const RESOLVE_BATCH = 20;

// Fetch each path's raw resource, RESOLVE_BATCH at a time. A 404 leaves the
// path out (the resource is gone); any other failure is counted in `failed`
// and logged, so the caller can tell a throttled lookup from an absent one.
export async function fetchPaths(
  ctx: ToolContext,
  paths: string[],
  logEvent: string,
): Promise<{ found: Map<string, Record<string, unknown>>; failed: number }> {
  const found = new Map<string, Record<string, unknown>>();
  let failed = 0;
  for (let i = 0; i < paths.length; i += RESOLVE_BATCH) {
    await Promise.all(paths.slice(i, i + RESOLVE_BATCH).map(async (path) => {
      try {
        const r = await ctx.client.getResource(path);
        if (r) found.set(path, r);
      } catch (e) {
        failed++;
        const safe = withoutBody(e);
        ctx.logger.warn(logEvent, { path, message: safe instanceof Error ? safe.message : String(safe) });
      }
    }));
  }
  return { found, failed };
}

// fetchPaths, with each resource reduced to its label.
export async function resolvePaths(
  ctx: ToolContext,
  paths: string[],
  logEvent: string,
): Promise<{ resolved: Map<string, Resolved>; failed: number }> {
  const { found, failed } = await fetchPaths(ctx, paths, logEvent);
  return { resolved: new Map([...found].map(([path, r]) => [path, toResolved(path, r)])), failed };
}

// Walk any nested value collecting GAM resource paths we know how to label.
// Generic on purpose: targeting nests differently per targeting family
// (inventory, custom, technology, geo) and new families should not need code.
export function collectPaths(node: unknown, into: Set<string>): void {
  if (typeof node === 'string') {
    if (RESOLVABLE_PATH.test(node)) into.add(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const v of node) collectPaths(v, into);
    return;
  }
  if (node && typeof node === 'object') {
    for (const v of Object.values(node)) collectPaths(v, into);
  }
}

function toResolved(path: string, r: Record<string, unknown>): Resolved {
  const id = path.split('/').pop() ?? path;
  const adTagName = typeof r.adTagName === 'string' ? r.adTagName : undefined;
  const displayName = typeof r.displayName === 'string' ? r.displayName : undefined;
  // Prefer adTagName: it is the code that appears in KEY_VALUES_NAME report
  // rows, so it joins to reporting output.
  const name = adTagName ?? displayName ?? id;
  return { id, name, ...(displayName && displayName !== name ? { displayName } : {}) };
}

type TargetingClause = {
  clause: number;
  key: string;
  key_id: string;
  op: 'IS ANY OF' | 'IS NONE OF';
  values: string[];
  value_ids: string[];
  // Anything GAM sent on the literal that we do not map. Surfaced rather than
  // dropped: if negation ever arrives under a different field name, `op`
  // would read IS ANY OF for an exclusion — a wrong answer that looks right.
  // This makes that visible instead.
  unrecognized_fields?: Record<string, unknown>;
};

const KNOWN_LITERAL_FIELDS = new Set(['customTargetingKey', 'customTargetingValues', 'negative']);

// GAM nests customTargetingClauses[].customTargetingLiterals[] with a
// `negative` boolean. Flatten to one row per literal, keeping the clause index
// so the OR-of-ANDs structure survives.
export function flattenCustomTargeting(targeting: unknown, resolved: Map<string, Resolved>): TargetingClause[] {
  const clauses = (targeting as any)?.customTargeting?.customTargetingClauses;
  if (!Array.isArray(clauses)) return [];
  const out: TargetingClause[] = [];
  clauses.forEach((clause: any, i: number) => {
    const literals = Array.isArray(clause?.customTargetingLiterals) ? clause.customTargetingLiterals : [];
    for (const lit of literals) {
      const keyPath = typeof lit?.customTargetingKey === 'string' ? lit.customTargetingKey : '';
      const valuePaths: string[] = Array.isArray(lit?.customTargetingValues)
        ? lit.customTargetingValues.filter((v: unknown): v is string => typeof v === 'string')
        : [];
      const extra = Object.fromEntries(
        Object.entries(lit ?? {}).filter(([k]) => !KNOWN_LITERAL_FIELDS.has(k)),
      );
      out.push({
        clause: i,
        key: label(keyPath, resolved),
        key_id: tailId(keyPath),
        op: lit?.negative === true ? 'IS NONE OF' : 'IS ANY OF',
        values: valuePaths.map((v) => label(v, resolved)),
        value_ids: valuePaths.map(tailId),
        ...(Object.keys(extra).length ? { unrecognized_fields: extra } : {}),
      });
    }
  });
  return out;
}

export function label(path: string, resolved: Map<string, Resolved>): string {
  return resolved.get(path)?.name ?? path;
}

export function tailId(path: string): string {
  return path.split('/').pop() ?? path;
}
