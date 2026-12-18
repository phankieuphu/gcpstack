/**
 * Building blocks for the live workflow: request bodies, operation and statement polling,
 * confirmations, and reconciliation of uncertain submissions.
 */
import { ApiError, idempotencyKey, SandboxClient, UncertainOutcomeError } from './client';
import { RunNames, SandboxConfig } from './configuration';
import { Clock, Deadline, pollUntil } from './polling';

/** Tolerated runner/server clock skew when matching operations by creation time. */
export const SKEW_MARGIN_MS = 5 * 60_000;

export const TERMINAL_OPERATION = new Set(['SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED']);
export const TERMINAL_STATEMENT = new Set(['FINISHED', 'FAILED', 'ABORTED']);

export interface Operation {
  id: string;
  status: string;
  type: string;
  resourceName?: string;
  errorCode?: string;
  result?: Record<string, unknown>;
  createdAt: string;
}

export interface StepContext {
  config: SandboxConfig;
  names: RunNames;
  scope: string;
  clock: Clock;
  deadline: Deadline;
  /** Waiting limits (shortened in offline tests). */
  timeouts: { operationMs: number; statementMs: number; resourceMs: number; pollInitialMs: number; pollMaxMs: number };
}

export const LIVE_TIMEOUTS: StepContext['timeouts'] = { operationMs: 45 * 60_000, statementMs: 15 * 60_000, resourceMs: 30 * 60_000, pollInitialMs: 2_000, pollMaxMs: 30_000 };

export function provisioningRequestBody(config: SandboxConfig, names: RunNames) {
  return {
    namespace: {
      mode: 'CREATE',
      name: names.namespace,
      databaseName: config.database,
      adminUsername: 'sandbox_admin',
      credentialMode: 'AWS_MANAGED',
      iamRoleArns: [config.dataRoleArn],
      defaultIamRoleArn: config.dataRoleArn,
    },
    workgroup: {
      name: names.workgroup,
      baseCapacity: config.capacity.baseCapacity,
      maxCapacity: config.capacity.maxCapacity,
      usageLimitRpuHours: config.capacity.usageLimitRpuHours,
    },
    network: { ...config.network, publiclyAccessible: false },
    security: { encryptionMode: 'AWS_MANAGED', requireSsl: true, auditLogging: true },
    tags: { [names.tagKey]: config.runId, Environment: 'sandbox', Purpose: 'release-verification' },
    costAcknowledged: true,
  };
}

export async function waitForOperation(client: SandboxClient, ctx: StepContext, operationId: string, label: string): Promise<Operation> {
  return pollUntil(
    async () => (await client.get<Operation>(`${ctx.scope}/operations/${operationId}`)).data,
    (op) => TERMINAL_OPERATION.has(op.status),
    { label, timeoutMs: ctx.timeouts.operationMs, deadline: ctx.deadline, clock: ctx.clock, initialDelayMs: ctx.timeouts.pollInitialMs, maxDelayMs: ctx.timeouts.pollMaxMs },
  );
}

/** Finds an operation of `type` for `resourceName` created since `since` (newest first). */
export async function findOperation(client: SandboxClient, ctx: StepContext, type: string, resourceName: string, since: string): Promise<Operation | undefined> {
  const res = await client.get<Operation[]>(`${ctx.scope}/operations?type=${type}&limit=50`);
  return res.data.find((op) => op.resourceName === resourceName && op.createdAt >= since);
}

/**
 * Submits a job-creating mutation exactly once. On an uncertain outcome the existing operation
 * is looked up first; the request is resubmitted (same Idempotency-Key where supported) only when
 * the API shows that the first attempt was not accepted.
 */
export async function submitOnce(
  client: SandboxClient,
  ctx: StepContext,
  opts: { path: string; body: unknown; stage: string; type: string; resourceName: string; idempotent: boolean; method?: 'POST' | 'DELETE'; headers?: Record<string, string> },
): Promise<string> {
  const since = new Date(ctx.clock.now() - SKEW_MARGIN_MS).toISOString();
  const send = async () => {
    const res = await client.request<{ operationId: string }>(opts.method ?? 'POST', opts.path, {
      body: opts.body,
      headers: opts.headers,
      idempotencyKey: opts.idempotent ? idempotencyKey(ctx.config.runId, opts.stage) : undefined,
      expect: [200, 202],
    });
    return res.data.operationId;
  };
  try {
    return await send();
  } catch (err) {
    if (!(err instanceof UncertainOutcomeError)) throw err;
    const existing = await findOperation(client, ctx, opts.type, opts.resourceName, since);
    if (existing) return existing.id;
    if (!opts.idempotent) throw err; // Never blindly repeat a non-idempotent submission.
    return send();
  }
}

export async function confirm(client: SandboxClient, ctx: StepContext, body: Record<string, unknown>): Promise<string> {
  return (await client.post<{ confirmationId: string }>(`${ctx.scope}/confirmations`, body, { expect: [201] })).data.confirmationId;
}

export interface StatementOutcome {
  queryId: string;
  status: string;
  errorMessage?: string;
}

export async function runStatement(client: SandboxClient, ctx: StepContext, sql: string, label: string): Promise<StatementOutcome> {
  const submitted = await client.post<{ queryId: string }>(`${ctx.scope}/queries`, { workgroupName: ctx.names.workgroup, database: ctx.config.database, authenticationMode: 'IAM', sql }, { expect: [202] });
  const queryId = submitted.data.queryId;
  const final = await pollUntil(
    async () => (await client.get<{ status: string; errorMessage?: string }>(`${ctx.scope}/queries/${queryId}`)).data,
    (s) => TERMINAL_STATEMENT.has(s.status),
    { label, timeoutMs: ctx.timeouts.statementMs, deadline: ctx.deadline, clock: ctx.clock, initialDelayMs: Math.min(ctx.timeouts.pollInitialMs, 1000), maxDelayMs: ctx.timeouts.pollMaxMs },
  );
  return { queryId, status: final.status, errorMessage: final.errorMessage };
}

export async function queryRows(client: SandboxClient, ctx: StepContext, sql: string, label: string): Promise<unknown[][]> {
  const outcome = await runStatement(client, ctx, sql, label);
  if (outcome.status !== 'FINISHED') throw new StepFailure(`${label}: statement ${outcome.status}`);
  return (await client.get<{ rows: unknown[][] }>(`${ctx.scope}/queries/${outcome.queryId}/results`)).data.rows;
}

export class StepFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepFailure';
  }
}

export function expectEqual(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new StepFailure(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/** Expects an ApiError with one of the given statuses (and code, when given). */
export async function expectRejected(fn: () => Promise<unknown>, statuses: number[], code?: string): Promise<ApiError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof ApiError && statuses.includes(err.status) && (!code || err.code === code)) return err;
    throw new StepFailure(`expected rejection ${statuses.join('/')}${code ? ` ${code}` : ''}, got ${err instanceof ApiError ? `${err.status} ${err.code}` : (err as Error).message}`);
  }
  throw new StepFailure(`expected rejection ${statuses.join('/')}${code ? ` ${code}` : ''}, but the request succeeded`);
}
