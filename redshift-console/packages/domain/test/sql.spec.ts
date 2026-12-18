import { describe, expect, it } from 'vitest';
import {
  buildCopyCommand,
  buildCopyManifest,
  copyManifestKey,
  buildCreateExternalSchema,
  buildCreatePrincipal,
  buildDescribeExternalSchema,
  buildDropExternalSchema,
  buildSchemaGrants,
  buildUnloadCommand,
  importFormatMatchesKey,
  qualified,
  quoteIdent,
  quoteLiteral,
  uniqueExportPrefix,
  UnsafeSqlInputError,
} from '../src';

const ROLE = 'arn:aws:iam::123456789012:role/RedshiftDataRole';

describe('identifier and literal quoting', () => {
  it('quotes safe identifiers and rejects injection attempts', () => {
    expect(qualified('public', 'orders')).toBe('"public"."orders"');
    for (const bad of ['orders"; DROP TABLE x; --', 'a b', '1abc', '', 'x'.repeat(200)]) expect(() => quoteIdent(bad)).toThrow(UnsafeSqlInputError);
  });
  it('doubles single quotes and rejects backslashes/control characters', () => {
    expect(quoteLiteral("O'Brien")).toBe("'O''Brien'");
    expect(() => quoteLiteral('a\\b')).toThrow(UnsafeSqlInputError);
    expect(() => quoteLiteral('a\u0000b')).toThrow(UnsafeSqlInputError);
  });
});

describe('buildCopyCommand', () => {
  it('reads an exact-object manifest instead of a key prefix when manifestKey is set', () => {
    const sql = buildCopyCommand({ schema: 'public', table: 'orders', bucket: 'analytics-import-example', key: 'samples/orders.csv', format: 'CSV', iamRoleArn: ROLE, manifestKey: copyManifestKey('201fa133-4e1c-4344-9218-f762f276ac20') });
    expect(sql.split('\n').slice(0, 4)).toEqual([
      'COPY "public"."orders"',
      "FROM 's3://analytics-import-example/.redshift-console/manifests/201fa133-4e1c-4344-9218-f762f276ac20.manifest'",
      `IAM_ROLE '${ROLE}'`,
      'MANIFEST',
    ]);
    expect(JSON.parse(buildCopyManifest('analytics-import-example', 'samples/orders.csv', 42))).toEqual({
      entries: [{ url: 's3://analytics-import-example/samples/orders.csv', mandatory: true, meta: { content_length: 42 } }],
    });
    expect(() => copyManifestKey('../x')).toThrow();
  });

  it('builds a CSV COPY with validated options', () => {
    const sql = buildCopyCommand({ schema: 'public', table: 'orders', bucket: 'analytics-import-example', key: 'samples/orders.csv', format: 'CSV', iamRoleArn: ROLE, options: { ignoreHeader: 1, delimiter: ',', maxErrors: 0, dateFormat: 'auto' } });
    expect(sql).toBe(
      [
        'COPY "public"."orders"',
        "FROM 's3://analytics-import-example/samples/orders.csv'",
        `IAM_ROLE '${ROLE}'`,
        'FORMAT AS CSV',
        "DELIMITER ','",
        'IGNOREHEADER 1',
        "DATEFORMAT 'auto'",
        'MAXERROR 0',
      ].join('\n'),
    );
  });

  it('escapes quotes in object keys and adds REGION for cross-region buckets', () => {
    const sql = buildCopyCommand({ schema: 's', table: 't', bucket: 'bkt-1', key: "it's.csv", format: 'CSV', iamRoleArn: ROLE, bucketRegion: 'eu-west-1' });
    expect(sql).toContain("'s3://bkt-1/it''s.csv'");
    expect(sql).toContain("REGION 'eu-west-1'");
  });

  it('supports JSON auto and jsonpaths, Parquet without options', () => {
    expect(buildCopyCommand({ schema: 's', table: 't', bucket: 'bkt-1', key: 'a.json', format: 'JSON', iamRoleArn: ROLE })).toContain("FORMAT AS JSON 'auto'");
    expect(buildCopyCommand({ schema: 's', table: 't', bucket: 'bkt-1', key: 'a.json', format: 'JSON', iamRoleArn: ROLE, options: { jsonPaths: 's3://bkt-1/paths.json' } })).toContain("FORMAT AS JSON 's3://bkt-1/paths.json'");
    expect(buildCopyCommand({ schema: 's', table: 't', bucket: 'bkt-1', key: 'a.parquet', format: 'PARQUET', iamRoleArn: ROLE })).toContain('FORMAT AS PARQUET');
    expect(() => buildCopyCommand({ schema: 's', table: 't', bucket: 'bkt-1', key: 'a.parquet', format: 'PARQUET', iamRoleArn: ROLE, options: { delimiter: ',' } })).toThrow(UnsafeSqlInputError);
  });

  it('rejects unsafe options and role ARNs', () => {
    const base = { schema: 's', table: 't', bucket: 'bkt-1', key: 'k.csv', format: 'CSV' as const, iamRoleArn: ROLE };
    expect(() => buildCopyCommand({ ...base, options: { delimiter: "'" } })).toThrow(/Delimiter/);
    expect(() => buildCopyCommand({ ...base, options: { dateFormat: "x'; DROP" } })).toThrow(UnsafeSqlInputError);
    expect(() => buildCopyCommand({ ...base, iamRoleArn: "arn:aws:iam::123456789012:role/x' --" })).toThrow(UnsafeSqlInputError);
    expect(() => buildCopyCommand({ ...base, bucket: 'Bad_Bucket' })).toThrow(UnsafeSqlInputError);
    expect(() => buildCopyCommand({ ...base, options: { jsonPaths: 'http://x' } })).not.toThrow(); // ignored for CSV
  });

  it('checks object extensions against the format', () => {
    expect(importFormatMatchesKey('CSV', 'a/b.csv.gz')).toBe(true);
    expect(importFormatMatchesKey('JSON', 'a/b.csv')).toBe(false);
    expect(importFormatMatchesKey('PARQUET', 'x.parquet')).toBe(true);
  });
});

describe('buildUnloadCommand', () => {
  it('unloads a table to a unique prefix with a manifest, never overwriting by default', () => {
    const prefix = uniqueExportPrefix('exports/daily', 'op-1');
    expect(prefix).toBe('exports/daily/export-op-1/');
    const sql = buildUnloadCommand({ source: { type: 'TABLE', schema: 'public', table: 'orders' }, bucket: 'bkt-1', prefix, format: 'CSV', iamRoleArn: ROLE, includeHeader: true });
    expect(sql).toContain(`UNLOAD ('SELECT * FROM "public"."orders"')`);
    expect(sql).toContain("TO 's3://bkt-1/exports/daily/export-op-1/'");
    expect(sql).toContain('HEADER');
    expect(sql).toContain('MANIFEST VERBOSE');
    expect(sql).not.toContain('ALLOWOVERWRITE');
  });

  it('escapes query text and rejects multiple statements or non-SELECT', () => {
    const sql = buildUnloadCommand({ source: { type: 'QUERY', sql: "SELECT * FROM t WHERE c = 'x';" }, bucket: 'bkt-1', prefix: 'p/', format: 'PARQUET', iamRoleArn: ROLE });
    expect(sql).toContain("UNLOAD ('SELECT * FROM t WHERE c = ''x''')");
    expect(() => buildUnloadCommand({ source: { type: 'QUERY', sql: 'SELECT 1; DROP TABLE t' }, bucket: 'bkt-1', prefix: 'p/', format: 'CSV', iamRoleArn: ROLE })).toThrow(UnsafeSqlInputError);
    expect(() => buildUnloadCommand({ source: { type: 'QUERY', sql: 'DELETE FROM t' }, bucket: 'bkt-1', prefix: 'p/', format: 'CSV', iamRoleArn: ROLE })).toThrow(UnsafeSqlInputError);
  });
});

describe('database administration statements', () => {
  it('creates IAM-authenticated users and roles', () => {
    expect(buildCreatePrincipal('reporting', 'USER')).toBe('CREATE USER "reporting" PASSWORD DISABLE');
    expect(buildCreatePrincipal('readers', 'ROLE')).toBe('CREATE ROLE "readers"');
    expect(() => buildCreatePrincipal('rdsdb', 'USER')).toThrow(UnsafeSqlInputError);
  });

  it('separates schema and table privileges', () => {
    expect(buildSchemaGrants({ action: 'GRANT', principalName: 'readers', principalType: 'ROLE', schema: 'sales', privileges: ['USAGE', 'SELECT'] })).toEqual([
      'GRANT USAGE ON SCHEMA "sales" TO ROLE "readers"',
      'GRANT SELECT ON ALL TABLES IN SCHEMA "sales" TO ROLE "readers"',
    ]);
    expect(buildSchemaGrants({ action: 'REVOKE', principalName: 'bob', principalType: 'USER', schema: 'sales', privileges: ['INSERT'] })).toEqual(['REVOKE INSERT ON ALL TABLES IN SCHEMA "sales" FROM "bob"']);
  });

  it('builds federated external schemas only for supported engines', () => {
    const sql = buildCreateExternalSchema({ schemaName: 'orders_pg', engine: 'aurora-postgresql', sourceDatabase: 'orders', endpoint: 'db.example.rds.amazonaws.com', port: 5432, iamRoleArn: ROLE, secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:rds/x-AbC' });
    expect(sql).toContain('FROM POSTGRES');
    expect(sql).toContain("SECRET_ARN 'arn:aws:secretsmanager:us-east-1:123456789012:secret:rds/x-AbC'");
    expect(() => buildCreateExternalSchema({ schemaName: 'x', engine: 'oracle-ee', sourceDatabase: 'o', endpoint: 'h', port: 1521, iamRoleArn: ROLE, secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:x' })).toThrow(/not supported/);
    expect(sql).toMatch(/^CREATE EXTERNAL SCHEMA "orders_pg"\n/);
    expect(sql).not.toContain('IF NOT EXISTS');
    expect(buildDropExternalSchema('orders_pg')).toBe('DROP SCHEMA "orders_pg"');
    expect(buildDescribeExternalSchema('Orders_PG')).toBe("SELECT databasename, esoptions FROM svv_external_schemas WHERE schemaname = 'orders_pg'");
    expect(() => buildDescribeExternalSchema("x' or '1'='1")).toThrow();
  });
});
