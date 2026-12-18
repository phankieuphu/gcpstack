import { isNotFound } from '@redshift-console/aws-provider';
import type { ImportRequest } from '@redshift-console/api-contract';
import { Prisma } from '@redshift-console/database';
import { buildCopyCommand, buildCopyManifest, copyManifestKey, importFormatMatchesKey } from '../../sql/copy';
import { qualified, quoteLiteral } from '../../sql/identifiers';
import { buildUnloadCommand, uniqueExportPrefix } from '../../sql/unload';
import { readScalar, statementStep } from '../statement-step';
import type { JobDefinition, StepContext } from '../types';

export type ImportInput = ImportRequest & { transferId: string };

export interface ExportInput {
  transferId: string;
  workgroupName: string;
  database: string;
  sourceType: 'TABLE' | 'QUERY';
  sourceTable?: { schema: string; table: string };
  /** Export SQL is persisted encrypted only. */
  sourceSqlCiphertext?: string;
  destination: { bucket: string; prefix: string };
  format: 'CSV' | 'JSON' | 'PARQUET';
  includeHeader: boolean;
  allowOverwrite: boolean;
  iamRoleArn: string;
}

async function assertRoleAssociated(ctx: StepContext<{ workgroupName: string; iamRoleArn: string }>): Promise<string | undefined> {
  const { redshift } = ctx.deps.provider;
  const wg = await redshift.getWorkgroup(ctx.aws, ctx.input.workgroupName);
  if (wg.status !== 'AVAILABLE') return `Workgroup ${wg.name} is ${wg.status}.`;
  const ns = await redshift.getNamespace(ctx.aws, wg.namespaceName);
  if (!ns.iamRoles.includes(ctx.input.iamRoleArn)) return `IAM role ${ctx.input.iamRoleArn} is not associated with namespace ${ns.name}.`;
  return undefined;
}

async function updateTransfer(ctx: StepContext<{ transferId: string }>, data: Prisma.DataTransferUpdateInput): Promise<void> {
  await ctx.deps.prisma.dataTransfer.update({ where: { id: ctx.input.transferId }, data });
}

const target = (ctx: StepContext<{ workgroupName: string; database: string }>) => ({ workgroupName: ctx.input.workgroupName, database: ctx.input.database });

export const importS3: JobDefinition<ImportInput> = {
  type: 'IMPORT_S3',
  deadlineMs: 6 * 60 * 60 * 1000,
  steps: () => [
    {
      key: 'VALIDATE_SOURCE',
      async run(ctx) {
        const { s3 } = ctx.deps.provider;
        const { bucket, key } = ctx.input.source;
        let head;
        try {
          head = await s3.headObject(ctx.aws, bucket, key);
        } catch (err) {
          if (isNotFound(err)) return { kind: 'fail', code: 'SOURCE_OBJECT_NOT_FOUND', message: `s3://${bucket}/${key} was not found.` };
          throw err;
        }
        if (head.size === 0) return { kind: 'fail', code: 'SOURCE_OBJECT_EMPTY', message: 'The source object is empty.' };
        const warnings: string[] = [];
        if (!importFormatMatchesKey(ctx.input.format, key)) warnings.push(`The object extension does not look like ${ctx.input.format}.`);
        if (!head.serverSideEncryption) warnings.push('The source object is not encrypted at rest.');
        const roleError = await assertRoleAssociated(ctx);
        if (roleError) return { kind: 'fail', code: 'IAM_ROLE_NOT_ASSOCIATED', message: roleError };
        const bucketRegion = await s3.getBucketRegion(ctx.aws, bucket);
        ctx.result.warnings = [...(ctx.result.warnings ?? []), ...warnings];
        await updateTransfer(ctx, { status: 'IN_PROGRESS', sizeBytes: BigInt(head.size) });
        return { kind: 'done', output: { sizeBytes: head.size, encryption: head.serverSideEncryption ?? 'NONE', bucketRegion } };
      },
    },
    {
      key: 'VALIDATE_TARGET',
      async run(ctx) {
        const cols = await ctx.deps.provider.dataApi.describeTable(ctx.aws, { ...target(ctx), schema: ctx.input.target.schema, table: ctx.input.target.table });
        if (!cols.items.length) {
          return { kind: 'fail', code: 'TARGET_TABLE_NOT_FOUND', message: `Table ${ctx.input.target.schema}.${ctx.input.target.table} was not found or has no columns.` };
        }
        if (ctx.input.format !== 'PARQUET' && ctx.input.options.ignoreHeader === undefined && ctx.input.format === 'CSV') {
          ctx.result.warnings = [...(ctx.result.warnings ?? []), 'ignoreHeader is not set; a header row would be loaded as data.'];
        }
        return { kind: 'done', output: { columnCount: cols.items.length } };
      },
    },
    {
      // COPY treats a plain S3 path as a key prefix. A manifest naming exactly the validated object
      // guarantees that only the selected file is loaded.
      key: 'WRITE_MANIFEST',
      async run(ctx) {
        const { bucket, key } = ctx.input.source;
        const manifestKey = copyManifestKey(ctx.job.id);
        const size = Number(ctx.outputs.VALIDATE_SOURCE?.sizeBytes ?? 0);
        await ctx.deps.provider.s3.putObject(ctx.aws, { bucket, key: manifestKey, body: buildCopyManifest(bucket, key, size), contentType: 'application/json' });
        return { kind: 'done', output: { manifestKey } };
      },
    },
    statementStep<ImportInput>('COUNT_BEFORE', {
      target,
      sql: (ctx) => `SELECT COUNT(*) AS row_count FROM ${qualified(ctx.input.target.schema, ctx.input.target.table)}`,
      onFinished: async (ctx, info) => ({ count: await readScalar(ctx as StepContext<unknown>, info.statementId) }),
    }),
    statementStep<ImportInput>('EXECUTE_COPY', {
      target,
      failureCode: 'COPY_FAILED',
      sql: (ctx) => {
        const bucketRegion = ctx.outputs.VALIDATE_SOURCE?.bucketRegion as string | undefined;
        return buildCopyCommand({
          schema: ctx.input.target.schema,
          table: ctx.input.target.table,
          bucket: ctx.input.source.bucket,
          key: ctx.input.source.key,
          format: ctx.input.format,
          iamRoleArn: ctx.input.iamRoleArn,
          options: ctx.input.options,
          bucketRegion: bucketRegion && bucketRegion !== ctx.job.region ? bucketRegion : undefined,
          manifestKey: (ctx.outputs.WRITE_MANIFEST?.manifestKey as string | undefined) ?? copyManifestKey(ctx.job.id),
        });
      },
      diagnosticsSql: (ctx) =>
        `SELECT TRIM(error_message) AS error_message, line_number, TRIM(column_name) AS column_name FROM sys_load_error_detail WHERE TRIM(file_name) = ${quoteLiteral(
          `s3://${ctx.input.source.bucket}/${ctx.input.source.key}`,
        )} ORDER BY start_time DESC LIMIT 10`,
    }),
    statementStep<ImportInput>('COUNT_AFTER', {
      target,
      sql: (ctx) => `SELECT COUNT(*) AS row_count FROM ${qualified(ctx.input.target.schema, ctx.input.target.table)}`,
      onFinished: async (ctx, info) => ({ count: await readScalar(ctx as StepContext<unknown>, info.statementId) }),
    }),
    {
      key: 'VERIFY_ROW_COUNT',
      async run(ctx) {
        const before = Number(ctx.outputs.COUNT_BEFORE?.count ?? 0);
        const after = Number(ctx.outputs.COUNT_AFTER?.count ?? 0);
        const copyRows = ctx.outputs.EXECUTE_COPY?.resultRows as number | undefined;
        const delta = after - before;
        const rowsLoaded = copyRows ?? delta;
        const verified = copyRows === undefined || copyRows === delta;
        if (!verified) {
          ctx.result.warnings = [...(ctx.result.warnings ?? []), `COPY reported ${copyRows} rows but the table grew by ${delta}; concurrent writes may have occurred.`];
        }
        Object.assign(ctx.result, { rowsLoaded, rowCountBefore: before, rowCountAfter: after, rowCountVerified: verified });
        return { kind: 'done', output: { rowsLoaded, verified } };
      },
    },
    {
      key: 'DELETE_MANIFEST',
      async run(ctx) {
        await removeManifest(ctx);
        return { kind: 'done' };
      },
    },
  ],
  async onSucceeded(ctx) {
    await ctx.deps.prisma.dataTransfer.update({
      where: { id: ctx.input.transferId },
      data: {
        status: 'COMPLETED',
        rowCount: BigInt(Number(ctx.result.rowsLoaded ?? 0)),
        statementId: (ctx.outputs.EXECUTE_COPY?.statementId as string) ?? null,
        completedAt: new Date(),
        details: { rowCountVerified: ctx.result.rowCountVerified ?? null } as Prisma.InputJsonValue,
      },
    });
  },
  async onFailed(ctx, error) {
    await removeManifest(ctx);
    await ctx.deps.prisma.dataTransfer.update({
      where: { id: ctx.input.transferId },
      data: { status: 'FAILED', completedAt: new Date(), details: { errorCode: error.code } as Prisma.InputJsonValue },
    });
  },
};

/** Best-effort manifest cleanup; a leftover manifest is harmless and never blocks the import. */
async function removeManifest(ctx: Pick<StepContext<ImportInput>, 'job' | 'input' | 'aws' | 'deps' | 'outputs' | 'result'>): Promise<void> {
  const manifestKey = ctx.outputs.WRITE_MANIFEST?.manifestKey as string | undefined;
  if (!manifestKey) return;
  try {
    const res = await ctx.deps.provider.s3.deleteObjects(ctx.aws, ctx.input.source.bucket, [manifestKey]);
    if (res.errors.length) throw new Error(res.errors[0].code);
  } catch (err) {
    ctx.deps.logger.warn({ event: 'copy_manifest_cleanup_failed', jobId: ctx.job.id, error: (err as Error).message });
    ctx.result.warnings = [...(ctx.result.warnings ?? []), `The COPY manifest s3://${ctx.input.source.bucket}/${manifestKey} could not be deleted.`];
  }
}

export const exportS3: JobDefinition<ExportInput> = {
  type: 'EXPORT_S3',
  deadlineMs: 6 * 60 * 60 * 1000,
  steps: () => [
    {
      key: 'VALIDATE_DESTINATION',
      async run(ctx) {
        const { s3 } = ctx.deps.provider;
        let bucketRegion: string;
        try {
          bucketRegion = await s3.getBucketRegion(ctx.aws, ctx.input.destination.bucket);
        } catch (err) {
          if (isNotFound(err)) return { kind: 'fail', code: 'DESTINATION_BUCKET_NOT_FOUND', message: `Bucket ${ctx.input.destination.bucket} was not found.` };
          throw err;
        }
        const roleError = await assertRoleAssociated(ctx);
        if (roleError) return { kind: 'fail', code: 'IAM_ROLE_NOT_ASSOCIATED', message: roleError };
        const finalPrefix = uniqueExportPrefix(ctx.input.destination.prefix, ctx.job.id);
        const existing = await s3.listObjects(ctx.aws, { bucket: ctx.input.destination.bucket, prefix: finalPrefix, maxKeys: 1 });
        if (existing.objects.length && !ctx.input.allowOverwrite) {
          return { kind: 'fail', code: 'DESTINATION_NOT_EMPTY', message: `s3://${ctx.input.destination.bucket}/${finalPrefix} already contains objects.` };
        }
        await ctx.deps.prisma.dataTransfer.update({ where: { id: ctx.input.transferId }, data: { status: 'IN_PROGRESS', targetRef: `s3://${ctx.input.destination.bucket}/${finalPrefix}` } });
        return { kind: 'done', output: { finalPrefix, bucketRegion } };
      },
    },
    statementStep<ExportInput>('EXECUTE_UNLOAD', {
      target,
      failureCode: 'UNLOAD_FAILED',
      sql: (ctx) => {
        const bucketRegion = ctx.outputs.VALIDATE_DESTINATION?.bucketRegion as string | undefined;
        const source =
          ctx.input.sourceType === 'TABLE'
            ? { type: 'TABLE' as const, schema: ctx.input.sourceTable!.schema, table: ctx.input.sourceTable!.table }
            : { type: 'QUERY' as const, sql: ctx.deps.cipher.decrypt(ctx.input.sourceSqlCiphertext!, ctx.job.id) };
        return buildUnloadCommand({
          source,
          bucket: ctx.input.destination.bucket,
          prefix: ctx.outputs.VALIDATE_DESTINATION!.finalPrefix as string,
          format: ctx.input.format,
          iamRoleArn: ctx.input.iamRoleArn,
          includeHeader: ctx.input.includeHeader,
          allowOverwrite: ctx.input.allowOverwrite,
          bucketRegion: bucketRegion && bucketRegion !== ctx.job.region ? bucketRegion : undefined,
        });
      },
    }),
    {
      key: 'VERIFY_OUTPUT',
      async run(ctx) {
        const prefix = ctx.outputs.VALIDATE_DESTINATION!.finalPrefix as string;
        const objects: Array<{ key: string; sizeBytes: number }> = [];
        let token: string | undefined;
        do {
          const page = await ctx.deps.provider.s3.listObjects(ctx.aws, { bucket: ctx.input.destination.bucket, prefix, continuationToken: token, maxKeys: 1000 });
          objects.push(...page.objects.map((o) => ({ key: o.key, sizeBytes: o.size })));
          token = page.nextToken;
        } while (token && objects.length < 10_000);
        const manifest = objects.find((o) => o.key.endsWith('manifest'));
        const dataFiles = objects.filter((o) => o !== manifest);
        if (!manifest && !dataFiles.length) return { kind: 'fail', code: 'EXPORT_OUTPUT_MISSING', message: 'UNLOAD finished but no output objects were found.', retryable: true };
        const totalBytes = dataFiles.reduce((s, o) => s + o.sizeBytes, 0);
        Object.assign(ctx.result, {
          bucket: ctx.input.destination.bucket,
          prefix,
          manifestKey: manifest?.key,
          objects: dataFiles.slice(0, 100),
          objectCount: dataFiles.length,
          totalBytes,
          rowCount: ctx.outputs.EXECUTE_UNLOAD?.resultRows,
        });
        return { kind: 'done', output: { objectCount: dataFiles.length, totalBytes } };
      },
    },
  ],
  async onSucceeded(ctx) {
    await ctx.deps.prisma.dataTransfer.update({
      where: { id: ctx.input.transferId },
      data: {
        status: 'COMPLETED',
        completedAt: new Date(),
        sizeBytes: BigInt(Number(ctx.result.totalBytes ?? 0)),
        rowCount: ctx.result.rowCount !== undefined ? BigInt(Number(ctx.result.rowCount)) : null,
        statementId: (ctx.outputs.EXECUTE_UNLOAD?.statementId as string) ?? null,
        details: { manifestKey: ctx.result.manifestKey ?? null, objectCount: ctx.result.objectCount ?? 0 } as Prisma.InputJsonValue,
      },
    });
  },
  async onFailed(ctx, error) {
    await ctx.deps.prisma.dataTransfer.update({
      where: { id: ctx.input.transferId },
      data: { status: 'FAILED', completedAt: new Date(), details: { errorCode: error.code } as Prisma.InputJsonValue },
    });
  },
};
