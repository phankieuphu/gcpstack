import { sha256, canonicalJson } from './security/crypto';

export class CursorError extends Error {
  constructor(message = 'The pagination cursor is invalid or does not match the request') {
    super(message);
    this.name = 'CursorError';
  }
}

interface OffsetCursor {
  o: number;
  h: string;
}

interface KeysetCursor {
  t: string;
  i: string;
  h: string;
}

function encode(obj: object): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function decode<T>(cursor: string): T {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as T;
  } catch {
    throw new CursorError();
  }
}

/** Short hash binding a cursor to the query parameters it was issued for. */
export function paramsHash(params: Record<string, unknown>): string {
  return sha256(canonicalJson(params)).slice(0, 16);
}

export function encodeOffsetCursor(offset: number, params: Record<string, unknown>): string {
  return encode({ o: offset, h: paramsHash(params) });
}

export function decodeOffsetCursor(cursor: string | undefined, params: Record<string, unknown>): number {
  if (!cursor) return 0;
  const c = decode<OffsetCursor>(cursor);
  if (typeof c.o !== 'number' || c.o < 0 || !Number.isInteger(c.o) || c.h !== paramsHash(params)) throw new CursorError();
  return c.o;
}

export function encodeKeysetCursor(createdAt: Date, id: string, params: Record<string, unknown>): string {
  return encode({ t: createdAt.toISOString(), i: id, h: paramsHash(params) });
}

export function decodeKeysetCursor(cursor: string | undefined, params: Record<string, unknown>): { createdAt: Date; id: string } | undefined {
  if (!cursor) return undefined;
  const c = decode<KeysetCursor>(cursor);
  const createdAt = new Date(c.t);
  if (Number.isNaN(createdAt.getTime()) || typeof c.i !== 'string' || c.h !== paramsHash(params)) throw new CursorError();
  return { createdAt, id: c.i };
}

/** Wraps an upstream (AWS) continuation token in an opaque cursor bound to the request. */
export function encodeTokenCursor(token: string, params: Record<string, unknown>): string {
  return encode({ k: token, h: paramsHash(params) });
}

export function decodeTokenCursor(cursor: string | undefined, params: Record<string, unknown>): string | undefined {
  if (!cursor) return undefined;
  const c = decode<{ k: string; h: string }>(cursor);
  if (typeof c.k !== 'string' || c.h !== paramsHash(params)) throw new CursorError();
  return c.k;
}

export interface ListOptions<T> {
  limit?: number;
  cursor?: string;
  search?: string;
  sort?: string;
  order?: 'asc' | 'desc';
  status?: string;
  tagKey?: string;
  tagValue?: string;
  searchFields: Array<keyof T>;
  sortFields: Array<keyof T>;
  defaultSort: keyof T;
  statusField?: keyof T;
  tagsField?: keyof T;
}

/**
 * Filters, sorts and pages a bounded, fully retrieved inventory. Because the whole (bounded)
 * collection is retrieved before sorting, the order is global, not per AWS page.
 */
export function listInMemory<T>(items: T[], opts: ListOptions<T>): { items: T[]; nextCursor?: string } {
  const limit = opts.limit ?? 25;
  const sortField = (opts.sort && opts.sortFields.includes(opts.sort as keyof T) ? opts.sort : opts.defaultSort) as keyof T;
  const params = { search: opts.search, sort: String(sortField), order: opts.order ?? 'asc', status: opts.status, tagKey: opts.tagKey, tagValue: opts.tagValue, limit };
  const offset = decodeOffsetCursor(opts.cursor, params);
  const needle = opts.search?.toLowerCase();
  let filtered = items.filter((item) => {
    if (needle && !opts.searchFields.some((f) => String(item[f] ?? '').toLowerCase().includes(needle))) return false;
    if (opts.status && opts.statusField && String(item[opts.statusField]).toUpperCase() !== opts.status.toUpperCase()) return false;
    if (opts.tagKey && opts.tagsField) {
      const tags = (item[opts.tagsField] ?? {}) as Record<string, string>;
      if (!(opts.tagKey in tags)) return false;
      if (opts.tagValue !== undefined && tags[opts.tagKey] !== opts.tagValue) return false;
    }
    return true;
  });
  const dir = opts.order === 'desc' ? -1 : 1;
  filtered = [...filtered].sort((a, b) => {
    const av = a[sortField];
    const bv = b[sortField];
    if (av === bv) return 0;
    if (av === undefined || av === null) return 1;
    if (bv === undefined || bv === null) return -1;
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
    return String(av).localeCompare(String(bv)) * dir;
  });
  const pageItems = filtered.slice(offset, offset + limit);
  const nextCursor = offset + limit < filtered.length ? encodeOffsetCursor(offset + limit, params) : undefined;
  return { items: pageItems, nextCursor };
}
