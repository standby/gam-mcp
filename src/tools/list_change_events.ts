import { z } from 'zod';
import { addDays, resolveDateRange, type ResolvedRange } from '../dates.js';
import { isGamError } from '../errors.js';
import { toGamError } from '../report-exec.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { fetchPaths } from '../targeting.js';
import { dateRangeInput } from '../tool-input.js';
import { startOfDay } from '../zones.js';

// GAM's ChangeEvent resourceType values, without UNSPECIFIED.
const RESOURCE_TYPES = [
  'BASE_RATE', 'COMPANY', 'CONTACT', 'CREATIVE', 'CREATIVE_SET', 'CUSTOM_FIELD', 'CUSTOM_KEY', 'CUSTOM_VALUE',
  'PLACEMENT', 'AD_UNIT', 'LABEL', 'LINE_ITEM', 'NETWORK', 'ORDER', 'PROPOSAL', 'PROPOSAL_LINK',
  'PROPOSAL_LINE_ITEM', 'PACKAGE', 'ROLE', 'TEAM', 'USER',
] as const;

// A user reference is looked up, and shown when it has no display name, only in
// this form: anything else could be an address.
const USER_PATH = /^networks\/\d+\/users\/-?\d+$/;
const isUserPath = (v: unknown): v is string => typeof v === 'string' && USER_PATH.test(v);

const inputSchema = z.object({
  resource_type: z.enum(RESOURCE_TYPES).optional()
    .describe('Return only changes to this kind of resource. Omit for every kind.'),
  operation_type: z.enum(['CREATE', 'UPDATE', 'DELETE']).optional()
    .describe('Return only this kind of change. Omit for every kind.'),
  // Not .positive(): the ids of Google-created roles are negative.
  entity_id: z.number().int().safe().optional()
    .describe('Return only changes to the resource with this ID. Pass resource_type too: IDs repeat across kinds.'),
  date_range: dateRangeInput(
    'The days the changes were made on, in the date time zone (GAM_TIMEZONE): { start, end } or { relative }. ' +
    'The range may end today. Omit for no date restriction.',
  ).optional(),
  limit: z.number().int().min(1).max(1000).default(100)
    .describe('Most events to return, 1-1000. Above 200, events come in whole pages of 200, so a call may return ' +
      'fewer than `limit` with a next_page_token.'),
  page_token: z.string().min(1).optional()
    .describe('next_page_token from a previous call, to list the following events. Repeat the same other inputs, ' +
      'passing as date_range the { start, end } that call returned.'),
}).strict();

function filterFor(input: z.infer<typeof inputSchema>, range: ResolvedRange | undefined, zone: string) {
  const clauses = [
    ...(input.resource_type ? [`resourceType = ${input.resource_type}`] : []),
    ...(input.operation_type ? [`operationType = ${input.operation_type}`] : []),
    ...(input.entity_id !== undefined ? [`entityId = ${input.entity_id}`] : []),
    ...(range ? [
      `changeTime >= "${startOfDay(range.start, zone)}"`,
      `changeTime < "${startOfDay(addDays(range.end, 1), zone)}"`,
    ] : []),
  ];
  return clauses.length ? clauses.join(' AND ') : undefined;
}

export const listChangeEventsTool: ToolDefinition<typeof inputSchema> = {
  name: 'list_change_events',
  description:
    'Read the network\'s change history: who created, updated or deleted which resource, and when. Narrow by ' +
    'resource_type, operation_type, entity_id and/or date_range. Returns `events[]` { resource_type, ' +
    'operation_type, entity_id, change_time, user (display name only, never an email; the raw user resource path ' +
    'when there is no display name) }, the `date_range` dates it used and, when more match, a next_page_token to ' +
    'pass back as page_token together with those dates as date_range (a relative range can move between calls). ' +
    'Events carry no before/after values: they say that a resource changed, not what changed. Pricing rules and ' +
    'yield groups are not covered; for a pricing rule use describe_pricing_rules update_time. Read-only.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    let range: ResolvedRange | undefined;
    if (input.date_range) {
      const r = resolveDateRange(input.date_range, { timezone: ctx.timezone, now: ctx.now, rule: 'log' });
      if (isGamError(r)) return r;
      range = r;
    }

    let listed: Awaited<ReturnType<typeof ctx.client.listResources>>;
    try {
      // A filter GAM refuses is its error to report: dropping a clause would
      // answer a wider question than the one asked.
      listed = await ctx.client.listResources('changeEvents', {
        filter: filterFor(input, range, ctx.timezone),
        limit: input.limit,
        pageToken: input.page_token,
      });
    } catch (e) {
      return toGamError(e);
    }
    const { items, totalSize, nextPageToken } = listed;

    const users = [...new Set(items.map((e) => e.user).filter(isUserPath))];
    const { found, failed } = await fetchPaths(ctx, users, 'list_change_events.resolve_failed');
    // Only a display name leaves a User resource, and not one that is itself an
    // address.
    const userName = (path: string): string => {
      const name = found.get(path)?.displayName;
      return typeof name === 'string' && name && !name.includes('@') ? name : path;
    };

    const events = items.map((e) => ({
      resource_type: e.resourceType ?? null,
      operation_type: e.operationType ?? null,
      entity_id: e.entityId ?? null,
      change_time: e.changeTime ?? null,
      user: isUserPath(e.user) ? userName(e.user) : null,
    }));

    const warnings: string[] = [];
    const odd = items.filter((e) => e.user !== undefined && !isUserPath(e.user)).length;
    if (odd) warnings.push(`${odd} event(s) name their user in an unexpected form, so their user is null.`);
    if (failed) {
      warnings.push(
        `${failed} user(s) could not be fetched (rate limit or permission), so their raw resource path stands.`,
      );
    }
    if (nextPageToken) {
      warnings.push(
        'More change events match than were returned; pass next_page_token to continue' +
        (range ? ', with the returned date_range dates as date_range.' : '.'),
      );
    }

    return {
      summary:
        `${events.length} change event(s)` +
        (totalSize !== undefined ? ` of ${totalSize} matching` : '') +
        (range ? `, ${range.start}..${range.end} in ${ctx.timezone}` : '') + '.',
      ...(warnings.length ? { warnings } : {}),
      ...(range && { date_range: range }),
      events,
      ...(totalSize !== undefined && { total_size: totalSize }),
      truncated: nextPageToken !== undefined,
      next_page_token: nextPageToken ?? null,
    };
  },
};
