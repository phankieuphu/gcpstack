import { describe, expect, it } from 'vitest';
import { CursorError, decodeKeysetCursor, decodeTokenCursor, encodeKeysetCursor, encodeTokenCursor, listInMemory } from '../src';

const items = Array.from({ length: 30 }, (_, i) => ({ name: `wg-${String(i).padStart(2, '0')}`, status: i % 3 === 0 ? 'CREATING' : 'AVAILABLE', base: (i % 5) * 8 + 8, tags: i % 2 ? { team: 'a' } : { team: 'b' } }));
const opts = { searchFields: ['name' as const], sortFields: ['name' as const, 'base' as const], defaultSort: 'name' as const, statusField: 'status' as const, tagsField: 'tags' as const };

describe('listInMemory', () => {
  it('pages through a globally sorted collection with opaque cursors', () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = listInMemory(items, { ...opts, limit: 7, sort: 'name', order: 'desc', cursor });
      seen.push(...page.items.map((i) => i.name));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(30);
    expect(seen[0]).toBe('wg-29');
    expect(seen).toEqual([...seen].sort().reverse());
  });

  it('filters by search, status and tag', () => {
    expect(listInMemory(items, { ...opts, search: 'WG-1', limit: 100 }).items).toHaveLength(10);
    expect(listInMemory(items, { ...opts, status: 'creating', limit: 100 }).items).toHaveLength(10);
    expect(listInMemory(items, { ...opts, tagKey: 'team', tagValue: 'a', limit: 100 }).items).toHaveLength(15);
  });

  it('sorts numerically and ignores unknown sort fields', () => {
    const page = listInMemory(items, { ...opts, sort: 'base', order: 'asc', limit: 3 });
    expect(page.items.every((i) => i.base === 8)).toBe(true);
    expect(listInMemory(items, { ...opts, sort: 'secret', limit: 1 }).items[0].name).toBe('wg-00');
  });

  it('rejects cursors reused with different parameters or tampered', () => {
    const { nextCursor } = listInMemory(items, { ...opts, limit: 5 });
    expect(() => listInMemory(items, { ...opts, limit: 5, search: 'x', cursor: nextCursor })).toThrow(CursorError);
    expect(() => listInMemory(items, { ...opts, limit: 5, cursor: 'not-base64-json' })).toThrow(CursorError);
  });
});

describe('keyset and token cursors', () => {
  it('round-trips and binds to parameters', () => {
    const d = new Date('2026-12-01T10:00:00Z');
    const c = encodeKeysetCursor(d, 'id-1', { status: 'FAILED' });
    expect(decodeKeysetCursor(c, { status: 'FAILED' })).toEqual({ createdAt: d, id: 'id-1' });
    expect(() => decodeKeysetCursor(c, { status: 'SUCCEEDED' })).toThrow(CursorError);
    const t = encodeTokenCursor('aws-token', { bucket: 'b' });
    expect(decodeTokenCursor(t, { bucket: 'b' })).toBe('aws-token');
    expect(() => decodeTokenCursor(t, { bucket: 'other' })).toThrow(CursorError);
  });
});
