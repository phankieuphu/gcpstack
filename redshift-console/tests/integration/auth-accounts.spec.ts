import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API, Client, createHarness, Harness } from './harness';

let h: Harness;
let admin: Client;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.login('admin');
});
afterAll(() => h.close());

describe('authentication and sessions', () => {
  it('rejects unauthenticated requests with the error envelope and echoes X-Request-ID', async () => {
    const res = await request(h.app.getHttpServer()).get(`${API}/auth/me`).set('X-Request-ID', 'req-123').expect(401);
    expect(res.body).toEqual({ error: { code: 'AUTHENTICATION_REQUIRED', message: expect.any(String), retryable: false }, meta: { requestId: 'req-123', timestamp: expect.any(String) } });
    expect(res.headers['x-request-id']).toBe('req-123');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it('issues secure HTTP-only session cookies and a CSRF token', async () => {
    const res = await request(h.app.getHttpServer()).get(`${API}/auth/login?persona=viewer&returnTo=//evil.example`).expect(302);
    expect(res.headers.location).toBe('http://localhost:5173/');
    const cookies = res.headers['set-cookie'] as unknown as string[];
    expect(cookies.find((c) => c.startsWith('rc_session='))).toMatch(/HttpOnly/);
    expect(cookies.find((c) => c.startsWith('csrf_token='))).not.toMatch(/HttpOnly/);
  });

  it('returns the user, roles and effective permissions from /auth/me', async () => {
    const res = await admin.get(`${API}/auth/me`).expect(200);
    expect(res.body.data.user).toMatchObject({ email: 'admin@example.test', status: 'ACTIVE' });
    expect(res.body.data.roles).toEqual(['Administrator']);
    expect(res.body.data.permissions).toContain('accounts:manage');
    expect(res.body.data.csrfToken).toBe(admin.csrf);
  });

  it('requires a valid CSRF token on state-changing requests', async () => {
    await request(h.app.getHttpServer()).patch(`${API}/preferences`).set('Cookie', admin.cookies.join('; ')).send({ theme: 'dark' }).expect(403);
    const bad = await request(h.app.getHttpServer()).patch(`${API}/preferences`).set('Cookie', admin.cookies.join('; ')).set('X-CSRF-Token', 'forged').send({ theme: 'dark' }).expect(403);
    expect(bad.body.error.code).toBe('CSRF_TOKEN_INVALID');
  });

  it('logs out and invalidates the session', async () => {
    const c = await h.login('auditor');
    await c.post(`${API}/auth/logout`).expect(204);
    await c.get(`${API}/auth/me`).expect(401);
  });

  it('rejects unknown mock personas and disabled users', async () => {
    await request(h.app.getHttpServer()).get(`${API}/auth/login?persona=root`).expect(400);
    const c = await h.login('operator');
    await h.prisma.user.updateMany({ where: { subject: 'operator' }, data: { status: 'DISABLED' } });
    await c.get(`${API}/auth/me`).expect(401);
    await request(h.app.getHttpServer()).get(`${API}/auth/login?persona=operator`).expect(403);
    await h.prisma.user.updateMany({ where: { subject: 'operator' }, data: { status: 'ACTIVE' } });
  });
});

describe('preferences', () => {
  it('merges, validates and versions user preferences', async () => {
    const r1 = await admin.patch(`${API}/preferences`, { theme: 'dark', pageSize: 50 }).expect(200);
    expect(r1.body.data).toMatchObject({ theme: 'dark', pageSize: 50 });
    await admin.patch(`${API}/preferences`, { pageSize: 5000 }).expect(400);
    await admin.patch(`${API}/preferences`, { defaultAccountId: '00000000-0000-4000-8000-000000000000' }).expect(422);
    const r2 = await admin.get(`${API}/preferences`).expect(200);
    expect(r2.body.data).toMatchObject({ theme: 'dark', pageSize: 50, version: r1.body.data.version });
  });
});

describe('AWS account connections and scope authorization', () => {
  it('registers, validates and lists accounts with regions', async () => {
    const res = await admin.post(`${API}/accounts`, { accountNumber: '111122223333', roleArn: 'arn:aws:iam::111122223333:role/ConsoleRole', regions: ['us-east-1', 'eu-west-1'] }).expect(201);
    expect(res.body.data).toMatchObject({ accountNumber: '111122223333', status: 'UNVERIFIED', regions: ['eu-west-1', 'us-east-1'] });
    const id = res.body.data.id;
    // Region-scoped calls are refused until the role connection is validated.
    const pre = await admin.get(`${API}/accounts/${id}/regions/us-east-1/workgroups`).expect(409);
    expect(pre.body.error.code).toBe('INVALID_STATE');
    const v = await admin.post(`${API}/accounts/${id}/validate`).expect(200);
    expect(v.body.data).toMatchObject({ valid: true, assumedRoleArn: 'arn:aws:sts::111122223333:assumed-role/ConsoleRole/rc-validation' });
    const regions = await admin.get(`${API}/accounts/${id}/regions`).expect(200);
    expect(regions.body.data).toEqual([
      { code: 'eu-west-1', name: 'Europe (Ireland)', enabled: true, serverlessSupported: true },
      { code: 'us-east-1', name: 'US East (N. Virginia)', enabled: true, serverlessSupported: true },
    ]);
    await admin.post(`${API}/accounts`, { accountNumber: '111122223333', roleArn: 'arn:aws:iam::111122223333:role/ConsoleRole' }).expect(409);
    await admin.post(`${API}/accounts`, { accountNumber: '111122223333', roleArn: 'arn:aws:iam::999999999999:role/ConsoleRole' }).expect(422);
  });

  it('marks accounts whose role cannot be assumed as ERROR', async () => {
    const res = await admin.post(`${API}/accounts`, { accountNumber: '444455556666', roleArn: 'arn:aws:iam::444455556666:role/DeniedRole' }).expect(201);
    const v = await admin.post(`${API}/accounts/${res.body.data.id}/validate`).expect(200);
    expect(v.body.data.valid).toBe(false);
    expect(v.body.data.message).toMatch(/could not be assumed/);
    const list = await admin.get(`${API}/accounts`).expect(200);
    expect(list.body.data.find((a: { id: string }) => a.id === res.body.data.id).status).toBe('ERROR');
  });

  it('returns 404 for unknown accounts, disabled regions and malformed IDs', async () => {
    const { id } = await h.registerAccount(admin);
    await admin.get(`${API}/accounts/${id}/regions/eu-west-3/workgroups`).expect(404);
    await admin.get(`${API}/accounts/00000000-0000-4000-8000-000000000000/regions/us-east-1/workgroups`).expect(404);
    await admin.get(`${API}/accounts/not-a-uuid/regions/us-east-1/workgroups`).expect(404);
  });

  it('enforces role permissions (403) and audits denials', async () => {
    const { scope, id } = await h.registerAccount(admin);
    const viewer = await h.login('viewer');
    await viewer.get(`${scope}/workgroups`).expect(200);
    const res = await viewer.post(`${scope}/provisioning/validate`, {}).expect(403);
    expect(res.body.error).toMatchObject({ code: 'PERMISSION_DENIED', retryable: false });
    await viewer.post(`${API}/accounts`, { accountNumber: '777788889999', roleArn: 'arn:aws:iam::777788889999:role/R' }).expect(403);
    const denied = await h.prisma.auditLog.findFirst({ where: { action: 'AUTHORIZATION_DENIED', accountId: id }, orderBy: { createdAt: 'desc' } });
    expect(denied).toMatchObject({ outcome: 'DENIED', actorEmail: 'viewer@example.test' });
  });

  it('limits users without organization roles to explicitly granted accounts', async () => {
    const a = await h.registerAccount(admin);
    const b = await h.registerAccount(admin);
    const analyst = await h.login('analyst');
    // Remove the organization-wide role and grant Analyst on account A only.
    const user = await h.prisma.user.findFirstOrThrow({ where: { subject: 'analyst' } });
    const org = await h.prisma.organization.findFirstOrThrow({ where: { name: h.config.ORGANIZATION_NAME } });
    const membership = await h.prisma.membership.findFirstOrThrow({ where: { userId: user.id, organizationId: org.id } });
    await h.prisma.userRole.deleteMany({ where: { membershipId: membership.id } });
    const role = await h.prisma.role.findFirstOrThrow({ where: { organizationId: org.id, name: 'Analyst' } });
    await h.prisma.accountAccess.create({ data: { organizationId: org.id, membershipId: membership.id, accountId: a.id, roleId: role.id } });
    const list = await analyst.get(`${API}/accounts`).expect(200);
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([a.id]);
    await analyst.get(`${a.scope}/workgroups`).expect(200);
    await analyst.get(`${b.scope}/workgroups`).expect(404);
    const me = await analyst.get(`${API}/auth/me`).expect(200);
    expect(Object.keys(me.body.data.accountPermissions)).toEqual([a.id]);
  });

  it('rate-limits abusive clients with 429 and Retry-After', async () => {
    const limited = await createHarness({ RATE_LIMIT_PER_MINUTE: '3' });
    try {
      const c = await limited.login('viewer');
      for (let i = 0; i < 3; i++) await c.get(`${API}/auth/me`).expect(200);
      const res = await c.get(`${API}/auth/me`).expect(429);
      expect(res.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await limited.close();
    }
  });
});
