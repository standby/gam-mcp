// The tools that catch their own exceptions report a GAM 400 as one, as the
// server does for the tools that do not.
import { describe, it, expect } from 'vitest';
import { ALL_TOOLS } from '../src/tools/index.js';
import { GamHttpError } from '../src/gam-client.js';
import { argsFor, toolWorld } from './tool-table.js';

const CATCHING = ['compare_periods', 'find_anomalies', 'find_unused_ad_units', 'diagnose_fill_rate', 'diagnose_floor_pricing'];

describe.each(CATCHING)('%s', (name) => {
  it.each([[400, 'REQUEST_REJECTED'], [403, 'INTERNAL_ERROR'], [429, 'INTERNAL_ERROR'], [500, 'INTERNAL_ERROR']])(
    'a thrown %d is %s', async (status, code) => {
      const tool = ALL_TOOLS.find((t) => t.name === name)!;
      // pageRows is read when the result is built, inside each tool's try.
      const ctx = Object.defineProperty(toolWorld(), 'pageRows', {
        get: () => { throw new GamHttpError('listEntities', status, undefined, ''); },
      });
      const r = await tool.handler(tool.input.parse(argsFor(name)), ctx);
      expect(r.error).toMatchObject({ code });
    },
  );
});
