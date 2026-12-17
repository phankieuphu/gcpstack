import type { OperationType } from '@redshift-console/api-contract';
import { Prisma, ProvisioningJob } from '@redshift-console/database';
import { getJobDefinition } from './registry';

export interface EnqueueJobInput {
  organizationId: string;
  accountId: string;
  region: string;
  actorId: string;
  type: OperationType;
  resourceName?: string;
  input: Record<string, unknown>;
  deadlineMs?: number;
  id?: string;
}

/**
 * Creates the job, its step checkpoints and an outbox event in the caller's transaction
 * (transactional outbox: the job is dispatched if and only if it was committed).
 */
export async function enqueueJob(tx: Prisma.TransactionClient, req: EnqueueJobInput): Promise<ProvisioningJob> {
  const def = getJobDefinition(req.type);
  const steps = def.steps(req.input);
  const job = await tx.provisioningJob.create({
    data: {
      id: req.id,
      organizationId: req.organizationId,
      accountId: req.accountId,
      region: req.region,
      actorId: req.actorId,
      type: req.type,
      resourceName: req.resourceName,
      input: req.input as Prisma.InputJsonValue,
      deadlineAt: new Date(Date.now() + (req.deadlineMs ?? def.deadlineMs)),
      currentStep: steps[0]?.key,
    },
  });
  await tx.jobStep.createMany({ data: steps.map((s, ordinal) => ({ jobId: job.id, stepKey: s.key, ordinal })) });
  await tx.outboxEvent.create({ data: { eventType: 'operation.created', aggregateId: job.id, payload: { operationId: job.id, type: req.type } } });
  return job;
}
