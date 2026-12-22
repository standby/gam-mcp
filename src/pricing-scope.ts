// What a pricing rule applies to: the ad units its inventory targeting
// reaches, the criteria that narrow it further, and whether one rule's
// criteria contain or exclude another's. Whenever two things cannot be
// compared, the answer here is the one that claims less ("does not cover").
import { todayIn } from './dates.js';
import type { ToolContext } from './report-tool-builder.js';
import { fetchPaths, tailId } from './targeting.js';
import { ruleId, subrulesOf, type Subrule } from './tools/describe_pricing_rules.js';

// Most ad units read for the tree, archived ones included; a larger network
// gives `complete: false`.
// ponytail: nothing is kept between tool calls, so each call that needs the
// tree lists every ad unit again, one GAM request per 1,000 (100 at the limit),
// one after another. Cache the tree per client if that proves too slow.
const AD_UNIT_LIMIT = 100_000;

export type AdUnitNode = {
  id: string;
  name: string;
  status: string | null;
  ancestors: string[]; // ids, root first
  // GAM's explicitlyTargeted: targeting an ancestor with descendants does not
  // reach this unit implicitly. Set only when true.
  explicit?: true;
};
export type AdUnitTree = { units: Map<string, AdUnitNode>; complete: boolean };

export async function loadAdUnitTree(ctx: ToolContext): Promise<AdUnitTree> {
  const listed = await ctx.client.listResources('adUnits', { limit: AD_UNIT_LIMIT });
  const raw = new Map(listed.items.map((u) => [tailId(String(u.name ?? '')), u]));
  const parentOf = (u: Record<string, unknown> | undefined) =>
    (typeof u?.parentAdUnit === 'string' ? tailId(u.parentAdUnit) : undefined);
  const units = new Map<string, AdUnitNode>();
  for (const [id, u] of raw) {
    let ancestors = (Array.isArray(u.parentPath) ? u.parentPath as Record<string, unknown>[] : [])
      .flatMap((p) => parentOf(p) ?? []);
    if (!ancestors.length) {
      // The walk ends at the root or at a unit that was not read; `includes`
      // stops a malformed cycle.
      for (let p = parentOf(u); p !== undefined && !ancestors.includes(p); p = parentOf(raw.get(p))) {
        ancestors = [p, ...ancestors];
      }
    }
    units.set(id, {
      id,
      name: typeof u.displayName === 'string' ? u.displayName : id,
      status: typeof u.status === 'string' ? u.status : null,
      ancestors,
      ...(u.explicitlyTargeted === true && { explicit: true as const }),
    });
  }
  return { units, complete: isWholeList(listed) };
}

// Explicitly targeted units and everything below them: whether a rule that does
// not name one reaches it through a parent is not certain.
export function explicitReach(tree: AdUnitTree): Set<string> {
  return new Set([...tree.units.values()]
    .filter((u) => u.explicit || u.ancestors.some((a) => tree.units.get(a)?.explicit)).map((u) => u.id));
}

// Whether these ad units (a RuleScope.units) are the whole network: none that
// is listed is left out, because the rule names no inventory or targets
// everything through the root. Such a rule is taken to reach traffic with no
// ad unit too.
export function coversNetwork(tree: AdUnitTree, units: Set<string>): boolean {
  return [...tree.units.keys()].every((u) => units.has(u));
}

// Whether a listResources answer holds everything that matched. GAM may leave
// totalSize out, so the page token decides on its own.
export function isWholeList(l: { items: unknown[]; totalSize?: number; nextPageToken?: string }): boolean {
  return l.nextPageToken === undefined && (l.totalSize === undefined || l.totalSize <= l.items.length);
}

export type RawRule = Record<string, unknown>;

// The placements a rule targets, as resource paths.
export function placementsOf(rule: RawRule): string[] {
  return strings((rule.targeting as any)?.inventoryTargeting?.targetedPlacements);
}

// Placement path -> ad unit ids, for every placement the rules target. A
// placement that is gone, not ACTIVE or could not be read has no entry: which
// units it reaches is unknown, not none.
export async function loadPlacementUnits(ctx: ToolContext, rules: RawRule[]): Promise<Map<string, string[]>> {
  const paths = [...new Set(rules.flatMap(placementsOf))];
  const { found } = await fetchPaths(ctx, paths, 'pricing_scope.placement_failed');
  return new Map([...found].filter(([, p]) => p.status === 'ACTIVE')
    .map(([path, p]) => [path, strings(p.targetedAdUnits).map(tailId)]));
}

// The ad units a rule names itself or through a placement, by id.
export function namedUnits(rule: RawRule, placements: Map<string, string[]>): string[] {
  const inventory = (rule.targeting as any)?.inventoryTargeting;
  return [...idsOf(inventory?.targetedAdUnits), ...placementsOf(rule).flatMap((p) => placements.get(p) ?? [])];
}

// Whether GAM may reach ad units through the rule's placements that `units`
// (its RuleScope.units) lacks: a listed unit's ACTIVE descendants, which are
// never added, or a listed unit lost only because an ancestor is excluded.
export function placementReachUnclear(
  rule: RawRule,
  units: Set<string>,
  tree: AdUnitTree,
  placements: Map<string, string[]>,
): boolean {
  const listed = placementsOf(rule).flatMap((p) => placements.get(p) ?? []);
  if (!listed.length) return false;
  const excluded = new Set(idsOf((rule.targeting as any).inventoryTargeting.excludedAdUnits));
  const below = descendantsOf(tree);
  return listed.some((id) => (units.has(id)
    ? (below.get(id) ?? []).some((d) => !units.has(d) && tree.units.get(d)?.status === 'ACTIVE')
    : !excluded.has(id)));
}

const idsOf = (adUnitTargeting: unknown): string[] =>
  list(adUnitTargeting).flatMap((e) => (typeof e?.adUnit === 'string' ? [tailId(e.adUnit)] : []));

export type Geo = { name: string; parents: string[]; regionCode?: string; type?: string };

// Geo path -> name and every geo that contains it, for the geos the scopes
// (and `extra`) name. One that could not be read has no entry.
export async function loadGeos(ctx: ToolContext, scopes: Pick<RuleScope, 'criteria'>[], extra: string[] = []): Promise<Map<string, Geo>> {
  const paths = scopes.flatMap((s) => {
    const geo = s.criteria.get('geo');
    return geo && !('opaque' in geo) ? [...geo.include, ...geo.exclude] : [];
  });
  const { found } = await fetchPaths(ctx, [...new Set([...paths, ...extra])], 'pricing_scope.geo_failed');
  return new Map([...found].map(([path, g]) => [path, {
    name: typeof g.displayName === 'string' ? g.displayName : tailId(path),
    parents: strings(g.parentNames),
    ...(typeof g.regionCode === 'string' && { regionCode: g.regionCode }),
    ...(typeof g.type === 'string' && { type: g.type }),
  }]));
}

export type Criterion = { include: string[]; exclude: string[] } | { opaque: string };

export type RuleScope = {
  id: string;
  name: string;
  status: string | null;
  units: Set<string>; // every known ad unit the inventory targeting reaches, any status
  restricted: boolean; // true when anything besides inventory narrows the rule
  criteria: Map<string, Criterion>;
  subrules: Subrule[];
};

export function ruleScope(rule: RawRule, tree: AdUnitTree, placements: Map<string, string[]>): RuleScope {
  const criteria = criteriaOf(rule);
  return {
    id: ruleId(rule),
    name: typeof rule.displayName === 'string' ? rule.displayName : ruleId(rule),
    status: typeof rule.status === 'string' ? rule.status : null,
    units: unitsOf(rule, tree, placements),
    restricted: criteria.size > 0,
    criteria,
    subrules: subrulesOf(rule),
  };
}

// FLOOR and TARGET thresholds in one currency. `comparable` is false when the
// rule also holds a threshold these numbers do not account for.
export function thresholds(
  scope: Pick<RuleScope, 'subrules'>,
  currencyCode: string,
): { lowest: number | null; highest: number | null; comparable: boolean } {
  const cpms = scope.subrules.flatMap((s) => (fixedCpm(s) !== null && s.currency_code === currencyCode ? [s.cpm!] : []));
  return {
    lowest: cpms.length ? Math.min(...cpms) : null,
    highest: cpms.length ? Math.max(...cpms) : null,
    comparable: cpms.length === scope.subrules.length,
  };
}

// A subrule's configured cpm, or null when it has none to compare: OPTIMIZED
// lets GAM choose, whatever number is stored beside it.
export function fixedCpm(s: Subrule): number | null {
  return s.type === 'FLOOR' || s.type === 'TARGET' ? s.cpm : null;
}

// Whether a subrule was updated on or after this day, judged in the zone GAM
// counts report days in: figures from that day on may have run under another
// threshold. A missing or unreadable updateTime counts as not updated.
export function changedSince(subrules: Subrule[], day: string, reportTimeZone: string): boolean {
  return subrules.some((s) => {
    const at = new Date(s.update_time ?? '');
    return !Number.isNaN(at.getTime()) && todayIn(reportTimeZone, at) >= day;
  });
}

// The most rule ids named in a warning.
const IDS_PER_WARNING = 10;

export function idList(ids: Iterable<string>): string {
  const sorted = [...ids].sort((a, b) => Number(a) - Number(b));
  const more = sorted.length - IDS_PER_WARNING;
  return sorted.slice(0, IDS_PER_WARNING).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

// --------------------------------- ad units --------------------------------

const descendantIndex = new WeakMap<AdUnitTree, Map<string, string[]>>();

// Ad unit id -> ids of everything below it, built once per tree.
function descendantsOf(tree: AdUnitTree): Map<string, string[]> {
  let index = descendantIndex.get(tree);
  if (!index) {
    index = new Map();
    for (const u of tree.units.values()) {
      for (const a of u.ancestors) {
        const below = index.get(a);
        if (below) below.push(u.id);
        else index.set(a, [u.id]);
      }
    }
    descendantIndex.set(tree, index);
  }
  return index;
}

function unitsOf(rule: RawRule, tree: AdUnitTree, placements: Map<string, string[]>): Set<string> {
  const inventory = (rule.targeting as any)?.inventoryTargeting ?? {};
  const below = descendantsOf(tree);
  const paths = placementsOf(rule);
  const units = new Set<string>(list(inventory.targetedAdUnits).length || paths.length ? [] : tree.units.keys());
  // Each entry's own id, known to the tree or not, plus its descendants when
  // it asks for them. GAM omits a false includeDescendants.
  const expand = (entries: unknown, visit: (id: string) => void) => {
    for (const e of list(entries) as { adUnit?: unknown; includeDescendants?: unknown }[]) {
      if (typeof e?.adUnit !== 'string') continue;
      const id = tailId(e.adUnit);
      visit(id);
      if (e.includeDescendants === true) below.get(id)?.forEach(visit);
    }
  };
  expand(inventory.targetedAdUnits, (id) => units.add(id));
  // A placement adds exactly the units it lists. Whether GAM also reaches
  // their descendants is unverified, so none are claimed.
  for (const p of paths) for (const id of placements.get(p) ?? []) units.add(id);
  expand(inventory.excludedAdUnits, (id) => units.delete(id));
  return units;
}

// --------------------------------- criteria --------------------------------

// Targeting objects made of targeted/excluded lists of one kind of thing:
// criterion name -> the [targeted, excluded] fields.
const LISTS: Record<string, Record<string, [string, string]>> = {
  geoTargeting: { geo: ['targetedGeos', 'excludedGeos'] },
  bandwidthTargeting: { bandwidth: ['targetedBandwidthGroups', 'excludedBandwidthGroups'] },
  browserTargeting: { browser: ['targetedBrowsers', 'excludedBrowsers'] },
  browserLanguageTargeting: { browser_language: ['targetedBrowserLanguages', 'excludedBrowserLanguages'] },
  deviceCapabilityTargeting: { device_capability: ['targetedCapabilities', 'excludedCapabilities'] },
  deviceCategoryTargeting: { device_category: ['targetedCategories', 'excludedCategories'] },
  deviceManufacturerTargeting: { device_manufacturer: ['targetedDeviceManufacturers', 'excludedDeviceManufacturers'] },
  mobileCarrierTargeting: { mobile_carrier: ['targetedMobileCarriers', 'excludedMobileCarriers'] },
  operatingSystemTargeting: {
    operating_system: ['targetedOperatingSystems', 'excludedOperatingSystems'],
    operating_system_version: ['targetedOperatingSystemVersions', 'excludedOperatingSystemVersions'],
  },
  inventorySizeTargeting: { inventory_size: ['targetedInventorySizes', 'excludedInventorySizes'] },
  requestPlatformTargeting: { request_platform: ['requestPlatforms', ''] },
};

// Two different values may both apply to one request, so excluding one can
// remove a request that matches another: a request can carry several sizes,
// capabilities or languages, and one browser or operating system entry may take
// in another (any version of it, say).
const MULTI_VALUED = new Set([
  'browser', 'browser_language', 'device_capability', 'inventory_size', 'operating_system', 'operating_system_version',
]);

function criteriaOf(rule: RawRule): Map<string, Criterion> {
  const { inventoryTargeting, technologyTargeting, ...families } = (rule.targeting ?? {}) as Record<string, any>;
  const { targetedAdUnits: _t, excludedAdUnits: _e, targetedPlacements: _p, ...inventoryRest } = inventoryTargeting ?? {};
  const criteria = new Map<string, Criterion>();
  const all = { ...families, ...technologyTargeting, inventoryTargeting: inventoryRest };
  for (const [family, value] of Object.entries(all)) {
    const pruned = prune(value) as Record<string, unknown> | undefined;
    if (pruned === undefined) continue;
    const lists = Object.entries(LISTS[family] ?? {});
    const known = new Set(lists.flatMap(([, fields]) => fields));
    // Two include lists in one family (an operating system and a version) may
    // be alternatives rather than both required, so they are not split.
    const plain = lists.length > 0 && Object.keys(pruned).every((k) => known.has(k)) &&
      lists.filter(([, [targeted]]) => pruned[targeted]).length <= 1;
    if (!plain) {
      criteria.set(family, { opaque: canonical(pruned) + (hidesValues(family) ? ` of rule ${ruleId(rule)}` : '') });
      continue;
    }
    for (const [name, [targeted, excluded]] of lists) {
      const include = entries(name, pruned[targeted]);
      const exclude = entries(name, pruned[excluded]);
      if (include.length || exclude.length) criteria.set(name, { include, exclude });
    }
  }
  return criteria;
}

// GAM says only that a segment or list is targeted, never which one, so two
// rules that read the same here may still differ.
const hidesValues = (family: string) => family === 'dataSegmentTargeting' || family === 'buyerUserListTargeting';

const entries = (name: string, value: unknown): string[] =>
  [...new Set(name === 'inventory_size' ? list(value).map(sizeText) : strings(value))].sort();

// `WxH`, plus the size type when it is not a plain pixel size. GAM omits a
// zero, so an absent side is 0.
export function sizeText(size: any): string {
  const type = size?.sizeType;
  return `${size?.width ?? 0}x${size?.height ?? 0}${type && type !== 'PIXEL' ? ` ${type}` : ''}`;
}

// ------------------------------- comparing ---------------------------------

// A criterion prepared for comparing. Rules sharing a criterion share one
// object, so each comparison is worked out once.
export type Comparable = {
  criterion: Criterion;
  include: Set<string>;
  // The includes and every geo containing one of them.
  above: Set<string>;
  // The distinct region code and type of the included geos; empty for any
  // other criterion.
  kinds: Pick<Geo, 'regionCode' | 'type'>[];
  exclude: Set<string>;
  multiValued: boolean;
  covered: Map<Comparable, boolean>;
  apart: Map<Comparable, boolean>;
};

// Compares criteria. Geos relate through `geos`; everything else by equality.
export function criteriaComparer(geos: Map<string, Geo>) {
  const known = new Map<string, Comparable>();
  // Unrelated geos may still share ground (a metro area and a county). They
  // certainly do not when they are in different countries, or are two places
  // of one type. A geo that could not be read is never certain.
  const certainlyApart = (a: Pick<Geo, 'regionCode' | 'type'> | undefined, b: Pick<Geo, 'regionCode' | 'type'>) =>
    (a?.regionCode !== undefined && b.regionCode !== undefined && a.regionCode !== b.regionCode) ||
    (a?.type !== undefined && a.type === b.type);
  const inside = (v: string, set: Set<string>) => set.has(v) || (geos.get(v)?.parents.some((p) => set.has(p)) ?? false);
  // Whether v could share anything with the includes of c.
  const touches = (v: string, c: Comparable) =>
    c.above.has(v) || inside(v, c.include) || c.kinds.some((k) => !certainlyApart(geos.get(v), k));

  function prepare(name: string, criterion: Criterion): Comparable {
    const key = `${name} ${JSON.stringify(criterion)}`;
    let c = known.get(key);
    if (!c) {
      const { include, exclude } = 'opaque' in criterion ? { include: [], exclude: [] } : criterion;
      const kinds = name !== 'geo' ? [] : include.map((v) => ({ regionCode: geos.get(v)?.regionCode, type: geos.get(v)?.type }));
      c = {
        criterion,
        kinds: [...new Map(kinds.map((k) => [JSON.stringify([k.regionCode, k.type]), k])).values()],
        include: new Set(include),
        above: new Set(include.flatMap((v) => [v, ...(geos.get(v)?.parents ?? [])])),
        exclude: new Set(exclude),
        multiValued: MULTI_VALUED.has(name),
        covered: new Map(),
        apart: new Map(),
      };
      known.set(key, c);
    }
    return c;
  }

  // Whether everything r allows, s allows too.
  function covers(s: Comparable, r: Comparable | undefined): boolean {
    if (s === r) return true;
    if (!r || 'opaque' in s.criterion || 'opaque' in r.criterion) return false;
    let answer = s.covered.get(r);
    if (answer === undefined) {
      answer = (!s.include.size || (r.include.size > 0 && [...r.include].every((v) => inside(v, s.include)))) &&
        [...s.exclude].every((v) => inside(v, r.exclude) ||
          (!s.multiValued && r.include.size > 0 && !touches(v, r)));
      s.covered.set(r, answer);
    }
    return answer;
  }

  // Whether nothing can match both.
  function disjoint(a: Comparable, b: Comparable): boolean {
    let answer = a.apart.get(b);
    if (answer === undefined) {
      const shutOut = (x: Comparable, y: Comparable) =>
        x.include.size > 0 && [...x.include].every((v) => inside(v, y.exclude));
      answer = (a.include.size > 0 && b.include.size > 0 && ![...a.include].some((v) => touches(v, b))) ||
        shutOut(a, b) || shutOut(b, a);
      a.apart.set(b, answer);
    }
    return answer;
  }

  // Whether p and q between them allow everything: p only includes a list
  // that holds every value q, which only excludes, leaves out.
  const complementary = (p: Comparable, q: Comparable) =>
    p.include.size > 0 && !p.exclude.size && q.exclude.size > 0 && !q.include.size &&
    [...q.exclude].every((v) => inside(v, p.include));

  return { prepare, covers, disjoint, complementary, inside, touches };
}

// ----------------------------- subrule selectors ----------------------------

// Which auction candidates a subrule picks. A null size and an empty `rest`
// pick all of them.
export type Selector = {
  size: { targeted: boolean; sizes: Set<string> } | null;
  rest: Map<string, string>; // selector field -> canonical JSON
  advertisers: Set<string> | null;
};

export function selectorOf(s: Subrule): Selector {
  const { sizeSelector, ...others } = (s.selector ?? {}) as Record<string, any>;
  const sizes = list(sizeSelector?.sizes).map(sizeText);
  const rest = new Map<string, string>();
  for (const [field, value] of Object.entries(others)) {
    const pruned = prune(value);
    if (pruned !== undefined) rest.set(field, canonical(pruned));
  }
  const advertisers = list(others.advertiserBrandSelectors).map((a: any) => String(a?.exchangeAdvertiser));
  return {
    // No sizes means every size, whatever `targeted` says. With sizes, an
    // absent `targeted` is false: all sizes except those listed.
    size: sizes.length ? { targeted: sizeSelector.targeted === true, sizes: new Set(sizes) } : null,
    rest,
    advertisers: advertisers.length ? new Set(advertisers) : null,
  };
}

// Two different sizes are certainly different only when both are pixel sizes:
// an aspect ratio, say, takes in many of them.
const isPixel = (size: string) => !size.includes(' ');

// Whether a creative of this size (as sizeText writes it) is picked.
export function picksSize({ size: s }: Selector, size: string): 'yes' | 'no' | 'maybe' {
  if (!s) return 'yes';
  if (s.sizes.has(size)) return s.targeted ? 'yes' : 'no';
  if (![size, ...s.sizes].every(isPixel)) return 'maybe';
  return s.targeted ? 'no' : 'yes';
}

// Whether s picks every candidate r picks.
export function selectorCovers(s: Selector, r: Selector): boolean {
  for (const [field, value] of s.rest) if (r.rest.get(field) !== value) return false;
  if (!s.size) return true;
  if (!r.size) return false;
  const [a, b] = [s.size, r.size];
  if (a.targeted) return b.targeted && [...b.sizes].every((v) => a.sizes.has(v));
  if (!b.targeted) return [...a.sizes].every((v) => b.sizes.has(v));
  return [...b.sizes].every((v) => picksSize(s, v) === 'yes');
}

// Whether some candidate may be picked by both.
export function selectorsMeet(a: Selector, b: Selector): boolean {
  // Fields holding one enum value: two different values share no candidate.
  for (const field of ['creativeFormatSelector', 'skippabilitySelector']) {
    const [x, y] = [a.rest.get(field), b.rest.get(field)];
    if (x !== undefined && y !== undefined && x !== y) return false;
  }
  if (a.advertisers && b.advertisers && ![...a.advertisers].some((v) => b.advertisers!.has(v))) return false;
  if (!a.size || !b.size || (!a.size.targeted && !b.size.targeted)) return true;
  const [listed, other] = a.size.targeted ? [a.size, b] : [b.size, a];
  return [...listed.sizes].some((v) => picksSize(other, v) !== 'no');
}

// --------------------------------- helpers ---------------------------------

const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === 'string');

// Flags that restrict nothing when false. Any other false is kept: in request
// format targeting it excludes that format.
const NOTHING_WHEN_FALSE = new Set([
  'remnantLineItemsSelected', 'allSelected', 'hasDataSegmentTargeting', 'hasBuyerUserListTargeting',
]);

// The value without the parts that restrict nothing, or undefined when that
// is all of it.
function prune(v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  if (Array.isArray(v)) return v.length ? v : undefined;
  if (typeof v !== 'object') return v;
  const kept = Object.entries(v).flatMap(([k, x]) => {
    const p = x === false && NOTHING_WHEN_FALSE.has(k) ? undefined : prune(x);
    return p === undefined ? [] : [[k, p] as const];
  });
  // A time zone restricts nothing without day parts.
  return kept.length && !(kept.length === 1 && kept[0][0] === 'daypartingTimeZone')
    ? Object.fromEntries(kept) : undefined;
}

// JSON with keys and list entries sorted: GAM's targeting and selector lists
// are sets, so their order says nothing.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).sort().join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).sort().join(',')}}`;
  }
  return JSON.stringify(v);
}
