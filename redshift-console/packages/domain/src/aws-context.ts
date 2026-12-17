import { AwsContext, sanitizeSessionName } from '@redshift-console/aws-provider';

export interface AccountLike {
  accountNumber: string;
  roleArn: string;
  queryRoleArn?: string | null;
  externalId?: string | null;
}

/** Builds the scoped AWS context for a call. Session names attribute CloudTrail events to the actor. */
export function buildAwsContext(
  account: AccountLike,
  region: string,
  opts: { requestId: string; actor?: string; identity?: 'management' | 'query' },
): AwsContext {
  const roleArn = opts.identity === 'query' ? account.queryRoleArn ?? undefined : account.roleArn;
  if (!roleArn) throw new Error('Restricted query identity is not configured for this account');
  return {
    accountNumber: account.accountNumber,
    region,
    roleArn,
    externalId: account.externalId ?? undefined,
    requestId: opts.requestId,
    sessionName: sanitizeSessionName(`rc-${opts.actor ?? 'system'}`),
  };
}
