import { DynamicModule, Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AwsProvider, createAwsProvider } from '@redshift-console/aws-provider';
import { createPrismaClient, PrismaClient } from '@redshift-console/database';
import { FieldCipher, ProvisioningPolicy } from '@redshift-console/domain';
import { AuthController } from './auth/auth.controller';
import { AuthzService } from './auth/authz.service';
import { AccessGuard } from './auth/guards';
import { OidcService } from './auth/oidc.service';
import { SessionService } from './auth/session.service';
import { APP_CONFIG, AppConfig } from './config';
import { ApiExceptionFilter, EnvelopeInterceptor } from './common/http';
import { APP_LOGGER, AppLogger } from './common/logger';
import { AuditService } from './core/audit.service';
import { ConfirmationService } from './core/confirmation.service';
import { HealthController } from './core/health.controller';
import { IdempotencyService } from './core/idempotency.service';
import { JobsService } from './core/jobs.service';
import { AWS_PROVIDER, CIPHER, PRISMA, PROVISIONING_POLICY } from './core/tokens';
import { WorkerHost } from './core/worker.host';
import { AccountsController } from './modules/accounts.controller';
import { DataController } from './modules/data.controller';
import { InfraController } from './modules/infra.controller';
import { OperationsController } from './modules/operations.controller';
import { QueriesController } from './modules/queries.controller';
import { RedshiftController } from './modules/redshift.controller';
import { MockS3Controller } from './mock/mock-s3.controller';

export interface AppOverrides {
  prisma?: PrismaClient;
  provider?: AwsProvider;
  logger?: AppLogger;
  /** Disable the embedded worker loop (tests drive jobs explicitly). */
  disableWorker?: boolean;
}

export function provisioningPolicyFrom(config: AppConfig): ProvisioningPolicy {
  return {
    capacity: { maxBaseCapacity: config.MAX_BASE_CAPACITY, maxMaxCapacity: config.MAX_MAX_CAPACITY },
    network: { allowPublicWorkgroups: config.ALLOW_PUBLIC_WORKGROUPS, minAvailabilityZones: config.MIN_AVAILABILITY_ZONES },
    serverlessRegions: config.SERVERLESS_REGIONS,
    rpuPriceOverrides: config.rpuPriceOverrides,
  };
}

@Global()
@Module({})
export class AppModule implements NestModule {
  static forRoot(config: AppConfig, overrides: AppOverrides = {}): DynamicModule {
    const logger = overrides.logger ?? new AppLogger(config.LOG_LEVEL);
    return {
      module: AppModule,
      controllers: [
        HealthController,
        AuthController,
        AccountsController,
        RedshiftController,
        InfraController,
        DataController,
        QueriesController,
        OperationsController,
        // Local stand-in for S3 presigned POST uploads; never registered with real AWS.
        ...(config.AWS_PROVIDER_MODE === 'mock' ? [MockS3Controller] : []),
      ],
      providers: [
        { provide: APP_CONFIG, useValue: config },
        { provide: APP_LOGGER, useValue: logger },
        { provide: PRISMA, useValue: overrides.prisma ?? createPrismaClient(config.DATABASE_URL) },
        {
          provide: AWS_PROVIDER,
          useValue:
            overrides.provider ??
            createAwsProvider({
              mode: config.AWS_PROVIDER_MODE,
              environment: config.NODE_ENV,
              real: { logger: { info: (e) => logger.debug(e), warn: (e) => logger.warn(e) } },
              // Browsers reach the API through the web origin (Vite proxy / load balancer).
              mock: { uploadBaseUrl: `${config.APP_BASE_URL.replace(/\/$/, '')}/api/v1/mock-s3` },
            }),
        },
        { provide: CIPHER, useValue: new FieldCipher(config.encryptionKeys) },
        { provide: PROVISIONING_POLICY, useValue: provisioningPolicyFrom(config) },
        { provide: 'WORKER_DISABLED', useValue: overrides.disableWorker ?? config.WORKER_MODE !== 'embedded' },
        SessionService,
        OidcService,
        AuthzService,
        AuditService,
        IdempotencyService,
        JobsService,
        ConfirmationService,
        WorkerHost,
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
      exports: [PRISMA, AWS_PROVIDER, CIPHER, APP_CONFIG, APP_LOGGER],
    };
  }

  configure(_consumer: MiddlewareConsumer): void {
    /* middleware is registered in createApp (before routing) */
  }
}
