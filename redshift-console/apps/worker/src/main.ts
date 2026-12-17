/**
 * Background worker:
 *  - relays committed outbox events to SQS (or relies on polling when no queue is configured),
 *  - consumes SQS messages and executes operations,
 *  - sweeps PostgreSQL for due jobs (retries, AWS waits, crash recovery after lease expiry),
 *  - purges expired operational metadata according to retention settings.
 */
import { SQSClient } from '@aws-sdk/client-sqs';
import { createAwsProvider } from '@redshift-console/aws-provider';
import { createPrismaClient } from '@redshift-console/database';
import { FieldCipher, JobQueue, JobRunner, OutboxRelay, PollingOnlyQueue, redact } from '@redshift-console/domain';
import { SqsJobQueue } from './sqs-queue';

const env = process.env;
const environment = (env.NODE_ENV ?? 'development') as 'development' | 'test' | 'staging' | 'production';
const log = (level: 'info' | 'warn' | 'error', event: Record<string, unknown>) =>
  (level === 'info' ? process.stdout : process.stderr).write(`${JSON.stringify({ level, time: new Date().toISOString(), ...redact(event) })}\n`);
const logger = { info: (e: Record<string, unknown>) => log('info', e), warn: (e: Record<string, unknown>) => log('warn', e), error: (e: Record<string, unknown>) => log('error', e) };

function required(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

async function main(): Promise<void> {
  const mode = (env.AWS_PROVIDER_MODE ?? 'mock') as 'real' | 'mock';
  if (mode === 'mock') {
    // The mock provider keeps state in-process; a separate worker cannot share it with the API.
    logger.warn({ msg: 'worker.mock_mode', detail: 'Use WORKER_MODE=embedded in the API for mock development.' });
  }
  const prisma = createPrismaClient(required('DATABASE_URL'));
  const provider = createAwsProvider({ mode, environment, real: { logger } });
  const cipher = new FieldCipher(
    required('ENCRYPTION_KEYS')
      .split(',')
      .map((p) => ({ id: p.slice(0, p.indexOf(':')), key: p.slice(p.indexOf(':') + 1) })),
  );
  const list = (v: string | undefined, d: string) => (v ?? d).split(',').map((s) => s.trim()).filter(Boolean);
  const runner = new JobRunner({
    prisma,
    provider,
    cipher,
    logger,
    workerId: `worker-${process.pid}`,
    provisioningPolicy: {
      capacity: { maxBaseCapacity: Number(env.MAX_BASE_CAPACITY ?? 128), maxMaxCapacity: Number(env.MAX_MAX_CAPACITY ?? 512) },
      network: { allowPublicWorkgroups: env.ALLOW_PUBLIC_WORKGROUPS === 'true', minAvailabilityZones: Number(env.MIN_AVAILABILITY_ZONES ?? 3) },
      serverlessRegions: list(env.SERVERLESS_REGIONS, 'us-east-1,us-east-2,us-west-2,eu-west-1,eu-central-1,ap-southeast-1,ap-southeast-2,ap-northeast-1'),
    },
  });
  const sqs = env.JOB_QUEUE_URL ? new SqsJobQueue(new SQSClient({ region: env.AWS_REGION }), env.JOB_QUEUE_URL) : undefined;
  const queue: JobQueue = sqs ?? new PollingOnlyQueue();
  const relay = new OutboxRelay(prisma, queue, logger);
  const pollMs = Number(env.WORKER_POLL_MS ?? 2000);
  let stopping = false;

  const shutdown = () => {
    stopping = true;
    logger.info({ msg: 'worker.stopping' });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  const relayLoop = async () => {
    while (!stopping) {
      try {
        const n = await relay.publishBatch();
        if (n === 0) await sleep(pollMs);
      } catch (err) {
        logger.error({ msg: 'worker.relay_failed', error: (err as Error).message });
        await sleep(pollMs);
      }
    }
  };
  const sweepLoop = async () => {
    while (!stopping) {
      try {
        const ids = await runner.findDueJobs(10);
        for (const id of ids) await runner.processJob(id);
        if (!ids.length) await sleep(pollMs);
      } catch (err) {
        logger.error({ msg: 'worker.sweep_failed', error: (err as Error).message });
        await sleep(pollMs);
      }
    }
  };
  const consumeLoop = async () => {
    if (!sqs) return;
    while (!stopping) {
      try {
        for (const m of await sqs.receive()) {
          await runner.processJob(m.operationId);
          await sqs.ack(m.receiptHandle);
        }
      } catch (err) {
        logger.error({ msg: 'worker.consume_failed', error: (err as Error).message });
        await sleep(pollMs);
      }
    }
  };
  const retentionLoop = async () => {
    const days = Number(env.OPERATION_RETENTION_DAYS ?? 180);
    while (!stopping) {
      try {
        const rows = await prisma.$queryRaw<Array<{ table_name: string; deleted_count: bigint }>>`SELECT * FROM rc_purge_expired_records(make_interval(days => ${days}::int), NULL)`;
        logger.info({ msg: 'worker.retention', purged: Object.fromEntries(rows.map((r) => [r.table_name, Number(r.deleted_count)])) });
      } catch (err) {
        logger.error({ msg: 'worker.retention_failed', error: (err as Error).message });
      }
      await sleep(3600_000, () => stopping);
    }
  };

  logger.info({ msg: 'worker.started', queue: sqs ? 'sqs' : 'polling', provider: mode });
  await Promise.all([relayLoop(), sweepLoop(), consumeLoop(), retentionLoop()]);
  await prisma.$disconnect();
}

function sleep(ms: number, abort?: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const step = Math.min(ms, 1000);
    let waited = 0;
    const t = setInterval(() => {
      waited += step;
      if (waited >= ms || abort?.()) {
        clearInterval(t);
        resolve();
      }
    }, step);
  });
}

main().catch((err: Error) => {
  logger.error({ msg: 'worker.crashed', error: err.message });
  process.exit(1);
});
