import { APPLICATION_ROLES, ApplicationRole, PERMISSIONS, ROLE_PERMISSIONS } from '@redshift-console/api-contract';
import type { PrismaClient } from '@redshift-console/database';

/** Idempotently creates an organization's system roles and their permission assignments. */
export async function seedOrganizationRoles(prisma: PrismaClient, organizationId: string): Promise<Record<ApplicationRole, string>> {
  for (const code of PERMISSIONS) {
    await prisma.permission.upsert({ where: { code }, create: { code }, update: {} });
  }
  const permissions = new Map((await prisma.permission.findMany()).map((p) => [p.code, p.id]));
  const ids = {} as Record<ApplicationRole, string>;
  for (const name of APPLICATION_ROLES) {
    const role = await prisma.role.upsert({
      where: { organizationId_name: { organizationId, name } },
      create: { organizationId, name, isSystem: true },
      update: {},
    });
    ids[name] = role.id;
    const wanted = ROLE_PERMISSIONS[name].map((code) => permissions.get(code)!);
    await prisma.rolePermission.deleteMany({ where: { roleId: role.id, permissionId: { notIn: wanted } } });
    await prisma.rolePermission.createMany({ data: wanted.map((permissionId) => ({ roleId: role.id, permissionId })), skipDuplicates: true });
  }
  return ids;
}

export async function ensureOrganization(prisma: PrismaClient, name: string): Promise<string> {
  const existing = await prisma.organization.findFirst({ where: { name }, orderBy: { createdAt: 'asc' } });
  const org = existing ?? (await prisma.organization.create({ data: { name } }));
  await seedOrganizationRoles(prisma, org.id);
  return org.id;
}
