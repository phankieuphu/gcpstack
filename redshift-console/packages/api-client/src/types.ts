export interface ApiResponseMeta {
  requestId: string;
  timestamp: string;
  nextCursor?: string;
  observedAt?: string;
  /** The AWS inventory exceeded the server's INVENTORY_LIMIT; results cover only the first N items. */
  inventoryTruncated?: boolean;
}

export interface ApiResponse<T> {
  data: T;
  meta: ApiResponseMeta;
}

export interface ApiFieldError {
  field: string;
  code: string;
  message: string;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  fieldErrors?: ApiFieldError[];
  operationId?: string;
}

export interface ApiErrorEnvelope {
  error: ApiErrorBody;
  meta: {
    requestId: string;
    timestamp: string;
  };
}

export interface AwsScope {
  accountId: string;
  region: string;
}

export interface ListParams {
  limit?: number;
  cursor?: string;
  search?: string;
  sort?: string;
  order?: 'asc' | 'desc';
  status?: string;
  tagKey?: string;
  tagValue?: string;
}

export type NormalizedResourceStatus =
  | 'AVAILABLE'
  | 'CREATING'
  | 'MODIFYING'
  | 'DELETING'
  | 'DELETED'
  | 'FAILED'
  | 'INACTIVE'
  | 'UNKNOWN';

export type OperationStatus =
  | 'PENDING'
  | 'VALIDATING'
  | 'RUNNING'
  | 'RETRY_WAIT'
  | 'WAITING_FOR_AWS'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'PARTIALLY_FAILED'
  | 'CANCELLED';

export type ApplicationRole =
  | 'Administrator'
  | 'Infrastructure Operator'
  | 'Data Engineer'
  | 'Analyst'
  | 'Viewer'
  | 'Auditor';

export interface UserIdentity {
  id: string;
  email: string;
  displayName?: string;
  issuer: string;
  subject: string;
  status: 'ACTIVE' | 'DISABLED';
  organizationId: string;
  organizationName?: string;
}

export interface AuthMeResponse {
  user: UserIdentity;
  roles: ApplicationRole[];
  permissions: string[];
  accountPermissions: Record<string, string[]>;
  csrfToken?: string;
}

export interface AwsAccount {
  id: string;
  accountNumber: string;
  alias?: string;
  roleArn: string;
  queryRoleArn?: string;
  status: 'ACTIVE' | 'UNVERIFIED' | 'ERROR' | 'DISABLED';
  defaultRegion?: string;
  regions?: string[];
  lastValidatedAt?: string;
  createdAt: string;
}

export interface RegisterAwsAccountRequest {
  accountNumber: string;
  alias?: string;
  roleArn: string;
  /** Optional restricted role used for SQL execution (database-level read-only enforcement). */
  queryRoleArn?: string;
  externalId?: string;
  defaultRegion?: string;
  regions?: string[];
}

export interface ValidateAccountResult {
  valid: boolean;
  accountId: string;
  assumedRoleArn?: string;
  message?: string;
  checkedAt: string;
}

export interface AwsRegion {
  code: string;
  name: string;
  enabled: boolean;
  serverlessSupported: boolean;
}

export interface UserPreferences {
  defaultAccountId?: string;
  defaultRegion?: string;
  density?: 'comfortable' | 'compact';
  theme?: 'light' | 'dark';
  pageSize?: number;
  sqlEditorFontSize?: number;
  version?: number;
}

export interface DashboardSummary {
  namespaceCount: number;
  workgroupCount: number;
  activeOperationsCount: number;
  recentQueriesCount: number;
  totalBaseCapacityRpu: number;
  estimatedMonthlyCost?: {
    amount: string;
    currency: string;
    unavailableReason?: string;
  };
  healthStatus: 'HEALTHY' | 'DEGRADED' | 'ATTENTION_REQUIRED';
  recentOperations: Operation[];
  /** Counts cover only the first INVENTORY_LIMIT namespaces/workgroups. */
  inventoryTruncated?: boolean;
  alerts: Array<{
    id: string;
    severity: 'info' | 'warning' | 'error';
    title: string;
    message: string;
  }>;
}

export interface Namespace {
  name: string;
  namespaceArn?: string;
  namespaceId?: string;
  adminPasswordSecretArn?: string;
  databaseName: string;
  adminUsername: string;
  status: NormalizedResourceStatus;
  awsStatus: string;
  kmsKeyId?: string;
  encryptionMode?: 'AWS_MANAGED' | 'CUSTOMER_MANAGED';
  iamRoles: string[];
  defaultIamRoleArn?: string;
  logExports?: string[];
  tags?: Record<string, string>;
  createdAt: string;
}

export interface CreateNamespaceRequest {
  name: string;
  databaseName: string;
  adminUsername: string;
  credentialMode: 'AWS_MANAGED' | 'SECRETS_MANAGER';
  kmsKeyId?: string;
  iamRoleArns?: string[];
  defaultIamRoleArn?: string;
  logExports?: Array<'useractivitylog' | 'userlog' | 'connectionlog'>;
  tags?: Record<string, string>;
}

export interface UpdateNamespaceRequest {
  kmsKeyId?: string;
  defaultIamRoleArn?: string;
  logExports?: string[];
  tags?: Record<string, string>;
}

export interface Workgroup {
  name: string;
  workgroupArn?: string;
  workgroupId?: string;
  namespaceName: string;
  status: NormalizedResourceStatus;
  awsStatus: string;
  baseCapacity: number;
  maxCapacity?: number;
  publiclyAccessible: boolean;
  enhancedVpcRouting?: boolean;
  subnetIds?: string[];
  securityGroupIds?: string[];
  requireSsl?: boolean;
  port?: number;
  endpointAddress?: string;
  tags?: Record<string, string>;
  createdAt: string;
}

export interface CreateWorkgroupRequest {
  name: string;
  namespaceName: string;
  baseCapacity: number;
  maxCapacity?: number;
  subnetIds: string[];
  securityGroupIds: string[];
  publiclyAccessible?: boolean;
  enhancedVpcRouting?: boolean;
  requireSsl?: boolean;
  tags?: Record<string, string>;
  /** Explicit acknowledgment of billable capacity (required by the backend). */
  costAcknowledged: boolean;
}

export interface UpdateWorkgroupRequest {
  baseCapacity?: number;
  maxCapacity?: number;
  publiclyAccessible?: boolean;
  enhancedVpcRouting?: boolean;
  subnetIds?: string[];
  securityGroupIds?: string[];
  tags?: Record<string, string>;
  /** Required when the update increases base or maximum capacity. */
  costAcknowledged?: boolean;
}

export interface WorkgroupEndpoint {
  workgroupName: string;
  address: string;
  port: number;
  vpcEndpoints?: Array<{
    vpcEndpointId: string;
    vpcId: string;
    networkInterfaces?: Array<{
      availabilityZone: string;
      privateIpAddress: string;
      subnetId: string;
    }>;
  }>;
  jdbcUrl: string;
  odbcConnectionString?: string;
  databaseName?: string;
  publiclyAccessible?: boolean;
  requireSsl?: boolean;
}

export interface UsageLimit {
  id: string;
  arn?: string;
  resourceArn: string;
  usageType: 'serverless-compute' | 'cross-region-datasharing';
  amount: number;
  period: 'daily' | 'weekly' | 'monthly';
  breachAction: 'log' | 'emit-metric' | 'deactivate';
  createdAt?: string;
}

export interface CreateUsageLimitRequest {
  resourceArn: string;
  usageType: 'serverless-compute' | 'cross-region-datasharing';
  amount: number;
  period: 'daily' | 'weekly' | 'monthly';
  breachAction: 'log' | 'emit-metric' | 'deactivate';
}

export interface UpdateUsageLimitRequest {
  amount?: number;
  breachAction?: 'log' | 'emit-metric' | 'deactivate';
}

export interface ProvisioningRequest {
  namespace: {
    mode: 'CREATE' | 'REUSE';
    name: string;
    databaseName?: string;
    adminUsername?: string;
    credentialMode?: 'AWS_MANAGED' | 'SECRETS_MANAGER';
    secretArn?: string;
    iamRoleArns: string[];
    defaultIamRoleArn?: string;
  };
  workgroup: {
    name: string;
    baseCapacity: number;
    maxCapacity?: number;
    usageLimitRpuHours?: number;
    usageLimitPeriod?: 'daily' | 'weekly' | 'monthly';
    usageLimitBreachAction?: 'log' | 'emit-metric' | 'deactivate';
  };
  network: {
    vpcId: string;
    subnetIds: string[];
    securityGroupIds: string[];
    publiclyAccessible: boolean;
    enhancedVpcRouting?: boolean;
  };
  security: {
    encryptionMode: 'AWS_MANAGED' | 'CUSTOMER_MANAGED';
    kmsKeyId?: string;
    requireSsl: boolean;
    auditLogging: boolean;
  };
  tags: Record<string, string>;
  costAcknowledged: boolean;
}

export interface ValidationIssue {
  field?: string;
  code: string;
  message: string;
  remediation?: string;
}

export interface ProvisioningValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  estimatedHourlyCost?: {
    minAmount: string;
    maxAmount: string;
    currency: string;
    assumptions: string[];
  };
}

export interface OperationAccepted {
  operationId: string;
  status: OperationStatus;
  type: string;
  submittedAt: string;
  /** Present for POST /rds/integrations. */
  integrationId?: string;
}

export interface Snapshot {
  id: string;
  arn?: string;
  name: string;
  namespaceName: string;
  status: NormalizedResourceStatus;
  awsStatus: string;
  totalBackupSizeInMegaBytes?: number;
  retentionPeriodDays?: number;
  createdAt: string;
}

export interface CreateSnapshotRequest {
  name: string;
  namespaceName: string;
  retentionPeriodDays?: number;
}

export interface RecoveryPoint {
  id: string;
  namespaceName: string;
  workgroupName?: string;
  totalSizeInMegaBytes?: number;
  createdAt: string;
}

export interface RestorationRequest {
  sourceType: 'SNAPSHOT' | 'RECOVERY_POINT';
  sourceId: string;
  targetNamespaceName: string;
  /** Workgroup attached to the target namespace (required). */
  workgroupName: string;
  /** RESTORE_NAMESPACE confirmation; the client sends it as X-Confirmation-Id. */
  confirmationId?: string;
}

export interface IamRole {
  id: string;
  name: string;
  arn: string;
  description?: string;
  trustedByRedshift: boolean;
  hasS3Read?: boolean;
  hasS3Write?: boolean;
  attachedPolicies?: string[];
  trustPolicy?: unknown;
  createdAt: string;
}

export interface CreateIamRoleRequest {
  name: string;
  description?: string;
  policyArns: string[];
}

export interface IamPolicy {
  arn: string;
  name: string;
  description?: string;
  approvedTemplate?: boolean;
  scope?: string;
  createdAt?: string;
}

export interface CreateIamPolicyRequest {
  name: string;
  description?: string;
  templateId: 'S3_READ_ONLY' | 'S3_READ_WRITE' | 'KMS_DECRYPT';
  bucketArns?: string[];
  kmsKeyArns?: string[];
}

export interface IamValidationRequest {
  roleArn: string;
  requiredCapabilities: Array<'REDSHIFT_TRUST' | 'S3_READ' | 'S3_WRITE' | 'KMS_DECRYPT'>;
  bucketName?: string;
  kmsKeyId?: string;
}

export interface IamValidationResult {
  valid: boolean;
  roleArn: string;
  checks: Array<{
    capability: string;
    passed: boolean;
    message: string;
  }>;
}

export interface KmsKey {
  keyId: string;
  arn: string;
  alias?: string;
  description?: string;
  keyState: string;
  manager: 'AWS' | 'CUSTOMER';
}

export interface SecretMetadata {
  arn: string;
  name: string;
  description?: string;
  kmsKeyId?: string;
  lastRotatedAt?: string;
  createdAt: string;
}

export interface CreateSecretRequest {
  name: string;
  description?: string;
  username: string;
  kmsKeyId?: string;
}

export interface NamespaceSecuritySettings {
  namespaceName: string;
  encryptionMode: 'AWS_MANAGED' | 'CUSTOMER_MANAGED';
  kmsKeyId?: string;
  requireSsl: boolean;
  auditLogging: boolean;
  logExports: string[];
  iamAuthEnabled: boolean;
  managedAdminSecretArn?: string;
  workgroups?: unknown[];
}

export interface DatabasePrincipal {
  name: string;
  type: 'USER' | 'ROLE';
  namespaceName: string;
  readOnly?: boolean;
  grantedRoles?: string[];
  createdAt?: string;
}

export interface CreateDatabasePrincipalRequest {
  namespaceName: string;
  workgroupName?: string;
  name: string;
  type: 'USER' | 'ROLE';
  readOnly?: boolean;
}

export interface DatabaseGrantRequest {
  namespaceName: string;
  workgroupName?: string;
  action?: 'GRANT' | 'REVOKE';
  principalName: string;
  principalType: 'USER' | 'ROLE';
  schema: string;
  privileges: Array<'USAGE' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE'>;
}

export interface S3Bucket {
  name: string;
  region: string;
  encryptionType?: 'AES256' | 'aws:kms' | 'NONE';
  kmsKeyId?: string;
  publicAccessBlocked: boolean;
  enforceTls?: boolean;
  createdAt: string;
}

export interface CreateS3BucketRequest {
  name: string;
  encryptionType: 'AES256' | 'aws:kms';
  kmsKeyId?: string;
  blockPublicAccess: boolean;
}

export interface S3ObjectItem {
  key: string;
  isPrefix: boolean;
  sizeBytes?: number;
  lastModified?: string;
  storageClass?: string;
  eTag?: string;
  encryptionType?: string;
}

export interface InitiateUploadRequest {
  bucket: string;
  key: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * S3 presigned POST authorization. The browser must submit a multipart form to `uploadUrl`
 * containing every entry of `fields` followed by the file as the last field named `file`.
 */
export interface InitiateUploadResponse {
  uploadId: string;
  uploadUrl: string;
  method: 'POST';
  fields: Record<string, string>;
  expiresAt: string;
  maxBytes?: number;
}

export interface UploadCompletion {
  uploadId: string;
  status: string;
  bucket: string;
  key: string;
  sizeBytes?: number;
  encryption?: string;
  eTag?: string;
}

export interface DeleteObjectsResult {
  deleted: string[];
  errors: Array<{ key: string; code: string; message: string }>;
}

export interface S3BucketSecurity {
  bucket: string;
  encryptionType: 'AES256' | 'aws:kms';
  kmsKeyId?: string;
  blockPublicAccess: boolean;
  enforceTls: boolean;
}

export interface ImportRequest {
  workgroupName: string;
  database: string;
  target: {
    schema: string;
    table: string;
  };
  source: {
    bucket: string;
    key: string;
  };
  format: 'CSV' | 'JSON' | 'PARQUET';
  options?: {
    ignoreHeader?: number;
    delimiter?: string;
    quoteChar?: string;
    nullAs?: string;
    jsonPaths?: string;
    dateFormat?: string;
    timeFormat?: string;
    maxErrors?: number;
    emptyAsNull?: boolean;
    blanksAsNull?: boolean;
  };
  iamRoleArn: string;
}

export interface ExportRequest {
  workgroupName: string;
  database: string;
  sourceType: 'TABLE' | 'QUERY';
  sourceTable?: {
    schema: string;
    table: string;
  };
  sourceSql?: string;
  destination: {
    bucket: string;
    prefix: string;
  };
  format: 'CSV' | 'PARQUET' | 'JSON';
  includeHeader?: boolean;
  allowOverwrite?: boolean;
  iamRoleArn: string;
}

export interface Vpc {
  vpcId: string;
  name?: string;
  cidrBlock: string;
  state: string;
  isDefault: boolean;
  dnsHostnamesEnabled?: boolean;
  dnsSupportEnabled?: boolean;
}

export interface CreateVpcRequest {
  name: string;
  cidrBlock: string;
  enableDnsHostnames: boolean;
  enableDnsSupport: boolean;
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

export interface CreateSubnetRequest {
  vpcId: string;
  name: string;
  availabilityZone: string;
  cidrBlock: string;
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

export interface CreateSecurityGroupRequest {
  vpcId: string;
  groupName: string;
  description: string;
}

export interface AddSecurityGroupRuleRequest {
  direction: 'INGRESS' | 'EGRESS';
  protocol: string;
  fromPort: number;
  toPort: number;
  cidr?: string;
  referencedGroupId?: string;
  description?: string;
}

export interface NetworkValidationRequest {
  vpcId: string;
  subnetIds: string[];
  securityGroupIds: string[];
  publiclyAccessible: boolean;
}

export interface NetworkValidationResult {
  valid: boolean;
  checks: Array<{
    id: string;
    label: string;
    status: 'PASS' | 'WARN' | 'FAIL';
    message: string;
  }>;
  errors?: ValidationIssue[];
  warnings?: ValidationIssue[];
}

export interface RdsDatabase {
  id: string;
  arn: string;
  engine: 'postgres' | 'mysql' | 'aurora-postgresql' | 'aurora-mysql';
  engineVersion: string;
  status: string;
  endpoint: string;
  port: number;
  vpcId: string;
  federatedQuerySupported: boolean;
  kind?: string;
  databaseName?: string;
}

export interface RdsConnectionTestRequest {
  databaseId: string;
  secretArn: string;
  workgroupName: string;
}

/**
 * Result of the RDS prerequisite check. No authenticated database session is opened, so a passing
 * result never implies that the credentials or live connectivity were verified.
 */
export interface RdsConnectionTestResult {
  verification: 'PREREQUISITES_ONLY';
  prerequisitesMet: boolean;
  authenticationVerified: false;
  category?: 'PREREQUISITES_MET' | 'NETWORK' | 'AUTHENTICATION' | 'COMPATIBILITY';
  latencyMs?: number;
  message: string;
  checks?: unknown[];
}

export interface RdsIntegration {
  id: string;
  name: string;
  sourceArn: string;
  targetNamespaceName: string;
  secretArn: string;
  sourceEngine?: string;
  workgroupName?: string;
  database?: string;
  externalSchemaName?: string;
  iamRoleArn?: string;
  operationId?: string;
  type: 'FEDERATED_QUERY';
  status: NormalizedResourceStatus;
  awsStatus: string;
  createdAt: string;
}

export interface CreateRdsIntegrationRequest {
  name: string;
  sourceArn: string;
  targetNamespaceName: string;
  workgroupName?: string;
  database?: string;
  sourceDatabase?: string;
  secretArn: string;
  iamRoleArn?: string;
  externalSchemaName: string;
}

export interface ExecuteQueryRequest {
  workgroupName: string;
  database: string;
  authenticationMode: 'IAM' | 'SECRETS_MANAGER';
  secretArn?: string;
  sql: string;
}

export interface QuerySubmission {
  queryId: string;
  status: 'SUBMITTED' | 'PICKED' | 'STARTED' | 'FINISHED' | 'FAILED' | 'ABORTED';
}

export interface QueryStatus {
  queryId: string;
  statementId?: string;
  workgroupName: string;
  database: string;
  status: 'SUBMITTED' | 'PICKED' | 'STARTED' | 'FINISHED' | 'FAILED' | 'ABORTED';
  identityMode?: string;
  durationMs?: number;
  rowCount?: number;
  hasResultSet?: boolean;
  errorMessage?: string;
  submittedAt: string;
  finishedAt?: string;
}

export interface QueryResultColumn {
  name: string;
  type: string;
  nullable?: boolean;
}

export type QueryCellValue = string | number | boolean | null;

export interface QueryResultPage {
  columns: QueryResultColumn[];
  rows: QueryCellValue[][];
  rowCount: number;
  durationMs: number;
}

export interface QueryHistoryItem {
  id: string;
  workgroupName: string;
  database: string;
  sqlPreview: string;
  ownerId?: string;
  status: 'SUBMITTED' | 'PICKED' | 'STARTED' | 'FINISHED' | 'FAILED' | 'ABORTED';
  durationMs?: number;
  rowCount?: number;
  createdAt: string;
}

export interface SavedQuery {
  id: string;
  name: string;
  description?: string;
  workgroupName?: string;
  database?: string;
  sql: string;
  version: number;
  updatedAt: string;
  createdAt: string;
}

export interface CreateSavedQueryRequest {
  name: string;
  description?: string;
  workgroupName?: string;
  database?: string;
  sql: string;
}

export interface UpdateSavedQueryRequest {
  name?: string;
  description?: string | null;
  workgroupName?: string | null;
  database?: string | null;
  sql?: string;
  version: number;
}

export interface CatalogNode {
  id: string;
  name: string;
  type: 'DATABASE' | 'SCHEMA' | 'TABLE' | 'VIEW' | 'COLUMN';
  parentId?: string;
  dataType?: string;
  hasChildren?: boolean;
}

export interface MetricDataPoint {
  timestamp: string;
  value: number | null;
}

export interface MetricSeries {
  id: string;
  label: string;
  unit: string;
  resourceName: string;
  available: boolean;
  unavailableReason?: string;
  points: MetricDataPoint[];
}

export interface MetricsResponse {
  periodSeconds: number;
  startTime: string;
  endTime: string;
  series: MetricSeries[];
}

export interface CostEstimate {
  available: boolean;
  unavailableReason?: string;
  currency: string;
  estimatedMonthToDateAmount?: string;
  projectedMonthlyAmount?: string;
  assumptions: string[];
  breakdown: Array<{
    resourceName: string;
    category: string;
    rpuHours?: string;
    amount: string;
  }>;
  calculatedAt: string;
}

export interface OperationStep {
  name: string;
  status: OperationStatus;
  message?: string;
  attempts?: number;
  startedAt?: string;
  finishedAt?: string;
  awsRequestId?: string;
}

export interface Operation {
  id: string;
  status: OperationStatus;
  type: string;
  resourceName?: string;
  currentStep?: string;
  steps: OperationStep[];
  canRetry: boolean;
  canCancel: boolean;
  completedResources?: Array<{
    type: string;
    name: string;
    arn?: string;
    reused?: boolean;
  }>;
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt?: string;
}

export type OperationType =
  | 'PROVISION_REDSHIFT'
  | 'DELETE_WORKGROUP'
  | 'DELETE_NAMESPACE'
  | 'IMPORT_S3'
  | 'EXPORT_S3'
  | 'RESTORE_SNAPSHOT'
  | 'DATABASE_ADMIN'
  | 'CREATE_RDS_INTEGRATION'
  | 'DELETE_RDS_INTEGRATION';

export interface OperationListParams {
  limit?: number;
  cursor?: string;
  status?: OperationStatus | string;
  type?: OperationType | string;
}

export interface AuditLogQueryParams {
  limit?: number;
  cursor?: string;
  action?: string;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILURE';
  resourceRef?: string;
  actorId?: string;
  from?: string;
  to?: string;
}

export interface AuditLogEntry {
  id: string;
  actorId?: string;
  actorEmail?: string;
  action: string;
  resourceRef: string;
  outcome: 'SUCCESS' | 'DENIED' | 'FAILURE';
  accountId?: string;
  region?: string;
  operationId?: string;
  requestId?: string;
  ipAddress?: string;
  details?: Record<string, unknown>;
  createdAt: string;
}

export type ConfirmableAction =
  | 'DELETE_NAMESPACE'
  | 'DELETE_WORKGROUP'
  | 'DELETE_SNAPSHOT'
  | 'DELETE_S3_OBJECTS'
  | 'DELETE_SECURITY_GROUP_RULE'
  | 'DELETE_RDS_INTEGRATION'
  | 'RESTORE_NAMESPACE';

/**
 * `resourceName` identifies the reviewed target exactly as the backend resolves it:
 * namespace/workgroup/snapshot name, bucket name (with `keys`), `<groupId>/<ruleId>` for
 * security group rules, the integration id for RDS integrations, and the target namespace
 * name (with `sourceType`/`sourceId`) for restorations.
 */
export interface ConfirmationRequest {
  action: ConfirmableAction;
  resourceType?:
    | 'NAMESPACE'
    | 'WORKGROUP'
    | 'SNAPSHOT'
    | 'S3_OBJECT'
    | 'SECURITY_GROUP_RULE'
    | 'RDS_INTEGRATION';
  resourceName: string;
  confirmationText?: string;
  createFinalSnapshot?: boolean;
  finalSnapshotName?: string;
  keys?: string[];
  sourceType?: 'SNAPSHOT' | 'RECOVERY_POINT';
  sourceId?: string;
}

export interface ConfirmationToken {
  confirmationId: string;
  expiresAt: string;
  resourceName: string;
  action?: string;
  impactSummary: string[];
}
