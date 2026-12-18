/**
 * Bounded polling, deadlines and retry backoff for asynchronous AWS behaviour. Every wait has a
 * deadline; nothing polls forever. The clock is injectable so recovery logic is testable offline.
 */

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class DeadlineExceededError extends Error {
  constructor(readonly label: string, readonly timeoutMs: number) {
    super(`${label} did not complete within ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'DeadlineExceededError';
  }
}

/** An absolute point in time shared by several waits (e.g. the whole run, or cleanup). */
export class Deadline {
  private readonly at: number;

  constructor(private readonly clock: Clock, readonly budgetMs: number, readonly label: string) {
    this.at = clock.now() + budgetMs;
  }

  remainingMs(): number {
    return Math.max(0, this.at - this.clock.now());
  }

  expired(): boolean {
    return this.remainingMs() === 0;
  }

  check(): void {
    if (this.expired()) throw new DeadlineExceededError(this.label, this.budgetMs);
  }

  /** A child deadline that never outlives this one. */
  child(budgetMs: number, label: string): Deadline {
    return new Deadline(this.clock, Math.min(budgetMs, this.remainingMs()), label);
  }
}

export interface BackoffOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
}

/** Exponential backoff, capped; a server Retry-After hint wins when larger (still capped). */
export function backoffDelay(attempt: number, opts: BackoffOptions = {}, retryAfterMs?: number): number {
  const initial = opts.initialDelayMs ?? 1000;
  const max = opts.maxDelayMs ?? 30_000;
  const computed = Math.min(max, initial * (opts.factor ?? 2) ** Math.max(0, attempt));
  return Math.min(max, Math.max(computed, retryAfterMs ?? 0));
}

export interface PollOptions extends BackoffOptions {
  label: string;
  timeoutMs: number;
  clock?: Clock;
  /** Outer deadline (e.g. the run deadline); the effective timeout is the smaller of the two. */
  deadline?: Deadline;
}

/**
 * Calls `probe` until `done` returns true or the deadline passes. The probe's own errors propagate
 * (callers decide which errors are transient by wrapping the probe with `withRetry`).
 */
export async function pollUntil<T>(probe: () => Promise<T>, done: (value: T) => boolean, opts: PollOptions): Promise<T> {
  const clock = opts.clock ?? realClock;
  const deadline = opts.deadline ? opts.deadline.child(opts.timeoutMs, opts.label) : new Deadline(clock, opts.timeoutMs, opts.label);
  for (let attempt = 0; ; attempt++) {
    const value = await probe();
    if (done(value)) return value;
    const remaining = deadline.remainingMs();
    if (remaining === 0) throw new DeadlineExceededError(opts.label, deadline.budgetMs);
    await clock.sleep(Math.min(remaining, backoffDelay(attempt, opts)));
  }
}

export interface RetryOptions extends BackoffOptions {
  maxAttempts: number;
  clock?: Clock;
  isRetryable(err: unknown): boolean;
  /** Server-provided delay hint for an error (Retry-After), in milliseconds. */
  retryAfterMs?(err: unknown): number | undefined;
}

/** Retries transient failures with bounded attempts and backoff; other errors propagate at once. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const clock = opts.clock ?? realClock;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt + 1 >= opts.maxAttempts || !opts.isRetryable(err)) throw err;
      await clock.sleep(backoffDelay(attempt, opts, opts.retryAfterMs?.(err)));
    }
  }
}
