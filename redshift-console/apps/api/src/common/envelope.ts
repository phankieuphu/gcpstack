/** Explicit response wrapper so controllers can add pagination/observation metadata. */
export class Envelope<T> {
  constructor(
    readonly data: T,
    readonly meta: EnvelopeMeta = {},
  ) {}
}

export interface EnvelopeMeta {
  nextCursor?: string;
  observedAt?: string;
  /** The AWS inventory exceeded INVENTORY_LIMIT: results, counts and sorting cover only the first N items. */
  inventoryTruncated?: boolean;
}

export const ok = <T>(data: T, meta: EnvelopeMeta = {}) => new Envelope(data, meta);
export const observed = <T>(data: T, nextCursor?: string, opts: { inventoryTruncated?: boolean } = {}) =>
  new Envelope(data, { observedAt: new Date().toISOString(), nextCursor, ...(opts.inventoryTruncated ? { inventoryTruncated: true } : {}) });
