/**
 * /health/ready reports deployment and worker status for release verification (P0-19 preflight).
 */
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadConfig } from '../../apps/api/src/config';
import { API, Client, createHarness, Harness } from './harness';

const spec = parse(readFileSync(path.resolve(__dirname, '../../packages/api-contract/openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema: unknown }> }> }>>;
  components: Record<string, unknown>;
};
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ $id: 'openapi', components: spec.components }, 'openapi');
const readySchema = ajv.compile(JSON.parse(JSON.stringify(spec.paths['/health/ready'].get.responses['200'].content!['application/json'].schema).replace(/"#\/components\//g, '"openapi#/components/')));

const REVISION = '27004f4abcdef0123456789abcdef0123456789a';

describe('GET /health/ready', () => {
  let h: Harness;
  let admin: Client;
  let accountId: string;

  beforeAll(async () => {
    h = await createHarness({ APP_REVISION: REVISION, WORKER_STALL_SECONDS: '30' });
    admin = await h.login('admin');
    ({ id: accountId } = await h.registerAccount(admin));
  });
  afterAll(() => h.close());
  afterEach(async () => {
    // Jobs in active states cannot be deleted (trigger); finish them first.
    await h.prisma.provisioningJob.updateMany({ where: { accountId }, data: { status: 'CANCELLED', completedAt: new Date() } });
    await h.prisma.provisioningJob.deleteMany({ where: { accountId } });
  });

  const ready = () => request(h.app.getHttpServer()).get(`${API}/health/ready`);

  const overdueJob = async (secondsAgo: number, lockedUntil?: Date) => {
    const account = await h.prisma.awsAccount.findUniqueOrThrow({ where: { id: accountId } });
    const actor = await h.prisma.user.findFirstOrThrow();
    return h.prisma.provisioningJob.create({
      data: { organizationId: account.organizationId, accountId, region: 'us-east-1', actorId: actor.id, type: 'EXPORT_S3', status: 'PENDING', nextAttemptAt: new Date(Date.now() - secondsAgo * 1000), deadlineAt: new Date(Date.now() + 3_600_000), lockedBy: lockedUntil ? 'worker-1' : null, lockedUntil },
    });
  };

  it('is public and reports revision, provider mode and an idle worker as OK (contract-valid)', async () => {
    const res = await ready().expect(200);
    expect(res.body.data).toEqual({ status: 'ready', revision: REVISION, awsProviderMode: 'mock', worker: { mode: 'embedded', status: 'OK', stallThresholdSeconds: 30 } });
    expect(readySchema(res.body), ajv.errorsText(readySchema.errors)).toBe(true);
  });

  it('reports OK while due jobs are recent or leased by a live worker', async () => {
    await overdueJob(5);
    await overdueJob(600, new Date(Date.now() + 60_000));
    expect((await ready().expect(200)).body.data.worker.status).toBe('OK');
  });

  it('reports STALLED (still 200) when a due job stays unclaimed beyond the threshold', async () => {
    await overdueJob(120);
    const res = await ready().expect(200);
    expect(res.body.data.worker.status).toBe('STALLED');
    expect(readySchema(res.body)).toBe(true);
  });

  it('reports STALLED when a lease expired long ago (crashed worker)', async () => {
    await overdueJob(600, new Date(Date.now() - 300_000));
    expect((await ready().expect(200)).body.data.worker.status).toBe('STALLED');
  });

  it('ignores terminal jobs', async () => {
    const job = await overdueJob(600);
    await h.prisma.provisioningJob.update({ where: { id: job.id }, data: { status: 'FAILED', completedAt: new Date() } });
    expect((await ready().expect(200)).body.data.worker.status).toBe('OK');
  });

  it('reports "unknown" when APP_REVISION is not configured', async () => {
    const other = await createHarness({ AWS_PROVIDER_MODE: 'mock' });
    try {
      expect((await request(other.app.getHttpServer()).get(`${API}/health/ready`).expect(200)).body.data.revision).toBe('unknown');
    } finally {
      await other.close();
    }
  });
});

describe('APP_REVISION and WORKER_STALL_SECONDS configuration', () => {
  const base = { DATABASE_URL: 'postgresql://x', SESSION_SECRET: 'x'.repeat(32), ENCRYPTION_KEYS: 'k:AAAA' };
  it('accepts git SHAs and rejects anything else', () => {
    expect(loadConfig({ ...base, APP_REVISION: 'abc1234' } as NodeJS.ProcessEnv).APP_REVISION).toBe('abc1234');
    for (const bad of ['main', 'ABC1234', 'abc12', `${'a'.repeat(41)}`, 'abc1234; rm -rf']) {
      expect(() => loadConfig({ ...base, APP_REVISION: bad } as NodeJS.ProcessEnv), bad).toThrow(/APP_REVISION/);
    }
  });
  it('bounds the stall threshold', () => {
    expect(loadConfig(base as NodeJS.ProcessEnv).WORKER_STALL_SECONDS).toBe(300);
    expect(() => loadConfig({ ...base, WORKER_STALL_SECONDS: '1' } as NodeJS.ProcessEnv)).toThrow(/WORKER_STALL_SECONDS/);
  });
});
