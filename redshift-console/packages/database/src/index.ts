import { Prisma, PrismaClient } from '@prisma/client';

export { Prisma, PrismaClient };
export type {
  AccountAccess,
  AccountRegion,
  AuditLog,
  AwsAccount,
  Confirmation,
  DataTransfer,
  IdempotencyKey,
  JobStep,
  Membership,
  OutboxEvent,
  Organization,
  ProvisioningJob,
  QueryHistory,
  RdsIntegration,
  ResourceReference,
  Role,
  SavedQuery,
  Session,
  User,
  UserPreference,
} from '@prisma/client';
export * from './migrator';

export function createPrismaClient(databaseUrl?: string, opts: { quiet?: boolean } = {}): PrismaClient {
  return new PrismaClient({
    datasources: databaseUrl ? { db: { url: databaseUrl } } : undefined,
    // Errors are surfaced to callers (and logged by the API with redaction); quiet mode avoids
    // duplicate engine logs that may include query parameters.
    log: opts.quiet || process.env.PRISMA_QUIET === 'true' ? [] : [{ level: 'warn', emit: 'stdout' }],
  });
}

/** Transaction client type usable for code that runs both inside and outside `$transaction`. */
export type Db = PrismaClient | Prisma.TransactionClient;

export function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}
