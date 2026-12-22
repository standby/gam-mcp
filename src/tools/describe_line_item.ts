import { z } from 'zod';
import { failedLookupWarning, resolutionOf } from '../config-resources.js';
import { gamError } from '../errors.js';
import { READS_GAM, type ToolDefinition, type ToolContext } from '../report-tool-builder.js';
import { collectPaths, flattenCustomTargeting, resolvePaths } from '../targeting.js';

const inputSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(50)
    .describe('Line item IDs to describe, 1-50 per call. Resolve names to IDs with lookup(entity_type="line_item").'),
}).strict();

export const describeLineItemTool: ToolDefinition<typeof inputSchema> = {
  name: 'describe_line_item',
  description:
    'Read a line item\'s configuration — what it was set up to do, as opposed to what it delivered. ' +
    'Returns the raw GAM line item per id: status, reservationStatus, startTime/endTime, lineItemType, priority, ' +
    'rate/costType/goal, frequencyCaps, creativeRotationType, deliveryRateType, roadblockingType, environmentType, ' +
    'creativePlaceholders, targeting, and the rest of the resource unmodified. ' +
    'Two derivations are added. `custom_targeting` flattens targeting.customTargeting into readable clauses: ' +
    'clauses are OR\'d with each other, literals within one clause are AND\'d, and `op` is "IS ANY OF" for a ' +
    'positive literal or "IS NONE OF" for a negated one. `resolved_paths` maps every GAM resource path found in ' +
    'the targeting (ad units, placements, custom targeting keys/values, bidders, ad categories, exchange ' +
    'advertisers and brands, geo targets, device categories, manufacturers and capabilities, mobile devices and ' +
    'submodels, browsers and browser languages, operating systems and versions, mobile carriers, bandwidth groups) ' +
    'to its API code or display name; a path that cannot be resolved is simply absent and the raw path stands. ' +
    'No reporting dimension exposes a targeting expression, so this is the only way to see what a line item ' +
    'targets: read it here rather than inferring it from delivery data. Read-only.',
  input: inputSchema,
  annotations: READS_GAM,
  async handler(input, ctx: ToolContext) {
    const fetched = await Promise.all(
      input.ids.map(async (id) => ({ id, raw: await ctx.client.getResource(`lineItems/${id}`) })),
    );
    const found = fetched.filter((f): f is { id: number; raw: Record<string, unknown> } => f.raw !== null);
    const notFound = fetched.filter((f) => f.raw === null).map((f) => f.id);
    if (found.length === 0) {
      return gamError('ENTITY_NOT_FOUND', { entity_type: 'line_item', query: input.ids });
    }

    // Resolve each referenced path exactly once, in bounded batches.
    const paths = new Set<string>();
    for (const f of found) collectPaths(f.raw.targeting, paths);
    const unique = [...paths];
    const { resolved, failed } = await resolvePaths(ctx, unique, 'describe_line_item.resolve_failed');

    const line_items = found.map((f) => ({
      ...f.raw,
      id: f.id,
      custom_targeting: flattenCustomTargeting(f.raw.targeting, resolved),
    }));

    return {
      summary:
        `${line_items.length} line item(s) described` +
        (notFound.length ? `, ${notFound.length} not found` : '') +
        `; ${resolved.size} of ${unique.length} targeting resource path(s) resolved` +
        (failed ? `, ${failed} failed to fetch` : '') + '.',
      // Qualifiers before data (spec §1.1).
      ...(failed ? { warnings: [failedLookupWarning(failed, 'targeting resource')] } : {}),
      line_items,
      resolved_paths: Object.fromEntries(resolved),
      resolution: resolutionOf(unique.length, resolved.size, failed),
      ...(notFound.length ? { not_found: notFound } : {}),
    };
  },
};
