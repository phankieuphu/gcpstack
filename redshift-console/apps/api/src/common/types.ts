import type { AwsContext } from '@redshift-console/aws-provider';
import type { AwsAccount } from '@redshift-console/database';

export interface Principal {
  sessionId: string;
  userId: string;
  organizationId: string;
  organizationName: string;
  membershipId: string;
  email: string;
  displayName?: string;
  issuer: string;
  subject: string;
  orgRoles: string[];
  orgPermissions: Set<string>;
  csrfToken: string;
}

export interface Scope {
  account: AwsAccount;
  region?: string;
  permissions: Set<string>;
}

export interface RegionScope extends Scope {
  region: string;
  aws: AwsContext;
}

declare module 'express-serve-static-core' {
  interface Request {
    requestId: string;
    principal?: Principal;
    scope?: Scope;
  }
}
