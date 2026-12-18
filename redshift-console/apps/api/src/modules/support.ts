import type { Namespace, Page, Snapshot, Workgroup } from '@redshift-console/aws-provider';
import type { NormalizedResourceStatus } from '@redshift-console/api-contract';
import type { Request } from 'express';

export const REGION_NAMES: Record<string, string> = {
  'us-east-1': 'US East (N. Virginia)',
  'us-east-2': 'US East (Ohio)',
  'us-west-1': 'US West (N. California)',
  'us-west-2': 'US West (Oregon)',
  'ca-central-1': 'Canada (Central)',
  'eu-west-1': 'Europe (Ireland)',
  'eu-west-2': 'Europe (London)',
  'eu-west-3': 'Europe (Paris)',
  'eu-central-1': 'Europe (Frankfurt)',
  'eu-north-1': 'Europe (Stockholm)',
  'ap-southeast-1': 'Asia Pacific (Singapore)',
  'ap-southeast-2': 'Asia Pacific (Sydney)',
  'ap-northeast-1': 'Asia Pacific (Tokyo)',
  'ap-northeast-2': 'Asia Pacific (Seoul)',
  'ap-south-1': 'Asia Pacific (Mumbai)',
  'sa-east-1': 'South America (São Paulo)',
};

export function normalizeStatus(aws: string | undefined): NormalizedResourceStatus {
  switch ((aws ?? '').toUpperCase()) {
    case 'AVAILABLE':
      return 'AVAILABLE';
    case 'CREATING':
      return 'CREATING';
    case 'MODIFYING':
    case 'COPYING':
      return 'MODIFYING';
    case 'DELETING':
      return 'DELETING';
    case 'DELETED':
      return 'DELETED';
    case 'FAILED':
    case 'CANCELLED':
      return 'FAILED';
    default:
      return 'UNKNOWN';
  }
}

export function namespaceDto(n: Namespace, tags?: Record<string, string>) {
  const customer = !!n.kmsKeyId && n.kmsKeyId !== 'AWS_OWNED_KMS_KEY';
  return {
    name: n.name,
    namespaceArn: n.arn,
    namespaceId: n.id,
    databaseName: n.databaseName,
    adminUsername: n.adminUsername ?? '',
    status: normalizeStatus(n.status),
    awsStatus: n.status,
    kmsKeyId: customer ? n.kmsKeyId : undefined,
    encryptionMode: customer ? ('CUSTOMER_MANAGED' as const) : ('AWS_MANAGED' as const),
    iamRoles: n.iamRoles,
    defaultIamRoleArn: n.defaultIamRoleArn,
    logExports: n.logExports,
    adminPasswordSecretArn: n.adminPasswordSecretArn,
    tags,
    createdAt: n.createdAt ?? '',
  };
}

export function workgroupDto(w: Workgroup, tags?: Record<string, string>) {
  return {
    name: w.name,
    workgroupArn: w.arn,
    workgroupId: w.id,
    namespaceName: w.namespaceName,
    status: normalizeStatus(w.status),
    awsStatus: w.status,
    baseCapacity: w.baseCapacity,
    maxCapacity: w.maxCapacity,
    publiclyAccessible: w.publiclyAccessible,
    enhancedVpcRouting: w.enhancedVpcRouting,
    subnetIds: w.subnetIds,
    securityGroupIds: w.securityGroupIds,
    requireSsl: w.configParameters.require_ssl !== 'false',
    port: w.endpoint?.port ?? w.port,
    endpointAddress: w.endpoint?.address,
    tags,
    createdAt: w.createdAt ?? '',
  };
}

export function snapshotDto(s: Snapshot) {
  return {
    id: s.name,
    name: s.name,
    arn: s.arn,
    namespaceName: s.namespaceName,
    status: normalizeStatus(s.status),
    awsStatus: s.status,
    totalBackupSizeInMegaBytes: s.totalBackupSizeInMegaBytes,
    retentionPeriodDays: s.retentionPeriodDays,
    createdAt: s.createdAt ?? '',
  };
}

/**
 * Bounded retrieval of all AWS pages so filtering/sorting is global rather than per page.
 * Collections beyond the bound are truncated (reported through `truncated`).
 */
export async function listAll<T>(fetchPage: (nextToken?: string) => Promise<Page<T>>, limit: number): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let token: string | undefined;
  do {
    const page = await fetchPage(token);
    items.push(...page.items);
    token = page.nextToken;
  } while (token && items.length < limit);
  return { items: items.slice(0, limit), truncated: !!token || items.length > limit };
}

export function confirmationIdFrom(req: Request, body?: { confirmationId?: string }): string | undefined {
  const header = req.header('x-confirmation-id');
  const query = typeof req.query.confirmationId === 'string' ? req.query.confirmationId : undefined;
  return header ?? query ?? body?.confirmationId;
}

/** Runs async work with bounded concurrency (keeps AWS fan-out within throttling limits). */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return out;
}
