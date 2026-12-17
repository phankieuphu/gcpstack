import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';

export interface Migration {
  version: string;
  name: string;
  up: string;
  down: string | null;
  checksum: string;
}

export interface AppliedMigration {
  version: string;
  name: string;
  checksum: string;
  appliedAt: Date;
}

export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');
const LOCK_KEY = 72_046_113; // arbitrary constant advisory-lock key for migration runs
const DIR_PATTERN = /^(\d{3})_([a-z0-9_]+)$/;

export function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Migration[] {
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && DIR_PATTERN.test(e.name))
    .map((e) => e.name)
    .sort();
  const versions = new Set<string>();
  return entries.map((entry) => {
    const [, version, name] = DIR_PATTERN.exec(entry)!;
    if (versions.has(version)) throw new Error(`Duplicate migration version ${version}`);
    versions.add(version);
    const upPath = path.join(dir, entry, 'up.sql');
    const downPath = path.join(dir, entry, 'down.sql');
    if (!existsSync(upPath)) throw new Error(`Migration ${entry} is missing up.sql`);
    const up = readFileSync(upPath, 'utf8');
    const down = existsSync(downPath) ? readFileSync(downPath, 'utf8') : null;
    return { version, name, up, down, checksum: createHash('sha256').update(up).digest('hex') };
  });
}

async function ensureTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version     text PRIMARY KEY,
      name        text NOT NULL,
      checksum    text NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )`);
}

async function applied(client: PoolClient): Promise<AppliedMigration[]> {
  const res = await client.query<{ version: string; name: string; checksum: string; applied_at: Date }>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version',
  );
  return res.rows.map((r) => ({ version: r.version, name: r.name, checksum: r.checksum, appliedAt: r.applied_at }));
}

async function withLock<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    try {
      await ensureTable(client);
      return await fn(client);
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
    }
  } finally {
    client.release();
  }
}

/** Detects edited or unknown applied migrations (drift between Git and the database). */
export function verifyApplied(all: Migration[], done: AppliedMigration[]): void {
  const byVersion = new Map(all.map((m) => [m.version, m]));
  for (const a of done) {
    const m = byVersion.get(a.version);
    if (!m) throw new Error(`Applied migration ${a.version}_${a.name} is not present in the migrations directory`);
    if (m.checksum !== a.checksum) {
      throw new Error(`Checksum mismatch for applied migration ${a.version}_${a.name}; migrations must not be edited after release`);
    }
  }
}

export async function migrateUp(
  pool: Pool,
  opts: { to?: string; dir?: string; log?: (msg: string) => void } = {},
): Promise<string[]> {
  const all = loadMigrations(opts.dir);
  const log = opts.log ?? (() => undefined);
  return withLock(pool, async (client) => {
    const done = await applied(client);
    verifyApplied(all, done);
    const doneSet = new Set(done.map((d) => d.version));
    const pending = all.filter((m) => !doneSet.has(m.version) && (!opts.to || m.version <= opts.to));
    const ran: string[] = [];
    for (const m of pending) {
      await client.query('BEGIN');
      try {
        await client.query(m.up);
        await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
          m.version,
          m.name,
          m.checksum,
        ]);
        await client.query('COMMIT');
        log(`applied ${m.version}_${m.name}`);
        ran.push(`${m.version}_${m.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${m.version}_${m.name} failed: ${(err as Error).message}`);
      }
    }
    return ran;
  });
}

export async function migrateDown(
  pool: Pool,
  opts: { steps?: number; to?: string; dir?: string; log?: (msg: string) => void } = {},
): Promise<string[]> {
  const all = loadMigrations(opts.dir);
  const log = opts.log ?? (() => undefined);
  return withLock(pool, async (client) => {
    const done = await applied(client);
    verifyApplied(all, done);
    const byVersion = new Map(all.map((m) => [m.version, m]));
    const reversed = [...done].reverse();
    const targets =
      opts.to !== undefined ? reversed.filter((d) => d.version > opts.to!) : reversed.slice(0, opts.steps ?? 1);
    const ran: string[] = [];
    for (const d of targets) {
      const m = byVersion.get(d.version)!;
      if (m.down === null) throw new Error(`Migration ${m.version}_${m.name} is irreversible (no down.sql)`);
      await client.query('BEGIN');
      try {
        await client.query(m.down);
        await client.query('DELETE FROM schema_migrations WHERE version = $1', [m.version]);
        await client.query('COMMIT');
        log(`reverted ${m.version}_${m.name}`);
        ran.push(`${m.version}_${m.name}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Rollback of ${m.version}_${m.name} failed: ${(err as Error).message}`);
      }
    }
    return ran;
  });
}

export async function migrationStatus(
  pool: Pool,
  dir?: string,
): Promise<Array<{ version: string; name: string; applied: boolean; appliedAt?: Date }>> {
  const all = loadMigrations(dir);
  return withLock(pool, async (client) => {
    const done = await applied(client);
    verifyApplied(all, done);
    const map = new Map(done.map((d) => [d.version, d]));
    return all.map((m) => ({ version: m.version, name: m.name, applied: map.has(m.version), appliedAt: map.get(m.version)?.appliedAt }));
  });
}
