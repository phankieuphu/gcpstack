#!/usr/bin/env node
import { Pool } from 'pg';
import { migrateDown, migrateUp, migrationStatus } from './migrator';

async function main(): Promise<void> {
  const [command = 'status', ...args] = process.argv.slice(2);
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const flag = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const pool = new Pool({ connectionString: url, max: 1 });
  const log = (m: string) => console.log(m);
  try {
    switch (command) {
      case 'up': {
        const ran = await migrateUp(pool, { to: flag('to'), log });
        console.log(ran.length ? `${ran.length} migration(s) applied` : 'database is up to date');
        break;
      }
      case 'down': {
        const to = flag('to');
        if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PRODUCTION_ROLLBACK !== 'true') {
          throw new Error('Refusing to roll back a production database without ALLOW_PRODUCTION_ROLLBACK=true (back up first)');
        }
        const ran = await migrateDown(pool, { to, steps: to ? undefined : Number(flag('steps') ?? 1), log });
        console.log(`${ran.length} migration(s) reverted`);
        break;
      }
      case 'status': {
        for (const s of await migrationStatus(pool)) {
          console.log(`${s.applied ? '[x]' : '[ ]'} ${s.version}_${s.name}${s.appliedAt ? ` (${s.appliedAt.toISOString()})` : ''}`);
        }
        break;
      }
      default:
        throw new Error(`Unknown command "${command}". Use up | down [--steps n | --to version] | status`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
