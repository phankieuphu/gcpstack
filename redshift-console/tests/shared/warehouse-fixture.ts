/**
 * Deterministic warehouse workflow fixture shared by the mock integration suite
 * (tests/integration/workflow.spec.ts) and the live AWS sandbox suite (tests/sandbox/).
 *
 * The 100-row orders CSV matches the object the mock provider seeds at samples/orders.csv, so the
 * same expected values hold for both providers: ids 1000..1099, amounts 1.50..150.00, sum 7575.00.
 */

export const FIXTURE_COLUMNS = ['id', 'customer', 'amount', 'created_at'] as const;
export const FIXTURE_HEADER = FIXTURE_COLUMNS.join(',');
export const FIXTURE_ROW_COUNT = 100;
export const FIXTURE_TOTAL = '7575.00';
export const FIXTURE_MIN_ID = 1000;
export const FIXTURE_MAX_ID = 1099;

export interface FixtureRow {
  id: number;
  customer: string;
  amount: string;
  createdAt: string;
}

export function fixtureRows(): FixtureRow[] {
  return Array.from({ length: FIXTURE_ROW_COUNT }, (_, i) => ({
    id: FIXTURE_MIN_ID + i,
    customer: `customer-${(i % 7) + 1}`,
    amount: ((i + 1) * 1.5).toFixed(2),
    createdAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}`,
  }));
}

/** CSV with header, LF line endings and a trailing newline. */
export function fixtureCsv(): string {
  return [FIXTURE_HEADER, ...fixtureRows().map((r) => `${r.id},${r.customer},${r.amount},${r.createdAt}`)].join('\n') + '\n';
}

/**
 * A decoy object stored next to the fixture under a similarly named key. COPY must load only the
 * selected object: a prefix-based COPY of `orders.csv` would also match `orders.csv.decoy`.
 */
export function decoyCsv(): string {
  return `${FIXTURE_HEADER}\n9999,decoy,100000.00,2026-11-30\n`;
}

export const tableDdl = (schema: string, table: string) => `CREATE TABLE ${schema}.${table} (id int8, customer varchar(64), amount numeric(12,2), created_at date)`;

export const SELECT_ONE = 'SELECT 1 AS result';
export const aggregateSql = (schema: string, table: string) => `SELECT COUNT(*) AS n, SUM(amount) AS total, MIN(id) AS lo, MAX(id) AS hi FROM ${schema}.${table}`;
export const countAndTotalSql = (schema: string, table: string) => `SELECT COUNT(*) AS n, SUM(amount) AS total FROM ${schema}.${table}`;

/** Expected rows for aggregateSql (Data API returns COUNT as a number and NUMERIC as a string). */
export const EXPECTED_AGGREGATE: unknown[][] = [[FIXTURE_ROW_COUNT, FIXTURE_TOTAL, FIXTURE_MIN_ID, FIXTURE_MAX_ID]];
export const EXPECTED_COUNT_AND_TOTAL: unknown[][] = [[FIXTURE_ROW_COUNT, FIXTURE_TOTAL]];

/** Normalizes a numeric cell (number or string) to a two-decimal string. */
const money = (v: unknown) => Number(v).toFixed(2);

export interface FixtureComparison {
  ok: boolean;
  rowCount: number;
  total: string;
  problems: string[];
}

/**
 * Validates exported CSV parts against the fixture independent of part order, file names, part
 * count and row order. Each part may carry its own header line (UNLOAD HEADER writes one per part).
 */
export function compareExportedCsv(parts: string[], opts: { header: boolean }): FixtureComparison {
  const expected = new Map(fixtureRows().map((r) => [r.id, r]));
  const seen = new Set<number>();
  const problems: string[] = [];
  let cents = 0;
  let rowCount = 0;
  for (const [index, part] of parts.entries()) {
    const lines = part.split(/\r?\n/).filter((l) => l.length > 0);
    if (opts.header && lines.length > 0) {
      if (lines[0] !== FIXTURE_HEADER) problems.push(`part ${index}: unexpected header`);
      lines.shift();
    }
    for (const line of lines) {
      const [rawId, customer, amount, createdAt] = line.split(',');
      const id = Number(rawId);
      const want = expected.get(id);
      rowCount++;
      if (!want) {
        problems.push(`unexpected id ${rawId}`);
        continue;
      }
      if (seen.has(id)) problems.push(`duplicate id ${id}`);
      seen.add(id);
      if (customer !== want.customer || money(amount) !== want.amount || createdAt !== want.createdAt) problems.push(`row ${id} differs from the fixture`);
      cents += Math.round(Number(amount) * 100);
    }
  }
  for (const id of expected.keys()) if (!seen.has(id)) problems.push(`missing id ${id}`);
  const total = (cents / 100).toFixed(2);
  if (total !== FIXTURE_TOTAL) problems.push(`total ${total} differs from ${FIXTURE_TOTAL}`);
  return { ok: problems.length === 0, rowCount, total, problems: problems.slice(0, 20) };
}
