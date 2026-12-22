import { z } from 'zod';
import { gamError, type GamErrorEnvelope } from '../errors.js';
import { toGamError } from '../report-exec.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { collectPaths, label, resolvePaths, tailId } from '../targeting.js';
import {
  criteriaComparer, explicitReach, fixedCpm, isWholeList, loadAdUnitTree, loadGeos, loadPlacementUnits, namedUnits, picksSize,
  placementReachUnclear, placementsOf, ruleScope, selectorCovers, selectorOf, selectorsMeet, thresholds,
  type Comparable, type Geo, type RuleScope, type Selector,
} from '../pricing-scope.js';
import { ruleFilter, type Subrule } from './describe_pricing_rules.js';

// Most rules compared. Over it, no rule is called shadowed.
const RULE_LIMIT = 1000;
// Most entries shown per list inside a result.
const SAMPLE = 10;
const SHADOWED_BY_LIMIT = 20;

const nameText = z.string().min(1).regex(/^[^\u0000-\u001f]*$/, 'no control characters');

const inputSchema = z.object({
  ad_unit_ids: z.array(z.number().int().positive()).min(1).max(200).optional()
    .describe('Compare rules on these ad units only, 1-200 IDs (children are not added). Omit for the whole network.'),
  device_category: nameText.optional()
    .describe('Compare rules for this device category only: its ID, or its exact display name in any case.'),
  geo: nameText.optional()
    .describe('Compare rules for this location only: a geo target ID (all digits), or its exact display name.'),
  size: z.string().regex(/^[1-9]\d*x[1-9]\d*$/, 'WxH, e.g. 300x250').optional()
    .describe('Compare rules for this creative size only, as WxH in pixels.'),
  status: z.enum(['ACTIVE', 'INACTIVE', 'ARCHIVED']).default('ACTIVE')
    .describe('Compare the rules with this status with each other. Only ACTIVE rules price requests.'),
  top_n: z.number().int().min(1).max(500).default(50)
    .describe('Most overlapping pairs, and most flagged rules, to return, 1-500.'),
}).strict();

type Flag = 'shadowed' | 'partially_shadowed' | 'conflicting_types';

// A rule's scope once its ad units are held as bits: keeping the sets of
// every rule as well would take hundreds of MB on a large network.
type Scope = Omit<RuleScope, 'units'>;

// One rule prepared for comparing.
type Entry = {
  scope: Scope;
  criteria: Map<string, Comparable>;
  subrules: { raw: Subrule; selector: Selector }[];
  units: Uint32Array; // one bit per ad unit
  active: Uint32Array; // `units` that are ACTIVE
  activeCount: number;
  // False when some of its ad units could not be determined.
  known: boolean;
};
type Pair = { a: Entry; b: Entry; shared: number; aWins: boolean; bWins: boolean; mixed: boolean };
// `full`: outpriced on every active unit. `heldBack`: it would be, but for
// units that must be targeted explicitly.
type Shadow = { by: Map<Entry, number>; units: number; full: boolean; heldBack: boolean };

export const pricingRuleOverlapsTool: ToolDefinition<typeof inputSchema> = {
  name: 'pricing_rule_overlaps',
  description:
    'Find pricing rules (unified pricing rules) that can apply to the same request, and infer which threshold takes ' +
    'effect: GAM applies the highest-priced matching rule. Compares ad units (with descendants and exclusions), geo, ' +
    'device, browser, other technology and size targeting, request platform, and what each subrule selects. ' +
    '`rules[]` lists the flagged rules: `shadowed` (on every ACTIVE ad unit it reaches, higher-priced rules cover ' +
    'all it applies to, so it should never set the price), `partially_shadowed` (outpriced on some ad units, or a ' +
    'higher-priced rule overlaps part of it, or full shadowing is not certain, e.g. a FLOOR under a higher TARGET), `conflicting_types` (it ' +
    'overlaps a rule with a different threshold type: FLOOR, TARGET or OPTIMIZED); with shadowed_by (rule IDs, most ' +
    'shared ad units first), active_ad_units and shadowed_ad_units. `overlaps[]` lists rule pairs, shadowed first, ' +
    'then partially shadowed, then conflicting types, each by shared ad units: both rules with thresholds, the ' +
    'shared scope (ad units of any status, criteria), and effective { rule_id, reason, confidence } within that ' +
    'shared scope. rule_id is null when the thresholds tie, use different currencies or OPTIMIZED, or order ' +
    'differently by subrule. confidence is high only when every threshold is a FLOOR and no uncompared targeting ' +
    'differs; it is low for TARGET, because GAM adjusts target CPMs itself. Limits: key-values and targeting ' +
    'families not named above only count as covered when identical; two rules that split one criterion (one ' +
    'includes a list, the other excludes it) are combined, larger combinations are not detected; a placement ' +
    'counts for exactly the ad units it lists, not their descendants. Input filters narrow the comparison, and the ' +
    'flags then hold only inside them. Output is long on a network with many rules: narrow with top_n or a filter. Read-only: never edits a rule.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    try {
      const [listed, tree, device, geo] = await Promise.all([
        ctx.client.listResources('pricingRules', { filter: ruleFilter({ status: input.status }), limit: RULE_LIMIT }),
        loadAdUnitTree(ctx),
        input.device_category === undefined ? undefined : findDeviceCategory(ctx, input.device_category),
        input.geo === undefined ? undefined : findGeo(ctx, input.geo),
      ]);
      if (typeof device === 'object') return device;
      if (typeof geo === 'object') return geo;

      const placements = await loadPlacementUnits(ctx, listed.items);
      // Bit positions: every ad unit in play, or only the requested ones.
      const wanted = input.ad_unit_ids?.map(String);
      const position = new Map<string, number>();
      for (const id of wanted ?? tree.units.keys()) if (!position.has(id)) position.set(id, position.size);
      const named = listed.items.map((r) => namedUnits(r, placements));
      if (!wanted) for (const id of named.flat()) if (!position.has(id)) position.set(id, position.size);
      const words = Math.ceil(position.size / 32);
      const bitsOf = (ids: Iterable<string>) => {
        const bits = new Uint32Array(words);
        for (const id of ids) {
          const i = position.get(id);
          if (i !== undefined) bits[i >>> 5] |= 1 << (i & 31);
        }
        return bits;
      };
      const nodes = [...tree.units.values()];
      const activeUnits = bitsOf(nodes.filter((u) => u.status === 'ACTIVE').map((u) => u.id));
      // Nothing is called outpriced where reach is not certain.
      const explicitUnits = bitsOf(explicitReach(tree));

      const scopes = listed.items.map((rule, i) => {
        const { units, ...scope } = ruleScope(rule, tree, placements);
        return {
          scope,
          units: bitsOf(units),
          gone: placementsOf(rule).filter((p) => !placements.has(p)),
          unclear: placementReachUnclear(rule, units, tree, placements),
          unlisted: named[i].some((id) => units.has(id) && position.has(id) && !tree.units.has(id)),
        };
      });
      const geos = await loadGeos(ctx, scopes.map((s) => s.scope), geo ? [geo] : []);
      const compare = criteriaComparer(geos);

      const missingPlacements = new Set<string>();
      const entries: Entry[] = [];
      let unlistedUnits = false;
      let unclearRules = 0;
      scopes.forEach(({ scope, units, gone, unclear, unlisted }) => {
        if (!narrow(scope, compare, { device, geo, size: input.size })) return;
        gone.forEach((p) => missingPlacements.add(p));
        if (!count(units)) return;
        unlistedUnits ||= unlisted;
        if (unclear) unclearRules++;
        const active = and(units, activeUnits);
        entries.push({
          scope,
          criteria: new Map([...scope.criteria].map(([name, c]) => [name, compare.prepare(name, c)])),
          subrules: scope.subrules.map((raw) => {
            const selector = selectorOf(raw);
            // A size certain to be picked no longer tells two subrules apart.
            const settled = input.size !== undefined && picksSize(selector, input.size) === 'yes';
            return { raw, selector: settled ? { ...selector, size: null } : selector };
          }),
          units,
          active,
          activeCount: count(active),
          known: !gone.length && !unlisted && !unclear,
        });
      });

      const wholeRules = isWholeList(listed);
      const trusted = wholeRules && tree.complete;
      const pairs = overlappingPairs(entries, compare);
      const shadows = new Map(entries.map((r) => [r, shadowOf(r, entries, compare, explicitUnits)]));

      // Per rule: its flags, and the rules that outprice it somewhere.
      const winners = new Map<Entry, Entry[]>();
      const conflicted = new Set<Entry>();
      const push = (loser: Entry, winner: Entry) => {
        const known = winners.get(loser);
        if (known) known.push(winner);
        else winners.set(loser, [winner]);
      };
      for (const p of pairs) {
        if (p.aWins) push(p.b, p.a);
        if (p.bWins) push(p.a, p.b);
        if (p.mixed) conflicted.add(p.a).add(p.b);
      }
      const isShadowed = (r: Entry) => trusted && r.known && shadows.get(r)!.full;
      const shadowFlag = (r: Entry): Flag[] =>
        (isShadowed(r) ? ['shadowed'] : winners.has(r) ? ['partially_shadowed'] : []);
      const pairFlags = (p: Pair): Flag[] => {
        const beaten = [...(p.aWins ? [[p.b, p.a]] : []), ...(p.bWins ? [[p.a, p.b]] : [])];
        return [
          ...(beaten.some(([r, by]) => isShadowed(r) && shadows.get(r)!.by.has(by)) ? ['shadowed' as const]
            : beaten.length ? ['partially_shadowed' as const] : []),
          ...(p.mixed ? ['conflicting_types' as const] : []),
        ];
      };

      const flagged = entries.flatMap((r) => {
        const flags = [...shadowFlag(r), ...(conflicted.has(r) ? ['conflicting_types' as const] : [])];
        if (!flags.length) return [];
        const shadow = shadows.get(r)!;
        const by = isShadowed(r)
          ? [...shadow.by]
          : (winners.get(r) ?? []).map((s) => [s, countShared(r.active, s.active)] as [Entry, number]);
        by.sort((x, y) => y[1] - x[1]);
        return [{
          rule_id: r.scope.id,
          name: r.scope.name,
          flags,
          shadowed_by: by.slice(0, SHADOWED_BY_LIMIT).map(([s]) => s.scope.id),
          shadowed_by_count: by.length,
          active_ad_units: r.activeCount,
          shadowed_ad_units: shadow.units,
        }];
      });
      const ranked = pairs.map((pair) => ({ pair, flags: pairFlags(pair) }))
        .sort((x, y) => severity(x.flags) - severity(y.flags) || y.pair.shared - x.pair.shared);
      flagged.sort((x, y) => severity(x.flags) - severity(y.flags) || y.active_ad_units - x.active_ad_units);

      const shown = ranked.slice(0, input.top_n);
      const idAt = [...position.keys()];
      const criteria = shown.map(({ pair }) => sharedCriteria(pair, compare));
      const paths = new Set<string>();
      collectPaths(criteria, paths);
      const { resolved, failed } = await resolvePaths(
        ctx, [...paths].filter((p) => !geos.has(p)), 'pricing_rule_overlaps.resolve_failed',
      );
      const nameOf = (v: string) => geos.get(v)?.name ?? label(v, resolved);
      const overlaps = shown.map(({ pair, flags }, i) => ({
        rules: [pair.a, pair.b].map(describe),
        shared: {
          ad_unit_count: pair.shared,
          ad_unit_sample: firstIds(and(pair.a.units, pair.b.units), idAt)
            .map((id) => ({ id, name: tree.units.get(id)?.name ?? null })),
          criteria: labelled(criteria[i], nameOf),
        },
        effective: effective(pair),
        flags,
      }));
      const rules = flagged.slice(0, input.top_n);

      const warnings: string[] = [];
      const noShadowed = 'so no rule is flagged shadowed, only partially_shadowed.';
      if (!wholeRules) {
        warnings.push(`Only the first ${listed.items.length} ${input.status} pricing rules were read, ${noShadowed}`);
      }
      if (!tree.complete) {
        warnings.push(`Only the first ${tree.units.size} ad units were read, ${noShadowed} Overlaps on others are missing.`);
      }
      if (missingPlacements.size) {
        warnings.push(
          `${missingPlacements.size} targeted placement(s) could not be read or are not active, so their ad units are ` +
          'missing from the comparison and the rules targeting them are never flagged shadowed.',
        );
      }
      if (unclearRules) {
        warnings.push(
          `${unclearRules} rule(s) target a placement that may reach more ad units than counted here (descendants of a ` +
          'unit it lists, or a unit under an excluded one), so they are never flagged shadowed.',
        );
      }
      const heldBack = entries.filter((r) => trusted && r.known && shadows.get(r)!.heldBack).length;
      if (heldBack) {
        warnings.push(
          `${heldBack} rule(s) would be flagged shadowed but for ad units that GAM serves only when targeted explicitly ` +
          '(or units below them): which rules reach those through a parent is not certain.',
        );
      }
      if (unlistedUnits) {
        warnings.push(
          'Some rules target ad units missing from the ad unit list. Their status is unknown, so they are not counted ' +
          'as active, and those rules are never flagged shadowed.',
        );
      }
      const unreadGeos = new Set(entries.flatMap((e) => {
        const g = e.criteria.get('geo');
        return g ? [...g.include, ...g.exclude].filter((p) => !geos.has(p)) : [];
      }));
      if (unreadGeos.size) {
        warnings.push(
          `${unreadGeos.size} geo target(s) could not be read. Rules using them are assumed to overlap, and not to ` +
          'cover one another, on geo.',
        );
      }
      const unknownIds = (wanted ?? []).filter((id) => !tree.units.has(id));
      if (unknownIds.length) {
        warnings.push(`${unknownIds.length} requested ad unit ID(s) are not in the ad unit list: ` +
          `${unknownIds.slice(0, SAMPLE).join(', ')}${unknownIds.length > SAMPLE ? ', ...' : ''}.`);
      }
      if (wanted || device || geo || input.size !== undefined) {
        warnings.push('Flags hold only inside the requested filters: a rule shadowed here may still set prices elsewhere.');
      }
      if (input.status !== 'ACTIVE') {
        warnings.push(`${input.status} rules price no requests; the flags show how they would interact if all were active.`);
      }
      if (failed) warnings.push(`${failed} targeting label(s) could not be fetched and are shown as resource paths.`);
      if (flagged.length > rules.length) {
        warnings.push(`${flagged.length} rules are flagged; only the first ${rules.length} are listed. Raise top_n for more.`);
      }
      if (rules.some((r) => r.shadowed_by_count > SHADOWED_BY_LIMIT)) {
        warnings.push(`shadowed_by lists at most ${SHADOWED_BY_LIMIT} rules; shadowed_by_count is the full number.`);
      }

      const tally = (f: Flag) => flagged.filter((r) => r.flags.includes(f)).length;
      return {
        summary:
          `${entries.length} of ${listed.items.length} ${input.status} pricing rule(s) compared: ${pairs.length} ` +
          `overlapping pair(s), top ${overlaps.length} shown; ${tally('shadowed')} rule(s) shadowed, ` +
          `${tally('partially_shadowed')} partially shadowed, ${tally('conflicting_types')} with conflicting types.`,
        ...(warnings.length ? { warnings } : {}),
        rules,
        flagged_rule_count: flagged.length,
        overlap_count: pairs.length,
        truncated: pairs.length > overlaps.length || flagged.length > rules.length,
        overlaps,
      };
    } catch (e) {
      return toGamError(e);
    }
  },
};

const severity = (flags: Flag[]): number =>
  (flags.includes('shadowed') ? 0 : flags.includes('partially_shadowed') ? 1 : flags.length ? 2 : 3);

type Comparer = ReturnType<typeof criteriaComparer>;

// ---------------------------------- input ----------------------------------

const notFound = (entity_type: string, query: string, hint: string) => gamError('ENTITY_NOT_FOUND', { entity_type, query, hint });

// The resource path the input names, or the error to return.
async function findDeviceCategory(ctx: ToolContext, query: string): Promise<string | GamErrorEnvelope> {
  const { items } = await ctx.client.listResources('deviceCategories', { limit: 200 });
  const hit = items.find((d) => tailId(String(d.name)) === query) ??
    items.find((d) => sameText(d.displayName, query));
  return hit ? String(hit.name)
    : notFound('device_category', query, `Known: ${items.map((d) => `${d.displayName} (${tailId(String(d.name))})`).join(', ')}.`);
}

async function findGeo(ctx: ToolContext, query: string): Promise<string | GamErrorEnvelope> {
  const missing = notFound('geo_target', query, 'Pass the numeric geo target ID, or the exact display name GAM uses.');
  if (/^\d+$/.test(query)) {
    const path = `networks/${ctx.networkCode}/geoTargets/${query}`;
    return (await ctx.client.getResource(path)) ? path : missing;
  }
  const listed = await ctx.client.listResources('geoTargets', {
    filter: `displayName = ${JSON.stringify(query)}`, limit: 200,
  });
  // GAM reads `*` in the filter as a wildcard, so the name is checked again.
  const hits = listed.items.filter((g) => sameText(g.displayName, query));
  // With matches left unread, one hit may not be the only one, nor none mean none.
  const whole = isWholeList(listed);
  if (whole && !hits.length) return missing;
  if (whole && hits.length === 1) return String(hits[0].name);
  return gamError('AMBIGUOUS_NAME', {
    entity_type: 'geo_target',
    query,
    ...(!whole && { hint: 'Too many geo targets match to read them all. Pass the numeric geo target ID.' }),
    candidates: hits.map((g) => ({
      id: tailId(String(g.name)), name: g.displayName, type: g.type ?? null, region_code: g.regionCode ?? null,
    })),
  });
}

const sameText = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();

// Fits a scope to the requested device, geo and size: false when the rule
// cannot apply there. A criterion that then holds for all of the request is
// dropped, since it no longer tells two rules apart. An excluded size stays:
// a request for the given size can offer the excluded one too.
function narrow(
  scope: Scope,
  { prepare, inside, touches }: Comparer,
  at: { device?: string; geo?: string; size?: string },
): boolean {
  const exact: [string, string | undefined][] = [['device_category', at.device], ['inventory_size', at.size]];
  for (const [name, value] of exact) {
    const c = scope.criteria.get(name);
    if (value === undefined || !c || 'opaque' in c) continue;
    if ((c.include.length && !c.include.includes(value)) || c.exclude.includes(value)) return false;
    if (name === 'inventory_size' && c.exclude.length) scope.criteria.set(name, { include: [], exclude: c.exclude });
    else scope.criteria.delete(name);
  }
  const geo = scope.criteria.get('geo');
  if (at.geo !== undefined && geo && !('opaque' in geo)) {
    const c = prepare('geo', geo);
    if ((c.include.size && !touches(at.geo, c)) || inside(at.geo, c.exclude)) return false;
    const requested = prepare('geo', { include: [at.geo], exclude: [] });
    const whole = (!c.include.size || inside(at.geo, c.include)) && !geo.exclude.some((e) => touches(e, requested));
    if (whole) scope.criteria.delete('geo');
  }
  if (at.size !== undefined && scope.subrules.length) {
    scope.subrules = scope.subrules.filter((s) => picksSize(selectorOf(s), at.size!) !== 'no');
    return scope.subrules.length > 0;
  }
  return true;
}

// -------------------------------- comparing --------------------------------

// Whether s sets a strictly higher threshold than r, in the same currency.
function outprices(s: Subrule, r: Subrule): boolean {
  const [a, b] = [fixedCpm(s), fixedCpm(r)];
  return a !== null && b !== null && s.currency_code !== null && s.currency_code === r.currency_code && a > b;
}

// Every pair of rules some request and candidate can match together.
function overlappingPairs(entries: Entry[], { disjoint }: Comparer): Pair[] {
  const pairs: Pair[] = [];
  entries.forEach((a, i) => {
    for (const b of entries.slice(i + 1)) {
      const shared = countShared(a.units, b.units);
      if (!shared) continue;
      if ([...a.criteria].some(([name, c]) => b.criteria.has(name) && disjoint(c, b.criteria.get(name)!))) continue;
      let meet = false, aWins = false, bWins = false, mixed = false;
      for (const x of a.subrules) {
        for (const y of b.subrules) {
          if (!selectorsMeet(x.selector, y.selector)) continue;
          meet = true;
          aWins ||= outprices(x.raw, y.raw);
          bWins ||= outprices(y.raw, x.raw);
          mixed ||= x.raw.type !== y.raw.type;
        }
      }
      if (!meet) continue;
      // Shadowing is judged on units in use only.
      const inUse = (aWins || bWins) && countShared(a.active, b.active) > 0;
      pairs.push({ a, b, shared, aWins: aWins && inUse, bWins: bWins && inUse, mixed });
    }
  });
  return pairs;
}

// Where r is outpriced: on a unit, each of its subrules must be, by a rule
// that covers r there or by two that cover it together.
// ponytail: three or more rules that only cover r together are not detected.
function shadowOf(r: Entry, entries: Entry[], { covers, complementary }: Comparer, explicitUnits: Uint32Array): Shadow {
  const nowhere: Shadow = { by: new Map(), units: 0, full: false, heldBack: false };
  if (!r.subrules.length) return nowhere;
  const outpriced = r.subrules.map(() => new Uint32Array(r.active.length));
  const helpers: { units: Uint32Array; members: Entry[] }[] = [];
  // Rules that cover r except on one criterion, where they only include or
  // only exclude, grouped by that criterion.
  type Group = { criterion: Comparable; members: Entry[]; beaten: Uint32Array[] };
  const halves = new Map<string, { including: Map<Comparable, Group>; excluding: Map<Comparable, Group> }>();

  for (const s of entries) {
    if (s === r || !countShared(r.active, s.active)) continue;
    // GAM adjusts a target CPM, so one never certainly beats a fixed floor.
    const beats = r.subrules.map((x) => s.subrules.some((y) =>
      outprices(y.raw, x.raw) && !(y.raw.type === 'TARGET' && x.raw.type === 'FLOOR') &&
      selectorCovers(y.selector, x.selector)));
    if (!beats.includes(true)) continue;
    const uncovered = [...s.criteria].filter(([name, c]) => !covers(c, r.criteria.get(name)));
    if (!uncovered.length) {
      beats.forEach((b, i) => { if (b) or(outpriced[i], s.active); });
      helpers.push({ units: s.active, members: [s] });
    } else if (uncovered.length === 1) {
      const [name, criterion] = uncovered[0];
      if ((criterion.include.size > 0) === (criterion.exclude.size > 0)) continue;
      let sides = halves.get(name);
      if (!sides) halves.set(name, sides = { including: new Map(), excluding: new Map() });
      const groups = criterion.include.size ? sides.including : sides.excluding;
      let g = groups.get(criterion);
      if (!g) {
        groups.set(criterion, g = { criterion, members: [], beaten: outpriced.map(() => new Uint32Array(r.active.length)) });
      }
      g.members.push(s);
      beats.forEach((b, i) => { if (b) or(g!.beaten[i], s.active); });
    }
  }
  for (const { including, excluding } of halves.values()) {
    for (const p of including.values()) {
      for (const q of excluding.values()) {
        if (!complementary(p.criterion, q.criterion)) continue;
        const together = new Uint32Array(r.active.length);
        outpriced.forEach((bits, i) => {
          const both = and(p.beaten[i], q.beaten[i]);
          or(bits, both);
          or(together, both);
        });
        helpers.push({ units: together, members: [...p.members, ...q.members] });
      }
    }
  }

  const everywhere = outpriced.reduce((x, y) => and(x, y), r.active);
  const lost = everywhere.map((w, i) => w & ~explicitUnits[i]);
  const units = count(lost);
  const heldBack = units < r.activeCount && count(everywhere) === r.activeCount;
  if (!units) return { ...nowhere, heldBack };
  const by = new Map<Entry, number>();
  for (const h of helpers) {
    const here = h.members.length > 1 ? and(h.units, lost) : lost;
    for (const s of h.members) {
      const n = countShared(here, s.active);
      if (n) by.set(s, Math.max(n, by.get(s) ?? 0));
    }
  }
  return { by, units, full: units === r.activeCount, heldBack };
}

// Which of two overlapping rules sets the price wherever both apply.
function effective({ a, b }: Pair): { rule_id: string | null; reason: string; confidence: 'high' | 'low' } {
  const all = [...a.subrules, ...b.subrules].map((s) => s.raw);
  const opaqueDiffers = [...new Set([...a.criteria.keys(), ...b.criteria.keys()])].some((name) => {
    const [x, y] = [a.criteria.get(name), b.criteria.get(name)];
    return x !== y && [x, y].some((c) => c && 'opaque' in c.criterion);
  });
  const confidence = all.every((s) => s.type === 'FLOOR') && !opaqueDiffers ? 'high' : 'low';
  const none = (reason: string) => ({ rule_id: null, reason, confidence: 'low' as const });
  if (all.some((s) => s.type === 'OPTIMIZED')) return none('An OPTIMIZED threshold is set by GAM and cannot be compared.');
  if (all.some((s) => fixedCpm(s) === null)) return none('A subrule has no threshold to compare.');
  if (new Set(all.map((s) => s.currency_code)).size > 1) return none('The thresholds use different currencies.');
  // Every subrule of the loser needs a dearer one that covers it.
  const wins = (w: Entry, l: Entry) => l.subrules.every((x) =>
    w.subrules.some((y) => outprices(y.raw, x.raw) && selectorCovers(y.selector, x.selector)));
  const winner = wins(a, b) ? a : wins(b, a) ? b : null;
  if (winner) {
    return {
      rule_id: winner.scope.id,
      reason: 'It has the higher threshold for every candidate both rules match.' +
        (all.some((s) => s.type === 'TARGET') ? ' GAM adjusts target CPMs, so the price it applies can differ.' : ''),
      confidence,
    };
  }
  return new Set(all.map((s) => s.cpm)).size === 1
    ? none('The thresholds are equal.')
    : none('Which rule has the higher threshold depends on the subrule that applies.');
}

// ---------------------------------- output ---------------------------------

function describe({ scope }: Entry) {
  const currencies = new Set(scope.subrules.flatMap((s) => (fixedCpm(s) !== null && s.currency_code ? [s.currency_code] : [])));
  // Amounts in different currencies have no lowest or highest.
  const currency = currencies.size === 1 ? [...currencies][0] : null;
  const { lowest, highest } = currency ? thresholds(scope, currency) : { lowest: null, highest: null };
  return {
    rule_id: scope.id,
    name: scope.name,
    types: [...new Set(scope.subrules.flatMap((s) => s.type ?? []))],
    lowest_cpm: lowest,
    highest_cpm: highest,
    currency_code: currency,
  };
}

type Shared = Record<string, { include: string[]; exclude: string[] } | { compared: false; identical: boolean }>;

// The criteria that hold wherever both rules apply.
function sharedCriteria({ a, b }: Pair, { inside }: Comparer): Shared {
  const out: Shared = {};
  for (const name of new Set([...a.criteria.keys(), ...b.criteria.keys()])) {
    const [x, y] = [a.criteria.get(name), b.criteria.get(name)];
    if ([x, y].some((c) => c && 'opaque' in c.criterion)) {
      out[name] = { compared: false, identical: x === y };
      continue;
    }
    // Of two include lists, the values of each that lie inside the other.
    const include = x?.include.size && y?.include.size
      ? [...[...x.include].filter((v) => inside(v, y.include)), ...[...y.include].filter((v) => inside(v, x.include))]
      : [...(x?.include ?? []), ...(y?.include ?? [])];
    out[name] = {
      include: [...new Set(include)],
      exclude: [...new Set([...(x?.exclude ?? []), ...(y?.exclude ?? [])])],
    };
  }
  return out;
}

// Shared criteria with names for paths, long lists cut to a sample.
function labelled(shared: Shared, nameOf: (v: string) => string) {
  const sample = (values: string[]) => ({ count: values.length, sample: values.slice(0, SAMPLE).map(nameOf) });
  return Object.fromEntries(Object.entries(shared).map(([name, c]) => [name, 'compared' in c ? c : {
    ...(c.include.length && { include: sample(c.include) }),
    ...(c.exclude.length && { exclude: sample(c.exclude) }),
  }]));
}

// ----------------------------------- bits ----------------------------------

function popcount(w: number): number {
  w -= (w >>> 1) & 0x55555555;
  w = (w & 0x33333333) + ((w >>> 2) & 0x33333333);
  return (((w + (w >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

// Plain loops: these run once per pair of rules, and a map() callback per word
// made a full network several times slower.
function and(a: Uint32Array, b: Uint32Array): Uint32Array {
  const out = new Uint32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] & b[i];
  return out;
}

const count = (a: Uint32Array): number => countShared(a, a);

function countShared(a: Uint32Array, b: Uint32Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += popcount(a[i] & b[i]);
  return n;
}

function or(into: Uint32Array, from: Uint32Array): void {
  for (let i = 0; i < into.length; i++) into[i] |= from[i];
}

// The first SAMPLE ids whose bit is set.
function firstIds(bits: Uint32Array, idAt: string[]): string[] {
  const ids: string[] = [];
  for (let i = 0; i < idAt.length && ids.length < SAMPLE; i++) {
    if (bits[i >>> 5] & (1 << (i & 31))) ids.push(idAt[i]);
  }
  return ids;
}
