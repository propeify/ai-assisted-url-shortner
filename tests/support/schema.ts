/**
 * Throwaway-schema helpers.
 *
 * WHY A SCHEMA AND NOT A DATABASE.
 * The obvious isolation unit is a fresh database per run, but the application
 * role deliberately does not hold CREATEDB -- granting it purely so the test
 * suite can run would weaken the production role definition. A PostgreSQL
 * schema gives the same isolation (its own tables, its own indexes, its own
 * `schema_migrations`) using only privileges the role already has, and it is
 * dropped in one `DROP SCHEMA ... CASCADE` at teardown.
 *
 * Isolation is what these helpers exist for: without it a failed run leaves
 * rows behind that make the *next* run fail for an unrelated reason, which is
 * the single most common way an integration suite becomes untrusted.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BACKEND_DIR = join(REPO_ROOT, 'backend');
const MIGRATE_SCRIPT = join(BACKEND_DIR, 'src', 'infrastructure', 'db', 'migrate.ts');

/** The database the throwaway schemas are created inside. */
export const BASE_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ??
  process.env['DATABASE_URL'] ??
  'postgresql://urlshortener:devpassword@localhost:5432/aus_dev';

/** A schema name that cannot collide with a concurrent run or a previous one. */
export function uniqueSchemaName(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

/**
 * Point a connection string at a specific schema.
 *
 * `public` stays on the search path because the extensions the schema depends
 * on (`pgcrypto` for gen_random_uuid, `pg_trgm` for the GIN operator class)
 * are database-scoped and live there. Dropping it would make the migration
 * fail on `gin_trgm_ops` with a misleading "operator class does not exist".
 */
export function withSchema(databaseUrl: string, schema: string): string {
  const separator = databaseUrl.includes('?') ? '&' : '?';
  const options = encodeURIComponent(`-c search_path=${schema},public`);
  return `${databaseUrl}${separator}options=${options}`;
}

/**
 * Run the REAL migration runner against a schema.
 *
 * Spawned rather than imported: `migrate.ts` is a CLI entrypoint that calls
 * `main()` at module scope and `process.exit()`s on failure, so importing it
 * would terminate the test worker. Spawning also means the suite exercises the
 * same code path an operator runs, advisory lock and checksum verification
 * included, instead of a reimplementation that can silently diverge from it.
 */
export async function runMigration(
  databaseUrl: string,
  command: 'up' | 'down' | 'status',
): Promise<string> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', MIGRATE_SCRIPT, command],
    {
      cwd: BACKEND_DIR,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      timeout: 60_000,
    },
  );
  return stdout;
}
