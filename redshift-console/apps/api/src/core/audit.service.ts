import { Inject, Injectable } from '@nestjs/common';
import { Prisma, PrismaClient } from '@redshift-console/database';
import { redact } from '@redshift-console/domain';
import type { Request } from 'express';
import { PRISMA } from './tokens';

export interface AuditEvent {
  action: string;
  resourceRef: string;
  outcome: 'SUCCESS' | 'DENIED' | 'FAILURE';
  accountId?: string;
  region?: string;
  operationId?: string;
  details?: Record<string, unknown>;
}

@Injectable()
export class AuditService {
  constructor(@Inject(PRISMA) private readonly prisma: PrismaClient) {}

  /** Appends an audit record. Details are redacted; audit records are never updated. */
  async record(req: Request, event: AuditEvent, tx?: Prisma.TransactionClient): Promise<void> {
    const p = req.principal;
    if (!p) return;
    await (tx ?? this.prisma).auditLog.create({
      data: {
        organizationId: p.organizationId,
        actorId: p.userId,
        actorEmail: p.email,
        action: event.action,
        resourceRef: event.resourceRef,
        accountId: event.accountId ?? req.scope?.account.id,
        region: event.region ?? req.scope?.region,
        outcome: event.outcome,
        requestId: req.requestId,
        operationId: event.operationId,
        ipAddress: req.ip,
        userAgent: req.header('user-agent')?.slice(0, 512),
        details: redact(event.details ?? {}) as Prisma.InputJsonValue,
      },
    });
  }
}
