/** Explicit response wrapper so controllers can add pagination/observation metadata. */
export class Envelope<T> {
  constructor(
    readonly data: T,
    readonly meta: { nextCursor?: string; observedAt?: string } = {},
  ) {}
}

export const ok = <T>(data: T, meta: { nextCursor?: string; observedAt?: string } = {}) => new Envelope(data, meta);
export const observed = <T>(data: T, nextCursor?: string) => new Envelope(data, { observedAt: new Date().toISOString(), nextCursor });
