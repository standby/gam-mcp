// No built-in tool may send a pair on the incompatibility matrix, measured or
// not: every choice of every enum input is run.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { ALL_TOOLS } from '../src/tools/index.js';
import { findIncompatibilities } from '../src/schema.js';
import { argsFor, NO_REPORT, toolWorld } from './tool-table.js';

function choices(schema: z.ZodTypeAny): unknown[] | null {
  if (schema instanceof z.ZodDefault) return choices(schema.removeDefault());
  if (schema instanceof z.ZodOptional) {
    const inner = choices(schema.unwrap());
    return inner && [undefined, ...inner];
  }
  return schema instanceof z.ZodEnum ? schema.options : null;
}

function variants(shape: z.ZodRawShape, base: Record<string, unknown>): Record<string, unknown>[] {
  return Object.entries(shape).reduce((all, [key, schema]) => {
    const options = choices(schema);
    return options ? all.flatMap((args) => options.map((o) => ({ ...args, [key]: o }))) : all;
  }, [base]);
}

describe('built-in tools send no pair on the matrix', () => {
  it('bidder_breakdown still slices by line item type', async () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'bidder_breakdown')!;
    const ctx = toolWorld();
    const inner = ctx.client;
    const sent: string[][] = [];
    ctx.client = { ...inner, defineReport: (d) => { sent.push(d.dimensions); return inner.defineReport(d); } };
    await tool.handler(tool.input.parse({ ...argsFor('bidder_breakdown'), group_by: 'line_item_type' }), ctx);
    expect(sent).toEqual([['BIDDER_NAME', 'LINE_ITEM_TYPE']]);
  });

  it.each(ALL_TOOLS.filter((t) => !NO_REPORT.has(t.name)).map((t) => [t.name, t] as const))('%s', async (name, tool) => {
    const refused = new Set<string>();
    for (const args of variants(tool.input.shape, argsFor(name))) {
      const ctx = toolWorld();
      const inner = ctx.client;
      let defined = 0;
      ctx.client = {
        ...inner,
        defineReport: (definition) => {
          defined++;
          const filters = (definition.filters ?? []) as { fieldFilter: { field: { dimension: string } } }[];
          const found = findIncompatibilities({
            dimensions: definition.dimensions,
            metrics: definition.metrics,
            filters: filters.map((f) => ({ field: f.fieldFilter.field.dimension })),
          });
          for (const c of found) refused.add(`${c.a} with ${c.b}: ${JSON.stringify(args)}`);
          return inner.defineReport(definition);
        },
      };
      const result = await tool.handler(tool.input.parse(args), ctx);
      expect(result.error).toBeUndefined();
      expect(defined).toBeGreaterThan(0);
    }
    expect([...refused]).toEqual([]);
  });
});
