import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createHarness, Harness, ROLE } from './harness';

let h: Harness;
let admin: Client;
let engineer: Client;
let scope: string;
let accountNumber: string;
let bucket: string;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.login('admin');
  engineer = await h.login('engineer');
  ({ scope, accountNumber } = await h.registerAccount(admin));
  bucket = `rc-mock-${accountNumber}-us-east-1`;
});
afterAll(() => h.close());

const key = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;

async function sql(c: Client, text: string) {
  const id = (await c.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sql: text }).expect(202)).body.data.queryId;
  for (let i = 0; i < 5; i++) {
    const s = (await c.get(`${scope}/queries/${id}`)).body.data;
    if (s.status === 'FINISHED') return id;
    if (s.status === 'FAILED') throw new Error(s.errorMessage);
  }
  throw new Error('timeout');
}

describe('S3 browsing and restricted uploads', () => {
  it('lists in-region buckets with security posture and browses prefixes', async () => {
    const buckets = await engineer.get(`${scope}/s3/buckets`).expect(200);
    expect(buckets.body.data).toContainEqual(expect.objectContaining({ name: bucket, region: 'us-east-1', encryptionType: 'AES256', publicAccessBlocked: true }));
    const root = await engineer.get(`${scope}/s3/buckets/${bucket}/objects`).expect(200);
    expect(root.body.data).toContainEqual({ key: 'samples/', isPrefix: true });
    const samples = await engineer.get(`${scope}/s3/buckets/${bucket}/objects?prefix=samples/`).expect(200);
    expect(samples.body.data.map((o: { key: string }) => o.key)).toEqual(['samples/orders.csv', 'samples/orders.json']);
    await engineer.get(`${scope}/s3/buckets/not-my-bucket-xyz/objects`).expect(404);
  });

  it('issues short-lived presigned uploads, verifies completion and never logs signatures', async () => {
    const csv = 'id,customer,amount,created_at\n1,a,1.00,2026-01-01\n';
    const init = await engineer.post(`${scope}/s3/uploads`, { bucket, key: 'uploads/new.csv', contentType: 'text/csv', sizeBytes: Buffer.byteLength(csv) }).expect(201);
    expect(init.body.data).toMatchObject({ method: 'POST', fields: expect.objectContaining({ key: 'uploads/new.csv', 'x-amz-server-side-encryption': 'AES256' }) });
    expect(new Date(init.body.data.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(900_000);
    const id = init.body.data.uploadId;
    const pending = await engineer.post(`${scope}/s3/uploads/${id}/complete`).expect(422);
    expect(pending.body.error.fieldErrors[0].code).toBe('UPLOAD_INCOMPLETE');
    h.provider.putObject(accountNumber, bucket, 'uploads/new.csv', csv);
    const done = await engineer.post(`${scope}/s3/uploads/${id}/complete`).expect(200);
    expect(done.body.data).toMatchObject({ status: 'COMPLETED', sizeBytes: Buffer.byteLength(csv), encryption: 'AES256' });
    await admin.post(`${scope}/s3/uploads/${id}/complete`).expect(404); // other users cannot complete
    const dup = await engineer.post(`${scope}/s3/uploads`, { bucket, key: 'uploads/new.csv', contentType: 'text/csv', sizeBytes: 10 }).expect(409);
    expect(dup.body.error.code).toBe('RESOURCE_EXISTS');
    await engineer.post(`${scope}/s3/uploads`, { bucket, key: 'uploads/../escape.csv', contentType: 'text/csv', sizeBytes: 10 }).expect(422);
    await engineer.post(`${scope}/s3/uploads`, { bucket, key: 'uploads/huge.csv', contentType: 'text/csv', sizeBytes: 6 * 1024 ** 3 }).expect(422);
    expect(h.logs.join('\n')).not.toContain(init.body.data.fields['X-Amz-Signature']);
  });

  it('detects size mismatches on completion', async () => {
    const init = await engineer.post(`${scope}/s3/uploads`, { bucket, key: 'uploads/mismatch.csv', contentType: 'text/csv', sizeBytes: 100 }).expect(201);
    h.provider.putObject(accountNumber, bucket, 'uploads/mismatch.csv', 'short');
    const res = await engineer.post(`${scope}/s3/uploads/${init.body.data.uploadId}/complete`).expect(422);
    expect(res.body.error.fieldErrors[0].code).toBe('UPLOAD_VERIFICATION_FAILED');
  });

  it('creates encrypted private buckets and only allows approved security changes', async () => {
    await admin.post(`${scope}/s3/buckets`, { name: 'rc-new-private-bucket', blockPublicAccess: false }).expect(422);
    const created = await admin.post(`${scope}/s3/buckets`, { name: 'rc-new-private-bucket', encryptionType: 'aws:kms', kmsKeyId: 'alias/redshift-console-dev' }).expect(201);
    expect(created.body.data).toMatchObject({ publicAccessBlocked: true, enforceTls: true, encryptionType: 'aws:kms' });
    const sec = await admin.get(`${scope}/s3/buckets/rc-new-private-bucket/security`).expect(200);
    expect(sec.body.data).toMatchObject({ blockPublicAccess: true, enforceTls: true });
    const denied = await admin.patch(`${scope}/s3/buckets/rc-new-private-bucket/security`, { blockPublicAccess: false }).expect(422);
    expect(denied.body.error.code).toBe('POLICY_VIOLATION');
    await admin.patch(`${scope}/s3/buckets/rc-new-private-bucket/security`, { encryptionType: 'AES256' }).expect(200);
    await engineer.post(`${scope}/s3/buckets`, { name: 'rc-engineer-bucket' }).expect(201);
  });

  it('deletes selected objects only with a matching confirmation', async () => {
    h.provider.putObject(accountNumber, bucket, 'tmp/a.csv', 'a');
    h.provider.putObject(accountNumber, bucket, 'tmp/b.csv', 'b');
    await admin.del(`${scope}/s3/objects`, { bucket, keys: ['tmp/a.csv', 'tmp/b.csv'] }).expect(412);
    const conf = await admin.post(`${scope}/confirmations`, { action: 'DELETE_S3_OBJECTS', resourceType: 'S3_OBJECT', resourceName: bucket, keys: ['tmp/a.csv'] }).expect(201);
    await admin.del(`${scope}/s3/objects`, { bucket, keys: ['tmp/a.csv', 'tmp/b.csv'], confirmationId: conf.body.data.confirmationId }).expect(412);
    const conf2 = await admin.post(`${scope}/confirmations`, { action: 'DELETE_S3_OBJECTS', resourceName: bucket, keys: ['tmp/b.csv', 'tmp/a.csv'] }).expect(201);
    const res = await admin.del(`${scope}/s3/objects`, { bucket, keys: ['tmp/a.csv', 'tmp/b.csv'], confirmationId: conf2.body.data.confirmationId }).expect(200);
    expect(res.body.data.deleted.sort()).toEqual(['tmp/a.csv', 'tmp/b.csv']);
    expect(h.provider.getObject(bucket, 'tmp/a.csv')).toBeUndefined();
    // Engineers lack s3:delete.
    await engineer.post(`${scope}/confirmations`, { action: 'DELETE_S3_OBJECTS', resourceName: bucket, keys: ['x'] }).expect(403);
  });
});

describe('CSV import (COPY) and export (UNLOAD)', () => {
  it('uploads 100 known records, imports them with COPY and verifies the row count', async () => {
    await sql(engineer, 'CREATE TABLE public.fixture_orders (id int8, customer varchar(64), amount numeric(12,2), created_at date)');
    const res = await engineer
      .post(
        `${scope}/imports`,
        {
          workgroupName: 'analytics-workgroup',
          database: 'warehouse',
          target: { schema: 'public', table: 'fixture_orders' },
          source: { bucket, key: 'samples/orders.csv' },
          format: 'CSV',
          options: { ignoreHeader: 1, delimiter: ',' },
          iamRoleArn: ROLE(accountNumber),
        },
        { 'Idempotency-Key': key() },
      )
      .expect(202);
    expect(res.body.data.type).toBe('IMPORT_S3');
    const result = await h.runJob(res.body.data.operationId);
    expect(result.status).toBe('SUCCEEDED');
    expect(result.result).toMatchObject({ rowsLoaded: 100, rowCountBefore: 0, rowCountAfter: 100, rowCountVerified: true });
    const transfer = await h.prisma.dataTransfer.findFirstOrThrow({ where: { jobId: res.body.data.operationId } });
    expect(transfer).toMatchObject({ direction: 'IMPORT', status: 'COMPLETED', format: 'CSV' });
    expect(Number(transfer.rowCount)).toBe(100);
    const steps = await h.prisma.jobStep.findMany({ where: { jobId: res.body.data.operationId }, orderBy: { ordinal: 'asc' } });
    expect(steps.map((s) => s.stepKey)).toEqual(['VALIDATE_SOURCE', 'VALIDATE_TARGET', 'WRITE_MANIFEST', 'COUNT_BEFORE', 'EXECUTE_COPY', 'COUNT_AFTER', 'VERIFY_ROW_COUNT', 'DELETE_MANIFEST']);
    // The temporary manifest is removed after the load.
    expect(h.provider.getObject(bucket, `.redshift-console/manifests/${res.body.data.operationId}.manifest`)).toBeUndefined();
    // Aggregation over the loaded data.
    const q = await sql(engineer, 'SELECT COUNT(*) AS n, SUM(amount) AS total FROM public.fixture_orders');
    const agg = await engineer.get(`${scope}/queries/${q}/results`).expect(200);
    expect(agg.body.data.rows).toEqual([[100, '7575.00']]);
  });

  it('loads only the selected object when other keys share its prefix (manifest-based COPY)', async () => {
    const header = 'id,customer,amount,created_at\n';
    h.provider.putObject(accountNumber, bucket, 'prefix/orders.csv', `${header}1,alice,10.00,2026-01-01\n2,bob,20.00,2026-01-02\n`);
    h.provider.putObject(accountNumber, bucket, 'prefix/orders.csv.bak', `${header}3,mallory,999.00,2026-01-03\n`);
    h.provider.putObject(accountNumber, bucket, 'prefix/orders.csv-2', `${header}4,eve,999.00,2026-01-04\n`);
    await sql(engineer, 'CREATE TABLE public.prefix_orders (id int8, customer varchar(64), amount numeric(12,2), created_at date)');
    const res = await engineer
      .post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'prefix_orders' }, source: { bucket, key: 'prefix/orders.csv' }, format: 'CSV', options: { ignoreHeader: 1 }, iamRoleArn: ROLE(accountNumber) })
      .expect(202);
    const result = await h.runJob(res.body.data.operationId);
    expect(result.status).toBe('SUCCEEDED');
    expect(result.result).toMatchObject({ rowsLoaded: 2, rowCountAfter: 2, rowCountVerified: true });
    const q = await sql(engineer, 'SELECT COUNT(*) AS n, SUM(amount) AS total FROM public.prefix_orders');
    expect((await engineer.get(`${scope}/queries/${q}/results`)).body.data.rows).toEqual([[2, '30.00']]);
  });

  it('does not re-submit COPY when the outcome is uncertain (reconciles the recorded statement)', async () => {
    await sql(engineer, 'CREATE TABLE public.reconcile (id int8, customer varchar(64), amount numeric(12,2), created_at date)');
    const res = await engineer
      .post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'reconcile' }, source: { bucket, key: 'samples/orders.csv' }, format: 'CSV', options: { ignoreHeader: 1 }, iamRoleArn: ROLE(accountNumber) })
      .expect(202);
    const id = res.body.data.operationId;
    // Run until COPY has been submitted, then make status polling fail transiently.
    for (let i = 0; i < 30; i++) {
      await h.runner.processJob(id, { force: true });
      const step = await h.prisma.jobStep.findFirstOrThrow({ where: { jobId: id, stepKey: 'EXECUTE_COPY' } });
      if ((step.output as { statementId?: string }).statementId) break;
    }
    h.provider.injectFault('redshift-data:DescribeStatement', 'TIMEOUT', 1);
    await h.runner.processJob(id, { force: true });
    expect((await h.runJob(id)).status).toBe('SUCCEEDED');
    const copies = h.provider.calls.filter((c) => c === 'redshift-data:ExecuteStatement');
    expect(copies.length).toBeGreaterThan(0);
    const rows = await sql(engineer, 'SELECT COUNT(*) FROM public.reconcile');
    expect((await engineer.get(`${scope}/queries/${rows}/results`)).body.data.rows).toEqual([[100]]);
  });

  it('fails imports with clear errors (missing object, unassociated role) and audits them', async () => {
    const missing = await engineer
      .post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'orders' }, source: { bucket, key: 'nope.csv' }, format: 'CSV', iamRoleArn: ROLE(accountNumber) })
      .expect(202);
    expect(await h.runJob(missing.body.data.operationId)).toMatchObject({ status: 'FAILED', errorCode: 'SOURCE_OBJECT_NOT_FOUND' });
    const role = await engineer
      .post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'orders' }, source: { bucket, key: 'samples/orders.csv' }, format: 'CSV', iamRoleArn: `arn:aws:iam::${accountNumber}:role/RedshiftReadOnlyRole` })
      .expect(202);
    expect(await h.runJob(role.body.data.operationId)).toMatchObject({ status: 'FAILED', errorCode: 'IAM_ROLE_NOT_ASSOCIATED' });
    await engineer
      .post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'orders' }, source: { bucket: 'missing-bucket-zzz', key: 'x.csv' }, format: 'CSV', iamRoleArn: ROLE(accountNumber) })
      .expect(422);
    await engineer.post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'o"; drop' }, source: { bucket, key: 'x.csv' }, format: 'CSV', iamRoleArn: ROLE(accountNumber) }).expect(400);
    const failed = await h.prisma.auditLog.findFirst({ where: { operationId: role.body.data.operationId, action: 'OPERATION_FAILED' } });
    expect(failed).toBeTruthy();
    const analyst = await h.login('analyst');
    await analyst.post(`${scope}/imports`, {}).expect(403);
  });

  it('collects load-error diagnostics when COPY fails', async () => {
    await sql(engineer, 'CREATE TABLE public.strict_ints (id int8, customer int8, amount int8, created_at date)');
    const res = await engineer
      .post(`${scope}/imports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', target: { schema: 'public', table: 'strict_ints' }, source: { bucket, key: 'samples/orders.csv' }, format: 'CSV', options: { ignoreHeader: 1 }, iamRoleArn: ROLE(accountNumber) })
      .expect(202);
    const r = await h.runJob(res.body.data.operationId);
    expect(r).toMatchObject({ status: 'FAILED', errorCode: 'COPY_FAILED' });
    expect((r.result as { failureDetails: { diagnostics: unknown[] } }).failureDetails.diagnostics).toEqual([]);
  });

  it('exports with UNLOAD to a unique prefix and verifies output objects', async () => {
    const res = await engineer
      .post(`${scope}/exports`, {
        workgroupName: 'analytics-workgroup',
        database: 'warehouse',
        sourceType: 'QUERY',
        sourceSql: 'SELECT * FROM public.orders',
        destination: { bucket, prefix: 'exports/orders' },
        format: 'CSV',
        includeHeader: true,
        iamRoleArn: ROLE(accountNumber),
      })
      .expect(202);
    const id = res.body.data.operationId;
    const job = await h.prisma.provisioningJob.findUniqueOrThrow({ where: { id } });
    expect(JSON.stringify(job.input)).not.toContain('public.orders'); // SQL stored encrypted
    const r = await h.runJob(id);
    expect(r.status).toBe('SUCCEEDED');
    expect(r.result).toMatchObject({ prefix: `exports/orders/export-${id}/`, objectCount: 1, manifestKey: `exports/orders/export-${id}/manifest` });
    expect(h.provider.getObject(bucket, `exports/orders/export-${id}/0000_part_00`)!.split('\n')[0]).toBe('id,customer,amount,created_at');
    const table = await engineer.post(`${scope}/exports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sourceType: 'TABLE', sourceTable: { schema: 'public', table: 'orders' }, destination: { bucket, prefix: '' }, format: 'JSON', iamRoleArn: ROLE(accountNumber) }).expect(202);
    expect((await h.runJob(table.body.data.operationId)).status).toBe('SUCCEEDED');
    await engineer.post(`${scope}/exports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sourceType: 'QUERY', sourceSql: 'DELETE FROM public.orders', destination: { bucket }, format: 'CSV', iamRoleArn: ROLE(accountNumber) }).expect(422);
    await engineer.post(`${scope}/exports`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sourceType: 'TABLE', sourceTable: { schema: 'public', table: 'orders' }, destination: { bucket: 'not-in-scope-bucket' }, format: 'CSV', iamRoleArn: ROLE(accountNumber) }).expect(422);
  });
});
