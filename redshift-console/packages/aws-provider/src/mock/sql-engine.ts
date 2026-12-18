/**
 * Minimal deterministic SQL interpreter backing the mock Redshift Data API. It understands exactly
 * the statement shapes the console generates (COPY, UNLOAD, principal management, catalog reads)
 * plus simple SELECTs used in tests. Anything else fails explicitly instead of faking success.
 */
import type { ColumnMetadata, ResultField } from '../types';

export type CellValue = string | number | boolean | null;

export interface MockColumn {
  name: string;
  type: string;
}

export interface MockTable {
  schema: string;
  name: string;
  columns: MockColumn[];
  rows: CellValue[][];
  type: 'TABLE' | 'VIEW';
}

export interface MockDatabase {
  name: string;
  tables: Map<string, MockTable>; // key schema.table (lower case)
  schemas: Set<string>;
  /** External (federated) schemas keyed by lower-case name. */
  externalSchemas?: Map<string, { databaseName: string; options: string }>;
  principals: Map<string, { name: string; type: 'USER' | 'ROLE'; grants: string[] }>;
}

export interface SqlEnvironment {
  db: MockDatabase;
  readObject(bucket: string, key: string): string | undefined;
  listObjectKeys(bucket: string, prefix: string): string[];
  writeObject(bucket: string, key: string, body: string): void;
  /** Validates that the IAM role may be used by the namespace (associated + trusted). */
  checkRole(roleArn: string): string | undefined;
}

export interface SqlOutcome {
  columns?: ColumnMetadata[];
  rows?: ResultField[][];
  rowsAffected?: number;
  error?: string;
  longRunning?: boolean;
}

const IDENT = String.raw`"?([A-Za-z_][A-Za-z0-9_$]*)"?`;
const QUALIFIED = String.raw`(?:${IDENT}\.)?${IDENT}`;

function key(schema: string, table: string): string {
  return `${schema}.${table}`.toLowerCase();
}

export function toField(value: CellValue, type: string): ResultField {
  if (value === null || value === undefined) return { isNull: true };
  const t = type.toLowerCase();
  if (/^(int|integer|bigint|smallint|int2|int4|int8)/.test(t)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? { longValue: n } : { stringValue: String(value) };
  }
  if (/^(float|double|real|float4|float8)/.test(t)) return { doubleValue: Number(value) };
  if (/^bool/.test(t)) return { booleanValue: value === true || value === 'true' || value === 't' };
  return { stringValue: String(value) };
}

function coerce(raw: string | null, type: string): CellValue {
  if (raw === null) return null;
  const t = type.toLowerCase();
  if (/^(int|integer|bigint|smallint)/.test(t)) {
    if (!/^-?\d+$/.test(raw.trim())) throw new Error(`Invalid digit, Value '${raw.slice(0, 20)}', Type: ${type}`);
    return Number(raw.trim());
  }
  if (/^(float|double|real)/.test(t)) {
    const n = Number(raw);
    if (Number.isNaN(n)) throw new Error(`Invalid float value '${raw.slice(0, 20)}'`);
    return n;
  }
  if (/^bool/.test(t)) return ['true', 't', '1', 'yes'].includes(raw.trim().toLowerCase());
  return raw;
}

export function parseCsv(body: string, delimiter = ',', quote = '"'): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inQuotes) {
      if (c === quote) {
        if (body[i + 1] === quote) {
          field += quote;
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === quote) inQuotes = true;
    else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && body[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function unquote(s: string): string {
  return s.replace(/''/g, "'");
}

function resolveTable(env: SqlEnvironment, schema: string | undefined, table: string): MockTable | undefined {
  return env.db.tables.get(key(schema ?? 'public', table));
}

function literalColumn(expr: string): { value: CellValue; type: string } | undefined {
  const e = expr.trim();
  if (/^-?\d+$/.test(e)) return { value: Number(e), type: 'int4' };
  if (/^-?\d+\.\d+$/.test(e)) return { value: e, type: 'numeric' };
  if (/^'.*'$/s.test(e)) return { value: unquote(e.slice(1, -1)), type: 'varchar' };
  if (/^(true|false)$/i.test(e)) return { value: e.toLowerCase() === 'true', type: 'bool' };
  if (/^null$/i.test(e)) return { value: null, type: 'varchar' };
  if (/^current_date$/i.test(e)) return { value: '2026-12-01', type: 'date' };
  if (/^current_user$/i.test(e)) return { value: 'IAMR:mock', type: 'name' };
  if (/^version\(\)$/i.test(e)) return { value: 'PostgreSQL 8.0.2 on mock, Redshift Serverless (mock)', type: 'varchar' };
  return undefined;
}

function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = false;
  let cur = '';
  for (const c of s) {
    if (c === "'") quote = !quote;
    if (!quote && c === '(') depth++;
    if (!quote && c === ')') depth--;
    if (!quote && depth === 0 && c === ',') {
      parts.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function selectFromTable(env: SqlEnvironment, sql: string): SqlOutcome | undefined {
  const m = new RegExp(String.raw`^select\s+(.+?)\s+from\s+${QUALIFIED}(\s+(?:where|order\s+by)\s+.+?)?(?:\s+limit\s+(\d+))?$`, 'is').exec(sql);
  if (!m) return undefined;
  const [, projection, schema, tableName, clauses, limit] = m;
  const lowerTable = tableName.toLowerCase();
  const systemTable = ['sys_load_error_detail', 'stl_load_errors', 'svv_user_info', 'svv_roles', 'svv_external_schemas'].includes(lowerTable);
  if (clauses && !systemTable) return { error: 'ERROR: Mock Data API does not support WHERE/ORDER BY on user tables' };
  if (lowerTable === 'sys_load_error_detail' || lowerTable === 'stl_load_errors') {
    return { columns: [{ name: 'error_message', typeName: 'varchar' }], rows: [] };
  }
  if (lowerTable === 'svv_external_schemas') {
    const name = /schemaname\s*=\s*'([^']*)'/i.exec(clauses ?? '')?.[1];
    const rows = [...(env.db.externalSchemas ?? new Map()).entries()]
      .filter(([n]) => name === undefined || n === name)
      .map(([, e]) => [toField(e.databaseName, 'varchar'), toField(e.options, 'varchar')]);
    return { columns: [{ name: 'databasename', typeName: 'varchar' }, { name: 'esoptions', typeName: 'varchar' }], rows };
  }
  if (lowerTable === 'svv_user_info' || lowerTable === 'svv_roles') {
    const type = lowerTable === 'svv_user_info' ? 'USER' : 'ROLE';
    const col = type === 'USER' ? 'user_name' : 'role_name';
    const rows = [...env.db.principals.values()].filter((p) => p.type === type).map((p) => [toField(p.name, 'varchar')]);
    return { columns: [{ name: col, typeName: 'varchar' }], rows };
  }
  const table = resolveTable(env, schema, tableName);
  if (!table) return { error: `ERROR: relation "${schema ? `${schema}.` : ''}${tableName}" does not exist` };

  const items = splitTopLevel(projection);
  const aggregates = items.map((it) =>
    /^(count|sum|min|max|avg)\s*\(\s*(\*|"?[A-Za-z_][A-Za-z0-9_]*"?)\s*\)(?:\s+as\s+"?([A-Za-z_][A-Za-z0-9_]*)"?)?$/i.exec(it),
  );
  if (aggregates.every(Boolean)) {
    const columns: ColumnMetadata[] = [];
    const row: ResultField[] = [];
    for (const a of aggregates as RegExpExecArray[]) {
      const fn = a[1].toLowerCase();
      const colName = a[2].replace(/"/g, '');
      const alias = a[3] ?? fn;
      if (fn === 'count') {
        columns.push({ name: alias, typeName: 'int8' });
        const count = colName === '*' ? table.rows.length : table.rows.filter((r) => r[colIndex(table, colName)] !== null).length;
        row.push({ longValue: count });
        continue;
      }
      const idx = colIndex(table, colName);
      if (idx < 0) return { error: `ERROR: column "${colName}" does not exist` };
      const values = table.rows.map((r) => r[idx]).filter((v) => v !== null).map(Number);
      let result: number | null = null;
      if (values.length) {
        if (fn === 'sum') result = values.reduce((x, y) => x + y, 0);
        if (fn === 'min') result = Math.min(...values);
        if (fn === 'max') result = Math.max(...values);
        if (fn === 'avg') result = values.reduce((x, y) => x + y, 0) / values.length;
      }
      const numeric = /^(numeric|decimal)/i.test(table.columns[idx].type) || fn === 'avg';
      columns.push({ name: alias, typeName: numeric ? 'numeric' : 'int8' });
      row.push(result === null ? { isNull: true } : numeric ? { stringValue: (Math.round(result * 100) / 100).toFixed(2) } : { longValue: result });
    }
    return { columns, rows: [row] };
  }

  let selected: number[];
  if (projection.trim() === '*') selected = table.columns.map((_, i) => i);
  else {
    selected = items.map((c) => colIndex(table, c.replace(/"/g, '')));
    const missing = items.find((_, i) => selected[i] < 0);
    if (missing) return { error: `ERROR: column "${missing}" does not exist` };
  }
  const rows = table.rows.slice(0, limit ? Number(limit) : undefined);
  return {
    columns: selected.map((i) => ({ name: table.columns[i].name, typeName: table.columns[i].type, nullable: true })),
    rows: rows.map((r) => selected.map((i) => toField(r[i], table.columns[i].type))),
  };
}

function colIndex(table: MockTable, name: string): number {
  return table.columns.findIndex((c) => c.name.toLowerCase() === name.toLowerCase());
}

function copy(env: SqlEnvironment, sql: string): SqlOutcome | undefined {
  const m = new RegExp(String.raw`^copy\s+${QUALIFIED}(?:\s*\(([^)]*)\))?\s+from\s+'s3://([^/']+)/((?:[^']|'')+)'\s*(.*)$`, 'is').exec(sql);
  if (!m) return undefined;
  const [, schema, tableName, , bucket, rawKey, optionText] = m;
  const objectKey = unquote(rawKey);
  const table = resolveTable(env, schema, tableName);
  if (!table) return { error: `ERROR: relation "${schema ?? 'public'}.${tableName}" does not exist` };
  const role = /iam_role\s+'([^']+)'/i.exec(optionText)?.[1];
  if (!role) return { error: 'ERROR: IAM_ROLE is required for COPY' };
  const roleError = env.checkRole(role);
  if (roleError) return { error: roleError };
  // Like Redshift: with MANIFEST the path is an exact manifest object listing the files to load;
  // otherwise the path is a key prefix and every matching object is loaded.
  const bodies: string[] = [];
  if (/\bmanifest\b/i.test(optionText)) {
    const manifest = env.readObject(bucket, objectKey);
    if (manifest === undefined) return { error: `ERROR: S3ServiceException:The specified key does not exist.,Status 404` };
    let entries: Array<{ url: string; mandatory?: boolean }>;
    try {
      entries = (JSON.parse(manifest) as { entries: Array<{ url: string; mandatory?: boolean }> }).entries;
    } catch {
      return { error: 'ERROR: Manifest file is not in correct json format' };
    }
    for (const e of entries) {
      const em = /^s3:\/\/([^/]+)\/(.+)$/.exec(e.url);
      const b = em ? env.readObject(em[1], em[2]) : undefined;
      if (b === undefined) {
        if (e.mandatory) return { error: `ERROR: Manifest file is invalid: mandatory file ${e.url} does not exist` };
        continue;
      }
      bodies.push(b);
    }
  } else {
    const keys = env.listObjectKeys(bucket, objectKey).sort();
    for (const k of keys) {
      const b = env.readObject(bucket, k);
      if (b !== undefined) bodies.push(b);
    }
  }
  if (!bodies.length) return { error: `ERROR: S3ServiceException:The specified key does not exist.,Status 404` };
  const format = /format\s+as\s+(csv|json|parquet)/i.exec(optionText)?.[1]?.toUpperCase() ?? (/\bcsv\b/i.test(optionText) ? 'CSV' : 'CSV');
  try {
    let parsed: Array<Array<string | null>>;
    if (format === 'PARQUET') return { error: 'ERROR: Mock Data API cannot decode Parquet objects' };
    if (format === 'JSON') {
      parsed = bodies
        .join('\n')
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((line) => {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const lower = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v]));
          return table.columns.map((c) => {
            const v = lower[c.name.toLowerCase()];
            return v === undefined || v === null ? null : String(v);
          });
        });
    } else {
      const delimiter = /delimiter\s+(?:as\s+)?'((?:[^']|'')+)'/i.exec(optionText)?.[1] ?? ',';
      const quoteChar = /quote\s+(?:as\s+)?'((?:[^']|'')+)'/i.exec(optionText)?.[1] ?? '"';
      const ignore = Number(/ignoreheader\s+(?:as\s+)?(\d+)/i.exec(optionText)?.[1] ?? 0);
      const nullAs = /null\s+as\s+'((?:[^']|'')*)'/i.exec(optionText)?.[1];
      const emptyAsNull = /emptyasnull/i.test(optionText);
      parsed = bodies
        .flatMap((body) => parseCsv(body, unquote(delimiter), unquote(quoteChar)).slice(ignore))
        .map((r) => r.map((v) => ((nullAs !== undefined && v === unquote(nullAs)) || (emptyAsNull && v === '') ? null : v)));
    }
    const maxErrors = Number(/maxerror\s+(?:as\s+)?(\d+)/i.exec(optionText)?.[1] ?? 0);
    const accepted: CellValue[][] = [];
    let errors = 0;
    for (const [lineNo, r] of parsed.entries()) {
      try {
        if (r.length !== table.columns.length) throw new Error(`Delimiter not found / column count mismatch on line ${lineNo + 1}`);
        accepted.push(r.map((v, i) => coerce(v, table.columns[i].type)));
      } catch (e) {
        errors++;
        if (errors > maxErrors) {
          return { error: `ERROR: Load into table '${table.name}' failed. Check 'sys_load_error_detail' system table for details. (${(e as Error).message})` };
        }
      }
    }
    table.rows.push(...accepted);
    return { rowsAffected: accepted.length };
  } catch (e) {
    return { error: `ERROR: ${(e as Error).message}` };
  }
}

function unload(env: SqlEnvironment, sql: string): SqlOutcome | undefined {
  const m = /^unload\s*\(\s*'((?:[^']|'')*)'\s*\)\s*to\s*'s3:\/\/([^/']+)\/((?:[^']|'')*)'\s*(.*)$/is.exec(sql);
  if (!m) return undefined;
  const [, inner, bucket, rawPrefix, optionText] = m;
  const prefix = unquote(rawPrefix);
  const role = /iam_role\s+'([^']+)'/i.exec(optionText)?.[1];
  if (!role) return { error: 'ERROR: IAM_ROLE is required for UNLOAD' };
  const roleError = env.checkRole(role);
  if (roleError) return { error: roleError };
  if (!/allowoverwrite/i.test(optionText) && env.listObjectKeys(bucket, prefix).length > 0) {
    return { error: 'ERROR: Specified unload destination on S3 is not empty. Consider using a different bucket / prefix, manually removing the target files in S3, or using the ALLOWOVERWRITE option.' };
  }
  const result = selectFromTable(env, unquote(inner).trim().replace(/;$/, ''));
  if (!result) return { error: 'ERROR: Mock Data API cannot evaluate the UNLOAD query' };
  if (result.error) return result;
  const format = /format\s+(?:as\s+)?(csv|json|parquet)/i.exec(optionText)?.[1]?.toUpperCase() ?? 'TEXT';
  const header = /\bheader\b/i.test(optionText);
  const values = (result.rows ?? []).map((r) => r.map((f) => (f.isNull ? '' : String(f.stringValue ?? f.longValue ?? f.doubleValue ?? f.booleanValue))));
  const cols = (result.columns ?? []).map((c) => c.name);
  let body: string;
  if (format === 'JSON') body = values.map((r) => JSON.stringify(Object.fromEntries(cols.map((c, i) => [c, r[i]])))).join('\n') + '\n';
  else body = [...(header ? [cols.join(',')] : []), ...values.map((r) => r.join(format === 'CSV' ? ',' : '|'))].join('\n') + '\n';
  const fileKey = `${prefix}0000_part_00${format === 'PARQUET' ? '.parquet' : ''}`;
  env.writeObject(bucket, fileKey, body);
  if (/\bmanifest\b/i.test(optionText)) {
    env.writeObject(
      bucket,
      `${prefix}manifest`,
      JSON.stringify({ entries: [{ url: `s3://${bucket}/${fileKey}`, meta: { content_length: body.length, record_count: values.length } }] }),
    );
  }
  return { rowsAffected: values.length };
}

export function executeSql(env: SqlEnvironment, input: string): SqlOutcome {
  const sql = input.trim().replace(/;\s*$/, '');
  if (/pg_sleep/i.test(sql)) return { longRunning: true };

  let m = /^select\s+(.+?)$/is.exec(sql);
  if (m && !/\bfrom\b/i.test(sql)) {
    const items = splitTopLevel(m[1]);
    const columns: ColumnMetadata[] = [];
    const row: ResultField[] = [];
    for (const [i, item] of items.entries()) {
      const am = /^(.*?)(?:\s+as\s+"?([A-Za-z_][A-Za-z0-9_]*)"?)?$/is.exec(item)!;
      const lit = literalColumn(am[1]);
      if (!lit) return { error: `ERROR: Mock Data API cannot evaluate expression "${am[1].slice(0, 40)}"` };
      columns.push({ name: am[2] ?? (items.length === 1 ? '?column?' : `?column?${i}`), typeName: lit.type });
      row.push(toField(lit.value, lit.type));
    }
    return { columns, rows: [row] };
  }

  const fromSelect = /^select\b/i.test(sql) ? selectFromTable(env, sql) : undefined;
  if (fromSelect) return fromSelect;

  m = new RegExp(String.raw`^create\s+table\s+(?:if\s+not\s+exists\s+)?${QUALIFIED}\s*\((.+)\)$`, 'is').exec(sql);
  if (m) {
    const [, schema = 'public', name, body] = m;
    const k = key(schema, name);
    if (env.db.tables.has(k)) {
      if (/if\s+not\s+exists/i.test(sql)) return { rowsAffected: 0 };
      return { error: `ERROR: relation "${name}" already exists` };
    }
    const columns = splitTopLevel(body).map((c) => {
      const parts = c.trim().split(/\s+/);
      return { name: parts[0].replace(/"/g, ''), type: (parts[1] ?? 'varchar').toLowerCase() };
    });
    env.db.schemas.add(schema.toLowerCase());
    env.db.tables.set(k, { schema: schema.toLowerCase(), name: name.toLowerCase(), columns, rows: [], type: 'TABLE' });
    return { rowsAffected: 0 };
  }

  m = new RegExp(String.raw`^insert\s+into\s+${QUALIFIED}\s+values\s*(.+)$`, 'is').exec(sql);
  if (m) {
    const table = resolveTable(env, m[1], m[2]);
    if (!table) return { error: `ERROR: relation "${m[2]}" does not exist` };
    const tuples = m[3].match(/\(([^)]*)\)/g) ?? [];
    for (const t of tuples) {
      const vals = splitTopLevel(t.slice(1, -1)).map((v) => literalColumn(v)?.value ?? null);
      if (vals.length !== table.columns.length) return { error: 'ERROR: INSERT has more expressions than target columns' };
      table.rows.push(vals);
    }
    return { rowsAffected: tuples.length };
  }

  const copied = /^copy\b/i.test(sql) ? copy(env, sql) : undefined;
  if (copied) return copied;
  const unloaded = /^unload\b/i.test(sql) ? unload(env, sql) : undefined;
  if (unloaded) return unloaded;

  m = new RegExp(String.raw`^create\s+(user|role)\s+${IDENT}`, 'i').exec(sql);
  if (m) {
    const name = m[2];
    if (env.db.principals.has(name.toLowerCase())) return { error: `ERROR: ${m[1].toLowerCase()} "${name}" already exists` };
    env.db.principals.set(name.toLowerCase(), { name, type: m[1].toUpperCase() as 'USER' | 'ROLE', grants: [] });
    return { rowsAffected: 0 };
  }
  m = /^(grant|revoke)\s+(.+?)\s+on\s+(?:all\s+tables\s+in\s+)?schema\s+"?([A-Za-z_][A-Za-z0-9_$]*)"?\s+(?:to|from)\s+(?:role\s+)?"?([A-Za-z_][A-Za-z0-9_$]*)"?$/is.exec(sql);
  if (m) {
    const principal = env.db.principals.get(m[4].toLowerCase());
    if (!principal) return { error: `ERROR: user or role "${m[4]}" does not exist` };
    const grant = `${m[2].toUpperCase()} ON ${m[3]}`;
    if (m[1].toLowerCase() === 'grant') principal.grants.push(grant);
    else principal.grants = principal.grants.filter((g) => g !== grant);
    return { rowsAffected: 0 };
  }
  m = new RegExp(String.raw`^create\s+external\s+schema\s+(if\s+not\s+exists\s+)?${IDENT}`, 'i').exec(sql);
  if (m) {
    const name = m[2].toLowerCase();
    if (env.db.schemas.has(name)) {
      if (m[1]) return { rowsAffected: 0 };
      return { error: `ERROR: Schema "${name}" already exists` };
    }
    env.db.schemas.add(name);
    const databaseName = /\bdatabase\s+'([^']*)'/i.exec(sql)?.[1] ?? '';
    const uri = /\buri\s+'([^']*)'/i.exec(sql)?.[1] ?? '';
    const port = /\bport\s+(\d+)/i.exec(sql)?.[1] ?? '';
    (env.db.externalSchemas ??= new Map()).set(name, { databaseName, options: JSON.stringify({ URI: uri, PORT: port }) });
    return { rowsAffected: 0 };
  }
  m = new RegExp(String.raw`^drop\s+schema\s+(if\s+exists\s+)?${IDENT}`, 'i').exec(sql);
  if (m) {
    const name = m[2].toLowerCase();
    if (!env.db.schemas.has(name)) {
      if (m[1]) return { rowsAffected: 0 };
      return { error: `ERROR: Schema "${name}" does not exist` };
    }
    env.db.schemas.delete(name);
    env.db.externalSchemas?.delete(name);
    return { rowsAffected: 0 };
  }
  m = new RegExp(String.raw`^drop\s+table\s+(?:if\s+exists\s+)?${QUALIFIED}`, 'i').exec(sql);
  if (m) {
    env.db.tables.delete(key(m[1] ?? 'public', m[2]));
    return { rowsAffected: 0 };
  }
  return { error: 'ERROR: Mock Data API does not support this statement' };
}
