export const PERMISSIONS = [
  'accounts:read',
  'accounts:manage',
  'redshift:read',
  'redshift:write',
  'redshift:provision',
  'redshift:delete',
  'snapshots:read',
  'snapshots:manage',
  'snapshots:restore',
  'iam:read',
  'iam:write',
  'security:read',
  'security:write',
  'database:admin',
  's3:read',
  's3:write',
  's3:delete',
  'data:import',
  'data:export',
  'network:read',
  'network:write',
  'rds:read',
  'rds:manage',
  'query:execute',
  'query:privileged',
  'query:history:read',
  'query:history:all',
  'monitoring:read',
  'operations:read',
  'operations:retry',
  'audit:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const APPLICATION_ROLES = [
  'Administrator',
  'Infrastructure Operator',
  'Data Engineer',
  'Analyst',
  'Viewer',
  'Auditor',
] as const;

export type ApplicationRole = (typeof APPLICATION_ROLES)[number];

/**
 * Default role → permission mapping seeded for every organization.
 * Application authorization is one of three independent layers: AWS IAM permissions of the
 * assumed role and Redshift database grants are enforced by AWS regardless of this mapping.
 */
export const ROLE_PERMISSIONS: Record<ApplicationRole, readonly Permission[]> = {
  Administrator: PERMISSIONS,
  'Infrastructure Operator': [
    'accounts:read',
    'redshift:read',
    'redshift:write',
    'redshift:provision',
    'redshift:delete',
    'snapshots:read',
    'snapshots:manage',
    'snapshots:restore',
    'iam:read',
    'security:read',
    'network:read',
    'network:write',
    's3:read',
    'rds:read',
    'rds:manage',
    'monitoring:read',
    'operations:read',
    'operations:retry',
  ],
  'Data Engineer': [
    'accounts:read',
    'redshift:read',
    'iam:read',
    'network:read',
    's3:read',
    's3:write',
    'data:import',
    'data:export',
    'query:execute',
    'query:privileged',
    'query:history:read',
    'rds:read',
    'monitoring:read',
    'operations:read',
    'operations:retry',
  ],
  Analyst: ['accounts:read', 'redshift:read', 'query:execute', 'query:history:read'],
  Viewer: [
    'accounts:read',
    'redshift:read',
    'snapshots:read',
    'iam:read',
    'network:read',
    'rds:read',
    'monitoring:read',
    'operations:read',
  ],
  Auditor: [
    'accounts:read',
    'redshift:read',
    'iam:read',
    'network:read',
    'security:read',
    'operations:read',
    'audit:read',
    'query:history:read',
    'query:history:all',
  ],
};

/** Permissions that are evaluated at organization level rather than per AWS account. */
export const ORGANIZATION_PERMISSIONS: readonly Permission[] = ['accounts:manage', 'audit:read'];
