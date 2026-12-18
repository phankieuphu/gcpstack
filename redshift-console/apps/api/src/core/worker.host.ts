import { Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import type { AwsProvider } from '@redshift-console/aws-provider';
import type { PrismaClient } from '@redshift-console/database';
import { FieldCipher, JobRunner, OutboxRelay, PollingOnlyQueue, ProvisioningPolicy } from '@redshift-console/domain';
import { APP_CONFIG, AppConfig } from '../config';
import { APP_LOGGER, AppLogger } from '../common/logger';
import { AWS_PROVIDER, CIPHER, PRISMA, PROVISIONING_POLICY } from './tokens';

/**
 * Embedded worker for local development (WORKER_MODE=embedded): polls due jobs from PostgreSQL.
 * Production runs apps/worker separately with SQS dispatch; the job logic is identical.
 */
@Injectable()
export class WorkerHost implements OnApplicationBootstrap, OnApplicationShutdown {
  readonly runner: JobRunner;
  private readonly relay: OutboxRelay;
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    @Inject(PRISMA) prisma: PrismaClient,
    @Inject(AWS_PROVIDER) provider: AwsProvider,
    @Inject(CIPHER) cipher: FieldCipher,
    @Inject(PROVISIONING_POLICY) policy: ProvisioningPolicy,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(APP_LOGGER) private readonly logger: AppLogger,
    @Inject('WORKER_DISABLED') private readonly disabled: boolean,
  ) {
    this.runner = new JobRunner({ prisma, provider, cipher, logger, provisioningPolicy: policy, workerId: `api-embedded-${process.pid}` });
    this.relay = new OutboxRelay(prisma, new PollingOnlyQueue(), logger);
  }

  onApplicationBootstrap(): void {
    if (this.disabled) return;
    this.logger.info({ msg: 'worker.embedded.started', pollMs: this.config.WORKER_POLL_MS });
    this.timer = setInterval(() => void this.tick(), this.config.WORKER_POLL_MS);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.relay.publishBatch();
      for (const id of await this.runner.findDueJobs(10)) await this.runner.processJob(id);
    } catch (err) {
      this.logger.error({ msg: 'worker.tick_failed', error: (err as Error).message });
    } finally {
      this.running = false;
    }
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
