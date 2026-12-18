import { Inject, Injectable } from '@nestjs/common';
import { ErrorCodes } from '@redshift-console/api-contract';
import { isUniqueViolation, Prisma, PrismaClient } from '@redshift-console/database';
import { canonicalJson, sha256 } from '@redshift-console/domain';
import type { Request } from 'express';
import { APP_CONFIG, AppConfig } from '../config';
import { AppError, badRequest } from '../common/errors';
import { PRISMA } from './tokens';

export interface StoredResponse<T> {
  status: number;
  body: T;
  replayed: boolean;
}

/**
 * Duplicate-request protection for retryable mutations (Idempotency-Key header).
 * The key is scoped to the user, method and route; reusing it with a different body is a 409.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async execute<T>(
    req: Request,
    body: unknown,
    opts: { required?: boolean; before?: () => Promise<void> },
    fn: (tx: Prisma.TransactionClient) => Promise<{ status: number; body: T; ref?: string }>,
  ): Promise<StoredResponse<T>> {
    const key = req.header('idempotency-key');
    if (!key) {
      if (opts.required) throw badRequest('The Idempotency-Key header is required for this operation.', [{ field: 'Idempotency-Key', code: 'REQUIRED', message: 'Provide a unique key per logical request.' }]);
      await opts.before?.();
      const out = await this.prisma.$transaction((tx) => fn(tx), { timeout: 15_000 });
      return { status: out.status, body: out.body, replayed: false };
    }
    if (!/^[A-Za-z0-9_-]{8,255}$/.test(key)) throw badRequest('Idempotency-Key must be 8-255 URL-safe characters.');
    const scopeHash = sha256(`${req.principal?.userId}|${req.method}|${req.baseUrl}${req.route?.path ?? req.path}|${JSON.stringify(req.params)}`);
    const requestHash = sha256(canonicalJson(body ?? null));

    const existing = await this.prisma.idempotencyKey.findUnique({ where: { scopeHash_key: { scopeHash, key } } });
    if (existing && existing.expiresAt > new Date()) return this.replay<T>(existing, requestHash);
    if (existing) await this.prisma.idempotencyKey.delete({ where: { id: existing.id } });
    // Validation against AWS runs outside the database transaction.
    await opts.before?.();

    try {
      return await this.prisma.$transaction(async (tx) => {
        const record = await tx.idempotencyKey.create({
          data: { scopeHash, key, requestHash, expiresAt: new Date(Date.now() + this.config.IDEMPOTENCY_TTL_HOURS * 3600_000) },
        });
        const out = await fn(tx);
        await tx.idempotencyKey.update({
          where: { id: record.id },
          data: { responseStatus: out.status, responseBody: out.body as Prisma.InputJsonValue, responseRef: out.ref },
        });
        return { status: out.status, body: out.body, replayed: false };
      }, { timeout: 15_000 });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // A concurrent request with the same key committed first.
        const winner = await this.prisma.idempotencyKey.findUnique({ where: { scopeHash_key: { scopeHash, key } } });
        if (winner) return this.replay<T>(winner, requestHash);
      }
      throw err;
    }
  }

  private replay<T>(record: { requestHash: string; responseStatus: number | null; responseBody: Prisma.JsonValue | null; responseRef: string | null }, requestHash: string): StoredResponse<T> {
    if (record.requestHash !== requestHash) {
      throw new AppError(409, ErrorCodes.IDEMPOTENCY_KEY_REUSED, 'The Idempotency-Key was already used with a different request body.');
    }
    if (record.responseStatus === null) {
      throw new AppError(409, ErrorCodes.IDEMPOTENCY_REQUEST_IN_PROGRESS, 'A request with this Idempotency-Key is still being processed.', { retryable: true });
    }
    return { status: record.responseStatus, body: record.responseBody as T, replayed: true };
  }
}
