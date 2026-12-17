import { Inject, Injectable } from '@nestjs/common';
import type { OperationAccepted, OperationDto, OperationStatus, OperationType } from '@redshift-console/api-contract';
import { JobStep, Prisma, PrismaClient, ProvisioningJob } from '@redshift-console/database';
import { enqueueJob, isActive } from '@redshift-console/domain';
import type { Request } from 'express';
import { PRISMA } from './tokens';

export function toAccepted(job: ProvisioningJob): OperationAccepted {
  return { operationId: job.id, status: job.status as OperationStatus, type: job.type as OperationType, submittedAt: job.createdAt.toISOString() };
}

export function toOperationDto(job: ProvisioningJob, steps: JobStep[]): OperationDto {
  const result = (job.result ?? {}) as Record<string, unknown> & { createdResources?: Array<{ type: string; name: string; arn?: string }>; retryable?: boolean };
  const { createdResources, retryable, ...rest } = result;
  return {
    id: job.id,
    status: job.status as OperationStatus,
    type: job.type as OperationType,
    resourceName: job.resourceName ?? undefined,
    currentStep: job.currentStep ?? undefined,
    steps: steps
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((s) => ({
        name: s.stepKey,
        status: s.status,
        message: s.errorMessage ?? undefined,
        attempts: s.attempts,
        startedAt: s.startedAt?.toISOString(),
        finishedAt: s.completedAt?.toISOString(),
        awsRequestId: s.awsRequestId ?? undefined,
      })),
    canRetry: (job.status === 'FAILED' || job.status === 'PARTIALLY_FAILED') && retryable === true,
    canCancel: false,
    completedResources: createdResources,
    result: rest,
    errorCode: job.errorCode ?? undefined,
    errorMessage: job.errorMessage ?? undefined,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  };
}

@Injectable()
export class JobsService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  async enqueue(
    tx: Prisma.TransactionClient,
    req: Request,
    type: OperationType,
    input: Record<string, unknown>,
    opts: { resourceName?: string; id?: string } = {},
  ): Promise<ProvisioningJob> {
    const p = req.principal!;
    const scope = req.scope!;
    return enqueueJob(tx, {
      id: opts.id,
      organizationId: p.organizationId,
      accountId: scope.account.id,
      region: scope.region!,
      actorId: p.userId,
      type,
      resourceName: opts.resourceName,
      input,
    });
  }

  async findActive(accountId: string, region: string, type: OperationType, resourceName: string): Promise<ProvisioningJob | undefined> {
    const jobs = await this.prisma.provisioningJob.findMany({ where: { accountId, region, type, resourceName }, orderBy: { createdAt: 'desc' }, take: 5 });
    return jobs.find((j) => isActive(j.status));
  }
}
