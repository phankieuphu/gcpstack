import { userInfo } from 'node:os';
import { Pool } from 'pg';
import { migrateUp } from '../../packages/database/src/migrator';

/**
 * Creates an ephemeral database for the integration run. Set TEST_DATABASE_URL to point at any
 * PostgreSQL server (CI uses a service container); the database name is replaced per run.
 */
export function testDatabaseUrls(): { admin: string; test: string; name: string } {
  const base = new URL(process.env.TEST_DATABASE_URL ?? `postgresql://${userInfo().username}@localhost:5432/postgres`);
  const name = `rc_it_${process.pid}`;
  const admin = new URL(base.toString());
  admin.pathname = '/postgres';
  const test = new URL(base.toString());
  test.pathname = `/${name}`;
  return { admin: admin.toString(), test: test.toString(), name };
}

export default async function setup(): Promise<() => Promise<void>> {
  const { admin, test, name } = testDatabaseUrls();
  const adminPool = new Pool({ connectionString: admin, max: 1 });
  await adminPool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await adminPool.query(`CREATE DATABASE ${name}`);
  const pool = new Pool({ connectionString: test, max: 1 });
  await migrateUp(pool);
  await pool.end();
  process.env.RC_TEST_DATABASE_URL = test;
  return async () => {
    await adminPool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await adminPool.end();
  };
}
