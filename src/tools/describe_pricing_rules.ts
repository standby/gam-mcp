import { z } from 'zod';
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
  limit: z.number().int().min(1).max(200).default(50)
    .describe('Most rules to return when listing, 1-200.'),
  page_token: z.string().min(1).optional()
    .describe('next_page_token from a previous call, to list the following rules. Repeat the same query, status and limit.'),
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

// One rule's pricingSubrules, normalized. cpmThreshold is google.type.Money:
// proto3 JSON omits a zero field, so inside a present threshold a missing
// units or nanos IS zero. A missing threshold is unknown, and stays null.
export function subrulesOf(rule: Record<string, unknown>): Subrule[] {
  const raw = Array.isArray(rule.pricingSubrules) ? rule.pricingSubrules as Record<string, any>[] : [];
  return raw.map((s) => {
    const money = s?.cpmThreshold as { currencyCode?: string; units?: string | number; nanos?: number } | undefined;
    return {
      id: s?.id !== undefined ? String(s.id) : null,
      type: typeof s?.cpmThresholdType === 'string' ? s.cpmThresholdType : null,
      cpm: money ? Number(money.units ?? 0) + (money.nanos ?? 0) / 1e9 : null,
      currency_code: typeof money?.currencyCode === 'string' ? money.currencyCode : null,
      update_time: typeof s?.updateTime === 'string' ? s.updateTime : null,
      selector: s?.candidateSelector ?? null,
    };
  });
}

// A rule's id is the tail of its resource name; PricingRule has no *Id field.
export function ruleId(rule: Record<string, unknown>): string {
  return String(rule.name ?? '').split('/').pop() ?? '';
}

// The AIP-160 filter for a list call, or undefined for every rule.
export function ruleFilter(q: { query?: string; status?: string }): string | undefined {
  const clauses = [
    ...(q.query !== undefined ? [`displayName:${JSON.stringify(q.query)}`] : []),
    ...(q.status !== undefined ? [`status = ${q.status}`] : []),
  ];
  return clauses.length ? clauses.join(' AND ') : undefined;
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
    'placements, custom targeting keys/values, bidders, ad categories, exchange advertisers and brands) to its ' +
    'display name. Thresholds are not converted between currencies. Use pricing_rule_performance to compare these ' +
    'thresholds with delivery. Read-only: never creates, edits, activates or deactivates a rule.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    if (input.ids && (input.query !== undefined || input.status !== undefined || input.page_token !== undefined)) {
      return gamError('INVALID_INPUT', {
        reason: 'ids cannot be combined with query, status or page_token',
        hint: 'Pass ids alone to describe specific rules, or query/status alone to list.',
      });
    }

    let rules: Record<string, unknown>[];
    let notFound: number[] = [];
    let totalSize: number | undefined;
    let nextPageToken: string | undefined;
    try {
      if (input.ids) {
        // RESOLVE_BATCH-sized waves, like resolvePaths: 50 GETs at once get throttled.
        const fetched: { id: number; raw: Record<string, unknown> | null }[] = [];
        for (let i = 0; i < input.ids.length; i += 20) {
          fetched.push(...await Promise.all(input.ids.slice(i, i + 20)
            .map(async (id) => ({ id, raw: await ctx.client.getResource(`pricingRules/${id}`) }))));
        }
        rules = fetched.flatMap((f) => (f.raw ? [f.raw] : []));
        notFound = fetched.filter((f) => f.raw === null).map((f) => f.id);
      } else {
        const listed = await ctx.client.listResources('pricingRules', {
          filter: ruleFilter(input),
          limit: input.limit,
          pageToken: input.page_token,
        });
        rules = listed.items;
        totalSize = listed.totalSize;
        nextPageToken = listed.nextPageToken;
      }
    } catch (e) {
      return toGamError(e);
    }
    if (rules.length === 0) {
      return gamError('ENTITY_NOT_FOUND', {
        entity_type: 'pricing_rule',
        query: input.ids ?? { query: input.query ?? null, status: input.status ?? null },
      });
    }

    const paths = new Set<string>();
    for (const r of rules) {
      collectPaths(r.targeting, paths);
      collectPaths(r.pricingSubrules, paths);
    }
    const unique = [...paths];
    const { resolved, failed } = await resolvePaths(ctx, unique, 'describe_pricing_rules.resolve_failed');

    const pricing_rules = rules.map((r) => ({
      ...r,
      id: ruleId(r),
      subrules: subrulesOf(r),
      custom_targeting: flattenCustomTargeting(r.targeting, resolved),
    }));

    const warnings: string[] = [];
    if (failed) {
      warnings.push(
        `${failed} resource path(s) could not be fetched (rate limit or permission), so their labels fall back to ` +
        'the raw resource path. Those labels are unknown, not absent — re-run for complete output.',
      );
    }
    const foreign = new Set(pricing_rules.flatMap((r) => r.subrules.map((s) => s.currency_code))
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
        `; ${resolved.size} of ${unique.length} resource path(s) resolved` +
        (failed ? `, ${failed} failed to fetch` : '') + '.',
      ...(warnings.length ? { warnings } : {}),
      pricing_rules,
      resolved_paths: Object.fromEntries(resolved),
      resolution: {
        referenced: unique.length,
        resolved: resolved.size,
        missing: unique.length - resolved.size - failed,
        failed,
      },
      ...(input.ids ? {} : {
        ...(totalSize !== undefined && { total_size: totalSize }),
        truncated: nextPageToken !== undefined,
        next_page_token: nextPageToken ?? null,
      }),
      ...(notFound.length ? { not_found: notFound } : {}),
    };
  },
};
