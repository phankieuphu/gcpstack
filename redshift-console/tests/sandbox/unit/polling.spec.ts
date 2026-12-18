import { describe, expect, it } from 'vitest';
import { backoffDelay, Clock, Deadline, DeadlineExceededError, pollUntil, withRetry } from '../polling';

const fakeClock = (): Clock & { slept: number[] } => {
  let t = 0;
  const slept: number[] = [];
  return { slept, now: () => t, sleep: async (ms) => void (slept.push(ms), (t += ms)) };
};

describe('polling', () => {
  it('backs off exponentially, capped, honouring larger Retry-After hints', () => {
    expect([0, 1, 2, 3, 10].map((a) => backoffDelay(a, { initialDelayMs: 100, maxDelayMs: 1000 }))).toEqual([100, 200, 400, 800, 1000]);
    expect(backoffDelay(0, { initialDelayMs: 100, maxDelayMs: 1000 }, 700)).toBe(700);
    expect(backoffDelay(0, { initialDelayMs: 100, maxDelayMs: 1000 }, 60_000)).toBe(1000);
  });

  it('polls until done', async () => {
    const clock = fakeClock();
    let n = 0;
    const v = await pollUntil(async () => ++n, (x) => x === 4, { label: 'x', timeoutMs: 10_000, clock, initialDelayMs: 10 });
    expect(v).toBe(4);
    expect(clock.slept).toEqual([10, 20, 40]);
  });

  it('stops at the deadline, never sleeping past it', async () => {
    const clock = fakeClock();
    const err = await pollUntil(async () => 'CREATING', (s) => s === 'AVAILABLE', { label: 'workgroup', timeoutMs: 1000, clock, initialDelayMs: 300 }).catch((e) => e);
    expect(err).toBeInstanceOf(DeadlineExceededError);
    expect(err.message).toMatch(/workgroup did not complete within 1s/);
    expect(clock.slept.reduce((a, b) => a + b, 0)).toBe(1000);
  });

  it('respects an outer run deadline shorter than the poll timeout', async () => {
    const clock = fakeClock();
    const run = new Deadline(clock, 500, 'run');
    await expect(pollUntil(async () => 0, () => false, { label: 'op', timeoutMs: 60_000, clock, deadline: run, initialDelayMs: 100 })).rejects.toBeInstanceOf(DeadlineExceededError);
    expect(clock.now()).toBe(500);
    expect(run.expired()).toBe(true);
    expect(() => run.check()).toThrow(DeadlineExceededError);
  });

  it('retries only retryable errors, up to the attempt limit', async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(withRetry(async () => { calls++; throw new Error('throttled'); }, { maxAttempts: 3, clock, isRetryable: () => true, initialDelayMs: 1 })).rejects.toThrow('throttled');
    expect(calls).toBe(3);
    calls = 0;
    await expect(withRetry(async () => { calls++; throw new Error('denied'); }, { maxAttempts: 3, clock, isRetryable: () => false })).rejects.toThrow('denied');
    expect(calls).toBe(1);
  });
});
