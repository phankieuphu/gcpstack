/**
 * Offline sandbox environment: the real API (in-process, listening on a TCP port) with the
 * deterministic mock AWS provider and the embedded queue worker. The live driver talks to it over
 * real HTTP exactly as it talks to the deployed sandbox; only session acquisition (mock personas)
 * and the inspector (mock provider instead of AWS SDK) differ.
 */
import type { INestApplication } from '@nestjs/common';
import { MockAwsProvider } from '@redshift-console/aws-provider';
import { createPrismaClient, PrismaClient } from '@redshift-console/database';
import { mkdtempSync } from 'node:fs';
import { AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createApp } from '../../../apps/api/src/app.factory';
import { loadConfig } from '../../../apps/api/src/config';
import { AppLogger } from '../../../apps/api/src/common/logger';
import { fetchTransport, MutationGate, RequestLogEntry, SandboxClient, Transport } from '../client';
import { newRunId, SandboxConfig } from '../configuration';
import { MockAwsInspector } from '../inspector';
import { Clock } from '../polling';
import { StepContext } from '../workflow-steps';

export const OFFLINE_REVISION = 'abcdef1234567890abcdef1234567890abcdef12';
export const OFFLINE_TIMEOUTS: StepContext['timeouts'] = { operationMs: 20_000, statementMs: 10_000, resourceMs: 10_000, pollInitialMs: 20, pollMaxMs: 150 };

export interface OfflineEnv {
  app: INestApplication;
  prisma: PrismaClient;
  provider: MockAwsProvider;
  baseUrl: string;
  accountId: string;
  accountNumber: string;
  sessions: { admin: string; engineer: string; restricted: string };
  logs: string[];
  inventoryDir: string;
  evidenceDir: string;
  config(overrides?: Partial<SandboxConfig>): SandboxConfig;
  clients(config: SandboxConfig, opts?: { transport?: Transport; clock?: Clock }): { gate: MutationGate; log: RequestLogEntry[]; admin: SandboxClient; engineer: SandboxClient; restricted: SandboxClient };
  inspector(): MockAwsInspector;
  close(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

export async function createOfflineEnv(opts: { worker?: boolean; env?: Record<string, string> } = {}): Promise<OfflineEnv> {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: process.env.RC_TEST_DATABASE_URL!,
    SESSION_SECRET: randomBytes(32).toString('hex'),
    ENCRYPTION_KEYS: `test:${randomBytes(32).toString('base64')}`,
    COOKIE_SECURE: 'false',
    AUTH_MODE: 'mock',
    AWS_PROVIDER_MODE: 'mock',
    APP_REVISION: OFFLINE_REVISION,
    WORKER_POLL_MS: '100',
    LOG_LEVEL: 'info',
    ORGANIZATION_NAME: `Org ${randomUUID()}`,
    RATE_LIMIT_PER_MINUTE: '100000',
    ...opts.env,
  } as NodeJS.ProcessEnv);
  const prisma = createPrismaClient(config.DATABASE_URL, { quiet: true });
  const provider = new MockAwsProvider({ transitionTicks: 2, statementTicks: 1, uploadBaseUrl: `${baseUrl}/api/v1/mock-s3` });
  const logs: string[] = [];
  const logger = new AppLogger('info');
  for (const level of ['info', 'warn', 'error', 'debug'] as const) {
    (logger as unknown as Record<string, (e: Record<string, unknown>) => void>)[level] = (e) => logs.push(JSON.stringify(e));
  }
  const app = await createApp(config, { prisma, provider, logger, disableWorker: opts.worker === false });
  await app.listen(port, '127.0.0.1');

  // Sessions come from the mock identity provider here; live runs use real OIDC sessions.
  const login = async (persona: string) => {
    const res = await fetch(`${baseUrl}/api/v1/auth/login?persona=${persona}`, { redirect: 'manual' });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('rc_session='))!;
    return cookie.split(';')[0].slice('rc_session='.length);
  };
  const sessions = { admin: await login('admin'), engineer: await login('engineer'), restricted: await login('viewer') };

  // Register and validate the "sandbox" account through the API.
  const bootstrapGate = new MutationGate();
  bootstrapGate.unlock('offline bootstrap');
  const bootstrap = new SandboxClient({ name: 'bootstrap', baseUrl, sessionCookie: sessions.admin, runId: 'bootstrap', gate: bootstrapGate });
  await bootstrap.init();
  const accountNumber = `55${String(Date.now()).slice(-10)}`;
  const acct = await bootstrap.post<{ id: string }>('/api/v1/accounts', {
    accountNumber,
    alias: `sandbox-${accountNumber}`,
    roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`,
    queryRoleArn: `arn:aws:iam::${accountNumber}:role/ConsoleQueryRole`,
    regions: ['us-east-1'],
    defaultRegion: 'us-east-1',
  });
  await bootstrap.post(`/api/v1/accounts/${acct.data.id}/validate`);

  const root = mkdtempSync(path.join(tmpdir(), 'rc-sandbox-'));
  const inventoryDir = path.join(root, 'inventory');
  const evidenceDir = path.join(root, 'evidence');

  const makeConfig = (overrides: Partial<SandboxConfig> = {}): SandboxConfig => ({
    runId: newRunId(),
    apiBaseUrl: baseUrl,
    expectedRevision: OFFLINE_REVISION,
    expectedProviderMode: 'mock',
    awsAccountNumber: accountNumber,
    region: 'us-east-1',
    consoleAccountId: acct.data.id,
    bucket: `rc-mock-${accountNumber}-us-east-1`,
    dataRoleArn: `arn:aws:iam::${accountNumber}:role/RedshiftDataRole`,
    database: 'warehouse',
    network: { vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2'], securityGroupIds: ['sg-0123456789abcdef0'] },
    capacity: { baseCapacity: 8, maxCapacity: 16, usageLimitRpuHours: 4 },
    spendingLimitUsd: 500,
    runDeadlineMs: 120_000,
    cleanupReserveMs: 60_000,
    cleanupOwner: 'platform-oncall',
    inventoryDir,
    evidenceDir,
    sessions,
    consoleUrl: 'http://console.invalid',
    ...overrides,
  });

  return {
    app,
    prisma,
    provider,
    baseUrl,
    accountId: acct.data.id,
    accountNumber,
    sessions,
    logs,
    inventoryDir,
    evidenceDir,
    config: makeConfig,
    clients: (cfg, o = {}) => {
      const gate = new MutationGate();
      const log: RequestLogEntry[] = [];
      const transport = o.transport ?? fetchTransport(30_000);
      const mk = (name: keyof SandboxConfig['sessions']) => new SandboxClient({ name, baseUrl: cfg.apiBaseUrl, sessionCookie: cfg.sessions[name], runId: cfg.runId, gate, log, transport, clock: o.clock });
      return { gate, log, admin: mk('admin'), engineer: mk('engineer'), restricted: mk('restricted') };
    },
    inspector: () => new MockAwsInspector(provider, { accountNumber, region: 'us-east-1', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, requestId: 'inspector' }),
    close: async () => {
      await app.close();
      await prisma.$disconnect();
    },
  };
}
