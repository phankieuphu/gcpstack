import type { INestApplication } from '@nestjs/common';
import { MockAwsProvider } from '@redshift-console/aws-provider';
import { createPrismaClient, PrismaClient } from '@redshift-console/database';
import { FieldCipher, JobRunner } from '@redshift-console/domain';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../../apps/api/src/app.factory';
import { provisioningPolicyFrom } from '../../apps/api/src/app.module';
import { AppConfig, loadConfig } from '../../apps/api/src/config';
import { AppLogger } from '../../apps/api/src/common/logger';

export interface Client {
  persona: string;
  cookies: string[];
  csrf: string;
  get(path: string): request.Test;
  post(path: string, body?: unknown, headers?: Record<string, string>): request.Test;
  put(path: string, body?: unknown): request.Test;
  patch(path: string, body?: unknown): request.Test;
  del(path: string, body?: unknown, headers?: Record<string, string>): request.Test;
}

export interface Harness {
  app: INestApplication;
  prisma: PrismaClient;
  provider: MockAwsProvider;
  runner: JobRunner;
  config: AppConfig;
  cipher: FieldCipher;
  logs: string[];
  login(persona?: string): Promise<Client>;
  /** Registers and validates a mock AWS account; returns the scoped API prefix. */
  registerAccount(admin: Client, opts?: { accountNumber?: string; queryRole?: boolean; regions?: string[] }): Promise<{ id: string; scope: string; accountNumber: string }>;
  runJob(operationId: string): Promise<{ status: string; errorCode: string | null; result: unknown }>;
  close(): Promise<void>;
}

export const API = '/api/v1';

export async function createHarness(env: Record<string, string> = {}): Promise<Harness> {
  const key = randomBytes(32).toString('base64');
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: process.env.RC_TEST_DATABASE_URL!,
    SESSION_SECRET: randomBytes(32).toString('hex'),
    ENCRYPTION_KEYS: `test:${key}`,
    COOKIE_SECURE: 'false',
    AUTH_MODE: 'mock',
    AWS_PROVIDER_MODE: 'mock',
    LOG_LEVEL: 'info',
    ORGANIZATION_NAME: `Org ${randomUUID()}`,
    RATE_LIMIT_PER_MINUTE: '100000',
    ...env,
  } as NodeJS.ProcessEnv);
  const prisma = createPrismaClient(config.DATABASE_URL, { quiet: true });
  const provider = new MockAwsProvider({ transitionTicks: 2, statementTicks: 1 });
  // Capture structured logs to assert that secrets never reach them.
  const logs: string[] = [];
  const logger = new AppLogger('info');
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    (logger as unknown as Record<string, (e: Record<string, unknown>) => void>)[level] = (e) => logs.push(JSON.stringify(e));
  }
  const app = await createApp(config, { prisma, provider, logger, disableWorker: true });
  await app.init();
  const cipher = new FieldCipher(config.encryptionKeys);
  const runner = new JobRunner({ prisma, provider, cipher, provisioningPolicy: provisioningPolicyFrom(config), workerId: 'test-runner', random: () => 0 });
  const server = app.getHttpServer();

  const login = async (persona = 'admin'): Promise<Client> => {
    const res = await request(server).get(`${API}/auth/login?persona=${persona}`).expect(302);
    const cookies = (res.headers['set-cookie'] as unknown as string[]).map((c) => c.split(';')[0]);
    const csrf = cookies.find((c) => c.startsWith('csrf_token='))!.split('=')[1];
    const withAuth = (t: request.Test, headers: Record<string, string> = {}) => {
      let r = t.set('Cookie', cookies.join('; ')).set('X-CSRF-Token', decodeURIComponent(csrf));
      for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
      return r;
    };
    return {
      persona,
      cookies,
      csrf: decodeURIComponent(csrf),
      get: (p) => request(server).get(p).set('Cookie', cookies.join('; ')),
      post: (p, body, headers) => withAuth(request(server).post(p), headers).send(body as object),
      put: (p, body) => withAuth(request(server).put(p)).send(body as object),
      patch: (p, body) => withAuth(request(server).patch(p)).send(body as object),
      del: (p, body, headers) => withAuth(request(server).delete(p), headers).send(body as object),
    };
  };

  let counter = 0;
  const registerAccount: Harness['registerAccount'] = async (admin, opts = {}) => {
    const accountNumber = opts.accountNumber ?? `1234567890${String(10 + counter++).slice(-2)}`;
    const res = await admin
      .post(`${API}/accounts`, {
        accountNumber,
        alias: `acct-${accountNumber}`,
        roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`,
        ...(opts.queryRole === false ? {} : { queryRoleArn: `arn:aws:iam::${accountNumber}:role/ConsoleQueryRole` }),
        regions: opts.regions ?? ['us-east-1'],
        defaultRegion: (opts.regions ?? ['us-east-1'])[0],
      })
      .expect(201);
    await admin.post(`${API}/accounts/${res.body.data.id}/validate`).expect(200);
    return { id: res.body.data.id, scope: `${API}/accounts/${res.body.data.id}/regions/${(opts.regions ?? ['us-east-1'])[0]}`, accountNumber };
  };

  const runJob: Harness['runJob'] = async (operationId) => {
    const job = await runner.runToCompletion(operationId);
    return { status: job.status, errorCode: job.errorCode, result: job.result };
  };

  return {
    app,
    prisma,
    provider,
    runner,
    config,
    cipher,
    logs,
    login,
    registerAccount,
    runJob,
    close: async () => {
      await app.close();
      await prisma.$disconnect();
    },
  };
}

export const ROLE = (account: string) => `arn:aws:iam::${account}:role/RedshiftDataRole`;

export function provisioningBody(account: string, overrides: Record<string, unknown> = {}) {
  return {
    namespace: {
      mode: 'CREATE',
      name: 'sales',
      databaseName: 'warehouse',
      adminUsername: 'warehouse_admin',
      credentialMode: 'AWS_MANAGED',
      iamRoleArns: [ROLE(account)],
      defaultIamRoleArn: ROLE(account),
    },
    workgroup: { name: 'sales-workgroup', baseCapacity: 32, maxCapacity: 128, usageLimitRpuHours: 100 },
    network: {
      vpcId: 'vpc-0123456789abcdef0',
      subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2'],
      securityGroupIds: ['sg-0123456789abcdef0'],
      publiclyAccessible: false,
    },
    security: { encryptionMode: 'AWS_MANAGED', requireSsl: true, auditLogging: true },
    tags: { Environment: 'development', Project: 'analytics' },
    costAcknowledged: true,
    ...overrides,
  };
}
