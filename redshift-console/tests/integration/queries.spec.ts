import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createHarness, Harness } from './harness';

let h: Harness;
let admin: Client;
let engineer: Client;
let analyst: Client;
let scope: string;
let accountNumber: string;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.login('admin');
  engineer = await h.login('engineer');
  analyst = await h.login('analyst');
  ({ scope, accountNumber } = await h.registerAccount(admin));
});
afterAll(() => h.close());

async function execute(c: Client, sql: string, extra: Record<string, unknown> = {}) {
  const res = await c.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'IAM', sql, ...extra }).expect(202);
  return res.body.data.queryId as string;
}

async function waitFinished(c: Client, id: string) {
  for (let i = 0; i < 10; i++) {
    const r = await c.get(`${scope}/queries/${id}`).expect(200);
    if (['FINISHED', 'FAILED', 'ABORTED'].includes(r.body.data.status)) return r.body.data;
  }
  throw new Error('query did not finish');
}

describe('SQL execution through the Data API', () => {
  it('executes SELECT 1 and returns typed, paginated results (contract example)', async () => {
    const id = await execute(engineer, 'SELECT 1 AS result');
    const status = await waitFinished(engineer, id);
    expect(status).toMatchObject({ queryId: id, status: 'FINISHED', identityMode: 'IAM_MANAGEMENT', rowCount: 1, hasResultSet: true });
    const res = await engineer.get(`${scope}/queries/${id}/results`).expect(200);
    expect(res.body.data).toEqual({ columns: [{ name: 'result', type: 'INT4' }], rows: [[1]], rowCount: 1, durationMs: 125 });
  });

  it('streams CSV downloads with formula-injection protection', async () => {
    await execute(engineer, "CREATE TABLE public.csv_fixture (id int8, note varchar(32))");
    const ins = await execute(engineer, "INSERT INTO public.csv_fixture VALUES (1, '=1+1'), (2, 'a,b')");
    await waitFinished(engineer, ins);
    const id = await execute(engineer, 'SELECT * FROM public.csv_fixture');
    await waitFinished(engineer, id);
    const res = await engineer.get(`${scope}/queries/${id}/results.csv`).expect(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toContain(`query-${id}.csv`);
    expect(res.text).toBe(`id,note\r\n1,'=1+1\r\n2,"a,b"\r\n`);
  });

  it('enforces ownership on status, results and cancellation (404 for other users)', async () => {
    const id = await execute(engineer, 'SELECT 2 AS two');
    await waitFinished(engineer, id);
    await admin.get(`${scope}/queries/${id}`).expect(404);
    await admin.get(`${scope}/queries/${id}/results`).expect(404);
    await admin.post(`${scope}/queries/${id}/cancel`).expect(404);
    await engineer.get(`${scope}/queries/not-a-uuid`).expect(404);
  });

  it('cancels running statements and refuses results before completion', async () => {
    const id = await execute(engineer, 'SELECT pg_sleep(600)');
    const running = await engineer.get(`${scope}/queries/${id}`).expect(200);
    expect(running.body.data.status).toBe('STARTED');
    const early = await engineer.get(`${scope}/queries/${id}/results`).expect(409);
    expect(early.body.error.code).toBe('INVALID_STATE');
    const cancelled = await engineer.post(`${scope}/queries/${id}/cancel`).expect(200);
    expect(cancelled.body.data.status).toBe('ABORTED');
    await engineer.post(`${scope}/queries/${id}/cancel`).expect(409);
  });

  it('surfaces SQL errors and expired results', async () => {
    const bad = await execute(engineer, 'SELECT * FROM public.missing_table');
    const failed = await waitFinished(engineer, bad);
    expect(failed).toMatchObject({ status: 'FAILED', errorMessage: expect.stringContaining('does not exist') });
    const ok = await execute(engineer, 'SELECT 3');
    await waitFinished(engineer, ok);
    const row = await h.prisma.queryHistory.findUniqueOrThrow({ where: { id: ok } });
    h.provider.expireStatement(row.statementId!);
    const expired = await engineer.get(`${scope}/queries/${ok}/results`).expect(404);
    expect(expired.body.error.code).toBe('RESULTS_EXPIRED');
  });

  it('runs analysts through the restricted query identity and blocks privileged modes', async () => {
    const id = await execute(analyst, 'SELECT 1');
    expect((await waitFinished(analyst, id)).identityMode).toBe('IAM_RESTRICTED');
    const secret = `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:rds/orders/readonly-AbCdEf`;
    await analyst.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'SECRETS_MANAGER', secretArn: secret, sql: 'select 1' }).expect(403);
    const other = await h.registerAccount(admin, { queryRole: false });
    const res = await analyst.post(`${other.scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sql: 'select 1' }).expect(403);
    expect(res.body.error.code).toBe('RESTRICTED_IDENTITY_NOT_CONFIGURED');
    const viewer = await h.login('viewer');
    await viewer.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sql: 'select 1' }).expect(403);
  });

  it('rejects secretArn for IAM authentication and forwards secrets only after authorization', async () => {
    const secret = `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:rds/orders/readonly-AbCdEf`;
    const calls: { secretArn?: string }[] = [];
    const original = h.provider.dataApi.executeStatement;
    h.provider.dataApi.executeStatement = (ctx, input) => {
      calls.push({ secretArn: input.secretArn });
      return original.call(h.provider.dataApi, ctx, input);
    };
    try {
      for (const c of [analyst, engineer]) {
        const res = await c.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'IAM', secretArn: secret, sql: 'select 1' }).expect(400);
        expect(JSON.stringify(res.body)).toContain('secretArn');
      }
      // Omitting the mode defaults to IAM and must also be rejected when a secret is supplied.
      await analyst.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', secretArn: secret, sql: 'select 1' }).expect(400);
      await analyst.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'SECRETS_MANAGER', secretArn: secret, sql: 'select 1' }).expect(403);
      expect(calls).toEqual([]);

      const iam = await execute(engineer, 'SELECT 1');
      await waitFinished(engineer, iam);
      const sm = await execute(engineer, 'SELECT 1', { authenticationMode: 'SECRETS_MANAGER', secretArn: secret });
      expect((await waitFinished(engineer, sm)).identityMode).toBe('SECRETS_MANAGER');
      expect(calls).toEqual([{ secretArn: undefined }, { secretArn: secret }]);
    } finally {
      h.provider.dataApi.executeStatement = original;
    }
  });

  it('stores query text encrypted and returns history only to its owner unless authorized', async () => {
    const id = await execute(engineer, "SELECT 'history-marker' AS m");
    await waitFinished(engineer, id);
    const row = await h.prisma.queryHistory.findUniqueOrThrow({ where: { id } });
    expect(row.sqlCiphertext).not.toContain('history-marker');
    expect(row.sqlSha256).toHaveLength(64);
    const mine = await engineer.get(`${scope}/query-history?limit=2`).expect(200);
    expect(mine.body.data[0]).toMatchObject({ id, sqlPreview: "SELECT 'history-marker' AS m", status: 'FINISHED' });
    expect(mine.body.meta.nextCursor).toBeDefined();
    const next = await engineer.get(`${scope}/query-history?limit=2&cursor=${mine.body.meta.nextCursor}`).expect(200);
    expect(next.body.data.map((q: { id: string }) => q.id)).not.toContain(id);
    const adminView = await admin.get(`${scope}/query-history`).expect(200);
    expect(adminView.body.data.map((q: { id: string }) => q.id)).not.toContain(id);
    const all = await admin.get(`${scope}/query-history?allUsers=true`).expect(200);
    expect(all.body.data.find((q: { id: string }) => q.id === id).sqlPreview).toBe('[restricted]');
    await engineer.get(`${scope}/query-history?allUsers=true`).expect(403);
  });

  it('browses the catalog lazily', async () => {
    const dbs = await engineer.get(`${scope}/catalog?workgroupName=analytics-workgroup`).expect(200);
    expect(dbs.body.data).toContainEqual({ id: 'db:warehouse', name: 'warehouse', type: 'DATABASE', hasChildren: true });
    const schemas = await engineer.get(`${scope}/catalog?workgroupName=analytics-workgroup&database=warehouse`).expect(200);
    expect(schemas.body.data.map((s: { name: string }) => s.name)).toEqual(['public', 'sales']);
    const tables = await engineer.get(`${scope}/catalog?workgroupName=analytics-workgroup&database=warehouse&schema=sales`).expect(200);
    expect(tables.body.data[0]).toMatchObject({ name: 'daily_revenue', type: 'VIEW' });
    const cols = await engineer.get(`${scope}/catalog?workgroupName=analytics-workgroup&database=warehouse&schema=public&table=orders`).expect(200);
    expect(cols.body.data.map((c: { name: string; dataType: string }) => `${c.name}:${c.dataType}`)).toEqual(['id:int8', 'customer:varchar(64)', 'amount:numeric(12,2)', 'created_at:date']);
  });
});

describe('saved queries', () => {
  it('creates, lists, updates with optimistic locking and deletes owner-scoped queries', async () => {
    const created = await engineer.post(`${scope}/saved-queries`, { name: 'Daily revenue', sql: 'SELECT SUM(amount) FROM public.orders', workgroupName: 'analytics-workgroup', database: 'warehouse' }).expect(201);
    const id = created.body.data.id;
    expect(created.body.data).toMatchObject({ name: 'Daily revenue', version: 1, sql: 'SELECT SUM(amount) FROM public.orders' });
    const stored = await h.prisma.savedQuery.findUniqueOrThrow({ where: { id } });
    expect(stored.sqlCiphertext).not.toContain('SUM(amount)');
    await engineer.post(`${scope}/saved-queries`, { name: 'Daily revenue', sql: 'select 1' }).expect(409);
    const updated = await engineer.patch(`${scope}/saved-queries/${id}`, { sql: 'SELECT 1', version: 1 }).expect(200);
    expect(updated.body.data).toMatchObject({ version: 2, sql: 'SELECT 1' });
    const conflict = await engineer.patch(`${scope}/saved-queries/${id}`, { name: 'x', version: 1 }).expect(409);
    expect(conflict.body.error.code).toBe('VERSION_CONFLICT');
    await admin.patch(`${scope}/saved-queries/${id}`, { name: 'hijack', version: 2 }).expect(404);
    const list = await engineer.get(`${scope}/saved-queries?search=daily`).expect(200);
    expect(list.body.data).toHaveLength(1);
    await engineer.del(`${scope}/saved-queries/${id}`).expect(204);
    await engineer.del(`${scope}/saved-queries/${id}`).expect(404);
  });
});
