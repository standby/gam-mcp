import { z } from 'zod';
import {
  exclusivityError, failedLookupWarning, fetchByIds, fetchIdsOrList, listFilter, moneyOf, pagingFields, resolutionOf,
} from '../config-resources.js';
import { gamError } from '../errors.js';
import { toGamError } from '../report-exec.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { collectPaths, flattenCustomTargeting, resolvePaths } from '../targeting.js';

const STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED'] as const;

const inputSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(50).optional()
    .describe('Pricing rule IDs to describe, 1-50. Omit to list rules matching query/status instead.'),
  query: z.string().min(1).regex(/^[^\u0000-\u001f]*$/, 'no control characters').optional()
    .describe('Text to match as part of the pricing rule display name. Not allowed together with ids.'),
  status: z.enum(STATUSES).optional()
    .describe('Return only rules with this status. Omit for every status. Not allowed together with ids.'),
  limit: z.number().int().min(1).max(1000).default(50)
    .describe('Most rules to return when listing, 1-1000. Above 200 only with format summary. Above 200, rules come ' +
      'in whole pages of 200, so a call may return fewer than `limit` with a next_page_token.'),
  page_token: z.string().min(1).optional()
    .describe('next_page_token from a previous call, to list the following rules. Repeat the same query, status and limit.'),
  format: z.enum(['full', 'compact', 'summary']).default('full')
    .describe('How much to return per rule: full (raw GAM rule plus derived fields), compact (full without the ' +
      'raw pricingSubrules) or summary (a few fields and targeting counts, no path resolution).'),
}).strict();

export type Subrule = {
  id: string | null;
  type: string | null;
  // The threshold as a decimal number in `currency_code`; null when the
  // subrule has no cpmThreshold (normal for OPTIMIZED).
  cpm: number | null;
  currency_code: string | null;
  update_time: string | null;
  selector: unknown;
};

// One rule's pricingSubrules, normalized. cpmThreshold is read by moneyOf.
export function subrulesOf(rule: Record<string, unknown>): Subrule[] {
  const raw = Array.isArray(rule.pricingSubrules) ? rule.pricingSubrules as Record<string, any>[] : [];
  return raw.map((s) => {
    const money = moneyOf(s?.cpmThreshold);
    return {
      id: s?.id !== undefined ? String(s.id) : null,
      type: typeof s?.cpmThresholdType === 'string' ? s.cpmThresholdType : null,
      cpm: money.amount,
      currency_code: money.currencyCode,
      update_time: typeof s?.updateTime === 'string' ? s.updateTime : null,
      selector: s?.candidateSelector ?? null,
    };
  });
}

// A rule's id is the tail of its resource name; PricingRule has no *Id field.
export function ruleId(rule: Record<string, unknown>): string {
  return String(rule.name ?? '').split('/').pop() ?? '';
}

// The rules with these ids, and the ids GAM has no rule for. Any other failure
// throws.
export async function fetchRules(ctx: ToolContext, ids: number[]): Promise<{ rules: Record<string, unknown>[]; notFound: number[] }> {
  const { items, notFound } = await fetchByIds(ctx, 'pricingRules', ids);
  return { rules: items, notFound };
}

export const ruleFilter = listFilter;

// Targeting list names that would not read as what they count.
const COUNT_NAMES: Record<string, string> = {
  categories: 'device_categories', capabilities: 'device_capabilities', range: 'date_time_ranges',
};
// Lists with no targeted/excluded prefix, which only ever include.
const INCLUDE_ONLY = new Set(['requestPlatforms', 'videoPositions']);

const snake = (name: string) => name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

// How many entries each targeting list holds, targeted and excluded apart. A
// family holding any other restriction (custom targeting clauses, a flag, a
// list added to GAM later) is named in `other`, so it never reads as absent.
function targetingSummary(targeting: unknown): Record<string, number | string[]> {
  const counts: Record<string, number> = {};
  const other = new Set<string>();
  const walk = (family: string, key: string, node: unknown): void => {
    if (Array.isArray(node)) {
      if (!node.length) return;
      const list = /^(targeted|excluded)([A-Z]\w*)$/.exec(key);
      let count: string;
      if (list) {
        const name = snake(list[2]);
        count = `${COUNT_NAMES[name] ?? name}_${list[1]}`;
      } else if (INCLUDE_ONLY.has(key)) {
        count = `${snake(key)}_targeted`;
      } else {
        other.add(family);
        return;
      }
      counts[count] = (counts[count] ?? 0) + node.length;
    } else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) walk(family, k, v);
    } else if ((node || (family === 'requestFormatTargeting' && node === false)) && key !== 'daypartingTimeZone') {
      // A false request format flag excludes that format; other false flags
      // restrict nothing. A time zone restricts nothing without day parts, and
      // those are counted.
      other.add(family);
    }
  };
  for (const [family, node] of Object.entries(targeting ?? {})) walk(family, family, node);
  return { ...counts, ...(other.size ? { other: [...other] } : {}) };
}

// One rule in the summary format.
function summarizeRule(rule: Record<string, unknown>) {
  const subrules = subrulesOf(rule);
  const thresholds = subrules.filter((s) => (s.type === 'FLOOR' || s.type === 'TARGET') && s.cpm !== null);
  const currencies = new Set(thresholds.map((s) => s.currency_code));
  // Amounts in different currencies have no smallest one.
  const comparable = currencies.size === 1;
  const updates = subrules.flatMap((s) => (s.update_time ? [s.update_time] : []));
  return {
    id: ruleId(rule),
    displayName: rule.displayName ?? null,
    status: rule.status ?? null,
    subrule_count: subrules.length,
    lowest_threshold: comparable ? Math.min(...thresholds.map((s) => s.cpm!)) : null,
    currency_code: comparable ? thresholds[0].currency_code : null,
    last_update_time: updates.length
      ? updates.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a))
      : null,
    targeting_summary: targetingSummary(rule.targeting),
  };
}

export const describePricingRulesTool: ToolDefinition<typeof inputSchema> = {
  name: 'describe_pricing_rules',
  description:
    'Read the network\'s pricing rules (unified pricing rules): the configured floor and target CPMs, as opposed to ' +
    'what delivered. Pass ids for specific rules, or list by display-name substring (query) and/or status; a list ' +
    'returns at most `limit` rules and, when more match, a next_page_token to pass back as page_token. ' +
    'Returns the raw GAM rule (displayName, status ACTIVE|INACTIVE|ARCHIVED, targeting, pricingSubrules) plus ' +
    '`subrules[]` per rule: { id, type (FLOOR | TARGET | OPTIMIZED), cpm (decimal, null when no threshold is set), ' +
    'currency_code, update_time, selector (the candidate selector: advertisers/brands, ad categories, creative ' +
    'format, sizes, duration, skippability, demand channels and bidders) }. Each subrule applies its threshold to ' +
    'the auction candidates its selector picks. `custom_targeting` flattens targeting.customTargeting like ' +
    'describe_line_item, and `resolved_paths` maps every resource path in the targeting and selectors (ad units, ' +
    'placements, custom targeting keys/values, bidders, ad categories, exchange advertisers and brands, geo ' +
    'targets, device categories, manufacturers and capabilities, mobile devices and submodels, browsers and browser ' +
    'languages, operating systems and versions, mobile carriers, bandwidth groups) to its display name. Thresholds are not converted between currencies. Use pricing_rule_performance to compare these ' +
    'thresholds with delivery. `format` selects the size of each rule: full (default) is all of the above; compact ' +
    'is full without the raw pricingSubrules; summary is only { id, displayName, status, subrule_count, ' +
    'lowest_threshold (smallest FLOOR or TARGET cpm; null when there is none or they use several currencies), ' +
    'currency_code, last_update_time (latest subrule update), targeting_summary (entry counts per targeting list, ' +
    'targeted and excluded apart, e.g. geos_excluded; targeting families with restrictions that are not counted ' +
    'are named in other) }, with no resolved_paths or resolution. Use summary to list many rules: only it allows ' +
    'limit above 200. Read-only: never creates, edits, activates or deactivates a rule.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const invalid = exclusivityError(input);
    if (invalid) return invalid;
    const summary = input.format === 'summary';
    if (input.limit > 200 && !summary) {
      return gamError('INVALID_INPUT', {
        reason: "limit above 200 is allowed only with format: 'summary'",
        hint: "Pass format: 'summary', or a limit of at most 200 and page with page_token.",
      });
    }

    let listed: Awaited<ReturnType<typeof fetchIdsOrList>>;
    try {
      listed = await fetchIdsOrList(ctx, 'pricingRules', input);
    } catch (e) {
      return toGamError(e);
    }
    const { items: rules, notFound, totalSize, nextPageToken } = listed;
    if (rules.length === 0) {
      return gamError('ENTITY_NOT_FOUND', {
        entity_type: 'pricing_rule',
        query: input.ids ?? { query: input.query ?? null, status: input.status ?? null },
      });
    }

    const paths = new Set<string>();
    // summary shows no labels, so it looks none up.
    for (const r of summary ? [] : rules) {
      collectPaths(r.targeting, paths);
      collectPaths(r.pricingSubrules, paths);
    }
    const unique = [...paths];
    const { resolved, failed } = await resolvePaths(ctx, unique, 'describe_pricing_rules.resolve_failed');

    const pricing_rules = rules.map((r) => {
      if (summary) return summarizeRule(r);
      const { pricingSubrules, ...rest } = r;
      return {
        ...(input.format === 'compact' ? rest : r),
        id: ruleId(r),
        subrules: subrulesOf(r),
        custom_targeting: flattenCustomTargeting(r.targeting, resolved),
      };
    });

    const warnings: string[] = [];
    if (failed) warnings.push(failedLookupWarning(failed));
    const foreign = new Set(rules.flatMap((r) => subrulesOf(r).map((s) => s.currency_code))
      .filter((c): c is string => c !== null && c !== ctx.currencyCode));
    if (foreign.size) {
      warnings.push(
        `Some thresholds are in ${[...foreign].join(', ')}, not the network currency ${ctx.currencyCode} that ` +
        'reports use. They were not converted.',
      );
    }

    return {
      summary:
        `${pricing_rules.length} pricing rule(s) described` +
        (totalSize !== undefined ? ` of ${totalSize} matching` : '') +
        (nextPageToken ? '; more remain, pass next_page_token to continue' : '') +
        (notFound.length ? `, ${notFound.length} not found` : '') +
        (summary ? '' : `; ${resolved.size} of ${unique.length} resource path(s) resolved`) +
        (failed ? `, ${failed} failed to fetch` : '') + '.',
      ...(warnings.length ? { warnings } : {}),
      pricing_rules,
      ...(summary ? {} : {
        resolved_paths: Object.fromEntries(resolved),
        resolution: resolutionOf(unique.length, resolved.size, failed),
      }),
      ...pagingFields(input.ids, totalSize, nextPageToken),
      ...(notFound.length ? { not_found: notFound } : {}),
    };
  },
};
