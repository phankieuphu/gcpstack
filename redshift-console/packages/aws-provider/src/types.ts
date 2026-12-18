/**
 * Provider-level AWS resource models and service interfaces. Domain services depend only on these
 * interfaces; the real implementation uses AWS SDK v3, the mock implementation is deterministic.
 */

/** Account/region scope and correlation for every provider call. */
export interface AwsContext {
  accountNumber: string;
  region: string;
  /** Role assumed through STS for this call (management role or restricted query role). */
  roleArn: string;
  externalId?: string;
  /** Correlation identifier propagated to logs (X-Request-ID). */
  requestId: string;
  /** Used as the STS role session name for CloudTrail attribution. */
  sessionName?: string;
}

export interface Page<T> {
  items: T[];
  nextToken?: string;
}

export interface PageInput {
  nextToken?: string;
  maxResults?: number;
}

export type Tags = Record<string, string>;

// ---------------------------------------------------------------------------------------------
// Redshift Serverless
// ---------------------------------------------------------------------------------------------
export interface Namespace {
  name: string;
  id: string;
  arn: string;
  status: string;
  databaseName: string;
  adminUsername?: string;
  kmsKeyId?: string;
  iamRoles: string[];
  defaultIamRoleArn?: string;
  logExports: string[];
  adminPasswordSecretArn?: string;
  createdAt?: string;
}

export interface CreateNamespaceInput {
  name: string;
  databaseName: string;
  adminUsername?: string;
  manageAdminPassword: boolean;
  adminPasswordSecretKmsKeyId?: string;
  kmsKeyId?: string;
  iamRoles: string[];
  defaultIamRoleArn?: string;
  logExports: string[];
  tags: Tags;
}

export interface UpdateNamespaceInput {
  kmsKeyId?: string;
  iamRoles?: string[];
  defaultIamRoleArn?: string;
  logExports?: string[];
}

export interface WorkgroupEndpoint {
  address: string;
  port: number;
  vpcEndpoints: Array<{
    vpcEndpointId: string;
    vpcId: string;
    networkInterfaces: Array<{ availabilityZone: string; privateIpAddress: string; subnetId: string }>;
  }>;
}

export interface Workgroup {
  name: string;
  id: string;
  arn: string;
  namespaceName: string;
  status: string;
  baseCapacity: number;
  maxCapacity?: number;
  publiclyAccessible: boolean;
  enhancedVpcRouting: boolean;
  subnetIds: string[];
  securityGroupIds: string[];
  configParameters: Record<string, string>;
  endpoint?: WorkgroupEndpoint;
  port?: number;
  createdAt?: string;
}

export interface CreateWorkgroupInput {
  name: string;
  namespaceName: string;
  baseCapacity: number;
  maxCapacity?: number;
  subnetIds: string[];
  securityGroupIds: string[];
  publiclyAccessible: boolean;
  enhancedVpcRouting: boolean;
  configParameters: Record<string, string>;
  tags: Tags;
}

export interface UpdateWorkgroupInput {
  baseCapacity?: number;
  maxCapacity?: number;
  publiclyAccessible?: boolean;
  enhancedVpcRouting?: boolean;
  subnetIds?: string[];
  securityGroupIds?: string[];
  configParameters?: Record<string, string>;
}

export interface UsageLimit {
  id: string;
  arn: string;
  resourceArn: string;
  usageType: string;
  amount: number;
  period: string;
  breachAction: string;
}

export interface CreateUsageLimitInput {
  resourceArn: string;
  usageType: string;
  amount: number;
  period: string;
  breachAction: string;
}

export interface Snapshot {
  name: string;
  arn: string;
  namespaceName: string;
  status: string;
  totalBackupSizeInMegaBytes?: number;
  retentionPeriodDays?: number;
  createdAt?: string;
}

export interface RecoveryPoint {
  id: string;
  namespaceName: string;
  workgroupName?: string;
  totalSizeInMegaBytes?: number;
  createdAt?: string;
}

export interface RedshiftProvider {
  listNamespaces(ctx: AwsContext, input?: PageInput): Promise<Page<Namespace>>;
  getNamespace(ctx: AwsContext, name: string): Promise<Namespace>;
  createNamespace(ctx: AwsContext, input: CreateNamespaceInput): Promise<Namespace>;
  updateNamespace(ctx: AwsContext, name: string, input: UpdateNamespaceInput): Promise<Namespace>;
  deleteNamespace(ctx: AwsContext, name: string, input?: { finalSnapshotName?: string }): Promise<Namespace>;

  listWorkgroups(ctx: AwsContext, input?: PageInput): Promise<Page<Workgroup>>;
  getWorkgroup(ctx: AwsContext, name: string): Promise<Workgroup>;
  createWorkgroup(ctx: AwsContext, input: CreateWorkgroupInput): Promise<Workgroup>;
  updateWorkgroup(ctx: AwsContext, name: string, input: UpdateWorkgroupInput): Promise<Workgroup>;
  deleteWorkgroup(ctx: AwsContext, name: string): Promise<Workgroup>;

  listUsageLimits(ctx: AwsContext, input?: PageInput & { resourceArn?: string }): Promise<Page<UsageLimit>>;
  getUsageLimit(ctx: AwsContext, id: string): Promise<UsageLimit>;
  createUsageLimit(ctx: AwsContext, input: CreateUsageLimitInput): Promise<UsageLimit>;
  updateUsageLimit(ctx: AwsContext, id: string, input: { amount?: number; breachAction?: string }): Promise<UsageLimit>;
  deleteUsageLimit(ctx: AwsContext, id: string): Promise<void>;

  listSnapshots(ctx: AwsContext, input?: PageInput & { namespaceName?: string }): Promise<Page<Snapshot>>;
  getSnapshot(ctx: AwsContext, name: string): Promise<Snapshot>;
  createSnapshot(ctx: AwsContext, input: { name: string; namespaceName: string; retentionPeriodDays?: number; tags: Tags }): Promise<Snapshot>;
  deleteSnapshot(ctx: AwsContext, name: string): Promise<void>;
  listRecoveryPoints(ctx: AwsContext, input?: PageInput & { namespaceName?: string }): Promise<Page<RecoveryPoint>>;
  restoreFromSnapshot(ctx: AwsContext, input: { namespaceName: string; workgroupName: string; snapshotName: string }): Promise<Namespace>;
  restoreFromRecoveryPoint(ctx: AwsContext, input: { namespaceName: string; workgroupName: string; recoveryPointId: string }): Promise<Namespace>;

  listTags(ctx: AwsContext, resourceArn: string): Promise<Tags>;
  tagResource(ctx: AwsContext, resourceArn: string, tags: Tags): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Redshift Data API
// ---------------------------------------------------------------------------------------------
export type StatementStatus = 'SUBMITTED' | 'PICKED' | 'STARTED' | 'FINISHED' | 'FAILED' | 'ABORTED' | 'ALL';

export interface ExecuteStatementInput {
  workgroupName: string;
  database: string;
  sql: string;
  secretArn?: string;
  statementName?: string;
  clientToken?: string;
}

export interface StatementDescription {
  id: string;
  status: StatementStatus;
  durationNs?: number;
  resultRows?: number;
  hasResultSet?: boolean;
  error?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ResultField {
  isNull?: boolean;
  booleanValue?: boolean;
  longValue?: number | bigint;
  doubleValue?: number;
  stringValue?: string;
  blobValue?: Uint8Array;
}

export interface ColumnMetadata {
  name: string;
  typeName: string;
  nullable?: boolean;
  precision?: number;
  scale?: number;
}

export interface StatementResult {
  columns: ColumnMetadata[];
  records: ResultField[][];
  totalNumRows: number;
  nextToken?: string;
}

export interface TableSummary {
  name: string;
  schema: string;
  type: string;
}

export interface DataApiProvider {
  executeStatement(ctx: AwsContext, input: ExecuteStatementInput): Promise<{ statementId: string }>;
  describeStatement(ctx: AwsContext, statementId: string): Promise<StatementDescription>;
  cancelStatement(ctx: AwsContext, statementId: string): Promise<boolean>;
  getStatementResult(ctx: AwsContext, statementId: string, nextToken?: string): Promise<StatementResult>;
  listDatabases(ctx: AwsContext, input: { workgroupName: string; database: string } & PageInput): Promise<Page<string>>;
  listSchemas(ctx: AwsContext, input: { workgroupName: string; database: string } & PageInput): Promise<Page<string>>;
  listTables(ctx: AwsContext, input: { workgroupName: string; database: string; schema: string } & PageInput): Promise<Page<TableSummary>>;
  describeTable(
    ctx: AwsContext,
    input: { workgroupName: string; database: string; schema: string; table: string } & PageInput,
  ): Promise<Page<ColumnMetadata>>;
}

// ---------------------------------------------------------------------------------------------
// IAM / STS
// ---------------------------------------------------------------------------------------------
export interface IamRole {
  id: string;
  name: string;
  arn: string;
  path: string;
  description?: string;
  trustPolicy?: PolicyDocument;
  attachedPolicyArns?: string[];
  tags?: Tags;
  createdAt?: string;
}

export interface IamPolicy {
  arn: string;
  name: string;
  description?: string;
  tags?: Tags;
  createdAt?: string;
}

export interface PolicyStatement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Action?: string | string[];
  Resource?: string | string[];
  Principal?: string | Record<string, string | string[]>;
  Condition?: Record<string, Record<string, string | string[] | boolean>>;
}

export interface PolicyDocument {
  Version: string;
  Statement: PolicyStatement[];
}

export interface SimulationResult {
  action: string;
  resource: string;
  decision: 'allowed' | 'explicitDeny' | 'implicitDeny';
}

export interface IamProvider {
  listRoles(ctx: AwsContext, input?: PageInput): Promise<Page<IamRole>>;
  getRole(ctx: AwsContext, name: string): Promise<IamRole>;
  createRole(ctx: AwsContext, input: { name: string; description?: string; trustPolicy: PolicyDocument; tags: Tags }): Promise<IamRole>;
  attachRolePolicy(ctx: AwsContext, roleName: string, policyArn: string): Promise<void>;
  listAttachedRolePolicies(ctx: AwsContext, roleName: string): Promise<string[]>;
  listPolicies(ctx: AwsContext, input?: PageInput): Promise<Page<IamPolicy>>;
  getPolicy(ctx: AwsContext, arn: string): Promise<IamPolicy>;
  createPolicy(ctx: AwsContext, input: { name: string; description?: string; document: PolicyDocument; tags: Tags }): Promise<IamPolicy>;
  simulatePrincipalPolicy(
    ctx: AwsContext,
    input: { policySourceArn: string; actionNames: string[]; resourceArns?: string[] },
  ): Promise<SimulationResult[]>;
}

export interface CallerIdentity {
  account: string;
  arn: string;
  userId: string;
}

export interface StsProvider {
  getCallerIdentity(ctx: AwsContext): Promise<CallerIdentity>;
}

// ---------------------------------------------------------------------------------------------
// S3
// ---------------------------------------------------------------------------------------------
export interface Bucket {
  name: string;
  region?: string;
  createdAt?: string;
}

export interface BucketEncryption {
  type: 'AES256' | 'aws:kms' | 'NONE';
  kmsKeyId?: string;
}

export interface S3Object {
  key: string;
  size: number;
  lastModified?: string;
  storageClass?: string;
  eTag?: string;
}

export interface ObjectHead {
  size: number;
  contentType?: string;
  lastModified?: string;
  eTag?: string;
  serverSideEncryption?: string;
  kmsKeyId?: string;
}

export interface S3Provider {
  listBuckets(ctx: AwsContext): Promise<Bucket[]>;
  getBucketRegion(ctx: AwsContext, bucket: string): Promise<string>;
  createBucket(ctx: AwsContext, input: { name: string; tags: Tags }): Promise<Bucket>;
  getBucketEncryption(ctx: AwsContext, bucket: string): Promise<BucketEncryption>;
  putBucketEncryption(ctx: AwsContext, bucket: string, enc: BucketEncryption): Promise<void>;
  getPublicAccessBlock(ctx: AwsContext, bucket: string): Promise<boolean>;
  putPublicAccessBlock(ctx: AwsContext, bucket: string, blockAll: boolean): Promise<void>;
  getTlsEnforced(ctx: AwsContext, bucket: string): Promise<boolean>;
  enforceTls(ctx: AwsContext, bucket: string): Promise<void>;
  listObjects(
    ctx: AwsContext,
    input: { bucket: string; prefix?: string; delimiter?: string; continuationToken?: string; maxKeys?: number },
  ): Promise<{ objects: S3Object[]; prefixes: string[]; nextToken?: string }>;
  headObject(ctx: AwsContext, bucket: string, key: string): Promise<ObjectHead>;
  createPresignedPost(
    ctx: AwsContext,
    input: { bucket: string; key: string; contentType: string; maxBytes: number; expiresSeconds: number; encryption: BucketEncryption },
  ): Promise<{ url: string; fields: Record<string, string> }>;
  /** Writes a small console-generated object (e.g. a COPY manifest); bucket default encryption applies. */
  putObject(ctx: AwsContext, input: { bucket: string; key: string; body: string; contentType: string }): Promise<void>;
  deleteObjects(
    ctx: AwsContext,
    bucket: string,
    keys: string[],
  ): Promise<{ deleted: string[]; errors: Array<{ key: string; code: string; message: string }> }>;
}

// ---------------------------------------------------------------------------------------------
// Networking (EC2)
// ---------------------------------------------------------------------------------------------
export interface Vpc {
  vpcId: string;
  name?: string;
  cidrBlock: string;
  state: string;
  isDefault: boolean;
  dnsHostnamesEnabled?: boolean;
  dnsSupportEnabled?: boolean;
}

export interface Subnet {
  subnetId: string;
  vpcId: string;
  name?: string;
  availabilityZone: string;
  cidrBlock: string;
  availableIpAddressCount: number;
  isPublic: boolean;
}

export interface SecurityGroupRule {
  ruleId: string;
  direction: 'INGRESS' | 'EGRESS';
  protocol: string;
  fromPort: number;
  toPort: number;
  cidr?: string;
  referencedGroupId?: string;
  description?: string;
}

export interface SecurityGroup {
  groupId: string;
  vpcId: string;
  groupName: string;
  description: string;
  rules: SecurityGroupRule[];
}

export interface NetworkProvider {
  describeVpcs(ctx: AwsContext, input?: { vpcIds?: string[] }): Promise<Vpc[]>;
  createVpc(ctx: AwsContext, input: { name: string; cidrBlock: string; enableDnsHostnames: boolean; enableDnsSupport: boolean; tags: Tags }): Promise<Vpc>;
  describeSubnets(ctx: AwsContext, input?: { vpcId?: string; subnetIds?: string[] }): Promise<Subnet[]>;
  createSubnet(
    ctx: AwsContext,
    input: { vpcId: string; name: string; availabilityZone: string; cidrBlock: string; tags: Tags },
  ): Promise<Subnet>;
  describeSecurityGroups(ctx: AwsContext, input?: { vpcId?: string; groupIds?: string[] }): Promise<SecurityGroup[]>;
  createSecurityGroup(ctx: AwsContext, input: { vpcId: string; groupName: string; description: string; tags: Tags }): Promise<SecurityGroup>;
  addSecurityGroupRule(ctx: AwsContext, groupId: string, rule: Omit<SecurityGroupRule, 'ruleId'>): Promise<SecurityGroupRule>;
  removeSecurityGroupRule(ctx: AwsContext, groupId: string, ruleId: string, direction: 'INGRESS' | 'EGRESS'): Promise<void>;
  describeAvailabilityZones(ctx: AwsContext): Promise<string[]>;
}

// ---------------------------------------------------------------------------------------------
// KMS, Secrets Manager, CloudWatch, RDS
// ---------------------------------------------------------------------------------------------
export interface KmsKey {
  keyId: string;
  arn: string;
  alias?: string;
  description?: string;
  keyState: string;
  manager: 'AWS' | 'CUSTOMER';
  keySpec?: string;
  keyUsage?: string;
}

export interface KmsProvider {
  listKeys(ctx: AwsContext): Promise<KmsKey[]>;
  describeKey(ctx: AwsContext, keyId: string): Promise<KmsKey>;
}

export interface SecretMetadata {
  arn: string;
  name: string;
  description?: string;
  kmsKeyId?: string;
  lastRotatedAt?: string;
  createdAt?: string;
  tags?: Tags;
}

export interface SecretsProvider {
  listSecrets(ctx: AwsContext, input?: PageInput): Promise<Page<SecretMetadata>>;
  describeSecret(ctx: AwsContext, secretId: string): Promise<SecretMetadata>;
  /** Creates a database credential secret. The password is generated by AWS and never returned. */
  createDatabaseSecret(
    ctx: AwsContext,
    input: { name: string; description?: string; username: string; kmsKeyId?: string; tags: Tags },
  ): Promise<SecretMetadata>;
}

export interface MetricQuery {
  id: string;
  namespace: string;
  metricName: string;
  dimensions: Record<string, string>;
  stat: string;
  periodSeconds: number;
}

export interface MetricResult {
  id: string;
  timestamps: string[];
  values: number[];
  status: 'Complete' | 'PartialData' | 'InternalError' | 'Forbidden';
}

export interface CloudWatchProvider {
  getMetricData(ctx: AwsContext, input: { queries: MetricQuery[]; startTime: Date; endTime: Date }): Promise<MetricResult[]>;
}

export interface RdsDatabase {
  id: string;
  arn: string;
  kind: 'INSTANCE' | 'CLUSTER';
  engine: string;
  engineVersion: string;
  status: string;
  endpoint?: string;
  port?: number;
  vpcId?: string;
  subnetIds: string[];
  securityGroupIds: string[];
  databaseName?: string;
  publiclyAccessible?: boolean;
}

export interface RdsProvider {
  listDatabases(ctx: AwsContext): Promise<RdsDatabase[]>;
}

/** Aggregate provider handed to domain services. */
export interface AwsProvider {
  readonly mode: 'real' | 'mock';
  redshift: RedshiftProvider;
  dataApi: DataApiProvider;
  iam: IamProvider;
  sts: StsProvider;
  s3: S3Provider;
  network: NetworkProvider;
  kms: KmsProvider;
  secrets: SecretsProvider;
  cloudWatch: CloudWatchProvider;
  rds: RdsProvider;
}
