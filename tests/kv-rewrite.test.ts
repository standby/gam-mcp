import { describe, it, expect } from 'vitest';
import { parseKvPair, makeKvResolver } from '../src/kv-rewrite.js';
import { createMockGamClient } from '../src/gam-client.js';

describe('kv-rewrite', () => {
  it('parseKvPair splits on the first =', () => {
    expect(parseKvPair('channel_id=479')).toEqual({ key: 'channel_id', value: '479' });
    // Multi-= values are preserved (rare but possible in raw KV strings).
    expect(parseKvPair('foo=bar=baz')).toEqual({ key: 'foo', value: 'bar=baz' });
  });

  it('parseKvPair rejects malformed inputs', () => {
    expect(parseKvPair('no_equals')).toBeNull();
    expect(parseKvPair('=missingkey')).toBeNull();
    expect(parseKvPair('missingvalue=')).toBeNull();
    expect(parseKvPair('')).toBeNull();
  });

  describe('a key name that matches more than one key (spec §3.3)', () => {
    const keys = [
      { id: 11, name: 'section', displayName: 'Section' },
      { id: 12, name: 'section', displayName: 'Section (old)' },
      { id: 13, name: 'topic' },
    ];
    const resolve = makeKvResolver(createMockGamClient({ entities: { custom_targeting_key: keys } }));

    it('makeKvResolver returns every candidate instead of the first', async () => {
      expect(await resolve('section')).toEqual({ ambiguous: [keys[0], keys[1]] });
      expect(await resolve('topic')).toEqual({ id: 13 });
      expect(await resolve('nothing')).toBeNull();
    });
  });
});
