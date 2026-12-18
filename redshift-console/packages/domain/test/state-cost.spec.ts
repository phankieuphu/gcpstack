import { describe, expect, it } from 'vitest';
import { assertTransition, backoffDelayMs, canTransition, costForRpuSeconds, formatMicros, hourlyCostRange, isActive, isTerminal, pollDelayMs, toMicros } from '../src';

describe('operation state machine', () => {
  it('allows the documented lifecycle', () => {
    expect(canTransition('PENDING', 'VALIDATING')).toBe(true);
    expect(canTransition('VALIDATING', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'WAITING_FOR_AWS')).toBe(true);
    expect(canTransition('WAITING_FOR_AWS', 'RETRY_WAIT')).toBe(true);
    expect(canTransition('RETRY_WAIT', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'PARTIALLY_FAILED')).toBe(true);
    expect(canTransition('FAILED', 'PENDING')).toBe(true);
  });
  it('rejects transitions out of terminal states except retry', () => {
    expect(() => assertTransition('SUCCEEDED', 'RUNNING')).toThrow(/Invalid operation transition/);
    expect(() => assertTransition('CANCELLED', 'PENDING')).toThrow();
    expect(() => assertTransition('FAILED', 'RUNNING')).toThrow();
    expect(isTerminal('PARTIALLY_FAILED')).toBe(true);
    expect(isActive('RETRY_WAIT')).toBe(true);
  });
  it('computes bounded exponential backoff with jitter', () => {
    expect(backoffDelayMs(0, { random: () => 0 })).toBe(1000);
    expect(backoffDelayMs(3, { random: () => 1 })).toBe(8000);
    expect(backoffDelayMs(30, { random: () => 1 })).toBe(60_000);
    for (let i = 0; i < 50; i++) {
      const d = backoffDelayMs(4);
      expect(d).toBeGreaterThanOrEqual(1000);
      expect(d).toBeLessThanOrEqual(16_000);
    }
    expect(pollDelayMs(1)).toBe(2000);
    expect(pollDelayMs(50)).toBe(30_000);
  });
});

describe('cost estimation (decimal strings, no float money)', () => {
  it('parses and formats micro-units with half-up rounding', () => {
    expect(toMicros('0.375')).toBe(375_000n);
    expect(formatMicros(1_005_000n)).toBe('1.01');
    expect(formatMicros(1_004_999n)).toBe('1.00');
    expect(formatMicros(-2_500_000n)).toBe('-2.50');
    expect(() => toMicros('1e3')).toThrow();
  });
  it('computes hourly ranges and RPU-second costs', () => {
    const r = hourlyCostRange('us-east-1', 32, 128)!;
    expect(r).toMatchObject({ minAmount: '12.00', maxAmount: '48.00', currency: 'USD' });
    expect(hourlyCostRange('xx-nowhere-1', 8, 8)).toBeUndefined();
    // 32 RPU for one hour = 115200 RPU-seconds = 32 RPU-hours = 12.00 USD
    expect(costForRpuSeconds(115_200, 'us-east-1')).toMatchObject({ rpuHours: '32.000', amount: '12.00' });
    expect(costForRpuSeconds(3600, 'us-east-1', { 'us-east-1': '0.5' })!.amount).toBe('0.50');
  });
});
