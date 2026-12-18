import type { OperationStatus } from '@redshift-console/api-contract';

export const ACTIVE_STATUSES: readonly OperationStatus[] = ['PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT'];
export const TERMINAL_STATUSES: readonly OperationStatus[] = ['SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'];

/** Allowed operation state transitions (see plan §2.5.F). */
const TRANSITIONS: Record<OperationStatus, readonly OperationStatus[]> = {
  PENDING: ['VALIDATING', 'RUNNING', 'RETRY_WAIT', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'],
  VALIDATING: ['VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'],
  RUNNING: ['VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'],
  WAITING_FOR_AWS: ['VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'],
  RETRY_WAIT: ['VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'],
  // Retrying an eligible failed operation re-enters PENDING.
  FAILED: ['PENDING'],
  PARTIALLY_FAILED: ['PENDING'],
  SUCCEEDED: [],
  CANCELLED: [],
};

export class InvalidTransitionError extends Error {
  constructor(from: string, to: string) {
    super(`Invalid operation transition ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export function canTransition(from: OperationStatus, to: OperationStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: OperationStatus, to: OperationStatus): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function isTerminal(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function isActive(status: string): boolean {
  return (ACTIVE_STATUSES as readonly string[]).includes(status);
}

/**
 * Exponential backoff with full jitter: delay ∈ [base, min(cap, base·2^attempt)].
 * `random` is injectable for deterministic tests.
 */
export function backoffDelayMs(attempt: number, opts: { baseMs?: number; capMs?: number; random?: () => number } = {}): number {
  const base = opts.baseMs ?? 1000;
  const cap = opts.capMs ?? 60_000;
  const ceiling = Math.min(cap, base * 2 ** Math.max(0, attempt));
  const r = (opts.random ?? Math.random)();
  return Math.round(base + r * Math.max(0, ceiling - base));
}

/** Bounded polling interval for AWS state waits (grows slowly, capped). */
export function pollDelayMs(stepAttempt: number, opts: { minMs?: number; maxMs?: number } = {}): number {
  const min = opts.minMs ?? 2000;
  const max = opts.maxMs ?? 30_000;
  return Math.min(max, Math.round(min * 1.5 ** Math.max(0, stepAttempt - 1)));
}
