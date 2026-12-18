/** Response DTOs. Field naming is camelCase, timestamps are ISO 8601 UTC strings. */
import type { ApplicationRole } from './permissions';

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

export type QueryStatusValue = 'SUBMITTED' | 'PICKED' | 'STARTED' | 'FINISHED' | 'FAILED' | 'ABORTED';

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

/** GET /health/ready — readiness plus deployment and worker status (see openapi HealthReady). */
export interface HealthReadyResponse {
  status: 'ready';
  revision: string;
  awsProviderMode: 'real' | 'mock';
  worker: { mode: 'embedded' | 'external'; status: 'OK' | 'STALLED'; stallThresholdSeconds: number };
}

export interface AuthMeResponse {
  user: UserIdentity;
  roles: ApplicationRole[];
  permissions: string[];
  accountPermissions: Record<string, string[]>;
  csrfToken: string;
}

export interface AwsAccountDto {
  id: string;
  accountNumber: string;
  alias?: string;
  roleArn: string;
  queryRoleArn?: string;
  status: 'ACTIVE' | 'UNVERIFIED' | 'ERROR' | 'DISABLED';
  defaultRegion?: string;
  regions: string[];
  lastValidatedAt?: string;
  createdAt: string;
}

export interface ValidateAccountResult {
  valid: boolean;
  accountId: string;
  assumedRoleArn?: string;
  message?: string;
  checkedAt: string;
}

export interface AwsRegionDto {
  code: string;
  name: string;
  enabled: boolean;
  serverlessSupported: boolean;
}

export interface OperationAccepted {
  operationId: string;
  status: OperationStatus;
  type: OperationType;
  submittedAt: string;
}

export interface OperationStepDto {
  name: string;
  status: string;
  message?: string;
  attempts: number;
  startedAt?: string;
  finishedAt?: string;
  awsRequestId?: string;
}

export interface OperationDto {
  id: string;
  status: OperationStatus;
  type: OperationType;
  resourceName?: string;
  currentStep?: string;
  steps: OperationStepDto[];
  canRetry: boolean;
  canCancel: boolean;
  completedResources?: Array<{ type: string; name: string; arn?: string }>;
  result?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
  updatedAt?: string;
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
  estimatedHourlyCost?: { minAmount: string; maxAmount: string; currency: string; assumptions: string[] };
}

export interface ConfirmationToken {
  confirmationId: string;
  expiresAt: string;
  resourceName: string;
  action: string;
  impactSummary: string[];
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
  requestId?: string;
  operationId?: string;
  ipAddress?: string;
  details?: Record<string, unknown>;
  createdAt: string;
}
