/**
 * Safe SQL construction for statements the console generates. Identifiers are validated against
 * a strict allowlist and always double-quoted; literals are single-quoted with quotes doubled.
 * Values that cannot be represented safely are rejected rather than escaped.
 */
export class UnsafeSqlInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'UnsafeSqlInputError';
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,126}$/;
const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/;
const SECRET_ARN = /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@!-]{1,512}$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION = /^[a-z]{2}(-gov)?-[a-z]+-\d$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function quoteIdent(value: string, field = 'identifier'): string {
  if (!IDENTIFIER.test(value)) throw new UnsafeSqlInputError(field, `"${value.slice(0, 40)}" is not a valid identifier`);
  return `"${value}"`;
}

export function qualified(schema: string, table: string): string {
  return `${quoteIdent(schema, 'schema')}.${quoteIdent(table, 'table')}`;
}

export function quoteLiteral(value: string, field = 'value'): string {
  if (CONTROL.test(value.replace(/[\n\r\t]/g, ''))) throw new UnsafeSqlInputError(field, 'Value contains control characters');
  if (value.includes('\\')) throw new UnsafeSqlInputError(field, 'Backslashes are not supported in this value');
  return `'${value.replace(/'/g, "''")}'`;
}

export function roleArnLiteral(arn: string): string {
  if (!ROLE_ARN.test(arn)) throw new UnsafeSqlInputError('iamRoleArn', 'Invalid IAM role ARN');
  return `'${arn}'`;
}

export function secretArnLiteral(arn: string): string {
  if (!SECRET_ARN.test(arn)) throw new UnsafeSqlInputError('secretArn', 'Invalid secret ARN');
  return `'${arn}'`;
}

export function regionLiteral(region: string): string {
  if (!REGION.test(region)) throw new UnsafeSqlInputError('region', 'Invalid region');
  return `'${region}'`;
}

export function s3Uri(bucket: string, key: string, field = 'source'): string {
  if (!BUCKET.test(bucket) || bucket.includes('..')) throw new UnsafeSqlInputError(`${field}.bucket`, 'Invalid bucket name');
  if (CONTROL.test(key) || key.includes('\\')) throw new UnsafeSqlInputError(`${field}.key`, 'Invalid object key');
  return quoteLiteral(`s3://${bucket}/${key}`, field);
}
