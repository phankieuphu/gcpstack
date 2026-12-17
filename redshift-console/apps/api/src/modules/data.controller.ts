import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import {
  bucketName,
  createBucketRequest,
  deleteObjectsRequest,
  ErrorCodes,
  exportRequest,
  importRequest,
  initiateUploadRequest,
  listObjectsQuery,
  listQuery,
  OperationAccepted,
  updateBucketSecurityRequest,
  uuid,
} from '@redshift-console/api-contract';
import { AwsProvider, BucketEncryption, isNotFound } from '@redshift-console/aws-provider';
import { Prisma, PrismaClient } from '@redshift-console/database';
import { decodeTokenCursor, encodeTokenCursor, FieldCipher, findKmsKey, listInMemory, validateKmsKey } from '@redshift-console/domain';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { CurrentScope, RequirePermissions } from '../auth/decorators';
import { APP_CONFIG, AppConfig } from '../config';
import { observed, ok } from '../common/envelope';
import { conflict, notFound, unprocessable } from '../common/errors';
import { parse } from '../common/http';
import type { RegionScope } from '../common/types';
import { AuditService } from '../core/audit.service';
import { ConfirmationService } from '../core/confirmation.service';
import { IdempotencyService } from '../core/idempotency.service';
import { JobsService, toAccepted } from '../core/jobs.service';
import { AWS_PROVIDER, CIPHER, PRISMA } from '../core/tokens';
import { confirmationIdFrom, mapLimit } from './support';

const SCOPE = 'accounts/:accountId/regions/:region';

@Controller(SCOPE)
export class DataController {
  constructor(
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(CIPHER) private readonly cipher: FieldCipher,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly confirmations: ConfirmationService,
    private readonly idempotency: IdempotencyService,
    private readonly jobs: JobsService,
  ) {}

  /** Server-side validation that a bucket belongs to the account and the selected region. */
  private async inScopeBucket(scope: RegionScope, name: string, field = 'bucket'): Promise<void> {
    parse(bucketName, name);
    try {
      const region = await this.provider.s3.getBucketRegion(scope.aws, name);
      if (region !== scope.region) throw notFound(`Bucket ${name} is not in ${scope.region}.`);
    } catch (err) {
      if (isNotFound(err)) throw notFound(`Bucket ${name} was not found in this account (${field}).`);
      throw err;
    }
  }

  private async bucketSecurity(scope: RegionScope, bucket: string) {
    const [enc, blocked, tls] = await Promise.all([
      this.provider.s3.getBucketEncryption(scope.aws, bucket),
      this.provider.s3.getPublicAccessBlock(scope.aws, bucket),
      this.provider.s3.getTlsEnforced(scope.aws, bucket),
    ]);
    return { bucket, encryptionType: enc.type, kmsKeyId: enc.kmsKeyId, blockPublicAccess: blocked, enforceTls: tls };
  }

  // -------------------------------------------------------------------------------------------
  // Buckets and objects
  // -------------------------------------------------------------------------------------------
  @Get('s3/buckets')
  @RequirePermissions('s3:read')
  async listBuckets(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const all = (await this.provider.s3.listBuckets(scope.aws)).filter((b) => !b.region || b.region === scope.region).slice(0, this.config.INVENTORY_LIMIT);
    const page = listInMemory(
      all.map((b) => ({ name: b.name, region: b.region ?? scope.region, createdAt: b.createdAt ?? '' })),
      { ...q, searchFields: ['name'], sortFields: ['name', 'createdAt'], defaultSort: 'name' },
    );
    const items = await mapLimit(page.items, 5, async (b) => {
      const sec = await this.bucketSecurity(scope, b.name).catch(() => undefined);
      return { ...b, encryptionType: sec?.encryptionType, kmsKeyId: sec?.kmsKeyId, publicAccessBlocked: sec?.blockPublicAccess ?? false, enforceTls: sec?.enforceTls };
    });
    return observed(items, page.nextCursor);
  }

  @Post('s3/buckets')
  @RequirePermissions('s3:write')
  @HttpCode(201)
  async createBucket(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createBucketRequest, body);
    if (!input.blockPublicAccess) {
      throw unprocessable('Public buckets are not allowed by policy.', [{ field: 'blockPublicAccess', code: 'POLICY_VIOLATION', message: 'S3 Block Public Access must be enabled.' }], ErrorCodes.POLICY_VIOLATION);
    }
    if (input.encryptionType === 'aws:kms') {
      if (!input.kmsKeyId) throw unprocessable('A KMS key is required for SSE-KMS.', [{ field: 'kmsKeyId', code: 'REQUIRED', message: 'Select a KMS key.' }]);
      const errs = validateKmsKey(await findKmsKey(this.provider, scope.aws, input.kmsKeyId), 'kmsKeyId');
      if (errs.length) throw unprocessable('The KMS key cannot be used.', errs.map((e) => ({ field: e.field!, code: e.code, message: e.message })));
    }
    const bucket = await this.provider.s3.createBucket(scope.aws, { name: input.name, tags: { ...(input.tags ?? {}), ManagedBy: 'redshift-console', CreatedBy: req.principal!.userId } });
    await this.provider.s3.putPublicAccessBlock(scope.aws, input.name, true);
    await this.provider.s3.putBucketEncryption(scope.aws, input.name, { type: input.encryptionType, kmsKeyId: input.kmsKeyId });
    await this.provider.s3.enforceTls(scope.aws, input.name);
    await this.audit.record(req, { action: 'BUCKET_CREATED', resourceRef: `arn:aws:s3:::${input.name}`, outcome: 'SUCCESS', details: { encryptionType: input.encryptionType } });
    return { name: bucket.name, region: scope.region, encryptionType: input.encryptionType, kmsKeyId: input.kmsKeyId, publicAccessBlocked: true, enforceTls: true, createdAt: bucket.createdAt ?? new Date().toISOString() };
  }

  @Get('s3/buckets/:bucket/objects')
  @RequirePermissions('s3:read')
  async listObjects(@CurrentScope() scope: RegionScope, @Param('bucket') bucket: string, @Query() query: unknown) {
    const q = parse(listObjectsQuery, query);
    await this.inScopeBucket(scope, bucket);
    const binding = { bucket, prefix: q.prefix ?? '' };
    const page = await this.provider.s3.listObjects(scope.aws, { bucket, prefix: q.prefix, delimiter: '/', continuationToken: decodeTokenCursor(q.cursor, binding), maxKeys: q.limit ?? 200 });
    const items = [
      ...page.prefixes.map((p) => ({ key: p, isPrefix: true })),
      ...page.objects.map((o) => ({ key: o.key, isPrefix: false, sizeBytes: o.size, lastModified: o.lastModified, storageClass: o.storageClass, eTag: o.eTag })),
    ];
    return observed(items, page.nextToken ? encodeTokenCursor(page.nextToken, binding) : undefined);
  }

  @Post('s3/uploads')
  @RequirePermissions('s3:write')
  @HttpCode(201)
  async initiateUpload(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(initiateUploadRequest, body);
    if (input.sizeBytes > this.config.UPLOAD_MAX_BYTES) {
      throw unprocessable('The file is too large.', [{ field: 'sizeBytes', code: 'UPLOAD_TOO_LARGE', message: `Uploads are limited to ${this.config.UPLOAD_MAX_BYTES} bytes.` }]);
    }
    if (input.key.endsWith('/') || input.key.split('/').some((seg) => seg === '..' || seg === '.')) {
      throw unprocessable('The object key is not allowed.', [{ field: 'key', code: 'KEY_NOT_ALLOWED', message: 'Use a file key without relative path segments or a trailing slash.' }]);
    }
    await this.inScopeBucket(scope, input.bucket);
    try {
      await this.provider.s3.headObject(scope.aws, input.bucket, input.key);
      throw conflict(`s3://${input.bucket}/${input.key} already exists; choose another key.`, ErrorCodes.RESOURCE_EXISTS);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    const enc = await this.provider.s3.getBucketEncryption(scope.aws, input.bucket);
    const encryption: BucketEncryption = enc.type === 'NONE' ? { type: 'AES256' } : enc;
    const expiresAt = new Date(Date.now() + this.config.UPLOAD_URL_TTL_SECONDS * 1000);
    const post = await this.provider.s3.createPresignedPost(scope.aws, {
      bucket: input.bucket,
      key: input.key,
      contentType: input.contentType,
      maxBytes: input.sizeBytes,
      expiresSeconds: this.config.UPLOAD_URL_TTL_SECONDS,
      encryption,
    });
    const transfer = await this.prisma.dataTransfer.create({
      data: {
        organizationId: req.principal!.organizationId,
        accountId: scope.account.id,
        region: scope.region,
        actorId: req.principal!.userId,
        direction: 'UPLOAD',
        sourceRef: 'browser',
        targetRef: `s3://${input.bucket}/${input.key}`,
        sizeBytes: BigInt(input.sizeBytes),
        expiresAt,
        details: { bucket: input.bucket, key: input.key, contentType: input.contentType, encryption: encryption.type } as Prisma.InputJsonValue,
      },
    });
    await this.audit.record(req, { action: 'UPLOAD_INITIATED', resourceRef: `arn:aws:s3:::${input.bucket}/${input.key}`, outcome: 'SUCCESS', details: { sizeBytes: input.sizeBytes, uploadId: transfer.id } });
    return { uploadId: transfer.id, uploadUrl: post.url, method: 'POST' as const, fields: post.fields, expiresAt: expiresAt.toISOString(), maxBytes: input.sizeBytes };
  }

  @Post('s3/uploads/:id/complete')
  @RequirePermissions('s3:write')
  @HttpCode(200)
  async completeUpload(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string) {
    if (!uuid.safeParse(id).success) throw notFound();
    const t = await this.prisma.dataTransfer.findUnique({ where: { id } });
    if (!t || t.direction !== 'UPLOAD' || t.actorId !== req.principal!.userId || t.accountId !== scope.account.id || t.region !== scope.region) throw notFound();
    const details = t.details as { bucket: string; key: string; encryption: string };
    if (t.status === 'COMPLETED') return { uploadId: t.id, status: t.status, bucket: details.bucket, key: details.key, sizeBytes: Number(t.sizeBytes), encryption: details.encryption };
    let head;
    try {
      head = await this.provider.s3.headObject(scope.aws, details.bucket, details.key);
    } catch (err) {
      if (!isNotFound(err)) throw err;
      if (t.expiresAt && t.expiresAt < new Date()) {
        await this.prisma.dataTransfer.update({ where: { id }, data: { status: 'EXPIRED' } });
        throw conflict('The upload authorization expired before the object was uploaded. Start a new upload.', ErrorCodes.INVALID_STATE);
      }
      throw unprocessable('The object has not been uploaded yet.', [{ field: 'uploadId', code: 'UPLOAD_INCOMPLETE', message: 'Upload the file before completing.' }]);
    }
    const problems: string[] = [];
    if (t.sizeBytes !== null && BigInt(head.size) !== t.sizeBytes) problems.push(`Uploaded size ${head.size} differs from the declared ${t.sizeBytes}.`);
    if (!head.serverSideEncryption) problems.push('The uploaded object is not encrypted.');
    if (problems.length) {
      await this.prisma.dataTransfer.update({ where: { id }, data: { status: 'FAILED', details: { ...details, problems } as Prisma.InputJsonValue } });
      await this.audit.record(req, { action: 'UPLOAD_COMPLETED', resourceRef: `arn:aws:s3:::${details.bucket}/${details.key}`, outcome: 'FAILURE', details: { problems } });
      throw unprocessable('The upload could not be verified.', problems.map((m) => ({ field: 'uploadId', code: 'UPLOAD_VERIFICATION_FAILED', message: m })));
    }
    await this.prisma.dataTransfer.update({ where: { id }, data: { status: 'COMPLETED', completedAt: new Date(), sizeBytes: BigInt(head.size) } });
    await this.audit.record(req, { action: 'UPLOAD_COMPLETED', resourceRef: `arn:aws:s3:::${details.bucket}/${details.key}`, outcome: 'SUCCESS', details: { sizeBytes: head.size } });
    return { uploadId: id, status: 'COMPLETED', bucket: details.bucket, key: details.key, sizeBytes: head.size, encryption: head.serverSideEncryption, eTag: head.eTag };
  }

  @Delete('s3/objects')
  @RequirePermissions('s3:delete')
  @HttpCode(200)
  async deleteObjects(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(deleteObjectsRequest, body);
    await this.inScopeBucket(scope, input.bucket);
    await this.confirmations.consume(req, scope, confirmationIdFrom(req, input), 'DELETE_S3_OBJECTS', input.bucket, { keys: input.keys });
    const result = await this.provider.s3.deleteObjects(scope.aws, input.bucket, [...new Set(input.keys)]);
    await this.audit.record(req, { action: 'S3_OBJECTS_DELETED', resourceRef: `arn:aws:s3:::${input.bucket}`, outcome: result.errors.length ? 'FAILURE' : 'SUCCESS', details: { deleted: result.deleted.length, errors: result.errors.length } });
    return result;
  }

  @Get('s3/buckets/:bucket/security')
  @RequirePermissions('s3:read')
  async getBucketSecurity(@CurrentScope() scope: RegionScope, @Param('bucket') bucket: string) {
    await this.inScopeBucket(scope, bucket);
    return observed(await this.bucketSecurity(scope, bucket));
  }

  @Patch('s3/buckets/:bucket/security')
  @RequirePermissions('s3:write')
  async updateBucketSecurity(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('bucket') bucket: string, @Body() body: unknown) {
    const input = parse(updateBucketSecurityRequest, body);
    await this.inScopeBucket(scope, bucket);
    if (input.blockPublicAccess === false) {
      throw unprocessable('Disabling Block Public Access is not an approved setting.', [{ field: 'blockPublicAccess', code: 'POLICY_VIOLATION', message: 'Public access cannot be enabled from the console.' }], ErrorCodes.POLICY_VIOLATION);
    }
    if (input.enforceTls === false) {
      throw unprocessable('Removing TLS enforcement is not an approved setting.', [{ field: 'enforceTls', code: 'POLICY_VIOLATION', message: 'TLS enforcement cannot be removed from the console.' }], ErrorCodes.POLICY_VIOLATION);
    }
    if (input.encryptionType === 'aws:kms' || input.kmsKeyId) {
      if (!input.kmsKeyId) throw unprocessable('A KMS key is required for SSE-KMS.', [{ field: 'kmsKeyId', code: 'REQUIRED', message: 'Select a KMS key.' }]);
      const errs = validateKmsKey(await findKmsKey(this.provider, scope.aws, input.kmsKeyId), 'kmsKeyId');
      if (errs.length) throw unprocessable('The KMS key cannot be used.', errs.map((e) => ({ field: e.field!, code: e.code, message: e.message })));
    }
    if (input.encryptionType) await this.provider.s3.putBucketEncryption(scope.aws, bucket, { type: input.encryptionType, kmsKeyId: input.encryptionType === 'aws:kms' ? input.kmsKeyId : undefined });
    if (input.blockPublicAccess) await this.provider.s3.putPublicAccessBlock(scope.aws, bucket, true);
    if (input.enforceTls) await this.provider.s3.enforceTls(scope.aws, bucket);
    await this.audit.record(req, { action: 'BUCKET_SECURITY_UPDATED', resourceRef: `arn:aws:s3:::${bucket}`, outcome: 'SUCCESS', details: input });
    return ok(await this.bucketSecurity(scope, bucket));
  }

  // -------------------------------------------------------------------------------------------
  // Imports (COPY) and exports (UNLOAD)
  // -------------------------------------------------------------------------------------------
  @Post('imports')
  @RequirePermissions('data:import')
  async startImport(@Req() req: Request, @Res({ passthrough: true }) res: Response, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<OperationAccepted> {
    const input = parse(importRequest, body);
    if (input.iamRoleArn.split(':')[4] !== scope.account.accountNumber) {
      throw unprocessable('The IAM role must belong to the selected account.', [{ field: 'iamRoleArn', code: 'IAM_ROLE_ACCOUNT_MISMATCH', message: 'Select a role in this account.' }]);
    }
    const out = await this.idempotency.execute<OperationAccepted>(
      req,
      body,
      {
        before: async () => {
          try {
            await this.provider.s3.getBucketRegion(scope.aws, input.source.bucket);
          } catch (err) {
            if (isNotFound(err)) throw unprocessable('The source bucket was not found in this account.', [{ field: 'source.bucket', code: 'SOURCE_BUCKET_NOT_FOUND', message: 'Select a bucket in this account.' }]);
            throw err;
          }
        },
      },
      async (tx) => {
        const transfer = await tx.dataTransfer.create({
          data: {
            organizationId: req.principal!.organizationId,
            accountId: scope.account.id,
            region: scope.region,
            actorId: req.principal!.userId,
            direction: 'IMPORT',
            format: input.format,
            sourceRef: `s3://${input.source.bucket}/${input.source.key}`,
            targetRef: `redshift://${input.workgroupName}/${input.database}/${input.target.schema}.${input.target.table}`,
            status: 'PENDING',
          },
        });
        const job = await this.jobs.enqueue(tx, req, 'IMPORT_S3', { ...input, transferId: transfer.id }, { resourceName: `${input.target.schema}.${input.target.table}` });
        await tx.dataTransfer.update({ where: { id: transfer.id }, data: { jobId: job.id } });
        await this.audit.record(req, { action: 'IMPORT_REQUESTED', resourceRef: transfer.targetRef, outcome: 'SUCCESS', operationId: job.id, details: { source: transfer.sourceRef, format: input.format } }, tx);
        return { status: 202, body: toAccepted(job), ref: job.id };
      },
    );
    res.status(out.status);
    return out.body;
  }

  @Post('exports')
  @RequirePermissions('data:export')
  async startExport(@Req() req: Request, @Res({ passthrough: true }) res: Response, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<OperationAccepted> {
    const input = parse(exportRequest, body);
    if (input.iamRoleArn.split(':')[4] !== scope.account.accountNumber) {
      throw unprocessable('The IAM role must belong to the selected account.', [{ field: 'iamRoleArn', code: 'IAM_ROLE_ACCOUNT_MISMATCH', message: 'Select a role in this account.' }]);
    }
    if (input.sourceType === 'QUERY' && (!/^\s*(select|with)\b/i.test(input.sourceSql!) || input.sourceSql!.trim().replace(/;\s*$/, '').includes(';'))) {
      throw unprocessable('Export queries must be a single SELECT statement.', [{ field: 'sourceSql', code: 'UNSUPPORTED_EXPORT_QUERY', message: 'Provide one SELECT or WITH statement.' }]);
    }
    const out = await this.idempotency.execute<OperationAccepted>(
      req,
      body,
      { before: () => this.inScopeBucket(scope, input.destination.bucket, 'destination.bucket').catch((err) => {
        if ((err as { status?: number }).status === 404) throw unprocessable('The destination bucket must be in this account and region.', [{ field: 'destination.bucket', code: 'DESTINATION_BUCKET_NOT_FOUND', message: 'Select a bucket in this account and region.' }]);
        throw err;
      }) },
      async (tx) => {
        const jobId = randomUUID();
        const transfer = await tx.dataTransfer.create({
          data: {
            organizationId: req.principal!.organizationId,
            accountId: scope.account.id,
            region: scope.region,
            actorId: req.principal!.userId,
            direction: 'EXPORT',
            format: input.format,
            sourceRef: input.sourceType === 'TABLE' ? `redshift://${input.workgroupName}/${input.database}/${input.sourceTable!.schema}.${input.sourceTable!.table}` : `redshift://${input.workgroupName}/${input.database}/query`,
            targetRef: `s3://${input.destination.bucket}/${input.destination.prefix}`,
            status: 'PENDING',
          },
        });
        const { sourceSql, ...rest } = input;
        const job = await this.jobs.enqueue(
          tx,
          req,
          'EXPORT_S3',
          { ...rest, transferId: transfer.id, sourceSqlCiphertext: sourceSql ? this.cipher.encrypt(sourceSql, jobId) : undefined },
          { resourceName: transfer.targetRef, id: jobId },
        );
        await tx.dataTransfer.update({ where: { id: transfer.id }, data: { jobId: job.id } });
        await this.audit.record(req, { action: 'EXPORT_REQUESTED', resourceRef: transfer.targetRef, outcome: 'SUCCESS', operationId: job.id, details: { source: transfer.sourceRef, format: input.format } }, tx);
        return { status: 202, body: toAccepted(job), ref: job.id };
      },
    );
    res.status(out.status);
    return out.body;
  }
}
