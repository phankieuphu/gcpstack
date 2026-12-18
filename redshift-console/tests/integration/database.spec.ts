import { createPrismaClient, PrismaClient } from '@redshift-console/database';
import { ensureOrganization } from '@redshift-console/domain';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateDown, migrateUp, migrationStatus } from '../../packages/database/src/migrator';

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  prisma = createPrismaClient(process.env.RC_TEST_DATABASE_URL!, { quiet: true });
  pool = new Pool({ connectionString: process.env.RC_TEST_DATABASE_URL!, max: 2 });
});
afterAll(async () => {
  await prisma.$disconnect();
  await pool.end();
});

async function fixture() {
  const orgId = await ensureOrganization(prisma, `db-${randomUUID()}`);
  const user = await prisma.user.create({ data: { issuer: 'urn:test', subject: randomUUID(), email: 't@example.test' } });
  const membership = await prisma.membership.create({ data: { organizationId: orgId, userId: user.id } });
  const account = await prisma.awsAccount.create({ data: { organizationId: orgId, accountNumber: String(Math.floor(1e11 + Math.random() * 8e11)), roleArn: 'arn:aws:iam::123456789012:role/R' } });
  return { orgId, user, membership, account };
}

describe('schema migrations', () => {
  it('reports all migrations applied and is idempotent', async () => {
    const status = await migrationStatus(pool);
    expect(status).toHaveLength(12);
    expect(status.every((s) => s.applied)).toBe(true);
    expect(await migrateUp(pool)).toEqual([]);
  });

  it('rolls back and re-applies the newest migrations against a populated database', async () => {
    await fixture();
    const reverted = await migrateDown(pool, { to: '008' });
    expect(reverted).toEqual(['012_integration_ownership', '011_performance', '010_integrations', '009_data_transfers']);
    const exists = await pool.query("SELECT to_regclass('public.data_transfers') AS t");
    expect(exists.rows[0].t).toBeNull();
    expect(await migrateUp(pool)).toEqual(['009_data_transfers', '010_integrations', '011_performance', '012_integration_ownership']);
    expect(await prisma.organization.count()).toBeGreaterThan(0);
  });
});

describe('data integrity constraints', () => {
  it('enforces unique identity-provider subjects and account registrations', async () => {
    const { orgId, user, account } = await fixture();
    await expect(prisma.user.create({ data: { issuer: user.issuer, subject: user.subject } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(prisma.awsAccount.create({ data: { organizationId: orgId, accountNumber: account.accountNumber, roleArn: account.roleArn } })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('validates account numbers and role ARNs at the database level', async () => {
    const { orgId } = await fixture();
    await expect(prisma.awsAccount.create({ data: { organizationId: orgId, accountNumber: '12345', roleArn: 'arn:aws:iam::123456789012:role/R' } })).rejects.toThrow();
    await expect(prisma.awsAccount.create({ data: { organizationId: orgId, accountNumber: '210987654321', roleArn: "arn:aws:iam::123456789012:role/R'; --" } })).rejects.toThrow();
  });

  it('prevents cross-organization references through composite foreign keys', async () => {
    const a = await fixture();
    const b = await fixture();
    const role = await prisma.role.findFirstOrThrow({ where: { organizationId: a.orgId, name: 'Viewer' } });
    // Membership of org B combined with account and role of org A must be rejected.
    await expect(prisma.accountAccess.create({ data: { organizationId: a.orgId, membershipId: b.membership.id, accountId: a.account.id, roleId: role.id } })).rejects.toThrow();
    await expect(prisma.accountAccess.create({ data: { organizationId: b.orgId, membershipId: b.membership.id, accountId: a.account.id, roleId: role.id } })).rejects.toThrow();
    await expect(prisma.accountAccess.create({ data: { organizationId: a.orgId, membershipId: a.membership.id, accountId: a.account.id, roleId: role.id } })).resolves.toBeDefined();
  });

  it('makes audit records append-only', async () => {
    const { orgId, user } = await fixture();
    const log = await prisma.auditLog.create({ data: { organizationId: orgId, actorId: user.id, action: 'TEST', resourceRef: 'x', outcome: 'SUCCESS' } });
    await expect(prisma.auditLog.update({ where: { id: log.id }, data: { action: 'TAMPERED' } })).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.delete({ where: { id: log.id } })).rejects.toThrow(/append-only/);
    await expect(pool.query('TRUNCATE audit_logs')).rejects.toThrow(/append-only/);
    // Actors referenced by audit records cannot be deleted (users are disabled instead).
    await expect(prisma.user.delete({ where: { id: user.id } })).rejects.toThrow();
  });

  it('restricts deletion of active jobs and enforces state, duration and terminal invariants', async () => {
    const { orgId, user, account } = await fixture();
    const job = await prisma.provisioningJob.create({ data: { organizationId: orgId, accountId: account.id, region: 'us-east-1', actorId: user.id, type: 'PROVISION_REDSHIFT', deadlineAt: new Date(Date.now() + 3600_000) } });
    await expect(prisma.provisioningJob.delete({ where: { id: job.id } })).rejects.toThrow(/active job/);
    await expect(prisma.provisioningJob.update({ where: { id: job.id }, data: { status: 'BOGUS' } })).rejects.toThrow();
    await expect(prisma.provisioningJob.update({ where: { id: job.id }, data: { status: 'SUCCEEDED' } })).rejects.toThrow(); // completed_at required
    await prisma.provisioningJob.update({ where: { id: job.id }, data: { status: 'SUCCEEDED', completedAt: new Date() } });
    await prisma.jobStep.create({ data: { jobId: job.id, stepKey: 'A', ordinal: 0 } });
    await expect(prisma.jobStep.create({ data: { jobId: job.id, stepKey: 'A', ordinal: 1 } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(
      prisma.queryHistory.create({
        data: { organizationId: orgId, ownerId: user.id, accountId: account.id, region: 'us-east-1', workgroupName: 'w', databaseName: 'd', identityMode: 'IAM_MANAGEMENT', status: 'FINISHED', sqlSha256: 'x', durationMs: -1n, retentionExpiresAt: new Date() },
      }),
    ).rejects.toThrow();
    await expect(prisma.provisioningJob.delete({ where: { id: job.id } })).resolves.toBeDefined();
  });

  it('purges expired operational metadata but keeps audit logs by default', async () => {
    const { orgId, user, account } = await fixture();
    await prisma.idempotencyKey.create({ data: { scopeHash: randomUUID(), key: 'expired-key', requestHash: 'h', expiresAt: new Date(Date.now() - 1000) } });
    await prisma.queryHistory.create({
      data: { organizationId: orgId, ownerId: user.id, accountId: account.id, region: 'us-east-1', workgroupName: 'w', databaseName: 'd', identityMode: 'IAM_MANAGEMENT', status: 'FINISHED', sqlSha256: 'x', retentionExpiresAt: new Date(Date.now() - 1000) },
    });
    const audits = await prisma.auditLog.count();
    const rows = await pool.query('SELECT * FROM rc_purge_expired_records()');
    const purged = Object.fromEntries(rows.rows.map((r: { table_name: string; deleted_count: string }) => [r.table_name, Number(r.deleted_count)]));
    expect(purged.idempotency_keys).toBeGreaterThanOrEqual(1);
    expect(purged.query_history).toBeGreaterThanOrEqual(1);
    expect(purged.audit_logs).toBeUndefined();
    expect(await prisma.auditLog.count()).toBe(audits);
  });
});
