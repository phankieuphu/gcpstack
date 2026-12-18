import type { OperationType } from '@redshift-console/api-contract';
import { deleteNamespace, deleteWorkgroup, restoreSnapshot } from './handlers/lifecycle';
import { provisionRedshift } from './handlers/provision';
import { createRdsIntegration, databaseAdmin, deleteRdsIntegration } from './handlers/sql-admin';
import { exportS3, importS3 } from './handlers/transfer';
import type { JobDefinition } from './types';

const DEFINITIONS: Record<OperationType, JobDefinition<never>> = {
  PROVISION_REDSHIFT: provisionRedshift as JobDefinition<never>,
  DELETE_WORKGROUP: deleteWorkgroup as JobDefinition<never>,
  DELETE_NAMESPACE: deleteNamespace as JobDefinition<never>,
  IMPORT_S3: importS3 as JobDefinition<never>,
  EXPORT_S3: exportS3 as JobDefinition<never>,
  RESTORE_SNAPSHOT: restoreSnapshot as JobDefinition<never>,
  DATABASE_ADMIN: databaseAdmin as JobDefinition<never>,
  CREATE_RDS_INTEGRATION: createRdsIntegration as JobDefinition<never>,
  DELETE_RDS_INTEGRATION: deleteRdsIntegration as JobDefinition<never>,
};

export function getJobDefinition(type: OperationType): JobDefinition<Record<string, unknown>> {
  const def = DEFINITIONS[type];
  if (!def) throw new Error(`Unknown operation type ${type}`);
  return def as unknown as JobDefinition<Record<string, unknown>>;
}
