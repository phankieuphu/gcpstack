import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import {
  auditQuery,
  AuditLogEntry,
  ConfirmableAction,
  confirmationRequest,
  costEstimateQuery,
  ErrorCodes,
  METRIC_NAMES,
  metricsQuery,
  OperationAccepted,
  OperationType,
  operationsQuery,
  Permission,
  uuid,
} from '@redshift-console/api-contract';
import { AwsProvider, MetricQuery } from '@redshift-console/aws-provider';
import { Prisma, PrismaClient } from '@redshift-console/database';
import { costForRpuSeconds, decodeKeysetCursor, encodeKeysetCursor, getJobDefinition, resetJobForRetry } from '@redshift-console/domain';
import type { Request } from 'express';
import { CurrentScope, RequirePermissions } from '../auth/decorators';
import { APP_CONFIG, AppConfig } from '../config';
import { observed, ok } from '../common/envelope';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { parse } from '../common/http';
import type { RegionScope } from '../common/types';
import { AuditService } from '../core/audit.service';
import { ConfirmationService } from '../core/confirmation.service';
import { toAccepted, toOperationDto } from '../core/jobs.service';
import { AWS_PROVIDER, PRISMA } from '../core/tokens';
import { listAll } from './support';

const SCOPE = 'accounts/:accountId/regions/:region';

const METRIC_SPEC: Record<(typeof METRIC_NAMES)[number], { stat: string; unit: string; label: string; dimension: 'Workgroup' | 'Namespace' }> = {
  ComputeCapacity: { stat: 'Average', unit: 'RPU', label: 'Compute capacity', dimension: 'Workgroup' },
  ComputeSeconds: { stat: 'Sum', unit: 'RPU-seconds', label: 'Compute seconds', dimension: 'Workgroup' },
  QueriesCompleted: { stat: 'Sum', unit: 'Count', label: 'Queries completed', dimension: 'Workgroup' },
  QueriesFailed: { stat: 'Sum', unit: 'Count', label: 'Queries failed', dimension: 'Workgroup' },
  QueryDuration: { stat: 'Average', unit: 'Microseconds', label: 'Query duration', dimension: 'Workgroup' },
  DatabaseConnections: { stat: 'Average', unit: 'Count', label: 'Database connections', dimension: 'Workgroup' },
  DataStorage: { stat: 'Average', unit: 'Megabytes', label: 'Data storage', dimension: 'Namespace' },
};

/** Permission required to retry or confirm actions of each kind (on top of operations:retry). */
const TYPE_PERMISSION: Record<OperationType, Permission> = {
  PROVISION_REDSHIFT: 'redshift:provision',
  DELETE_WORKGROUP: 'redshift:delete',
  DELETE_NAMESPACE: 'redshift:delete',
  IMPORT_S3: 'data:import',
  EXPORT_S3: 'data:export',
  RESTORE_SNAPSHOT: 'snapshots:restore',
  DATABASE_ADMIN: 'database:admin',
  CREATE_RDS_INTEGRATION: 'rds:manage',
  DELETE_RDS_INTEGRATION: 'rds:manage',
};

const ACTION_PERMISSION: Record<ConfirmableAction, Permission> = {
  DELETE_NAMESPACE: 'redshift:delete',
  DELETE_WORKGROUP: 'redshift:delete',
  DELETE_SNAPSHOT: 'snapshots:manage',
  DELETE_S3_OBJECTS: 's3:delete',
  DELETE_SECURITY_GROUP_RULE: 'network:write',
  DELETE_RDS_INTEGRATION: 'rds:manage',
  RESTORE_NAMESPACE: 'snapshots:restore',
};

@Controller(SCOPE)
export class OperationsController {
  constructor(
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly confirmations: ConfirmationService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Monitoring
  // -------------------------------------------------------------------------------------------
  @Get('metrics')
  @RequirePermissions('monitoring:read')
  async metrics(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(metricsQuery, query);
    const endTime = q.endTime ? new Date(q.endTime) : new Date();
    const startTime = q.startTime ? new Date(q.startTime) : new Date(endTime.getTime() - 3 * 3600_000);
    if (startTime >= endTime) throw badRequest('startTime must be before endTime.', [{ field: 'startTime', code: 'INVALID_RANGE', message: 'startTime must be before endTime.' }]);
    const span = (endTime.getTime() - startTime.getTime()) / 1000;
    // Keep at most ~360 points per series; CloudWatch periods are multiples of 60s.
    const periodSeconds = q.periodSeconds ?? Math.max(60, Math.ceil(span / 360 / 60) * 60);
    const workgroups = q.workgroupName
      ? [await this.provider.redshift.getWorkgroup(scope.aws, q.workgroupName)]
      : (await listAll((t) => this.provider.redshift.listWorkgroups(scope.aws, { nextToken: t }), 20)).items;
    const metrics = q.metrics ?? ['ComputeCapacity', 'ComputeSeconds', 'QueriesCompleted', 'QueryDuration'];
    const queries: MetricQuery[] = [];
    const labels = new Map<string, { metric: (typeof METRIC_NAMES)[number]; resource: string }>();
    workgroups.forEach((w, wi) =>
      metrics.forEach((m, mi) => {
        const spec = METRIC_SPEC[m];
        const id = `m${wi}_${mi}`;
        labels.set(id, { metric: m, resource: spec.dimension === 'Workgroup' ? w.name : w.namespaceName });
        queries.push({ id, namespace: 'AWS/Redshift-Serverless', metricName: m, dimensions: spec.dimension === 'Workgroup' ? { Workgroup: w.name } : { Namespace: w.namespaceName }, stat: spec.stat, periodSeconds });
      }),
    );
    const results = queries.length ? await this.provider.cloudWatch.getMetricData(scope.aws, { queries, startTime, endTime }) : [];
    const series = results.map((r) => {
      const { metric, resource } = labels.get(r.id)!;
      const spec = METRIC_SPEC[metric];
      const available = r.values.length > 0 && r.status !== 'Forbidden';
      return {
        id: `${resource}:${metric}`,
        label: spec.label,
        unit: spec.unit,
        resourceName: resource,
        available,
        // Missing data is reported as unavailable, never as zero.
        unavailableReason: available ? undefined : r.status === 'Forbidden' ? 'The account role cannot read CloudWatch metrics.' : 'No data points in the selected period.',
        points: r.timestamps.map((t, i) => ({ timestamp: t, value: r.values[i] ?? null })),
      };
    });
    return observed({ periodSeconds, startTime: startTime.toISOString(), endTime: endTime.toISOString(), series });
  }

  @Get('cost-estimates')
  @RequirePermissions('monitoring:read')
  async costEstimates(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(costEstimateQuery, query);
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const elapsedDays = Math.max((now.getTime() - monthStart.getTime()) / 86400_000, 1 / 24);
    const base = { currency: 'USD', calculatedAt: now.toISOString() };
    const probe = costForRpuSeconds(0, scope.region, this.config.rpuPriceOverrides);
    if (!probe) return { ...base, available: false, unavailableReason: `No RPU price is configured for ${scope.region}.`, assumptions: [], breakdown: [] };
    const workgroups = q.workgroupName
      ? [await this.provider.redshift.getWorkgroup(scope.aws, q.workgroupName)]
      : (await listAll((t) => this.provider.redshift.listWorkgroups(scope.aws, { nextToken: t }), 50)).items;
    const results = workgroups.length
      ? await this.provider.cloudWatch.getMetricData(scope.aws, {
          startTime: monthStart,
          endTime: now,
          queries: workgroups.map((w, i) => ({ id: `c${i}`, namespace: 'AWS/Redshift-Serverless', metricName: 'ComputeSeconds', dimensions: { Workgroup: w.name }, stat: 'Sum', periodSeconds: 86400 })),
        })
      : [];
    let totalMicros = 0;
    const breakdown = workgroups.map((w, i) => {
      const seconds = (results[i]?.values ?? []).reduce((s, v) => s + v, 0);
      const cost = costForRpuSeconds(seconds, scope.region, this.config.rpuPriceOverrides)!;
      totalMicros += Math.round(Number(cost.amount) * 100);
      return { resourceName: w.name, category: 'COMPUTE', rpuHours: cost.rpuHours, amount: cost.amount, dataAvailable: (results[i]?.values.length ?? 0) > 0 };
    });
    const mtd = (totalMicros / 100).toFixed(2);
    const projected = ((totalMicros / 100 / elapsedDays) * daysInMonth).toFixed(2);
    return {
      ...base,
      available: true,
      estimatedMonthToDateAmount: mtd,
      projectedMonthlyAmount: projected,
      assumptions: [
        `RPU-hour price ${probe.price} USD in ${scope.region} (configurable estimate).`,
        'Compute only: storage, data transfer, snapshots and taxes are excluded.',
        'Projection extrapolates month-to-date consumption linearly.',
        'Workgroups without CloudWatch data are counted as zero consumption and flagged with dataAvailable=false.',
      ],
      breakdown,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Operations
  // -------------------------------------------------------------------------------------------
  @Get('operations')
  @RequirePermissions('operations:read')
  async list(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(operationsQuery, query);
    const limit = q.limit ?? 25;
    const binding = { status: q.status, type: q.type, limit };
    const after = decodeKeysetCursor(q.cursor, binding);
    const where: Prisma.ProvisioningJobWhereInput = {
      accountId: scope.account.id,
      region: scope.region,
      ...(q.status ? { status: q.status.toUpperCase() } : {}),
      ...(q.type ? { type: q.type.toUpperCase() } : {}),
      ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}),
    };
    const jobs = await this.prisma.provisioningJob.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1 });
    const pageJobs = jobs.slice(0, limit);
    const steps = await this.prisma.jobStep.findMany({ where: { jobId: { in: pageJobs.map((j) => j.id) } } });
    const last = pageJobs[pageJobs.length - 1];
    return ok(
      pageJobs.map((j) => toOperationDto(j, steps.filter((s) => s.jobId === j.id))),
      { nextCursor: jobs.length > limit && last ? encodeKeysetCursor(last.createdAt, last.id, binding) : undefined },
    );
  }

  private async findJob(scope: RegionScope, id: string) {
    if (!uuid.safeParse(id).success) throw notFound();
    const job = await this.prisma.provisioningJob.findUnique({ where: { id } });
    if (!job || job.accountId !== scope.account.id || job.region !== scope.region) throw notFound();
    return job;
  }

  @Get('operations/:id')
  @RequirePermissions('operations:read')
  async get(@CurrentScope() scope: RegionScope, @Param('id') id: string) {
    const job = await this.findJob(scope, id);
    return toOperationDto(job, await this.prisma.jobStep.findMany({ where: { jobId: id } }));
  }

  @Post('operations/:id/retry')
  @RequirePermissions('operations:retry')
  @HttpCode(202)
  async retry(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string): Promise<OperationAccepted> {
    const job = await this.findJob(scope, id);
    const needed = TYPE_PERMISSION[job.type as OperationType];
    if (needed && !scope.permissions.has(needed)) throw forbidden(`Retrying this operation requires the ${needed} permission.`);
    const retryable = (job.result as { retryable?: boolean } | null)?.retryable === true;
    if (!['FAILED', 'PARTIALLY_FAILED'].includes(job.status) || !retryable) {
      throw conflict(`The operation is ${job.status}${job.status.includes('FAILED') ? ' and its failure is not retryable' : ''}.`, ErrorCodes.OPERATION_NOT_RETRYABLE, job.id);
    }
    await this.prisma.$transaction(async (tx) => {
      try {
        await resetJobForRetry(tx, job, getJobDefinition(job.type as OperationType).deadlineMs);
      } catch (err) {
        if ((err as Error).message === 'VERSION_CONFLICT') throw conflict('The operation changed concurrently; reload and retry.', ErrorCodes.VERSION_CONFLICT, job.id);
        throw err;
      }
      await this.audit.record(req, { action: 'OPERATION_RETRY_REQUESTED', resourceRef: `operation:${job.id}`, outcome: 'SUCCESS', operationId: job.id, details: { previousStatus: job.status, errorCode: job.errorCode } }, tx);
    });
    const updated = await this.prisma.provisioningJob.findUniqueOrThrow({ where: { id } });
    return toAccepted(updated);
  }

  // -------------------------------------------------------------------------------------------
  // Audit
  // -------------------------------------------------------------------------------------------
  @Get('audit-logs')
  @RequirePermissions('audit:read')
  async auditLogs(@CurrentScope() scope: RegionScope, @Req() req: Request, @Query() query: unknown) {
    const q = parse(auditQuery, query);
    const limit = q.limit ?? 50;
    const binding = { ...q, cursor: undefined, limit };
    const after = decodeKeysetCursor(q.cursor, binding);
    const where: Prisma.AuditLogWhereInput = {
      organizationId: req.principal!.organizationId,
      accountId: scope.account.id,
      OR: [{ region: scope.region }, { region: null }],
      ...(q.action ? { action: q.action } : {}),
      ...(q.outcome ? { outcome: q.outcome } : {}),
      ...(q.resourceRef ? { resourceRef: q.resourceRef } : {}),
      ...(q.actorId ? { actorId: q.actorId } : {}),
      AND: [
        ...(q.from ? [{ createdAt: { gte: new Date(q.from) } }] : []),
        ...(q.to ? [{ createdAt: { lte: new Date(q.to) } }] : []),
        ...(after ? [{ OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] }] : []),
      ],
    };
    const rows = await this.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const items: AuditLogEntry[] = page.map((r) => ({
      id: r.id,
      actorId: r.actorId ?? undefined,
      actorEmail: r.actorEmail ?? undefined,
      action: r.action,
      resourceRef: r.resourceRef,
      outcome: r.outcome as AuditLogEntry['outcome'],
      accountId: r.accountId ?? undefined,
      region: r.region ?? undefined,
      requestId: r.requestId ?? undefined,
      operationId: r.operationId ?? undefined,
      ipAddress: r.ipAddress ?? undefined,
      details: r.details as Record<string, unknown>,
      createdAt: r.createdAt.toISOString(),
    }));
    return ok(items, { nextCursor: rows.length > limit && last ? encodeKeysetCursor(last.createdAt, last.id, binding) : undefined });
  }

  // -------------------------------------------------------------------------------------------
  // Confirmations for reviewed destructive actions
  // -------------------------------------------------------------------------------------------
  @Post('confirmations')
  @HttpCode(201)
  async confirm(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(confirmationRequest, body);
    const needed = ACTION_PERMISSION[input.action];
    if (!scope.permissions.has(needed)) {
      await this.audit.record(req, { action: 'AUTHORIZATION_DENIED', resourceRef: `confirmation:${input.action}`, outcome: 'DENIED', details: { missingPermissions: [needed] } });
      throw forbidden(`This action requires the ${needed} permission.`);
    }
    const token = await this.confirmations.create(req, scope, input);
    await this.audit.record(req, { action: 'CONFIRMATION_ISSUED', resourceRef: `${input.action}:${input.resourceName}`, outcome: 'SUCCESS', details: { confirmationId: token.confirmationId, expiresAt: token.expiresAt } });
    return token;
  }
}
