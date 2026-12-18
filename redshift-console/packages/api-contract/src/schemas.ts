/**
 * Request schemas shared by the API (runtime validation) and clients (form validation).
 * Structural validation lives here and produces HTTP 400. Business rules that depend on AWS state
 * or policy (name availability, subnet/VPC compatibility, capacity policy...) are enforced by the
 * domain layer and produce HTTP 422.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// Primitive identifiers
// ---------------------------------------------------------------------------------------------
export const uuid = z.string().uuid();
export const regionCode = z.string().regex(/^[a-z]{2}(-gov)?-[a-z]+-\d$/, 'Must be an AWS region code such as us-east-1');
export const accountNumber = z.string().regex(/^\d{12}$/, 'Must be a 12-digit AWS account number');
export const iamRoleArn = z
  .string()
  .max(2048)
  .regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/, 'Must be an IAM role ARN');
export const iamPolicyArn = z
  .string()
  .max(2048)
  .regex(/^arn:aws[a-z-]*:iam::(\d{12}|aws):policy\/[A-Za-z0-9+=,.@_/-]{1,512}$/, 'Must be an IAM policy ARN');
export const secretArn = z
  .string()
  .max(2048)
  .regex(/^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]{1,512}$/, 'Must be a Secrets Manager secret ARN');
export const kmsKeyRef = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^(arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:(key|alias)\/[A-Za-z0-9/_-]+|[0-9a-f-]{36}|alias\/[A-Za-z0-9/_-]+)$/, 'Must be a KMS key ID, alias or ARN');
export const serverlessName = z
  .string()
  .min(3)
  .max(64)
  .regex(/^[a-z0-9-]+$/, 'Use 3-64 lowercase letters, digits and hyphens');
export const databaseIdentifier = z
  .string()
  .min(1)
  .max(127)
  .regex(/^[A-Za-z_][A-Za-z0-9_$]*$/, 'Use letters, digits, underscores or dollar signs, starting with a letter or underscore');
export const bucketName = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, 'Must be a valid S3 bucket name');
export const objectKey = z
  .string()
  .min(1)
  .max(1024)
  // eslint-disable-next-line no-control-regex
  .refine((k) => !/[\u0000-\u001f\u007f]/.test(k), 'Object keys must not contain control characters');
export const vpcId = z.string().regex(/^vpc-[0-9a-f]{8,17}$/, 'Must be a VPC ID');
export const subnetId = z.string().regex(/^subnet-[0-9a-f]{8,17}$/, 'Must be a subnet ID');
export const securityGroupId = z.string().regex(/^sg-[0-9a-f]{8,17}$/, 'Must be a security group ID');
export const cidrBlock = z
  .string()
  .regex(/^(\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/, 'Must be an IPv4 CIDR block')
  .refine((c) => {
    const [ip, bits] = c.split('/');
    return ip.split('.').every((o) => Number(o) <= 255) && Number(bits) <= 32;
  }, 'Must be an IPv4 CIDR block');
export const tagMap = z
  .record(z.string().min(1).max(128), z.string().max(256))
  .refine((t) => Object.keys(t).length <= 50, 'At most 50 tags are allowed')
  .refine((t) => Object.keys(t).every((k) => !k.toLowerCase().startsWith('aws:')), 'Tag keys must not start with "aws:"');

const intFromQuery = (min: number, max: number) =>
  z.preprocess((v) => (v === undefined || v === '' ? undefined : Number(v)), z.number().int().min(min).max(max));
const boolFromQuery = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());

// ---------------------------------------------------------------------------------------------
// Path and list parameters
// ---------------------------------------------------------------------------------------------
export const scopeParams = z.object({ accountId: uuid, region: regionCode });

export const listQuery = z.object({
  limit: intFromQuery(1, 100).optional(),
  cursor: z.string().max(4096).optional(),
  search: z.string().max(128).optional(),
  sort: z.string().max(64).regex(/^[A-Za-z]+$/).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  status: z.string().max(64).optional(),
  tagKey: z.string().max(128).optional(),
  tagValue: z.string().max(256).optional(),
});
export type ListQuery = z.infer<typeof listQuery>;

// ---------------------------------------------------------------------------------------------
// Accounts and preferences
// ---------------------------------------------------------------------------------------------
export const registerAccountRequest = z.object({
  accountNumber,
  alias: z.string().min(1).max(100).optional(),
  roleArn: iamRoleArn,
  queryRoleArn: iamRoleArn.optional(),
  externalId: z.string().min(2).max(1224).regex(/^[\w+=,.@:/-]+$/).optional(),
  defaultRegion: regionCode.optional(),
  regions: z.array(regionCode).min(1).max(30).optional(),
});

export const updatePreferencesRequest = z.object({
  defaultAccountId: uuid.nullable().optional(),
  defaultRegion: regionCode.nullable().optional(),
  density: z.enum(['comfortable', 'compact']).optional(),
  theme: z.enum(['light', 'dark']).optional(),
  pageSize: z.number().int().min(10).max(100).optional(),
  sqlEditorFontSize: z.number().int().min(10).max(32).optional(),
});

// ---------------------------------------------------------------------------------------------
// Redshift Serverless
// ---------------------------------------------------------------------------------------------
export const logExport = z.enum(['useractivitylog', 'userlog', 'connectionlog']);
export const credentialMode = z.enum(['AWS_MANAGED', 'SECRETS_MANAGER']);

export const createNamespaceRequest = z.object({
  name: serverlessName,
  databaseName: databaseIdentifier.max(64),
  adminUsername: databaseIdentifier.max(128),
  credentialMode,
  kmsKeyId: kmsKeyRef.optional(),
  iamRoleArns: z.array(iamRoleArn).max(50).optional(),
  defaultIamRoleArn: iamRoleArn.optional(),
  logExports: z.array(logExport).optional(),
  tags: tagMap.optional(),
});

export const updateNamespaceRequest = z
  .object({
    kmsKeyId: kmsKeyRef.optional(),
    defaultIamRoleArn: iamRoleArn.optional(),
    logExports: z.array(logExport).optional(),
    tags: tagMap.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'At least one field must be provided');

export const createWorkgroupRequest = z.object({
  name: serverlessName,
  namespaceName: serverlessName,
  baseCapacity: z.number().int(),
  maxCapacity: z.number().int().optional(),
  subnetIds: z.array(subnetId).min(1).max(32),
  securityGroupIds: z.array(securityGroupId).min(1).max(32),
  publiclyAccessible: z.boolean().default(false),
  enhancedVpcRouting: z.boolean().optional(),
  requireSsl: z.boolean().default(true),
  tags: tagMap.optional(),
  costAcknowledged: z.boolean(),
});

export const updateWorkgroupRequest = z
  .object({
    baseCapacity: z.number().int().optional(),
    maxCapacity: z.number().int().optional(),
    publiclyAccessible: z.boolean().optional(),
    enhancedVpcRouting: z.boolean().optional(),
    subnetIds: z.array(subnetId).min(1).max(32).optional(),
    securityGroupIds: z.array(securityGroupId).min(1).max(32).optional(),
    tags: tagMap.optional(),
    costAcknowledged: z.boolean().optional(),
  })
  .refine((v) => Object.entries(v).some(([k, x]) => k !== 'costAcknowledged' && x !== undefined), 'At least one field must be provided');

export const usageLimitPeriod = z.enum(['daily', 'weekly', 'monthly']);
export const usageLimitBreachAction = z.enum(['log', 'emit-metric', 'deactivate']);

export const createUsageLimitRequest = z.object({
  resourceArn: z.string().regex(/^arn:aws[a-z-]*:redshift-serverless:[a-z0-9-]+:\d{12}:workgroup\/[A-Za-z0-9-]+$/, 'Must be a workgroup ARN'),
  usageType: z.enum(['serverless-compute', 'cross-region-datasharing']),
  amount: z.number().int().min(1).max(1_000_000),
  period: usageLimitPeriod.default('monthly'),
  breachAction: usageLimitBreachAction.default('log'),
});

export const updateUsageLimitRequest = z
  .object({
    amount: z.number().int().min(1).max(1_000_000).optional(),
    breachAction: usageLimitBreachAction.optional(),
  })
  .refine((v) => v.amount !== undefined || v.breachAction !== undefined, 'At least one field must be provided');

export const provisioningRequest = z.object({
  namespace: z.object({
    mode: z.enum(['CREATE', 'REUSE']),
    name: serverlessName,
    databaseName: databaseIdentifier.max(64).optional(),
    adminUsername: databaseIdentifier.max(128).optional(),
    credentialMode: credentialMode.optional(),
    secretArn: secretArn.optional(),
    iamRoleArns: z.array(iamRoleArn).max(50).default([]),
    defaultIamRoleArn: iamRoleArn.optional(),
  }),
  workgroup: z.object({
    name: serverlessName,
    baseCapacity: z.number().int(),
    maxCapacity: z.number().int().optional(),
    usageLimitRpuHours: z.number().int().min(1).max(1_000_000).optional(),
    usageLimitPeriod: usageLimitPeriod.optional(),
    usageLimitBreachAction: usageLimitBreachAction.optional(),
  }),
  network: z.object({
    vpcId,
    subnetIds: z.array(subnetId).min(1).max(32),
    securityGroupIds: z.array(securityGroupId).min(1).max(32),
    publiclyAccessible: z.boolean().default(false),
    enhancedVpcRouting: z.boolean().optional(),
  }),
  security: z.object({
    encryptionMode: z.enum(['AWS_MANAGED', 'CUSTOMER_MANAGED']).default('AWS_MANAGED'),
    kmsKeyId: kmsKeyRef.optional(),
    requireSsl: z.boolean().default(true),
    auditLogging: z.boolean().default(true),
  }),
  tags: tagMap.default({}),
  costAcknowledged: z.boolean(),
});
export type ProvisioningRequest = z.infer<typeof provisioningRequest>;

export const createSnapshotRequest = z.object({
  name: serverlessName.or(z.string().regex(/^[a-z][a-z0-9-]{0,254}$/)),
  namespaceName: serverlessName,
  retentionPeriodDays: z.number().int().min(1).max(3653).optional(),
});

export const restorationRequest = z.object({
  sourceType: z.enum(['SNAPSHOT', 'RECOVERY_POINT']),
  sourceId: z.string().min(1).max(512),
  targetNamespaceName: serverlessName,
  workgroupName: serverlessName,
  confirmationId: uuid.optional(),
});

// ---------------------------------------------------------------------------------------------
// IAM and security
// ---------------------------------------------------------------------------------------------
export const createIamRoleRequest = z.object({
  name: z.string().min(1).max(64).regex(/^[A-Za-z0-9+=,.@_-]+$/),
  description: z.string().max(1000).optional(),
  policyArns: z.array(iamPolicyArn).max(10).default([]),
});

export const createIamPolicyRequest = z.object({
  name: z.string().min(1).max(128).regex(/^[A-Za-z0-9+=,.@_-]+$/),
  description: z.string().max(1000).optional(),
  templateId: z.enum(['S3_READ_ONLY', 'S3_READ_WRITE', 'KMS_DECRYPT']),
  bucketArns: z.array(z.string().regex(/^arn:aws[a-z-]*:s3:::[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](\/[^*]*)?$/)).max(20).optional(),
  kmsKeyArns: z.array(z.string().regex(/^arn:aws[a-z-]*:kms:/)).max(20).optional(),
});

export const iamValidationRequest = z.object({
  roleArn: iamRoleArn,
  requiredCapabilities: z.array(z.enum(['REDSHIFT_TRUST', 'S3_READ', 'S3_WRITE', 'KMS_DECRYPT'])).min(1),
  bucketName: bucketName.optional(),
  kmsKeyId: kmsKeyRef.optional(),
});

export const updateNamespaceRolesRequest = z.object({
  iamRoleArns: z.array(iamRoleArn).max(50),
  defaultIamRoleArn: iamRoleArn.optional(),
});

export const createSecretRequest = z.object({
  name: z.string().min(1).max(512).regex(/^[A-Za-z0-9/_+=.@-]+$/),
  description: z.string().max(2048).optional(),
  username: databaseIdentifier.max(128),
  kmsKeyId: kmsKeyRef.optional(),
});

export const updateSecuritySettingsRequest = z
  .object({
    encryptionMode: z.enum(['AWS_MANAGED', 'CUSTOMER_MANAGED']).optional(),
    kmsKeyId: kmsKeyRef.optional(),
    requireSsl: z.boolean().optional(),
    auditLogging: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'At least one field must be provided');

export const principalsQuery = z.object({ namespaceName: serverlessName, workgroupName: serverlessName.optional() });

export const createDatabasePrincipalRequest = z.object({
  namespaceName: serverlessName,
  workgroupName: serverlessName.optional(),
  name: databaseIdentifier.max(127),
  type: z.enum(['USER', 'ROLE']),
  readOnly: z.boolean().optional(),
});

export const databaseGrantRequest = z.object({
  namespaceName: serverlessName,
  workgroupName: serverlessName.optional(),
  principalName: databaseIdentifier.max(127),
  principalType: z.enum(['USER', 'ROLE']),
  schema: databaseIdentifier,
  privileges: z.array(z.enum(['USAGE', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE'])).min(1),
  action: z.enum(['GRANT', 'REVOKE']).default('GRANT'),
});

// ---------------------------------------------------------------------------------------------
// S3 and data movement
// ---------------------------------------------------------------------------------------------
export const createBucketRequest = z.object({
  name: bucketName,
  encryptionType: z.enum(['AES256', 'aws:kms']).default('AES256'),
  kmsKeyId: kmsKeyRef.optional(),
  blockPublicAccess: z.boolean().default(true),
  tags: tagMap.optional(),
});

export const listObjectsQuery = z.object({
  prefix: z.string().max(1024).optional(),
  cursor: z.string().max(4096).optional(),
  limit: intFromQuery(1, 1000).optional(),
});

export const initiateUploadRequest = z.object({
  bucket: bucketName,
  key: objectKey,
  contentType: z.string().min(1).max(255).regex(/^[\w.+-]+\/[\w.+-]+$/),
  sizeBytes: z.number().int().min(1),
});

export const deleteObjectsRequest = z.object({
  bucket: bucketName,
  keys: z.array(objectKey).min(1).max(1000),
  confirmationId: uuid.optional(),
});

export const updateBucketSecurityRequest = z
  .object({
    encryptionType: z.enum(['AES256', 'aws:kms']).optional(),
    kmsKeyId: kmsKeyRef.optional(),
    blockPublicAccess: z.boolean().optional(),
    enforceTls: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'At least one field must be provided');

export const importRequest = z.object({
  workgroupName: serverlessName,
  database: databaseIdentifier,
  target: z.object({ schema: databaseIdentifier, table: databaseIdentifier }),
  source: z.object({ bucket: bucketName, key: objectKey }),
  format: z.enum(['CSV', 'JSON', 'PARQUET']),
  options: z
    .object({
      ignoreHeader: z.number().int().min(0).max(100).optional(),
      delimiter: z.string().length(1).optional(),
      quoteChar: z.string().length(1).optional(),
      nullAs: z.string().max(32).optional(),
      jsonPaths: z.string().max(1100).optional(),
      dateFormat: z.string().max(64).optional(),
      timeFormat: z.string().max(64).optional(),
      maxErrors: z.number().int().min(0).max(100000).optional(),
      emptyAsNull: z.boolean().optional(),
      blanksAsNull: z.boolean().optional(),
    })
    .default({}),
  iamRoleArn,
});
export type ImportRequest = z.infer<typeof importRequest>;

export const exportRequest = z
  .object({
    workgroupName: serverlessName,
    database: databaseIdentifier,
    sourceType: z.enum(['TABLE', 'QUERY']),
    sourceTable: z.object({ schema: databaseIdentifier, table: databaseIdentifier }).optional(),
    sourceSql: z.string().min(1).max(60000).optional(),
    destination: z.object({ bucket: bucketName, prefix: z.string().max(512).default('') }),
    format: z.enum(['CSV', 'PARQUET', 'JSON']),
    includeHeader: z.boolean().default(true),
    allowOverwrite: z.boolean().default(false),
    iamRoleArn,
  })
  .refine((v) => (v.sourceType === 'TABLE' ? !!v.sourceTable : !!v.sourceSql), {
    message: 'sourceTable is required for TABLE exports and sourceSql for QUERY exports',
    path: ['sourceType'],
  });
export type ExportRequest = z.infer<typeof exportRequest>;

// ---------------------------------------------------------------------------------------------
// Networking and RDS
// ---------------------------------------------------------------------------------------------
export const createVpcRequest = z.object({
  name: z.string().min(1).max(255),
  cidrBlock,
  enableDnsHostnames: z.boolean().default(true),
  enableDnsSupport: z.boolean().default(true),
});

export const createSubnetRequest = z.object({
  vpcId,
  name: z.string().min(1).max(255),
  availabilityZone: z.string().regex(/^[a-z]{2}(-gov)?-[a-z]+-\d[a-z]$/),
  cidrBlock,
  isPublic: z.boolean().default(false),
});

export const createSecurityGroupRequest = z.object({
  vpcId,
  groupName: z.string().min(1).max(255).regex(/^[A-Za-z0-9 ._\-:/()#,@[\]+=&;{}!$*]+$/),
  description: z.string().min(1).max(255),
});

export const addSecurityGroupRuleRequest = z
  .object({
    direction: z.enum(['INGRESS', 'EGRESS']),
    protocol: z.enum(['tcp', 'udp', 'icmp', '-1']),
    fromPort: z.number().int().min(-1).max(65535),
    toPort: z.number().int().min(-1).max(65535),
    cidr: cidrBlock.optional(),
    referencedGroupId: securityGroupId.optional(),
    description: z.string().max(255).optional(),
  })
  .refine((r) => !!r.cidr !== !!r.referencedGroupId, { message: 'Specify exactly one of cidr or referencedGroupId', path: ['cidr'] })
  .refine((r) => r.fromPort <= r.toPort, { message: 'fromPort must not exceed toPort', path: ['fromPort'] });

export const networkValidationRequest = z.object({
  vpcId,
  subnetIds: z.array(subnetId).min(1).max(32),
  securityGroupIds: z.array(securityGroupId).min(1).max(32),
  publiclyAccessible: z.boolean().default(false),
});

export const rdsConnectionTestRequest = z.object({
  databaseId: z.string().min(1).max(255),
  secretArn,
  workgroupName: serverlessName,
});

export const createRdsIntegrationRequest = z.object({
  name: z.string().min(1).max(128),
  sourceArn: z.string().regex(/^arn:aws[a-z-]*:rds:[a-z0-9-]+:\d{12}:(db|cluster):[A-Za-z0-9-]+$/),
  targetNamespaceName: serverlessName,
  workgroupName: serverlessName.optional(),
  database: databaseIdentifier.optional(),
  sourceDatabase: databaseIdentifier.optional(),
  secretArn,
  iamRoleArn: iamRoleArn.optional(),
  externalSchemaName: databaseIdentifier,
});

// ---------------------------------------------------------------------------------------------
// SQL, monitoring and operations
// ---------------------------------------------------------------------------------------------
export const MAX_SQL_LENGTH = 100_000;

export const executeQueryRequest = z
  .object({
    workgroupName: serverlessName,
    database: databaseIdentifier,
    authenticationMode: z.enum(['IAM', 'SECRETS_MANAGER']).default('IAM'),
    secretArn: secretArn.optional(),
    sql: z.string().min(1).max(MAX_SQL_LENGTH),
  })
  .refine((q) => q.authenticationMode !== 'SECRETS_MANAGER' || !!q.secretArn, {
    message: 'secretArn is required for SECRETS_MANAGER authentication',
    path: ['secretArn'],
  })
  .refine((q) => q.authenticationMode !== 'IAM' || q.secretArn === undefined, {
    message: 'secretArn is not allowed for IAM authentication',
    path: ['secretArn'],
  });
export type ExecuteQueryRequest = z.infer<typeof executeQueryRequest>;

export const resultsQuery = z.object({ cursor: z.string().max(4096).optional() });

export const historyQuery = z.object({
  limit: intFromQuery(1, 100).optional(),
  cursor: z.string().max(4096).optional(),
  status: z.enum(['SUBMITTED', 'PICKED', 'STARTED', 'FINISHED', 'FAILED', 'ABORTED']).optional(),
  allUsers: boolFromQuery.optional(),
});

export const createSavedQueryRequest = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  workgroupName: serverlessName.optional(),
  database: databaseIdentifier.optional(),
  sql: z.string().min(1).max(MAX_SQL_LENGTH),
});

export const updateSavedQueryRequest = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).nullable().optional(),
  workgroupName: serverlessName.nullable().optional(),
  database: databaseIdentifier.nullable().optional(),
  sql: z.string().min(1).max(MAX_SQL_LENGTH).optional(),
  version: z.number().int().min(1),
});

export const catalogQuery = z.object({
  workgroupName: serverlessName,
  database: databaseIdentifier.optional(),
  schema: databaseIdentifier.optional(),
  table: databaseIdentifier.optional(),
  cursor: z.string().max(4096).optional(),
});

export const METRIC_NAMES = ['ComputeCapacity', 'ComputeSeconds', 'QueriesCompleted', 'QueriesFailed', 'QueryDuration', 'DatabaseConnections', 'DataStorage'] as const;

export const metricsQuery = z.object({
  workgroupName: serverlessName.optional(),
  metrics: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(',').map((m) => m.trim()).filter(Boolean) : undefined))
    .pipe(z.array(z.enum(METRIC_NAMES)).max(METRIC_NAMES.length).optional()),
  startTime: z.string().datetime({ offset: true }).optional(),
  endTime: z.string().datetime({ offset: true }).optional(),
  periodSeconds: intFromQuery(60, 86400).optional(),
});

export const costEstimateQuery = z.object({ workgroupName: serverlessName.optional() });

export const operationsQuery = z.object({
  limit: intFromQuery(1, 100).optional(),
  cursor: z.string().max(4096).optional(),
  status: z.string().max(32).optional(),
  type: z.string().max(64).optional(),
});

export const auditQuery = z.object({
  limit: intFromQuery(1, 200).optional(),
  cursor: z.string().max(4096).optional(),
  action: z.string().max(128).optional(),
  outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']).optional(),
  resourceRef: z.string().max(2048).optional(),
  actorId: uuid.optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

export const CONFIRMABLE_ACTIONS = {
  DELETE_NAMESPACE: 'NAMESPACE',
  DELETE_WORKGROUP: 'WORKGROUP',
  DELETE_SNAPSHOT: 'SNAPSHOT',
  DELETE_S3_OBJECTS: 'S3_OBJECT',
  DELETE_SECURITY_GROUP_RULE: 'SECURITY_GROUP_RULE',
  DELETE_RDS_INTEGRATION: 'RDS_INTEGRATION',
  RESTORE_NAMESPACE: 'NAMESPACE',
} as const;
export type ConfirmableAction = keyof typeof CONFIRMABLE_ACTIONS;

export const confirmationRequest = z
  .object({
    action: z.enum(Object.keys(CONFIRMABLE_ACTIONS) as [ConfirmableAction, ...ConfirmableAction[]]),
    resourceType: z.enum(['NAMESPACE', 'WORKGROUP', 'SNAPSHOT', 'S3_OBJECT', 'SECURITY_GROUP_RULE', 'RDS_INTEGRATION']).optional(),
    /** The resource name typed by the user. Must exactly match the target resource. */
    resourceName: z.string().min(1).max(1024),
    /** Optional explicit typed confirmation; when present it must equal resourceName. */
    confirmationText: z.string().max(1024).optional(),
    createFinalSnapshot: z.boolean().optional(),
    finalSnapshotName: z.string().regex(/^[a-z][a-z0-9-]{0,254}$/).optional(),
    /** S3 object keys for DELETE_S3_OBJECTS (resourceName is the bucket). */
    keys: z.array(objectKey).min(1).max(1000).optional(),
    /** Restoration source for RESTORE_NAMESPACE. */
    sourceType: z.enum(['SNAPSHOT', 'RECOVERY_POINT']).optional(),
    sourceId: z.string().max(512).optional(),
  })
  .refine((c) => !c.resourceType || CONFIRMABLE_ACTIONS[c.action] === c.resourceType, {
    message: 'resourceType does not match action',
    path: ['resourceType'],
  })
  .refine((c) => c.confirmationText === undefined || c.confirmationText === c.resourceName, {
    message: 'Type the exact resource name to confirm',
    path: ['confirmationText'],
  })
  .refine((c) => c.action !== 'DELETE_S3_OBJECTS' || !!c.keys, { message: 'keys are required', path: ['keys'] })
  .refine((c) => c.action !== 'RESTORE_NAMESPACE' || (!!c.sourceType && !!c.sourceId), {
    message: 'sourceType and sourceId are required',
    path: ['sourceId'],
  })
  .refine((c) => !c.createFinalSnapshot || !!c.finalSnapshotName, {
    message: 'finalSnapshotName is required when createFinalSnapshot is true',
    path: ['finalSnapshotName'],
  });
export type ConfirmationRequest = z.infer<typeof confirmationRequest>;
