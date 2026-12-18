/**
 * Deterministic in-memory AWS provider for development and tests.
 *
 * - State is scoped per account (IAM, S3) and per account+region (everything else).
 * - Asynchronous AWS state transitions (CREATING → AVAILABLE, DELETING → gone) advance by a fixed
 *   number of read "ticks" rather than wall-clock time, so tests are reproducible.
 * - Faults can be injected per operation to exercise throttling, timeouts and partial failures.
 * - Roles whose name contains "Denied" fail role assumption (ACCESS_DENIED).
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { AwsErrorKind, AwsProviderError } from '../errors';
import type {
  AwsContext,
  AwsProvider,
  Bucket,
  BucketEncryption,
  CloudWatchProvider,
  DataApiProvider,
  IamPolicy,
  IamProvider,
  IamRole,
  KmsKey,
  KmsProvider,
  Namespace,
  NetworkProvider,
  Page,
  PageInput,
  PolicyDocument,
  RdsDatabase,
  RdsProvider,
  RecoveryPoint,
  RedshiftProvider,
  ResultField,
  S3Provider,
  SecretMetadata,
  SecretsProvider,
  SecurityGroup,
  SecurityGroupRule,
  Snapshot,
  StatementDescription,
  StsProvider,
  Subnet,
  Tags,
  UsageLimit,
  Vpc,
  Workgroup,
  ColumnMetadata,
} from '../types';
import { executeSql, MockDatabase, SqlEnvironment } from './sql-engine';

export interface MockProviderOptions {
  /** Number of reads before CREATING/MODIFYING/DELETING resources settle. Default 2. */
  transitionTicks?: number;
  /** Number of DescribeStatement calls before a statement finishes. Default 1. */
  statementTicks?: number;
  /** Seed representative fixtures on first access to a scope. Default true. */
  seed?: boolean;
  /** Page size used for list operations (exercises pagination). Default 50. */
  pageSize?: number;
  /**
   * Base URL of the API's mock S3 upload endpoint (e.g. http://localhost:5173/api/v1/mock-s3).
   * When set, presigned POSTs target `${uploadBaseUrl}/${bucket}` so browser uploads work locally.
   * When unset, the URL mimics the real S3 endpoint (tests store objects with putObject).
   */
  uploadBaseUrl?: string;
}

/** Outcome of submitting a mock presigned POST form. */
export class MockUploadRejected extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Fault {
  kind: AwsErrorKind;
  remaining: number;
  message?: string;
}

interface Pending {
  ticks: number;
  target: string | 'GONE';
}

interface MockStatement {
  id: string;
  scope: string;
  status: StatementDescription['status'];
  ticks: number;
  longRunning: boolean;
  columns?: ColumnMetadata[];
  rows?: ResultField[][];
  rowsAffected?: number;
  error?: string;
  createdAt: string;
  expired: boolean;
}

interface ScopeState {
  namespaces: Map<string, Namespace & { tags: Tags; pending?: Pending }>;
  workgroups: Map<string, Workgroup & { tags: Tags; pending?: Pending }>;
  usageLimits: Map<string, UsageLimit>;
  snapshots: Map<string, Snapshot & { pending?: Pending }>;
  recoveryPoints: RecoveryPoint[];
  vpcs: Map<string, Vpc>;
  subnets: Map<string, Subnet>;
  securityGroups: Map<string, SecurityGroup>;
  kmsKeys: KmsKey[];
  secrets: Map<string, SecretMetadata>;
  rds: RdsDatabase[];
  databases: Map<string, Map<string, MockDatabase>>; // namespace -> database name -> db
}

interface AccountState {
  roles: Map<string, IamRole & { attached: string[] }>;
  policies: Map<string, IamPolicy & { document: PolicyDocument }>;
}

interface MockBucket {
  name: string;
  account: string;
  region: string;
  createdAt: string;
  encryption: BucketEncryption;
  publicAccessBlocked: boolean;
  tlsEnforced: boolean;
  tags: Tags;
  objects: Map<string, { body: string; contentType: string; lastModified: string; sse: string; kmsKeyId?: string }>;
}

const FIXED_TIME = '2026-12-01T10:00:00.000Z';
const REDSHIFT_TRUST: PolicyDocument = {
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Principal: { Service: ['redshift.amazonaws.com', 'redshift-serverless.amazonaws.com'] },
      Action: 'sts:AssumeRole',
    },
  ],
};

function page<T>(items: T[], input: PageInput | undefined, defaultSize: number): Page<T> {
  const size = Math.min(input?.maxResults ?? defaultSize, defaultSize);
  const start = input?.nextToken ? Number(Buffer.from(input.nextToken, 'base64url').toString()) : 0;
  const slice = items.slice(start, start + size);
  const next = start + size < items.length ? Buffer.from(String(start + size)).toString('base64url') : undefined;
  return { items: slice, nextToken: next };
}

function hex(seed: string, length: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, length);
}

function wildcard(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(value);
}

function asArray<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

export class MockAwsProvider implements AwsProvider {
  readonly mode = 'mock' as const;
  readonly redshift: RedshiftProvider;
  readonly dataApi: DataApiProvider;
  readonly iam: IamProvider;
  readonly sts: StsProvider;
  readonly s3: S3Provider;
  readonly network: NetworkProvider;
  readonly kms: KmsProvider;
  readonly secrets: SecretsProvider;
  readonly cloudWatch: CloudWatchProvider;
  readonly rds: RdsProvider;

  private readonly scopes = new Map<string, ScopeState>();
  private readonly accounts = new Map<string, AccountState>();
  private readonly buckets = new Map<string, MockBucket>();
  private readonly statements = new Map<string, MockStatement>();
  private readonly faults = new Map<string, Fault>();
  private counter = 0;
  /** Statement IDs are globally unique in AWS; salt them per instance. */
  private readonly instanceSalt = randomUUID();
  private readonly opts: Required<MockProviderOptions>;
  /** Signs mock presigned POST policies (stands in for SigV4). */
  private readonly uploadSigningKey = randomUUID();
  /** Call log (operation names) for assertions in tests. */
  readonly calls: string[] = [];

  /** Database contents captured by snapshots (account:region:snapshot -> databases). */
  private readonly snapshotData = new Map<string, Map<string, MockDatabase>>();

  constructor(options: MockProviderOptions = {}) {
    this.opts = { transitionTicks: 2, statementTicks: 1, seed: true, pageSize: 50, uploadBaseUrl: '', ...options };
    this.redshift = this.buildRedshift();
    this.dataApi = this.buildDataApi();
    this.iam = this.buildIam();
    this.sts = {
      getCallerIdentity: async (ctx) => {
        this.enter(ctx, 'sts', 'GetCallerIdentity');
        const roleName = ctx.roleArn.split('/').pop();
        return {
          account: ctx.roleArn.split(':')[4],
          arn: `arn:aws:sts::${ctx.roleArn.split(':')[4]}:assumed-role/${roleName}/${ctx.sessionName ?? 'redshift-console'}`,
          userId: `AROA${hex(ctx.roleArn, 16).toUpperCase()}:${ctx.sessionName ?? 'redshift-console'}`,
        };
      },
    };
    this.s3 = this.buildS3();
    this.network = this.buildNetwork();
    this.kms = {
      listKeys: async (ctx) => {
        this.enter(ctx, 'kms', 'ListKeys');
        return this.scope(ctx).kmsKeys;
      },
      describeKey: async (ctx, keyId) => {
        this.enter(ctx, 'kms', 'DescribeKey');
        const key = this.scope(ctx).kmsKeys.find((k) => k.keyId === keyId || k.arn === keyId || k.alias === keyId || `alias/${k.alias}` === keyId);
        if (!key) throw this.error('NOT_FOUND', 'kms', 'DescribeKey', 'Key not found');
        return key;
      },
    };
    this.secrets = this.buildSecrets();
    this.cloudWatch = this.buildCloudWatch();
    this.rds = {
      listDatabases: async (ctx) => {
        this.enter(ctx, 'rds', 'DescribeDBInstances');
        return this.scope(ctx).rds;
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Test hooks
  // -------------------------------------------------------------------------------------------
  /** Fails the next `times` calls of `operation` (e.g. "redshift:CreateWorkgroup", or "*"). */
  injectFault(operation: string, kind: AwsErrorKind, times = 1, message?: string): void {
    this.faults.set(operation, { kind, remaining: times, message });
  }

  clearFaults(): void {
    this.faults.clear();
  }

  putObject(accountNumber: string, bucket: string, key: string, body: string, contentType = 'text/csv'): void {
    const b = this.buckets.get(bucket);
    if (!b || b.account !== accountNumber) throw new Error(`mock bucket ${bucket} not found`);
    b.objects.set(key, { body, contentType, lastModified: FIXED_TIME, sse: b.encryption.type === 'NONE' ? '' : b.encryption.type, kmsKeyId: b.encryption.kmsKeyId });
  }

  /**
   * Accepts a browser form POST produced from createPresignedPost, enforcing the signed policy
   * the way S3 does: signature, expiry, bucket, key, content type, encryption and size range.
   */
  acceptPresignedPost(bucketName: string, fields: Record<string, string>, body: Buffer): { key: string; size: number } {
    const policy = fields.Policy ?? '';
    const expected = createHmac('sha256', this.uploadSigningKey).update(policy).digest('hex');
    const given = fields['X-Amz-Signature'] ?? '';
    if (!policy || given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      throw new MockUploadRejected(403, 'SignatureDoesNotMatch', 'The request signature does not match.');
    }
    const doc = JSON.parse(Buffer.from(policy, 'base64').toString('utf8')) as { expiration: string; conditions: Array<Record<string, string> | [string, number, number]> };
    if (Date.parse(doc.expiration) < Date.now()) throw new MockUploadRejected(403, 'AccessDenied', 'Invalid according to Policy: Policy expired.');
    for (const c of doc.conditions) {
      if (Array.isArray(c)) {
        if (body.length < c[1] || body.length > c[2]) throw new MockUploadRejected(400, 'EntityTooLarge', 'Your proposed upload exceeds the maximum allowed size.');
        continue;
      }
      const [name, value] = Object.entries(c)[0];
      const actual = name === 'bucket' ? bucketName : fields[name];
      if (actual !== value) throw new MockUploadRejected(403, 'AccessDenied', `Invalid according to Policy: Policy Condition failed: ${name}`);
    }
    const b = this.buckets.get(bucketName);
    if (!b) throw new MockUploadRejected(404, 'NoSuchBucket', 'The specified bucket does not exist.');
    this.putObject(b.account, bucketName, fields.key, body.toString('utf8'), fields['Content-Type']);
    return { key: fields.key, size: body.length };
  }

  getObject(bucket: string, key: string): string | undefined {
    return this.buckets.get(bucket)?.objects.get(key)?.body;
  }

  expireStatement(statementId: string): void {
    const s = this.statements.get(statementId);
    if (s) s.expired = true;
  }

  /** Forces all pending transitions in a scope to complete. */
  settle(accountNumber: string, region: string): void {
    const st = this.scopes.get(`${accountNumber}:${region}`);
    if (!st) return;
    for (const map of [st.namespaces, st.workgroups, st.snapshots] as Array<Map<string, { pending?: Pending }>>) {
      for (const [k, v] of map) {
        if (v.pending) {
          if (v.pending.target === 'GONE') map.delete(k);
          else {
            (v as { status: string }).status = v.pending.target;
            v.pending = undefined;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------
  private error(kind: AwsErrorKind, service: string, operation: string, message: string): AwsProviderError {
    return new AwsProviderError({ kind, message, service, operation, awsCode: `Mock${kind}`, awsRequestId: `mock-${++this.counter}` });
  }

  private enter(ctx: AwsContext, service: string, operation: string): void {
    const op = `${service}:${operation}`;
    this.calls.push(op);
    if (/Denied/i.test(ctx.roleArn.split('/').pop() ?? '')) {
      throw this.error('ACCESS_DENIED', 'sts', 'AssumeRole', 'The assumed AWS role is not authorized to perform this operation.');
    }
    for (const k of [op, '*']) {
      const f = this.faults.get(k);
      if (f && f.remaining > 0) {
        f.remaining--;
        if (f.remaining === 0) this.faults.delete(k);
        throw this.error(f.kind, service, operation, f.message ?? `Injected ${f.kind} fault`);
      }
    }
  }

  private nextId(prefix: string, length = 17): string {
    return `${prefix}${hex(`${prefix}${++this.counter}`, length)}`;
  }

  private account(accountNumber: string): AccountState {
    let st = this.accounts.get(accountNumber);
    if (!st) {
      st = { roles: new Map(), policies: new Map() };
      this.accounts.set(accountNumber, st);
      if (this.opts.seed) this.seedAccount(accountNumber, st);
    }
    return st;
  }

  private scope(ctx: AwsContext): ScopeState {
    const k = `${ctx.accountNumber}:${ctx.region}`;
    let st = this.scopes.get(k);
    if (!st) {
      st = {
        namespaces: new Map(),
        workgroups: new Map(),
        usageLimits: new Map(),
        snapshots: new Map(),
        recoveryPoints: [],
        vpcs: new Map(),
        subnets: new Map(),
        securityGroups: new Map(),
        kmsKeys: [],
        secrets: new Map(),
        rds: [],
        databases: new Map(),
      };
      this.scopes.set(k, st);
      this.account(ctx.accountNumber);
      if (this.opts.seed) this.seedScope(ctx.accountNumber, ctx.region, st);
    }
    return st;
  }

  private arn(ctx: { accountNumber: string; region: string }, service: string, resource: string): string {
    return `arn:aws:${service}:${ctx.region}:${ctx.accountNumber}:${resource}`;
  }

  private tick<T extends { status: string; pending?: Pending }>(map: Map<string, T>, name: string): T | undefined {
    const r = map.get(name);
    if (r?.pending) {
      r.pending.ticks--;
      if (r.pending.ticks <= 0) {
        if (r.pending.target === 'GONE') {
          map.delete(name);
          return undefined;
        }
        r.status = r.pending.target;
        r.pending = undefined;
      }
    }
    return map.get(name);
  }

  private tickAll<T extends { status: string; pending?: Pending }>(map: Map<string, T>): T[] {
    for (const name of [...map.keys()]) this.tick(map, name);
    return [...map.values()];
  }

  private strip<T extends { pending?: Pending; tags?: Tags }>(r: T): Omit<T, 'pending' | 'tags'> {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { pending, tags, ...rest } = r;
    return JSON.parse(JSON.stringify(rest)) as Omit<T, 'pending' | 'tags'>;
  }

  private database(st: ScopeState, namespace: string, dbName: string): MockDatabase {
    let dbs = st.databases.get(namespace);
    if (!dbs) {
      dbs = new Map();
      st.databases.set(namespace, dbs);
    }
    let db = dbs.get(dbName);
    if (!db) {
      db = { name: dbName, tables: new Map(), schemas: new Set(['public']), principals: new Map() };
      dbs.set(dbName, db);
    }
    return db;
  }

  // -------------------------------------------------------------------------------------------
  // Fixtures
  // -------------------------------------------------------------------------------------------
  private seedAccount(account: string, st: AccountState): void {
    const s3ReadArn = `arn:aws:iam::${account}:policy/RedshiftConsoleS3ReadOnly`;
    st.policies.set(s3ReadArn, {
      arn: s3ReadArn,
      name: 'RedshiftConsoleS3ReadOnly',
      description: 'Approved template S3_READ_ONLY',
      createdAt: FIXED_TIME,
      tags: { ManagedBy: 'redshift-console', Template: 'S3_READ_ONLY' },
      document: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: ['s3:GetObject', 's3:ListBucket', 's3:GetBucketLocation'], Resource: ['arn:aws:s3:::rc-mock-*', 'arn:aws:s3:::rc-mock-*/*'] }],
      },
    });
    const s3WriteArn = `arn:aws:iam::${account}:policy/RedshiftConsoleS3ReadWrite`;
    st.policies.set(s3WriteArn, {
      arn: s3WriteArn,
      name: 'RedshiftConsoleS3ReadWrite',
      description: 'Approved template S3_READ_WRITE',
      createdAt: FIXED_TIME,
      tags: { ManagedBy: 'redshift-console', Template: 'S3_READ_WRITE' },
      document: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject', 's3:ListBucket', 's3:GetBucketLocation'], Resource: ['arn:aws:s3:::rc-mock-*', 'arn:aws:s3:::rc-mock-*/*'] },
          { Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: ['*'] },
        ],
      },
    });
    const mkRole = (name: string, trust: PolicyDocument | undefined, attached: string[], description: string) => {
      st.roles.set(name, {
        id: `AROA${hex(account + name, 16).toUpperCase()}`,
        name,
        path: '/',
        arn: `arn:aws:iam::${account}:role/${name}`,
        description,
        trustPolicy: trust,
        createdAt: FIXED_TIME,
        attached,
        tags: {},
      });
    };
    mkRole('RedshiftDataRole', REDSHIFT_TRUST, [s3WriteArn], 'Redshift Serverless data access role');
    mkRole('RedshiftReadOnlyRole', REDSHIFT_TRUST, [s3ReadArn], 'Redshift Serverless read-only S3 role');
    mkRole(
      'LambdaExecutionRole',
      { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }] },
      [],
      'Not trusted by Redshift',
    );
  }

  private seedScope(account: string, region: string, st: ScopeState): void {
    const ctx = { accountNumber: account, region };
    const vpcId = 'vpc-0123456789abcdef0';
    st.vpcs.set(vpcId, { vpcId, name: 'analytics-vpc', cidrBlock: '10.0.0.0/16', state: 'available', isDefault: false, dnsHostnamesEnabled: true, dnsSupportEnabled: true });
    st.vpcs.set('vpc-0fedcba9876543210', { vpcId: 'vpc-0fedcba9876543210', name: 'default', cidrBlock: '172.31.0.0/16', state: 'available', isDefault: true, dnsHostnamesEnabled: true, dnsSupportEnabled: true });
    ['a', 'b', 'c'].forEach((az, i) => {
      const subnetId = `subnet-0123456789abcdef${i}`;
      st.subnets.set(subnetId, { subnetId, vpcId, name: `analytics-private-${az}`, availabilityZone: `${region}${az}`, cidrBlock: `10.0.${i}.0/24`, availableIpAddressCount: 250, isPublic: false });
    });
    st.subnets.set('subnet-0123456789abcdef3', { subnetId: 'subnet-0123456789abcdef3', vpcId, name: 'analytics-public-a', availabilityZone: `${region}a`, cidrBlock: '10.0.100.0/24', availableIpAddressCount: 250, isPublic: true });
    st.subnets.set('subnet-0fedcba98765432a0', { subnetId: 'subnet-0fedcba98765432a0', vpcId: 'vpc-0fedcba9876543210', name: 'default-a', availabilityZone: `${region}a`, cidrBlock: '172.31.0.0/20', availableIpAddressCount: 4091, isPublic: true });
    st.securityGroups.set('sg-0123456789abcdef0', {
      groupId: 'sg-0123456789abcdef0',
      vpcId,
      groupName: 'redshift-access',
      description: 'Redshift Serverless access from the VPC',
      rules: [
        { ruleId: 'sgr-0123456789abcdef0', direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, cidr: '10.0.0.0/16', description: 'Redshift from VPC' },
        { ruleId: 'sgr-0123456789abcdef1', direction: 'EGRESS', protocol: '-1', fromPort: -1, toPort: -1, cidr: '0.0.0.0/0' },
      ],
    });
    st.securityGroups.set('sg-0123456789abcdef1', {
      groupId: 'sg-0123456789abcdef1',
      vpcId,
      groupName: 'orders-db',
      description: 'PostgreSQL access from Redshift',
      rules: [{ ruleId: 'sgr-0123456789abcdef2', direction: 'INGRESS', protocol: 'tcp', fromPort: 5432, toPort: 5432, referencedGroupId: 'sg-0123456789abcdef0', description: 'Federated queries' }],
    });
    st.securityGroups.set('sg-0fedcba9876543210', { groupId: 'sg-0fedcba9876543210', vpcId: 'vpc-0fedcba9876543210', groupName: 'default', description: 'default VPC security group', rules: [] });
    st.kmsKeys.push(
      { keyId: '11111111-2222-3333-4444-555555555555', arn: this.arn(ctx, 'kms', 'key/11111111-2222-3333-4444-555555555555'), alias: 'alias/redshift-console-dev', description: 'Customer managed key for Redshift', keyState: 'Enabled', manager: 'CUSTOMER', keySpec: 'SYMMETRIC_DEFAULT', keyUsage: 'ENCRYPT_DECRYPT' },
      { keyId: '99999999-8888-7777-6666-555555555555', arn: this.arn(ctx, 'kms', 'key/99999999-8888-7777-6666-555555555555'), alias: 'alias/disabled-key', description: 'Disabled key', keyState: 'Disabled', manager: 'CUSTOMER', keySpec: 'SYMMETRIC_DEFAULT', keyUsage: 'ENCRYPT_DECRYPT' },
      { keyId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', arn: this.arn(ctx, 'kms', 'key/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'), alias: 'alias/aws/redshift', description: 'AWS managed key', keyState: 'Enabled', manager: 'AWS', keySpec: 'SYMMETRIC_DEFAULT', keyUsage: 'ENCRYPT_DECRYPT' },
    );
    const secretArn = this.arn(ctx, 'secretsmanager', 'secret:rds/orders/readonly-AbCdEf');
    st.secrets.set(secretArn, { arn: secretArn, name: 'rds/orders/readonly', description: 'Read-only credentials for orders-postgres', createdAt: FIXED_TIME, tags: {} });
    st.rds.push(
      { id: 'orders-postgres', arn: this.arn(ctx, 'rds', 'db:orders-postgres'), kind: 'INSTANCE', engine: 'postgres', engineVersion: '16.4', status: 'available', endpoint: `orders-postgres.abc123.${region}.rds.amazonaws.com`, port: 5432, vpcId, subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1'], securityGroupIds: ['sg-0123456789abcdef1'], databaseName: 'orders', publiclyAccessible: false },
      { id: 'legacy-mysql', arn: this.arn(ctx, 'rds', 'cluster:legacy-mysql'), kind: 'CLUSTER', engine: 'aurora-mysql', engineVersion: '8.0.mysql_aurora.3.05.2', status: 'available', endpoint: `legacy-mysql.cluster-xyz.${region}.rds.amazonaws.com`, port: 3306, vpcId: 'vpc-0fedcba9876543210', subnetIds: ['subnet-0fedcba98765432a0'], securityGroupIds: ['sg-0fedcba9876543210'], databaseName: 'legacy', publiclyAccessible: false },
      { id: 'reporting-oracle', arn: this.arn(ctx, 'rds', 'db:reporting-oracle'), kind: 'INSTANCE', engine: 'oracle-ee', engineVersion: '19.0.0.0', status: 'available', endpoint: `reporting-oracle.abc123.${region}.rds.amazonaws.com`, port: 1521, vpcId, subnetIds: [], securityGroupIds: [], publiclyAccessible: false },
    );

    // Redshift fixtures
    const nsArn = this.arn(ctx, 'redshift-serverless', `namespace/${hex(account + region + 'analytics', 8)}-0000-0000-0000-000000000000`);
    st.namespaces.set('analytics', {
      name: 'analytics',
      id: nsArn.split('/')[1],
      arn: nsArn,
      status: 'AVAILABLE',
      databaseName: 'warehouse',
      adminUsername: 'warehouse_admin',
      iamRoles: [`arn:aws:iam::${account}:role/RedshiftDataRole`],
      defaultIamRoleArn: `arn:aws:iam::${account}:role/RedshiftDataRole`,
      logExports: ['userlog', 'connectionlog', 'useractivitylog'],
      adminPasswordSecretArn: this.arn(ctx, 'secretsmanager', 'secret:redshift!analytics-warehouse_admin-XyZ123'),
      createdAt: FIXED_TIME,
      tags: { Environment: 'development', ManagedBy: 'redshift-console' },
    });
    const wgArn = this.arn(ctx, 'redshift-serverless', `workgroup/${hex(account + region + 'analytics-workgroup', 8)}-0000-0000-0000-000000000000`);
    st.workgroups.set('analytics-workgroup', {
      name: 'analytics-workgroup',
      id: wgArn.split('/')[1],
      arn: wgArn,
      namespaceName: 'analytics',
      status: 'AVAILABLE',
      baseCapacity: 32,
      maxCapacity: 128,
      publiclyAccessible: false,
      enhancedVpcRouting: false,
      subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2'],
      securityGroupIds: ['sg-0123456789abcdef0'],
      configParameters: { require_ssl: 'true' },
      endpoint: this.endpointFor('analytics-workgroup', account, region, ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2']),
      port: 5439,
      createdAt: FIXED_TIME,
      tags: { Environment: 'development', ManagedBy: 'redshift-console' },
    });
    const db = this.database(st, 'analytics', 'warehouse');
    db.schemas.add('sales');
    db.tables.set('public.orders', {
      schema: 'public',
      name: 'orders',
      type: 'TABLE',
      columns: [
        { name: 'id', type: 'int8' },
        { name: 'customer', type: 'varchar(64)' },
        { name: 'amount', type: 'numeric(12,2)' },
        { name: 'created_at', type: 'date' },
      ],
      rows: [
        [1, 'acme', '120.50', '2026-11-01'],
        [2, 'globex', '75.00', '2026-11-02'],
        [3, 'initech', '310.25', '2026-11-03'],
      ],
    });
    db.tables.set('sales.daily_revenue', { schema: 'sales', name: 'daily_revenue', type: 'VIEW', columns: [{ name: 'day', type: 'date' }, { name: 'revenue', type: 'numeric(14,2)' }], rows: [] });
    db.principals.set('warehouse_admin', { name: 'warehouse_admin', type: 'USER', grants: [] });
    st.snapshots.set('analytics-initial', { name: 'analytics-initial', arn: this.arn(ctx, 'redshift-serverless', 'snapshot/analytics-initial'), namespaceName: 'analytics', status: 'AVAILABLE', totalBackupSizeInMegaBytes: 512, retentionPeriodDays: 7, createdAt: FIXED_TIME });
    st.recoveryPoints.push({ id: `${hex(account + region, 8)}-rp01-0000-0000-000000000001`, namespaceName: 'analytics', workgroupName: 'analytics-workgroup', totalSizeInMegaBytes: 512, createdAt: FIXED_TIME });

    const bucketName = `rc-mock-${account}-${region}`;
    if (!this.buckets.has(bucketName)) {
      const bucket: MockBucket = {
        name: bucketName,
        account,
        region,
        createdAt: FIXED_TIME,
        encryption: { type: 'AES256' },
        publicAccessBlocked: true,
        tlsEnforced: true,
        tags: {},
        objects: new Map(),
      };
      const csv = ['id,customer,amount,created_at', ...Array.from({ length: 100 }, (_, i) => `${1000 + i},customer-${(i % 7) + 1},${((i + 1) * 1.5).toFixed(2)},2026-11-${String((i % 28) + 1).padStart(2, '0')}`)].join('\n') + '\n';
      bucket.objects.set('samples/orders.csv', { body: csv, contentType: 'text/csv', lastModified: FIXED_TIME, sse: 'AES256' });
      bucket.objects.set('samples/orders.json', {
        body: Array.from({ length: 10 }, (_, i) => JSON.stringify({ id: 2000 + i, customer: `json-${i}`, amount: (i * 2).toFixed(2), created_at: '2026-11-15' })).join('\n') + '\n',
        contentType: 'application/json',
        lastModified: FIXED_TIME,
        sse: 'AES256',
      });
      this.buckets.set(bucketName, bucket);
    }
  }

  private endpointFor(name: string, account: string, region: string, subnetIds: string[]) {
    return {
      address: `${name}.${account}.${region}.redshift-serverless.amazonaws.com`,
      port: 5439,
      vpcEndpoints: [
        {
          vpcEndpointId: `vpce-${hex(name + account, 17)}`,
          vpcId: 'vpc-0123456789abcdef0',
          networkInterfaces: subnetIds.map((subnetId, i) => ({ availabilityZone: `${region}${'abc'[i % 3]}`, privateIpAddress: `10.0.${i}.${10 + i}`, subnetId })),
        },
      ],
    };
  }

  // -------------------------------------------------------------------------------------------
  // Redshift Serverless
  // -------------------------------------------------------------------------------------------
  private buildRedshift(): RedshiftProvider {
    const T = () => this.opts.transitionTicks;
    const getNs = (ctx: AwsContext, name: string, op: string) => {
      const ns = this.tick(this.scope(ctx).namespaces, name);
      if (!ns) throw this.error('NOT_FOUND', 'redshift-serverless', op, `Namespace ${name} not found`);
      return ns;
    };
    const getWg = (ctx: AwsContext, name: string, op: string) => {
      const wg = this.tick(this.scope(ctx).workgroups, name);
      if (!wg) throw this.error('NOT_FOUND', 'redshift-serverless', op, `Workgroup ${name} not found`);
      return wg;
    };
    return {
      listNamespaces: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'ListNamespaces');
        return page(this.tickAll(this.scope(ctx).namespaces).map((n) => this.strip(n) as Namespace), input, this.opts.pageSize);
      },
      getNamespace: async (ctx, name) => {
        this.enter(ctx, 'redshift', 'GetNamespace');
        return this.strip(getNs(ctx, name, 'GetNamespace')) as Namespace;
      },
      createNamespace: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'CreateNamespace');
        const st = this.scope(ctx);
        if (st.namespaces.has(input.name)) throw this.error('CONFLICT', 'redshift-serverless', 'CreateNamespace', `Namespace ${input.name} already exists`);
        const id = `${hex(input.name + ++this.counter, 8)}-${hex('a' + this.counter, 4)}-${hex('b' + this.counter, 4)}-${hex('c' + this.counter, 4)}-${hex('d' + this.counter, 12)}`;
        const ns = {
          name: input.name,
          id,
          arn: this.arn(ctx, 'redshift-serverless', `namespace/${id}`),
          status: 'MODIFYING',
          databaseName: input.databaseName,
          adminUsername: input.adminUsername,
          kmsKeyId: input.kmsKeyId ?? 'AWS_OWNED_KMS_KEY',
          iamRoles: input.iamRoles,
          defaultIamRoleArn: input.defaultIamRoleArn,
          logExports: input.logExports,
          adminPasswordSecretArn: input.manageAdminPassword ? this.arn(ctx, 'secretsmanager', `secret:redshift!${input.name}-admin-${hex(id, 6)}`) : undefined,
          createdAt: FIXED_TIME,
          tags: { ...input.tags },
          pending: { ticks: T(), target: 'AVAILABLE' },
        };
        st.namespaces.set(input.name, ns);
        this.database(st, input.name, input.databaseName);
        return this.strip(ns) as Namespace;
      },
      updateNamespace: async (ctx, name, input) => {
        this.enter(ctx, 'redshift', 'UpdateNamespace');
        const ns = getNs(ctx, name, 'UpdateNamespace');
        if (ns.status !== 'AVAILABLE') throw this.error('CONFLICT', 'redshift-serverless', 'UpdateNamespace', `Namespace ${name} is ${ns.status}`);
        if (input.kmsKeyId !== undefined) ns.kmsKeyId = input.kmsKeyId;
        if (input.iamRoles !== undefined) ns.iamRoles = input.iamRoles;
        if (input.defaultIamRoleArn !== undefined) ns.defaultIamRoleArn = input.defaultIamRoleArn;
        if (input.logExports !== undefined) ns.logExports = input.logExports;
        ns.status = 'MODIFYING';
        ns.pending = { ticks: T(), target: 'AVAILABLE' };
        return this.strip(ns) as Namespace;
      },
      deleteNamespace: async (ctx, name, input) => {
        this.enter(ctx, 'redshift', 'DeleteNamespace');
        const st = this.scope(ctx);
        const ns = getNs(ctx, name, 'DeleteNamespace');
        if ([...st.workgroups.values()].some((w) => w.namespaceName === name)) {
          throw this.error('CONFLICT', 'redshift-serverless', 'DeleteNamespace', 'Namespace has an associated workgroup');
        }
        if (input?.finalSnapshotName) {
          st.snapshots.set(input.finalSnapshotName, { name: input.finalSnapshotName, arn: this.arn(ctx, 'redshift-serverless', `snapshot/${input.finalSnapshotName}`), namespaceName: name, status: 'AVAILABLE', createdAt: FIXED_TIME });
        }
        ns.status = 'DELETING';
        ns.pending = { ticks: T(), target: 'GONE' };
        return this.strip(ns) as Namespace;
      },
      listWorkgroups: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'ListWorkgroups');
        return page(this.tickAll(this.scope(ctx).workgroups).map((w) => this.strip(w) as Workgroup), input, this.opts.pageSize);
      },
      getWorkgroup: async (ctx, name) => {
        this.enter(ctx, 'redshift', 'GetWorkgroup');
        return this.strip(getWg(ctx, name, 'GetWorkgroup')) as Workgroup;
      },
      createWorkgroup: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'CreateWorkgroup');
        const st = this.scope(ctx);
        if (st.workgroups.has(input.name)) throw this.error('CONFLICT', 'redshift-serverless', 'CreateWorkgroup', `Workgroup ${input.name} already exists`);
        const ns = st.namespaces.get(input.namespaceName);
        if (!ns) throw this.error('NOT_FOUND', 'redshift-serverless', 'CreateWorkgroup', `Namespace ${input.namespaceName} not found`);
        if ([...st.workgroups.values()].some((w) => w.namespaceName === input.namespaceName)) {
          throw this.error('CONFLICT', 'redshift-serverless', 'CreateWorkgroup', 'The namespace already has a workgroup');
        }
        if (input.baseCapacity % 8 !== 0) throw this.error('VALIDATION', 'redshift-serverless', 'CreateWorkgroup', 'Base capacity must be a multiple of 8');
        const id = `${hex(input.name + ++this.counter, 8)}-1111-2222-3333-${hex(input.name, 12)}`;
        const wg = {
          name: input.name,
          id,
          arn: this.arn(ctx, 'redshift-serverless', `workgroup/${id}`),
          namespaceName: input.namespaceName,
          status: 'CREATING',
          baseCapacity: input.baseCapacity,
          maxCapacity: input.maxCapacity,
          publiclyAccessible: input.publiclyAccessible,
          enhancedVpcRouting: input.enhancedVpcRouting,
          subnetIds: input.subnetIds,
          securityGroupIds: input.securityGroupIds,
          configParameters: { ...input.configParameters },
          endpoint: this.endpointFor(input.name, ctx.accountNumber, ctx.region, input.subnetIds),
          port: 5439,
          createdAt: FIXED_TIME,
          tags: { ...input.tags },
          pending: { ticks: T(), target: 'AVAILABLE' },
        };
        st.workgroups.set(input.name, wg);
        return this.strip(wg) as Workgroup;
      },
      updateWorkgroup: async (ctx, name, input) => {
        this.enter(ctx, 'redshift', 'UpdateWorkgroup');
        const wg = getWg(ctx, name, 'UpdateWorkgroup');
        if (wg.status !== 'AVAILABLE') throw this.error('CONFLICT', 'redshift-serverless', 'UpdateWorkgroup', `Workgroup ${name} is ${wg.status}`);
        Object.assign(wg, Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && k !== 'configParameters')));
        if (input.configParameters) wg.configParameters = { ...wg.configParameters, ...input.configParameters };
        wg.status = 'MODIFYING';
        wg.pending = { ticks: T(), target: 'AVAILABLE' };
        return this.strip(wg) as Workgroup;
      },
      deleteWorkgroup: async (ctx, name) => {
        this.enter(ctx, 'redshift', 'DeleteWorkgroup');
        const wg = getWg(ctx, name, 'DeleteWorkgroup');
        if (wg.status === 'CREATING' || wg.status === 'MODIFYING') throw this.error('CONFLICT', 'redshift-serverless', 'DeleteWorkgroup', `Workgroup ${name} is ${wg.status}`);
        wg.status = 'DELETING';
        wg.pending = { ticks: T(), target: 'GONE' };
        for (const [id, l] of this.scope(ctx).usageLimits) if (l.resourceArn === wg.arn) this.scope(ctx).usageLimits.delete(id);
        return this.strip(wg) as Workgroup;
      },
      listUsageLimits: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'ListUsageLimits');
        const items = [...this.scope(ctx).usageLimits.values()].filter((l) => !input?.resourceArn || l.resourceArn === input.resourceArn);
        return page(items.map((l) => ({ ...l })), input, this.opts.pageSize);
      },
      getUsageLimit: async (ctx, id) => {
        this.enter(ctx, 'redshift', 'GetUsageLimit');
        const l = this.scope(ctx).usageLimits.get(id);
        if (!l) throw this.error('NOT_FOUND', 'redshift-serverless', 'GetUsageLimit', 'Usage limit not found');
        return { ...l };
      },
      createUsageLimit: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'CreateUsageLimit');
        const st = this.scope(ctx);
        if (![...st.workgroups.values()].some((w) => w.arn === input.resourceArn)) {
          throw this.error('NOT_FOUND', 'redshift-serverless', 'CreateUsageLimit', 'Workgroup not found');
        }
        if ([...st.usageLimits.values()].some((l) => l.resourceArn === input.resourceArn && l.usageType === input.usageType && l.period === input.period)) {
          throw this.error('CONFLICT', 'redshift-serverless', 'CreateUsageLimit', 'A usage limit for this period already exists');
        }
        const id = `${hex('ul' + ++this.counter, 8)}-aaaa-bbbb-cccc-${hex('ul' + this.counter, 12)}`;
        const l: UsageLimit = { id, arn: this.arn(ctx, 'redshift-serverless', `usagelimit/${id}`), ...input };
        st.usageLimits.set(id, l);
        return { ...l };
      },
      updateUsageLimit: async (ctx, id, input) => {
        this.enter(ctx, 'redshift', 'UpdateUsageLimit');
        const l = this.scope(ctx).usageLimits.get(id);
        if (!l) throw this.error('NOT_FOUND', 'redshift-serverless', 'UpdateUsageLimit', 'Usage limit not found');
        if (input.amount !== undefined) l.amount = input.amount;
        if (input.breachAction !== undefined) l.breachAction = input.breachAction;
        return { ...l };
      },
      deleteUsageLimit: async (ctx, id) => {
        this.enter(ctx, 'redshift', 'DeleteUsageLimit');
        if (!this.scope(ctx).usageLimits.delete(id)) throw this.error('NOT_FOUND', 'redshift-serverless', 'DeleteUsageLimit', 'Usage limit not found');
      },
      listSnapshots: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'ListSnapshots');
        const items = this.tickAll(this.scope(ctx).snapshots).filter((s) => !input?.namespaceName || s.namespaceName === input.namespaceName);
        return page(items.map((s) => this.strip(s) as Snapshot), input, this.opts.pageSize);
      },
      getSnapshot: async (ctx, name) => {
        this.enter(ctx, 'redshift', 'GetSnapshot');
        const s = this.tick(this.scope(ctx).snapshots, name);
        if (!s) throw this.error('NOT_FOUND', 'redshift-serverless', 'GetSnapshot', 'Snapshot not found');
        return this.strip(s) as Snapshot;
      },
      createSnapshot: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'CreateSnapshot');
        const st = this.scope(ctx);
        if (!st.namespaces.has(input.namespaceName)) throw this.error('NOT_FOUND', 'redshift-serverless', 'CreateSnapshot', 'Namespace not found');
        if (st.snapshots.has(input.name)) throw this.error('CONFLICT', 'redshift-serverless', 'CreateSnapshot', 'Snapshot already exists');
        const s = { name: input.name, arn: this.arn(ctx, 'redshift-serverless', `snapshot/${input.name}`), namespaceName: input.namespaceName, status: 'CREATING', retentionPeriodDays: input.retentionPeriodDays, totalBackupSizeInMegaBytes: 512, createdAt: FIXED_TIME, pending: { ticks: T(), target: 'AVAILABLE' } };
        st.snapshots.set(input.name, s);
        // Capture the namespace's data so restorations can be verified against real fixture rows.
        this.snapshotData.set(`${ctx.accountNumber}:${ctx.region}:${input.name}`, structuredClone(st.databases.get(input.namespaceName) ?? new Map()));
        return this.strip(s) as Snapshot;
      },
      deleteSnapshot: async (ctx, name) => {
        this.enter(ctx, 'redshift', 'DeleteSnapshot');
        if (!this.scope(ctx).snapshots.delete(name)) throw this.error('NOT_FOUND', 'redshift-serverless', 'DeleteSnapshot', 'Snapshot not found');
        this.snapshotData.delete(`${ctx.accountNumber}:${ctx.region}:${name}`);
      },
      listRecoveryPoints: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'ListRecoveryPoints');
        const items = this.scope(ctx).recoveryPoints.filter((r) => !input?.namespaceName || r.namespaceName === input.namespaceName);
        return page(items.map((r) => ({ ...r })), input, this.opts.pageSize);
      },
      restoreFromSnapshot: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'RestoreFromSnapshot');
        const st = this.scope(ctx);
        if (!st.snapshots.has(input.snapshotName)) throw this.error('NOT_FOUND', 'redshift-serverless', 'RestoreFromSnapshot', 'Snapshot not found');
        const ns = getNs(ctx, input.namespaceName, 'RestoreFromSnapshot');
        if (!st.workgroups.has(input.workgroupName)) throw this.error('NOT_FOUND', 'redshift-serverless', 'RestoreFromSnapshot', 'Workgroup not found');
        const data = this.snapshotData.get(`${ctx.accountNumber}:${ctx.region}:${input.snapshotName}`);
        if (data) st.databases.set(input.namespaceName, structuredClone(data));
        ns.status = 'MODIFYING';
        ns.pending = { ticks: T(), target: 'AVAILABLE' };
        return this.strip(ns) as Namespace;
      },
      restoreFromRecoveryPoint: async (ctx, input) => {
        this.enter(ctx, 'redshift', 'RestoreFromRecoveryPoint');
        const st = this.scope(ctx);
        if (!st.recoveryPoints.some((r) => r.id === input.recoveryPointId)) throw this.error('NOT_FOUND', 'redshift-serverless', 'RestoreFromRecoveryPoint', 'Recovery point not found');
        const ns = getNs(ctx, input.namespaceName, 'RestoreFromRecoveryPoint');
        ns.status = 'MODIFYING';
        ns.pending = { ticks: T(), target: 'AVAILABLE' };
        return this.strip(ns) as Namespace;
      },
      listTags: async (ctx, arn) => {
        this.enter(ctx, 'redshift', 'ListTagsForResource');
        const st = this.scope(ctx);
        const r = [...st.namespaces.values(), ...st.workgroups.values()].find((x) => x.arn === arn);
        if (!r) throw this.error('NOT_FOUND', 'redshift-serverless', 'ListTagsForResource', 'Resource not found');
        return { ...r.tags };
      },
      tagResource: async (ctx, arn, tags) => {
        this.enter(ctx, 'redshift', 'TagResource');
        const st = this.scope(ctx);
        const r = [...st.namespaces.values(), ...st.workgroups.values()].find((x) => x.arn === arn);
        if (!r) throw this.error('NOT_FOUND', 'redshift-serverless', 'TagResource', 'Resource not found');
        Object.assign(r.tags, tags);
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Data API
  // -------------------------------------------------------------------------------------------
  private sqlEnv(ctx: AwsContext, workgroupName: string, database: string): SqlEnvironment {
    const st = this.scope(ctx);
    const wg = st.workgroups.get(workgroupName);
    if (!wg) throw this.error('VALIDATION', 'redshift-data', 'ExecuteStatement', `Workgroup ${workgroupName} not found`);
    if (wg.status !== 'AVAILABLE') throw this.error('VALIDATION', 'redshift-data', 'ExecuteStatement', `Workgroup ${workgroupName} is not available`);
    const ns = st.namespaces.get(wg.namespaceName)!;
    const dbs = st.databases.get(ns.name);
    if (!dbs?.has(database)) throw this.error('VALIDATION', 'redshift-data', 'ExecuteStatement', `database "${database}" does not exist`);
    const account = this.account(ctx.accountNumber);
    return {
      db: dbs.get(database)!,
      readObject: (bucket, key) => {
        const b = this.buckets.get(bucket);
        return b && b.account === ctx.accountNumber ? b.objects.get(key)?.body : undefined;
      },
      listObjectKeys: (bucket, prefix) => [...(this.buckets.get(bucket)?.objects.keys() ?? [])].filter((k) => k.startsWith(prefix)),
      writeObject: (bucket, key, body) => {
        const b = this.buckets.get(bucket);
        if (!b) throw new Error('The specified bucket does not exist');
        b.objects.set(key, { body, contentType: 'application/octet-stream', lastModified: FIXED_TIME, sse: b.encryption.type, kmsKeyId: b.encryption.kmsKeyId });
      },
      checkRole: (roleArn) => {
        if (!ns.iamRoles.includes(roleArn)) return `ERROR: User arn:aws:redshift:${ctx.region}:${ctx.accountNumber}:dbuser is not authorized to assume IAM Role ${roleArn}`;
        const role = account.roles.get(roleArn.split('/').pop()!);
        if (!role) return `ERROR: IAM role ${roleArn} does not exist`;
        return undefined;
      },
    };
  }

  private buildDataApi(): DataApiProvider {
    const get = (ctx: AwsContext, id: string, op: string): MockStatement => {
      const s = this.statements.get(id);
      if (!s || s.scope !== `${ctx.accountNumber}:${ctx.region}`) throw this.error('NOT_FOUND', 'redshift-data', op, 'Query does not exist.');
      return s;
    };
    const dbFor = (ctx: AwsContext, workgroupName: string, database: string): MockDatabase => this.sqlEnv(ctx, workgroupName, database).db;
    return {
      executeStatement: async (ctx, input) => {
        this.enter(ctx, 'redshift-data', 'ExecuteStatement');
        const env = this.sqlEnv(ctx, input.workgroupName, input.database);
        if (input.secretArn && !this.scope(ctx).secrets.has(input.secretArn) && !input.secretArn.includes('redshift!')) {
          throw this.error('VALIDATION', 'redshift-data', 'ExecuteStatement', 'Secrets Manager secret not found');
        }
        const seed = `${this.instanceSalt}:${++this.counter}`;
        const id = `${hex('s0' + seed, 8)}-${hex('s1' + seed, 4)}-${hex('s2' + seed, 4)}-${hex('s3' + seed, 4)}-${hex('s4' + seed, 12)}`;
        const outcome = executeSql(env, input.sql);
        this.statements.set(id, {
          id,
          scope: `${ctx.accountNumber}:${ctx.region}`,
          status: 'SUBMITTED',
          ticks: this.opts.statementTicks,
          longRunning: !!outcome.longRunning,
          columns: outcome.columns,
          rows: outcome.rows,
          rowsAffected: outcome.rowsAffected,
          error: outcome.error,
          createdAt: FIXED_TIME,
          expired: false,
        });
        return { statementId: id };
      },
      describeStatement: async (ctx, id) => {
        this.enter(ctx, 'redshift-data', 'DescribeStatement');
        const s = get(ctx, id, 'DescribeStatement');
        if (s.status === 'SUBMITTED' || s.status === 'PICKED' || s.status === 'STARTED') {
          if (s.longRunning) s.status = 'STARTED';
          else if (--s.ticks < 0 || this.opts.statementTicks === 0) s.status = s.error ? 'FAILED' : 'FINISHED';
          else s.status = 'STARTED';
        }
        const finished = s.status === 'FINISHED';
        return {
          id: s.id,
          status: s.status,
          durationNs: finished || s.status === 'FAILED' ? 125_000_000 : undefined,
          resultRows: finished ? (s.rows ? s.rows.length : (s.rowsAffected ?? 0)) : undefined,
          hasResultSet: finished ? !!s.columns : undefined,
          error: s.status === 'FAILED' ? s.error : undefined,
          createdAt: s.createdAt,
          updatedAt: s.createdAt,
        };
      },
      cancelStatement: async (ctx, id) => {
        this.enter(ctx, 'redshift-data', 'CancelStatement');
        const s = get(ctx, id, 'CancelStatement');
        if (['FINISHED', 'FAILED', 'ABORTED'].includes(s.status)) {
          throw this.error('VALIDATION', 'redshift-data', 'CancelStatement', `Could not cancel a query that is already in ${s.status} status`);
        }
        s.status = 'ABORTED';
        return true;
      },
      getStatementResult: async (ctx, id, nextToken) => {
        this.enter(ctx, 'redshift-data', 'GetStatementResult');
        const s = get(ctx, id, 'GetStatementResult');
        if (s.expired) throw this.error('NOT_FOUND', 'redshift-data', 'GetStatementResult', 'Query does not exist.');
        if (s.status !== 'FINISHED') throw this.error('VALIDATION', 'redshift-data', 'GetStatementResult', 'Query has not finished');
        if (!s.columns) throw this.error('VALIDATION', 'redshift-data', 'GetStatementResult', 'Query does not have result.');
        const p = page(s.rows ?? [], { nextToken }, Math.max(this.opts.pageSize, 1));
        return { columns: s.columns, records: p.items, totalNumRows: s.rows?.length ?? 0, nextToken: p.nextToken };
      },
      listDatabases: async (ctx, input) => {
        this.enter(ctx, 'redshift-data', 'ListDatabases');
        const wg = this.scope(ctx).workgroups.get(input.workgroupName);
        if (!wg) throw this.error('VALIDATION', 'redshift-data', 'ListDatabases', 'Workgroup not found');
        return page([...(this.scope(ctx).databases.get(wg.namespaceName)?.keys() ?? [])].sort(), input, this.opts.pageSize);
      },
      listSchemas: async (ctx, input) => {
        this.enter(ctx, 'redshift-data', 'ListSchemas');
        return page([...dbFor(ctx, input.workgroupName, input.database).schemas].sort(), input, this.opts.pageSize);
      },
      listTables: async (ctx, input) => {
        this.enter(ctx, 'redshift-data', 'ListTables');
        const db = dbFor(ctx, input.workgroupName, input.database);
        const items = [...db.tables.values()].filter((t) => t.schema === input.schema.toLowerCase()).map((t) => ({ name: t.name, schema: t.schema, type: t.type }));
        return page(items.sort((a, b) => a.name.localeCompare(b.name)), input, this.opts.pageSize);
      },
      describeTable: async (ctx, input) => {
        this.enter(ctx, 'redshift-data', 'DescribeTable');
        const t = dbFor(ctx, input.workgroupName, input.database).tables.get(`${input.schema}.${input.table}`.toLowerCase());
        if (!t) return { items: [] };
        return page(t.columns.map((c) => ({ name: c.name, typeName: c.type, nullable: true })), input, this.opts.pageSize);
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // IAM
  // -------------------------------------------------------------------------------------------
  private buildIam(): IamProvider {
    const roleOut = (r: IamRole & { attached: string[] }): IamRole => ({ ...JSON.parse(JSON.stringify({ ...r, attached: undefined })), attachedPolicyArns: [...r.attached] });
    return {
      listRoles: async (ctx, input) => {
        this.enter(ctx, 'iam', 'ListRoles');
        return page([...this.account(ctx.accountNumber).roles.values()].map(roleOut), input, this.opts.pageSize);
      },
      getRole: async (ctx, name) => {
        this.enter(ctx, 'iam', 'GetRole');
        const r = this.account(ctx.accountNumber).roles.get(name);
        if (!r) throw this.error('NOT_FOUND', 'iam', 'GetRole', `The role with name ${name} cannot be found.`);
        return roleOut(r);
      },
      createRole: async (ctx, input) => {
        this.enter(ctx, 'iam', 'CreateRole');
        const acct = this.account(ctx.accountNumber);
        if (acct.roles.has(input.name)) throw this.error('CONFLICT', 'iam', 'CreateRole', `Role with name ${input.name} already exists.`);
        const r = { id: this.nextId('AROA', 16).toUpperCase(), name: input.name, path: '/', arn: `arn:aws:iam::${ctx.accountNumber}:role/${input.name}`, description: input.description, trustPolicy: input.trustPolicy, tags: input.tags, createdAt: FIXED_TIME, attached: [] as string[] };
        acct.roles.set(input.name, r);
        return roleOut(r);
      },
      attachRolePolicy: async (ctx, roleName, policyArn) => {
        this.enter(ctx, 'iam', 'AttachRolePolicy');
        const acct = this.account(ctx.accountNumber);
        const r = acct.roles.get(roleName);
        if (!r) throw this.error('NOT_FOUND', 'iam', 'AttachRolePolicy', 'Role not found');
        if (!acct.policies.has(policyArn) && !policyArn.includes(':aws:policy/')) throw this.error('NOT_FOUND', 'iam', 'AttachRolePolicy', 'Policy not found');
        if (!r.attached.includes(policyArn)) r.attached.push(policyArn);
      },
      listAttachedRolePolicies: async (ctx, roleName) => {
        this.enter(ctx, 'iam', 'ListAttachedRolePolicies');
        const r = this.account(ctx.accountNumber).roles.get(roleName);
        if (!r) throw this.error('NOT_FOUND', 'iam', 'ListAttachedRolePolicies', 'Role not found');
        return [...r.attached];
      },
      listPolicies: async (ctx, input) => {
        this.enter(ctx, 'iam', 'ListPolicies');
        return page([...this.account(ctx.accountNumber).policies.values()].map(({ document, ...p }) => ({ ...p })), input, this.opts.pageSize);
      },
      getPolicy: async (ctx, arn) => {
        this.enter(ctx, 'iam', 'GetPolicy');
        const p = this.account(ctx.accountNumber).policies.get(arn);
        if (!p) throw this.error('NOT_FOUND', 'iam', 'GetPolicy', 'Policy not found');
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { document, ...rest } = p;
        return { ...rest };
      },
      createPolicy: async (ctx, input) => {
        this.enter(ctx, 'iam', 'CreatePolicy');
        const acct = this.account(ctx.accountNumber);
        const arn = `arn:aws:iam::${ctx.accountNumber}:policy/${input.name}`;
        if (acct.policies.has(arn)) throw this.error('CONFLICT', 'iam', 'CreatePolicy', `A policy called ${input.name} already exists.`);
        const p = { arn, name: input.name, description: input.description, tags: input.tags, createdAt: FIXED_TIME, document: input.document };
        acct.policies.set(arn, p);
        return { arn, name: p.name, description: p.description, tags: p.tags, createdAt: p.createdAt };
      },
      simulatePrincipalPolicy: async (ctx, input) => {
        this.enter(ctx, 'iam', 'SimulatePrincipalPolicy');
        const acct = this.account(ctx.accountNumber);
        const role = acct.roles.get(input.policySourceArn.split('/').pop()!);
        if (!role) throw this.error('NOT_FOUND', 'iam', 'SimulatePrincipalPolicy', 'Role not found');
        const statements = role.attached.flatMap((a) => acct.policies.get(a)?.document.Statement ?? []);
        const resources = input.resourceArns?.length ? input.resourceArns : ['*'];
        return input.actionNames.flatMap((action) =>
          resources.map((resource) => {
            const matching = statements.filter(
              (s) => asArray(s.Action).some((a) => wildcard(a, action)) && asArray(s.Resource).some((r) => r === '*' || resource === '*' || wildcard(r, resource)),
            );
            const decision = matching.some((s) => s.Effect === 'Deny') ? 'explicitDeny' : matching.some((s) => s.Effect === 'Allow') ? 'allowed' : 'implicitDeny';
            return { action, resource, decision } as const;
          }),
        );
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // S3
  // -------------------------------------------------------------------------------------------
  private buildS3(): S3Provider {
    const bucket = (ctx: AwsContext, name: string, op: string): MockBucket => {
      this.scope(ctx); // ensure fixtures exist
      const b = this.buckets.get(name);
      if (!b) throw this.error('NOT_FOUND', 's3', op, 'The specified bucket does not exist');
      if (b.account !== ctx.accountNumber) throw this.error('ACCESS_DENIED', 's3', op, 'Access Denied');
      return b;
    };
    return {
      listBuckets: async (ctx) => {
        this.enter(ctx, 's3', 'ListBuckets');
        this.scope(ctx);
        return [...this.buckets.values()].filter((b) => b.account === ctx.accountNumber).map((b): Bucket => ({ name: b.name, region: b.region, createdAt: b.createdAt }));
      },
      getBucketRegion: async (ctx, name) => {
        this.enter(ctx, 's3', 'GetBucketLocation');
        return bucket(ctx, name, 'GetBucketLocation').region;
      },
      createBucket: async (ctx, input) => {
        this.enter(ctx, 's3', 'CreateBucket');
        const existing = this.buckets.get(input.name);
        if (existing) throw this.error('CONFLICT', 's3', 'CreateBucket', existing.account === ctx.accountNumber ? 'BucketAlreadyOwnedByYou' : 'BucketAlreadyExists');
        const b: MockBucket = { name: input.name, account: ctx.accountNumber, region: ctx.region, createdAt: FIXED_TIME, encryption: { type: 'AES256' }, publicAccessBlocked: true, tlsEnforced: false, tags: input.tags, objects: new Map() };
        this.buckets.set(input.name, b);
        return { name: b.name, region: b.region, createdAt: b.createdAt };
      },
      getBucketEncryption: async (ctx, name) => {
        this.enter(ctx, 's3', 'GetBucketEncryption');
        return { ...bucket(ctx, name, 'GetBucketEncryption').encryption };
      },
      putBucketEncryption: async (ctx, name, enc) => {
        this.enter(ctx, 's3', 'PutBucketEncryption');
        bucket(ctx, name, 'PutBucketEncryption').encryption = { ...enc };
      },
      getPublicAccessBlock: async (ctx, name) => {
        this.enter(ctx, 's3', 'GetPublicAccessBlock');
        return bucket(ctx, name, 'GetPublicAccessBlock').publicAccessBlocked;
      },
      putPublicAccessBlock: async (ctx, name, blockAll) => {
        this.enter(ctx, 's3', 'PutPublicAccessBlock');
        bucket(ctx, name, 'PutPublicAccessBlock').publicAccessBlocked = blockAll;
      },
      getTlsEnforced: async (ctx, name) => {
        this.enter(ctx, 's3', 'GetBucketPolicy');
        return bucket(ctx, name, 'GetBucketPolicy').tlsEnforced;
      },
      enforceTls: async (ctx, name) => {
        this.enter(ctx, 's3', 'PutBucketPolicy');
        bucket(ctx, name, 'PutBucketPolicy').tlsEnforced = true;
      },
      listObjects: async (ctx, input) => {
        this.enter(ctx, 's3', 'ListObjectsV2');
        const b = bucket(ctx, input.bucket, 'ListObjectsV2');
        const prefix = input.prefix ?? '';
        const keys = [...b.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        const prefixes = new Set<string>();
        const objects: string[] = [];
        for (const k of keys) {
          const rest = k.slice(prefix.length);
          const idx = input.delimiter ? rest.indexOf(input.delimiter) : -1;
          if (idx >= 0) prefixes.add(prefix + rest.slice(0, idx + 1));
          else objects.push(k);
        }
        const entries = [...[...prefixes].map((p) => ({ p })), ...objects.map((k) => ({ k }))];
        const pg = page(entries, { nextToken: input.continuationToken, maxResults: input.maxKeys }, Math.min(input.maxKeys ?? 1000, 1000));
        return {
          prefixes: pg.items.filter((e): e is { p: string } => 'p' in e).map((e) => e.p),
          objects: pg.items
            .filter((e): e is { k: string } => 'k' in e)
            .map((e) => {
              const o = b.objects.get(e.k)!;
              return { key: e.k, size: Buffer.byteLength(o.body), lastModified: o.lastModified, storageClass: 'STANDARD', eTag: `"${hex(o.body, 32)}"` };
            }),
          nextToken: pg.nextToken,
        };
      },
      headObject: async (ctx, name, key) => {
        this.enter(ctx, 's3', 'HeadObject');
        const o = bucket(ctx, name, 'HeadObject').objects.get(key);
        if (!o) throw this.error('NOT_FOUND', 's3', 'HeadObject', 'Not Found');
        return { size: Buffer.byteLength(o.body), contentType: o.contentType, lastModified: o.lastModified, eTag: `"${hex(o.body, 32)}"`, serverSideEncryption: o.sse || undefined, kmsKeyId: o.kmsKeyId };
      },
      createPresignedPost: async (ctx, input) => {
        this.enter(ctx, 's3', 'CreatePresignedPost');
        bucket(ctx, input.bucket, 'CreatePresignedPost');
        const sse = input.encryption.type === 'NONE' ? 'AES256' : input.encryption.type;
        const policy = Buffer.from(
          JSON.stringify({
            expiration: new Date(Date.now() + input.expiresSeconds * 1000).toISOString(),
            conditions: [{ bucket: input.bucket }, { key: input.key }, { 'Content-Type': input.contentType }, { 'x-amz-server-side-encryption': sse }, ['content-length-range', 1, input.maxBytes]],
          }),
        ).toString('base64');
        const fields: Record<string, string> = {
          key: input.key,
          'Content-Type': input.contentType,
          'x-amz-server-side-encryption': sse,
          Policy: policy,
          'X-Amz-Signature': createHmac('sha256', this.uploadSigningKey).update(policy).digest('hex'),
        };
        const url = this.opts.uploadBaseUrl
          ? `${this.opts.uploadBaseUrl.replace(/\/$/, '')}/${encodeURIComponent(input.bucket)}`
          : `https://${input.bucket}.s3.${ctx.region}.amazonaws.com/`;
        return { url, fields };
      },
      putObject: async (ctx, input) => {
        this.enter(ctx, 's3', 'PutObject');
        const b = bucket(ctx, input.bucket, 'PutObject');
        b.objects.set(input.key, { body: input.body, contentType: input.contentType, lastModified: FIXED_TIME, sse: b.encryption.type === 'NONE' ? '' : b.encryption.type, kmsKeyId: b.encryption.kmsKeyId });
      },
      deleteObjects: async (ctx, name, keys) => {
        this.enter(ctx, 's3', 'DeleteObjects');
        const b = bucket(ctx, name, 'DeleteObjects');
        const deleted: string[] = [];
        for (const k of keys) {
          b.objects.delete(k);
          deleted.push(k);
        }
        return { deleted, errors: [] };
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Networking
  // -------------------------------------------------------------------------------------------
  private buildNetwork(): NetworkProvider {
    return {
      describeVpcs: async (ctx, input) => {
        this.enter(ctx, 'ec2', 'DescribeVpcs');
        const all = [...this.scope(ctx).vpcs.values()];
        if (input?.vpcIds) {
          const missing = input.vpcIds.find((id) => !this.scope(ctx).vpcs.has(id));
          if (missing) throw this.error('NOT_FOUND', 'ec2', 'DescribeVpcs', `The vpc ID '${missing}' does not exist`);
          return all.filter((v) => input.vpcIds!.includes(v.vpcId));
        }
        return all;
      },
      createVpc: async (ctx, input) => {
        this.enter(ctx, 'ec2', 'CreateVpc');
        const v: Vpc = { vpcId: this.nextId('vpc-'), name: input.name, cidrBlock: input.cidrBlock, state: 'available', isDefault: false, dnsHostnamesEnabled: input.enableDnsHostnames, dnsSupportEnabled: input.enableDnsSupport };
        this.scope(ctx).vpcs.set(v.vpcId, v);
        return { ...v };
      },
      describeSubnets: async (ctx, input) => {
        this.enter(ctx, 'ec2', 'DescribeSubnets');
        const st = this.scope(ctx);
        if (input?.subnetIds) {
          const missing = input.subnetIds.find((id) => !st.subnets.has(id));
          if (missing) throw this.error('NOT_FOUND', 'ec2', 'DescribeSubnets', `The subnet ID '${missing}' does not exist`);
        }
        return [...st.subnets.values()].filter((s) => (!input?.vpcId || s.vpcId === input.vpcId) && (!input?.subnetIds || input.subnetIds.includes(s.subnetId))).map((s) => ({ ...s }));
      },
      createSubnet: async (ctx, input) => {
        this.enter(ctx, 'ec2', 'CreateSubnet');
        const st = this.scope(ctx);
        if (!st.vpcs.has(input.vpcId)) throw this.error('NOT_FOUND', 'ec2', 'CreateSubnet', 'VPC not found');
        if ([...st.subnets.values()].some((s) => s.vpcId === input.vpcId && s.cidrBlock === input.cidrBlock)) {
          throw this.error('CONFLICT', 'ec2', 'CreateSubnet', `The CIDR '${input.cidrBlock}' conflicts with another subnet`);
        }
        const bits = Number(input.cidrBlock.split('/')[1]);
        const s: Subnet = { subnetId: this.nextId('subnet-'), vpcId: input.vpcId, name: input.name, availabilityZone: input.availabilityZone, cidrBlock: input.cidrBlock, availableIpAddressCount: 2 ** (32 - bits) - 5, isPublic: false };
        st.subnets.set(s.subnetId, s);
        return { ...s };
      },
      describeSecurityGroups: async (ctx, input) => {
        this.enter(ctx, 'ec2', 'DescribeSecurityGroups');
        const st = this.scope(ctx);
        if (input?.groupIds) {
          const missing = input.groupIds.find((id) => !st.securityGroups.has(id));
          if (missing) throw this.error('NOT_FOUND', 'ec2', 'DescribeSecurityGroups', `The security group '${missing}' does not exist`);
        }
        return [...st.securityGroups.values()]
          .filter((g) => (!input?.vpcId || g.vpcId === input.vpcId) && (!input?.groupIds || input.groupIds.includes(g.groupId)))
          .map((g) => JSON.parse(JSON.stringify(g)) as SecurityGroup);
      },
      createSecurityGroup: async (ctx, input) => {
        this.enter(ctx, 'ec2', 'CreateSecurityGroup');
        const st = this.scope(ctx);
        if (!st.vpcs.has(input.vpcId)) throw this.error('NOT_FOUND', 'ec2', 'CreateSecurityGroup', 'VPC not found');
        if ([...st.securityGroups.values()].some((g) => g.vpcId === input.vpcId && g.groupName === input.groupName)) {
          throw this.error('CONFLICT', 'ec2', 'CreateSecurityGroup', `The security group '${input.groupName}' already exists for VPC '${input.vpcId}'`);
        }
        const g: SecurityGroup = { groupId: this.nextId('sg-'), vpcId: input.vpcId, groupName: input.groupName, description: input.description, rules: [{ ruleId: this.nextId('sgr-'), direction: 'EGRESS', protocol: '-1', fromPort: -1, toPort: -1, cidr: '0.0.0.0/0' }] };
        st.securityGroups.set(g.groupId, g);
        return JSON.parse(JSON.stringify(g)) as SecurityGroup;
      },
      addSecurityGroupRule: async (ctx, groupId, rule) => {
        this.enter(ctx, 'ec2', rule.direction === 'INGRESS' ? 'AuthorizeSecurityGroupIngress' : 'AuthorizeSecurityGroupEgress');
        const g = this.scope(ctx).securityGroups.get(groupId);
        if (!g) throw this.error('NOT_FOUND', 'ec2', 'AuthorizeSecurityGroupIngress', 'Security group not found');
        if (g.rules.some((r) => r.direction === rule.direction && r.protocol === rule.protocol && r.fromPort === rule.fromPort && r.toPort === rule.toPort && r.cidr === rule.cidr && r.referencedGroupId === rule.referencedGroupId)) {
          throw this.error('CONFLICT', 'ec2', 'AuthorizeSecurityGroupIngress', 'InvalidPermission.Duplicate');
        }
        const r: SecurityGroupRule = { ruleId: this.nextId('sgr-'), ...rule };
        g.rules.push(r);
        return { ...r };
      },
      removeSecurityGroupRule: async (ctx, groupId, ruleId) => {
        this.enter(ctx, 'ec2', 'RevokeSecurityGroupRule');
        const g = this.scope(ctx).securityGroups.get(groupId);
        if (!g) throw this.error('NOT_FOUND', 'ec2', 'RevokeSecurityGroupIngress', 'Security group not found');
        const before = g.rules.length;
        g.rules = g.rules.filter((r) => r.ruleId !== ruleId);
        if (g.rules.length === before) throw this.error('NOT_FOUND', 'ec2', 'RevokeSecurityGroupIngress', 'Rule not found');
      },
      describeAvailabilityZones: async (ctx) => {
        this.enter(ctx, 'ec2', 'DescribeAvailabilityZones');
        return ['a', 'b', 'c', 'd'].map((z) => `${ctx.region}${z}`);
      },
    };
  }

  // -------------------------------------------------------------------------------------------
  // Secrets Manager / CloudWatch
  // -------------------------------------------------------------------------------------------
  private buildSecrets(): SecretsProvider {
    return {
      listSecrets: async (ctx, input) => {
        this.enter(ctx, 'secretsmanager', 'ListSecrets');
        return page([...this.scope(ctx).secrets.values()].map((s) => ({ ...s })), input, this.opts.pageSize);
      },
      describeSecret: async (ctx, id) => {
        this.enter(ctx, 'secretsmanager', 'DescribeSecret');
        const s = [...this.scope(ctx).secrets.values()].find((x) => x.arn === id || x.name === id);
        if (!s) throw this.error('NOT_FOUND', 'secretsmanager', 'DescribeSecret', "Secrets Manager can't find the specified secret.");
        return { ...s };
      },
      createDatabaseSecret: async (ctx, input) => {
        this.enter(ctx, 'secretsmanager', 'CreateSecret');
        const st = this.scope(ctx);
        if ([...st.secrets.values()].some((s) => s.name === input.name)) throw this.error('CONFLICT', 'secretsmanager', 'CreateSecret', 'ResourceExistsException');
        const arn = this.arn(ctx, 'secretsmanager', `secret:${input.name}-${hex(input.name, 6)}`);
        const s: SecretMetadata = { arn, name: input.name, description: input.description, kmsKeyId: input.kmsKeyId, createdAt: FIXED_TIME, tags: input.tags };
        st.secrets.set(arn, s);
        return { ...s };
      },
    };
  }

  private buildCloudWatch(): CloudWatchProvider {
    return {
      getMetricData: async (ctx, input) => {
        this.enter(ctx, 'cloudwatch', 'GetMetricData');
        const st = this.scope(ctx);
        return input.queries.map((q) => {
          const wgName = q.dimensions.Workgroup;
          const wg = wgName ? st.workgroups.get(wgName) : undefined;
          if (wgName && !wg) return { id: q.id, timestamps: [], values: [], status: 'Complete' as const };
          if (q.metricName === 'DataStorage' && !q.dimensions.Namespace) return { id: q.id, timestamps: [], values: [], status: 'Complete' as const };
          const timestamps: string[] = [];
          const values: number[] = [];
          const start = Math.ceil(input.startTime.getTime() / (q.periodSeconds * 1000)) * q.periodSeconds * 1000;
          for (let t = start, i = 0; t <= input.endTime.getTime() && i < 1440; t += q.periodSeconds * 1000, i++) {
            timestamps.push(new Date(t).toISOString());
            const phase = (i % 12) / 12;
            const base = wg?.baseCapacity ?? 8;
            const v: Record<string, number> = {
              ComputeCapacity: phase < 0.5 ? base : 0,
              ComputeSeconds: phase < 0.5 ? base * q.periodSeconds * 0.5 : 0,
              QueriesCompleted: (i % 5) * 3,
              QueriesFailed: i % 11 === 0 ? 1 : 0,
              QueryDuration: 1_200_000 + (i % 7) * 100_000,
              DatabaseConnections: i % 4,
              DataStorage: 512 + i,
            };
            values.push(v[q.metricName] ?? 0);
          }
          return { id: q.id, timestamps, values, status: 'Complete' as const };
        });
      },
    };
  }
}
