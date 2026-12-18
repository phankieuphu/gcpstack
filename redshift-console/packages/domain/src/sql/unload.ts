import { qualified, quoteLiteral, regionLiteral, roleArnLiteral, s3Uri, UnsafeSqlInputError } from './identifiers';

export interface UnloadCommandInput {
  source: { type: 'TABLE'; schema: string; table: string } | { type: 'QUERY'; sql: string };
  bucket: string;
  /** Final prefix including the unique export suffix, ending with '/'. */
  prefix: string;
  format: 'CSV' | 'JSON' | 'PARQUET';
  iamRoleArn: string;
  includeHeader?: boolean;
  allowOverwrite?: boolean;
  bucketRegion?: string;
}

/** Appends a unique, operation-specific segment so exports never overwrite earlier output. */
export function uniqueExportPrefix(prefix: string, operationId: string): string {
  const base = prefix.replace(/^\/+/, '');
  const normalized = base === '' || base.endsWith('/') ? base : `${base}/`;
  return `${normalized}export-${operationId}/`;
}

export function buildUnloadCommand(input: UnloadCommandInput): string {
  let query: string;
  if (input.source.type === 'TABLE') query = `SELECT * FROM ${qualified(input.source.schema, input.source.table)}`;
  else {
    query = input.source.sql.trim().replace(/;\s*$/, '');
    if (!/^(select|with)\b/i.test(query)) throw new UnsafeSqlInputError('sourceSql', 'Export queries must start with SELECT or WITH');
    if (query.includes(';')) throw new UnsafeSqlInputError('sourceSql', 'Export queries must contain a single statement');
  }
  const parts = [`UNLOAD (${quoteLiteral(query, 'sourceSql')})`, `TO ${s3Uri(input.bucket, input.prefix, 'destination')}`, `IAM_ROLE ${roleArnLiteral(input.iamRoleArn)}`];
  if (input.format === 'CSV') {
    parts.push('FORMAT AS CSV');
    if (input.includeHeader) parts.push('HEADER');
  } else if (input.format === 'JSON') parts.push('FORMAT AS JSON');
  else parts.push('FORMAT AS PARQUET');
  parts.push('MANIFEST VERBOSE');
  if (input.allowOverwrite) parts.push('ALLOWOVERWRITE');
  if (input.bucketRegion) parts.push(`REGION ${regionLiteral(input.bucketRegion)}`);
  return parts.join('\n');
}
