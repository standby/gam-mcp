import { describe, it, expect } from 'vitest';
import { createMockGamClient, type GAMClient } from '../src/gam-client.js';
import { describeLineItemTool } from '../src/tools/describe_line_item.js';
import { describePricingRulesTool } from '../src/tools/describe_pricing_rules.js';
import { describeYieldGroupsTool } from '../src/tools/describe_yield_groups.js';
import { makeCtx } from './helpers.js';

// What the three describe tools say about lookups that failed and about
// paging, pinned exactly: they share the code that builds it.
const NET = 'networks/11111';
const targeting = { geoTargeting: { targetedGeos: [`${NET}/geoTargets/1`, `${NET}/geoTargets/2`] } };
const item = (id: number) => ({ name: `${NET}/x/${id}`, displayName: `Item ${id}`, targeting });
const fallback = 'could not be fetched (rate limit or permission), so their labels fall back to the raw resource ' +
  'path. Those labels are unknown, not absent — re-run for complete output.';

function ctx() {
  const inner = createMockGamClient({
    resources: {
      'lineItems/1': item(1), 'pricingRules/1': item(1), 'yieldGroups/1': item(1),
      [`${NET}/geoTargets/1`]: { displayName: 'Region A' },
    },
    collections: { pricingRules: [item(1), item(2)], yieldGroups: [item(1), item(2)] },
  });
  const client: GAMClient = {
    ...inner,
    getResource: async (p) => {
      if (p.endsWith('/geoTargets/2')) throw new Error('throttled');
      return inner.getResource(p);
    },
  };
  return makeCtx({}, { client });
}

const call = async (tool: any, args: Record<string, unknown>) =>
  await tool.handler(tool.input.parse(args), ctx()) as any;

describe('shared describe output', () => {
  it.each([
    ['describe_line_item', describeLineItemTool, 'targeting resource'],
    ['describe_pricing_rules', describePricingRulesTool, 'resource'],
    ['describe_yield_groups', describeYieldGroupsTool, 'resource'],
  ] as const)('%s reports a failed lookup', async (_, tool, what) => {
    const r = await call(tool, { ids: [1] });
    expect(r.warnings).toEqual([`1 ${what} path(s) ${fallback}`]);
    expect(Object.entries(r.resolution)).toEqual([['referenced', 2], ['resolved', 1], ['missing', 0], ['failed', 1]]);
    expect(r).not.toHaveProperty('truncated');
  });

  it.each([
    ['describe_pricing_rules', describePricingRulesTool],
    ['describe_yield_groups', describeYieldGroupsTool],
  ] as const)('%s pages a list', async (_, tool) => {
    const r = await call(tool, { limit: 1 });
    expect(Object.entries(r).slice(-3)).toEqual([['total_size', 2], ['truncated', true], ['next_page_token', '1']]);
  });
});
