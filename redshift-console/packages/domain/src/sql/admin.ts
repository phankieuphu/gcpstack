import { quoteIdent, quoteLiteral, roleArnLiteral, secretArnLiteral, UnsafeSqlInputError } from './identifiers';

export type Privilege = 'USAGE' | 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'CREATE';

const RESERVED_PRINCIPALS = new Set(['public', 'rdsdb', 'rdsadmin', 'sys:superuser', 'admin']);

export function buildCreatePrincipal(name: string, type: 'USER' | 'ROLE'): string {
  if (RESERVED_PRINCIPALS.has(name.toLowerCase())) throw new UnsafeSqlInputError('name', `"${name}" is reserved`);
  // Users are created without a password: they authenticate through IAM (GetCredentials/IAM:).
  return type === 'USER' ? `CREATE USER ${quoteIdent(name, 'name')} PASSWORD DISABLE` : `CREATE ROLE ${quoteIdent(name, 'name')}`;
}

/**
 * Builds GRANT/REVOKE statements for a schema. USAGE and CREATE apply to the schema; table
 * privileges apply to all current tables in the schema.
 */
export function buildSchemaGrants(input: {
  action: 'GRANT' | 'REVOKE';
  principalName: string;
  principalType: 'USER' | 'ROLE';
  schema: string;
  privileges: Privilege[];
}): string[] {
  const principal = `${input.principalType === 'ROLE' ? 'ROLE ' : ''}${quoteIdent(input.principalName, 'principalName')}`;
  const schema = quoteIdent(input.schema, 'schema');
  const prep = input.action === 'GRANT' ? 'TO' : 'FROM';
  const schemaPrivs = input.privileges.filter((p) => p === 'USAGE' || p === 'CREATE');
  const tablePrivs = input.privileges.filter((p) => p !== 'USAGE' && p !== 'CREATE');
  const out: string[] = [];
  if (schemaPrivs.length) out.push(`${input.action} ${[...new Set(schemaPrivs)].join(', ')} ON SCHEMA ${schema} ${prep} ${principal}`);
  if (tablePrivs.length) out.push(`${input.action} ${[...new Set(tablePrivs)].join(', ')} ON ALL TABLES IN SCHEMA ${schema} ${prep} ${principal}`);
  return out;
}

export function buildCreateExternalSchema(input: {
  schemaName: string;
  engine: string;
  sourceDatabase: string;
  endpoint: string;
  port: number;
  iamRoleArn: string;
  secretArn: string;
}): string {
  const kind = /mysql/i.test(input.engine) ? 'MYSQL' : /postgres/i.test(input.engine) ? 'POSTGRES' : undefined;
  if (!kind) throw new UnsafeSqlInputError('sourceArn', `Engine ${input.engine} is not supported for federated queries`);
  if (!/^[a-z0-9.-]{1,253}$/i.test(input.endpoint)) throw new UnsafeSqlInputError('endpoint', 'Invalid endpoint');
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new UnsafeSqlInputError('port', 'Invalid port');
  return [
    // No IF NOT EXISTS: an existing schema must make creation fail so the console never adopts
    // (and later drops) a schema it did not create.
    `CREATE EXTERNAL SCHEMA ${quoteIdent(input.schemaName, 'externalSchemaName')}`,
    `FROM ${kind}`,
    `DATABASE ${quoteLiteral(input.sourceDatabase, 'sourceDatabase')}${kind === 'POSTGRES' ? ` SCHEMA 'public'` : ''}`,
    `URI ${quoteLiteral(input.endpoint, 'endpoint')} PORT ${input.port}`,
    `IAM_ROLE ${roleArnLiteral(input.iamRoleArn)}`,
    `SECRET_ARN ${secretArnLiteral(input.secretArn)}`,
  ].join('\n');
}

/** Reads the catalog entry used to re-validate an external schema before it is dropped. */
export function buildDescribeExternalSchema(schemaName: string): string {
  quoteIdent(schemaName, 'externalSchemaName');
  return `SELECT databasename, esoptions FROM svv_external_schemas WHERE schemaname = ${quoteLiteral(schemaName.toLowerCase(), 'externalSchemaName')}`;
}

export function buildDropExternalSchema(schemaName: string): string {
  return `DROP SCHEMA ${quoteIdent(schemaName, 'externalSchemaName')}`;
}
