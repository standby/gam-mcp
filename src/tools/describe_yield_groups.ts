import { z } from 'zod';
import {
  exclusivityError, failedLookupWarning, fetchIdsOrList, moneyOf, pagingFields, resolutionOf,
} from '../config-resources.js';
import { gamError } from '../errors.js';
import { withoutBody } from '../gam-client.js';
import { toGamError } from '../report-exec.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { collectPaths, flattenCustomTargeting, label, resolvePaths, tailId, type Resolved } from '../targeting.js';

const STATUSES = ['ACTIVE', 'INACTIVE', 'ARCHIVED', 'EXPERIMENTING'] as const;

const inputSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(50).optional()
    .describe('Yield group IDs to describe, 1-50. Omit to list groups matching query/status instead.'),
  query: z.string().min(1).regex(/^[^\u0000-\u001f]*$/, 'no control characters').optional()
    .describe('Text to match as part of the yield group display name. Not allowed together with ids.'),
  status: z.enum(STATUSES).optional()
    .describe('Return only groups with this status. Omit for every status. Not allowed together with ids.'),
  limit: z.number().int().min(1).max(200).default(50)
    .describe('Most groups to return when listing, 1-200.'),
  page_token: z.string().min(1).optional()
    .describe('next_page_token from a previous call, to list the following groups. Repeat the same query, status and limit.'),
}).strict();

const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const adSourcesOf = (group: Record<string, unknown>): Record<string, any>[] =>
  (Array.isArray(group.adSources) ? group.adSources : []);

// The keys of a plain object. Anything else has none: the indexes of a string
// or a list would tell its length.
const keysOf = (v: unknown): string[] => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []);

// One ad source. sdkMediationSettings.parameters may hold partner
// credentials: only its key names are ever read out.
function partnerOf(source: Record<string, any>, resolved: Map<string, Resolved>) {
  const company = text(source.company);
  const sdk = source.sdkMediationSettings;
  const cpm = moneyOf(source.manualCpm);
  return {
    ad_source_id: text(source.adSourceId),
    company: company === null ? null : label(company, resolved),
    company_id: company === null ? null : tailId(company),
    status: text(source.status),
    integration_type: text(sdk?.integrationType ?? source.openBiddingSettings?.integrationType),
    platform: text(sdk?.platform),
    manual_cpm: cpm.amount,
    currency_code: cpm.currencyCode,
    // proto3 JSON omits a false flag, so an absent one is false.
    override_dynamic_cpm: source.overrideDynamicCpm === true,
    parameter_keys: keysOf(sdk?.parameters),
  };
}

export const describeYieldGroupsTool: ToolDefinition<typeof inputSchema> = {
  name: 'describe_yield_groups',
  description:
    'Read the network\'s yield groups: which yield partners (ad sources) compete in each, and what they target. ' +
    'Pass ids for specific groups, or list by display-name substring (query) and/or status; a list returns at most ' +
    '`limit` groups and, when more match, a next_page_token to pass back as page_token. Returns per group id, name, ' +
    'status (ACTIVE | INACTIVE | ARCHIVED | EXPERIMENTING), `partners[]` { ad_source_id, company (display name), ' +
    'company_id, status, integration_type, platform (mobile SDK mediation only), manual_cpm (decimal, null when ' +
    'none is assigned; not converted between currencies), currency_code, override_dynamic_cpm (true when ' +
    'manual_cpm replaces the automatically collected CPM), parameter_keys (the names of the SDK adapter ' +
    'parameters; their values are never returned) }, the raw targeting and `custom_targeting` flattened like ' +
    'describe_line_item. `resolved_paths` maps the companies and the targeting resource paths to display names. ' +
    'The API has no yield group floor price: manual_cpm is a CPM assigned to one ad source, not a floor. ' +
    'Read-only: never creates, edits, activates, deactivates or archives a group.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const invalid = exclusivityError(input);
    if (invalid) return invalid;

    let listed: Awaited<ReturnType<typeof fetchIdsOrList>>;
    try {
      listed = await fetchIdsOrList(ctx, 'yieldGroups', input);
    } catch (e) {
      // GAM's error body is left out: a yield group can hold partner credentials.
      return toGamError(withoutBody(e));
    }
    const { items, notFound, totalSize, nextPageToken } = listed;
    if (items.length === 0) {
      return gamError('ENTITY_NOT_FOUND', {
        entity_type: 'yield_group',
        query: input.ids ?? { query: input.query ?? null, status: input.status ?? null },
      });
    }

    // Targeting and companies only: nothing else in a group is walked.
    const paths = new Set<string>();
    for (const g of items) {
      collectPaths(g.targeting, paths);
      for (const s of adSourcesOf(g)) collectPaths(s.company, paths);
    }
    const unique = [...paths];
    const { resolved, failed } = await resolvePaths(ctx, unique, 'describe_yield_groups.resolve_failed');

    const yield_groups = items.map((g) => ({
      id: tailId(String(g.name ?? '')),
      name: text(g.displayName),
      status: text(g.status),
      partners: adSourcesOf(g).map((s) => partnerOf(s, resolved)),
      targeting: g.targeting ?? null,
      custom_targeting: flattenCustomTargeting(g.targeting, resolved),
    }));

    const warnings: string[] = [];
    if (failed) warnings.push(failedLookupWarning(failed));
    if (nextPageToken) warnings.push('More yield groups match than were returned; pass next_page_token to continue.');

    return {
      summary:
        `${yield_groups.length} yield group(s) described` +
        (totalSize !== undefined ? ` of ${totalSize} matching` : '') +
        (notFound.length ? `, ${notFound.length} not found` : '') +
        `; ${resolved.size} of ${unique.length} resource path(s) resolved` +
        (failed ? `, ${failed} failed to fetch` : '') + '.',
      ...(warnings.length ? { warnings } : {}),
      yield_groups,
      resolved_paths: Object.fromEntries(resolved),
      resolution: resolutionOf(unique.length, resolved.size, failed),
      ...pagingFields(input.ids, totalSize, nextPageToken),
      ...(notFound.length ? { not_found: notFound } : {}),
    };
  },
};
