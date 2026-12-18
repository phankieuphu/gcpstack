/**
 * Durable operation executor.
 *
 * Guarantees:
 *  - At-least-once delivery is safe: a job is claimed atomically with a lease, so duplicate queue
 *    messages or concurrent workers never execute the same step concurrently.
 *  - Progress is checkpointed after every step (and inside steps via saveOutput), so a crashed
 *    worker resumes from the last checkpoint once its lease expires.
 *  - Transient AWS failures back off exponentially with jitter until max_attempts; uncertain
 *    outcomes are reconciled by the step implementations (tag checks, statement IDs, client tokens).
 */
import { isAwsProviderError, scrub } from '@redshift-console/aws-provider';
import type { OperationStatus, OperationType } from '@redshift-console/api-contract';
import { Prisma, ProvisioningJob } from '@redshift-console/database';
import { buildAwsContext } from '../aws-context';
import { ACTIVE_STATUSES, assertTransition, backoffDelayMs, isTerminal } from '../operations/state';
import { redact } from '../security/redact';
import { UnsafeSqlInputError } from '../sql/identifiers';
import { getJobDefinition } from './registry';
import { JobDeps, JobResult, Logger, noopLogger, StepContext, StepFailure, StepOutcome } from './types';

const DONE_STEP_STATUSES = new Set(['SUCCEEDED', 'SKIPPED']);

export type ProcessResult = 'skipped' | 'progressed' | 'waiting' | 'retry_wait' | 'succeeded' | 'failed' | 'cancelled';

export class LostLeaseError extends Error {
  constructor(jobId: string) {
    super(`Lost lease on job ${jobId}`);
    this.name = 'LostLeaseError';
  }
}

export class JobRunner {
  private readonly logger: Logger;
  private readonly workerId: string;
  private readonly leaseMs: number;

  constructor(private readonly deps: JobDeps) {
    this.logger = deps.logger ?? noopLogger;
    this.workerId = deps.workerId ?? `worker-${process.pid}`;
    this.leaseMs = deps.leaseMs ?? 120_000;
  }

  /** Returns IDs of jobs that are due and not leased by another worker. */
  async findDueJobs(limit = 10): Promise<string[]> {
    const rows = await this.deps.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM provisioning_jobs
       WHERE status IN ('PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT')
         AND next_attempt_at <= now()
         AND (locked_until IS NULL OR locked_until < now())
       ORDER BY next_attempt_at
       LIMIT ${limit}`;
    return rows.map((r) => r.id);
  }

  /** Atomically leases a job. `force` ignores next_attempt_at (used by tests and manual triggers). */
  private async claim(jobId: string, force: boolean): Promise<ProvisioningJob | undefined> {
    const rows = await this.deps.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE provisioning_jobs
         SET locked_by = ${this.workerId},
             locked_until = now() + make_interval(secs => ${this.leaseMs / 1000}),
             started_at = coalesce(started_at, now()),
             version = version + 1
       WHERE id = ${jobId}::uuid
         AND status IN ('PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT')
         AND (${force} OR next_attempt_at <= now())
         AND (locked_until IS NULL OR locked_until < now() OR locked_by = ${this.workerId})
       RETURNING id`;
    if (!rows.length) return undefined;
    return (await this.deps.prisma.provisioningJob.findUnique({ where: { id: jobId } })) ?? undefined;
  }

  async processJob(jobId: string, opts: { force?: boolean } = {}): Promise<ProcessResult> {
    const job = await this.claim(jobId, !!opts.force);
    if (!job) return 'skipped';
    try {
      return await this.advance(job);
    } catch (err) {
      if (err instanceof LostLeaseError) {
        this.logger.warn({ msg: 'job.lease_lost', jobId });
        return 'skipped';
      }
      this.logger.error({ msg: 'job.unexpected_error', jobId, error: (err as Error).message });
      // Release the lease so the job is retried after backoff rather than waiting for expiry.
      await this.deps.prisma.provisioningJob.updateMany({
        where: { id: jobId, lockedBy: this.workerId },
        data: { lockedBy: null, lockedUntil: null, nextAttemptAt: new Date(Date.now() + backoffDelayMs(job.attempts, { random: this.deps.random })) },
      });
      return 'retry_wait';
    }
  }

  /** Test/maintenance helper: drives a job until it reaches a terminal state (bounded). */
  async runToCompletion(jobId: string, maxIterations = 200): Promise<ProvisioningJob> {
    for (let i = 0; i < maxIterations; i++) {
      const job = await this.deps.prisma.provisioningJob.findUniqueOrThrow({ where: { id: jobId } });
      if (isTerminal(job.status)) return job;
      await this.processJob(jobId, { force: true });
    }
    return this.deps.prisma.provisioningJob.findUniqueOrThrow({ where: { id: jobId } });
  }

  private async advance(initial: ProvisioningJob): Promise<ProcessResult> {
    const { prisma } = this.deps;
    let job = initial;
    const def = getJobDefinition(job.type as OperationType);
    const input = (job.input ?? {}) as Record<string, unknown>;
    const stepDefs = def.steps(input);
    const rows = await prisma.jobStep.findMany({ where: { jobId: job.id }, orderBy: { ordinal: 'asc' } });
    const result: JobResult = { ...((job.result ?? {}) as JobResult) };
    const outputs: Record<string, Record<string, unknown>> = Object.fromEntries(rows.map((r) => [r.stepKey, (r.output ?? {}) as Record<string, unknown>]));
    const account = await prisma.awsAccount.findUniqueOrThrow({ where: { id: job.accountId } });
    const aws = buildAwsContext(account, job.region, { requestId: job.id, actor: `job-${job.id.slice(0, 8)}` });
    const logger = this.logger;

    const baseCtx = { job, input, aws, deps: { ...this.deps, logger }, outputs, result, addCreatedResource: (r: { type: string; name: string; arn?: string; reused?: boolean }) => {
      result.createdResources = [...(result.createdResources ?? []).filter((x) => !(x.type === r.type && x.name === r.name)), r];
    } };

    // Persist job changes with optimistic locking (version) and our lease.
    const update = async (data: Prisma.ProvisioningJobUpdateManyMutationInput & { status?: OperationStatus }) => {
      if (data.status && data.status !== job.status) assertTransition(job.status as OperationStatus, data.status);
      const res = await prisma.provisioningJob.updateMany({
        where: { id: job.id, version: job.version, lockedBy: this.workerId },
        data: { ...data, result: redact(result) as Prisma.InputJsonValue, version: { increment: 1 } },
      });
      if (res.count !== 1) throw new LostLeaseError(job.id);
      job = { ...job, ...(data as Partial<ProvisioningJob>), version: job.version + 1 };
      baseCtx.job = job;
    };

    const audit = async (action: string, outcome: 'SUCCESS' | 'FAILURE', details: Record<string, unknown>) => {
      await prisma.auditLog.create({
        data: {
          organizationId: job.organizationId,
          actorId: job.actorId,
          action,
          resourceRef: `operation:${job.id}`,
          accountId: job.accountId,
          region: job.region,
          outcome,
          operationId: job.id,
          details: redact({ type: job.type, resourceName: job.resourceName, ...details }) as Prisma.InputJsonValue,
        },
      });
    };

    const fail = async (stepId: string | undefined, code: string, message: string, retryable: boolean, details?: Record<string, unknown>): Promise<ProcessResult> => {
      const status: OperationStatus = (result.createdResources ?? []).some((r) => !r.reused) ? 'PARTIALLY_FAILED' : 'FAILED';
      result.retryable = retryable;
      if (details) result.failureDetails = details;
      if (stepId) {
        await prisma.jobStep.update({ where: { id: stepId }, data: { status: 'FAILED', errorCode: code, errorMessage: message.slice(0, 2000), completedAt: new Date() } });
      }
      await update({ status, errorCode: code, errorMessage: message.slice(0, 2000), completedAt: new Date(), lockedBy: null, lockedUntil: null });
      try {
        await def.onFailed?.(baseCtx, { code, message });
      } catch (err) {
        logger.error({ msg: 'job.on_failed_hook_error', jobId: job.id, error: (err as Error).message });
      }
      await audit('OPERATION_FAILED', 'FAILURE', { errorCode: code, partial: status === 'PARTIALLY_FAILED', createdResources: result.createdResources });
      logger.warn({ msg: 'job.failed', jobId: job.id, type: job.type, code, status });
      return 'failed';
    };

    if (job.cancelRequestedAt) {
      await update({ status: 'CANCELLED', completedAt: new Date(), lockedBy: null, lockedUntil: null });
      await audit('OPERATION_CANCELLED', 'SUCCESS', {});
      return 'cancelled';
    }
    if (job.deadlineAt.getTime() < Date.now()) {
      return fail(undefined, 'OPERATION_DEADLINE_EXCEEDED', 'The operation did not complete before its deadline.', true);
    }

    const maxSteps = this.deps.maxStepsPerRun ?? 20;
    for (let executed = 0; ; executed++) {
      const row = rows.find((r) => !DONE_STEP_STATUSES.has(r.status));
      if (!row) {
        await update({ status: 'SUCCEEDED', currentStep: null, completedAt: new Date(), lockedBy: null, lockedUntil: null, errorCode: null, errorMessage: null });
        try {
          await def.onSucceeded?.(baseCtx);
        } catch (err) {
          logger.error({ msg: 'job.on_succeeded_hook_error', jobId: job.id, error: (err as Error).message });
        }
        await audit('OPERATION_SUCCEEDED', 'SUCCESS', { createdResources: result.createdResources });
        logger.info({ msg: 'job.succeeded', jobId: job.id, type: job.type });
        return 'succeeded';
      }
      if (executed >= maxSteps) {
        await update({ lockedBy: null, lockedUntil: null, nextAttemptAt: new Date() });
        return 'progressed';
      }
      const stepDef = stepDefs.find((s) => s.key === row.stepKey);
      if (!stepDef) return fail(row.id, 'STEP_DEFINITION_MISSING', `Step ${row.stepKey} is not defined for ${job.type}.`, false);

      const runningStatus: OperationStatus = row.stepKey.startsWith('VALIDATE') ? 'VALIDATING' : 'RUNNING';
      await update({ status: runningStatus, currentStep: row.stepKey, lockedUntil: new Date(Date.now() + this.leaseMs) });
      const stepAttempts = row.attempts + 1;
      await prisma.jobStep.update({ where: { id: row.id }, data: { status: 'RUNNING', attempts: stepAttempts, startedAt: row.startedAt ?? new Date() } });
      row.attempts = stepAttempts;
      let output = { ...((row.output ?? {}) as Record<string, unknown>) };

      const ctx: StepContext = {
        ...baseCtx,
        job,
        step: { key: row.stepKey, attempts: stepAttempts, output },
        saveOutput: async (patch) => {
          output = { ...output, ...patch };
          ctx.step.output = output;
          outputs[row.stepKey] = output;
          await prisma.jobStep.update({ where: { id: row.id }, data: { output: redact(output) as Prisma.InputJsonValue } });
          await update({});
        },
      };

      let outcome: StepOutcome;
      try {
        outcome = await stepDef.run(ctx);
      } catch (err) {
        if (err instanceof LostLeaseError) throw err;
        if (err instanceof StepFailure) outcome = { kind: 'fail', code: err.code, message: err.message, retryable: err.retryable };
        else if (err instanceof UnsafeSqlInputError) outcome = { kind: 'fail', code: 'VALIDATION_FAILED', message: err.message, retryable: false };
        else if (isAwsProviderError(err) && err.retryable) {
          const attempts = job.attempts + 1;
          if (attempts >= job.maxAttempts) {
            return fail(row.id, `AWS_${err.kind}`, `${err.message} (gave up after ${attempts} attempts)`, true);
          }
          const delay = backoffDelayMs(attempts, { random: this.deps.random });
          await prisma.jobStep.update({ where: { id: row.id }, data: { status: 'RETRY_WAIT', errorCode: `AWS_${err.kind}`, errorMessage: err.message, awsRequestId: err.awsRequestId } });
          await update({ status: 'RETRY_WAIT', attempts, nextAttemptAt: new Date(Date.now() + delay), lockedBy: null, lockedUntil: null });
          logger.warn({ msg: 'job.retry_wait', jobId: job.id, step: row.stepKey, kind: err.kind, delayMs: delay });
          return 'retry_wait';
        } else if (isAwsProviderError(err)) {
          outcome = { kind: 'fail', code: `AWS_${err.kind}`, message: err.message, retryable: err.kind === 'ACCESS_DENIED' || err.kind === 'QUOTA_EXCEEDED' || err.kind === 'CONFLICT' };
          await prisma.jobStep.update({ where: { id: row.id }, data: { awsRequestId: err.awsRequestId } });
        } else {
          logger.error({ msg: 'job.step_error', jobId: job.id, step: row.stepKey, error: scrub((err as Error).message) });
          outcome = { kind: 'fail', code: 'INTERNAL_ERROR', message: 'The step failed unexpectedly.', retryable: true };
        }
      }

      switch (outcome.kind) {
        case 'done':
        case 'skip': {
          output = { ...output, ...(outcome.output ?? {}) };
          outputs[row.stepKey] = output;
          const status = outcome.kind === 'done' ? 'SUCCEEDED' : 'SKIPPED';
          await prisma.jobStep.update({
            where: { id: row.id },
            data: { status, output: redact(output) as Prisma.InputJsonValue, completedAt: new Date(), errorCode: null, errorMessage: null, awsRequestId: outcome.kind === 'done' ? outcome.awsRequestId : undefined },
          });
          row.status = status;
          // Checkpoint the job result after each successful step.
          await update({});
          continue;
        }
        case 'wait': {
          output = { ...output, ...(outcome.output ?? {}) };
          outputs[row.stepKey] = output;
          await prisma.jobStep.update({ where: { id: row.id }, data: { status: 'WAITING_FOR_AWS', output: redact(output) as Prisma.InputJsonValue, errorMessage: outcome.message ?? null } });
          await update({ status: 'WAITING_FOR_AWS', nextAttemptAt: new Date(Date.now() + outcome.delayMs), lockedBy: null, lockedUntil: null });
          return 'waiting';
        }
        case 'fail':
          return fail(row.id, outcome.code, outcome.message, outcome.retryable ?? false, outcome.details);
      }
    }
  }
}

/** Resets an eligible failed job so it resumes from the failed step. */
export async function resetJobForRetry(tx: Prisma.TransactionClient, job: ProvisioningJob, deadlineMs: number): Promise<void> {
  const steps = await tx.jobStep.findMany({ where: { jobId: job.id } });
  for (const s of steps) {
    if (DONE_STEP_STATUSES.has(s.status)) continue;
    const prev = (s.output ?? {}) as Record<string, unknown>;
    // Clear in-flight statement references (their outcome was definitive) but bump the
    // generation so new Data API client tokens are issued.
    await tx.jobStep.update({
      where: { id: s.id },
      data: { status: 'PENDING', errorCode: null, errorMessage: null, completedAt: null, output: { generation: Number(prev.generation ?? 0) + 1 } },
    });
  }
  const result = { ...((job.result ?? {}) as Record<string, unknown>) };
  delete result.retryable;
  delete result.failureDetails;
  const res = await tx.provisioningJob.updateMany({
    where: { id: job.id, version: job.version, status: { in: ['FAILED', 'PARTIALLY_FAILED'] } },
    data: {
      status: 'PENDING',
      errorCode: null,
      errorMessage: null,
      completedAt: null,
      attempts: 0,
      nextAttemptAt: new Date(),
      lockedBy: null,
      lockedUntil: null,
      deadlineAt: new Date(Date.now() + deadlineMs),
      result: result as Prisma.InputJsonValue,
      version: { increment: 1 },
    },
  });
  if (res.count !== 1) throw new Error('VERSION_CONFLICT');
  await tx.outboxEvent.create({ data: { eventType: 'operation.retried', aggregateId: job.id, payload: { operationId: job.id } } });
}

export const ACTIVE_JOB_STATUSES = ACTIVE_STATUSES;
