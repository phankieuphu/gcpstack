import { Controller, Get, Inject } from '@nestjs/common';
import type { HealthReadyResponse } from '@redshift-console/api-contract';
import { PrismaClient } from '@redshift-console/database';
import { Public } from '../auth/decorators';
import { AppError } from '../common/errors';
import { APP_CONFIG, AppConfig } from '../config';
import { PRISMA } from './tokens';

/** Job statuses a worker is expected to pick up (mirrors JobRunner.findDueJobs). */
const ACTIVE_STATUSES = ['PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT'];

@Controller('health')
export class HealthController {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /**
   * Readiness: the database must answer (503 otherwise). Also reports the deployed revision,
   * provider mode and worker progress so release verification can fail closed on a stale or
   * mock deployment. A stalled worker does not fail readiness (the API itself can still serve);
   * it is reported for operators and the sandbox preflight. No counts, identifiers or
   * configuration values beyond these are disclosed.
   */
  @Public()
  @Get('ready')
  async ready(): Promise<HealthReadyResponse> {
    let stalled: Array<{ stalled: boolean }>;
    try {
      const threshold = this.config.WORKER_STALL_SECONDS;
      stalled = await this.prisma.$queryRaw<Array<{ stalled: boolean }>>`
        SELECT EXISTS (
          SELECT 1 FROM provisioning_jobs
           WHERE status = ANY(${ACTIVE_STATUSES}::text[])
             AND next_attempt_at < now() - make_interval(secs => ${threshold})
             AND (locked_until IS NULL OR locked_until < now() - make_interval(secs => ${threshold}))
        ) AS stalled`;
    } catch {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The database is unavailable.', { retryable: true });
    }
    return {
      status: 'ready',
      revision: this.config.APP_REVISION ?? 'unknown',
      awsProviderMode: this.config.AWS_PROVIDER_MODE,
      worker: {
        mode: this.config.WORKER_MODE,
        status: stalled[0]?.stalled ? 'STALLED' : 'OK',
        stallThresholdSeconds: this.config.WORKER_STALL_SECONDS,
      },
    };
  }
}
