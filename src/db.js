import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const DB_DIR = new URL('../db/', import.meta.url);
const MIGRATION_LOCK = 7_245_001;

export function createPool(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 10 });
  pool.on('error', (error) => console.error('Idle database connection failed:', error.message));
  return pool;
}

export async function transaction(pool, work) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError) => { broken = rollbackError; });
    throw error;
  } finally {
    client.release(broken);
  }
}

/** Applies pending migrations and refreshes the shared seed questions. Safe to run on every start. */
export async function migrate(pool) {
  await transaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const applied = new Set((await db.query('SELECT name FROM schema_migrations')).rows.map((row) => row.name));
    const directory = new URL('migrations/', DB_DIR);
    for (const name of (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()) {
      if (applied.has(name)) continue;
      await db.query(await readFile(new URL(name, directory), 'utf8'));
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
    for (const seed of JSON.parse(await readFile(new URL('seed.json', DB_DIR), 'utf8'))) {
      await db.query(
        `INSERT INTO questions (seed_key, text, answers, duration_seconds) VALUES ($1, $2, $3, $4)
         ON CONFLICT (seed_key) DO UPDATE SET text = excluded.text, answers = excluded.answers, duration_seconds = excluded.duration_seconds`,
        [seed.key, seed.text, seed.answers, seed.seconds],
      );
    }
  });
}
