/**
 * Migration runner.
 *
 * Written by hand rather than pulled from a framework, for reasons that are
 * about operations rather than preference:
 *
 *   - ADVISORY LOCK. Rolling deploys start N replicas simultaneously, and
 *     every one of them will try to migrate. Without a lock they race, and the
 *     usual outcome is a half-applied schema. A PostgreSQL session-level
 *     advisory lock serialises them; the losers wait, then observe there is
 *     nothing to do.
 *
 *   - CHECKSUMS. Each applied migration's SHA-256 is recorded. If a file that
 *     has already run is edited afterwards, the runner refuses to proceed.
 *     Silently-diverging schemas between environments are extremely expensive
 *     to diagnose, and editing an applied migration is the usual cause.
 *
 *   - TRANSACTIONAL. Each migration runs inside its own transaction, so a
 *     failure leaves no partial DDL. (PostgreSQL supports transactional DDL;
 *     this would not be possible on MySQL.)
 *
 * Usage:
 *   npm run migrate            apply all pending
 *   npm run migrate:status     show applied and pending
 *   npm run migrate:down       roll back the last applied migration
 */

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Arbitrary but fixed. Any process using this constant contends on the same lock. */
const ADVISORY_LOCK_KEY = 8_675_309;

interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly path: string;
}

interface AppliedMigration {
  readonly version: string;
  readonly checksum: string;
  readonly applied_at: Date;
}

async function loadMigrationFiles(): Promise<MigrationFile[]> {
  const entries = await readdir(MIGRATIONS_DIR);

  return entries
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
    .sort()
    .map((file) => {
      const version = file.split('_')[0];
      if (version === undefined || !/^\d+$/.test(version)) {
        throw new Error(`Migration "${file}" must begin with a numeric version, e.g. 001_name.sql`);
      }
      return { version, name: file, path: join(MIGRATIONS_DIR, file) };
    });
}

function checksum(contents: string): string {
  /* Line endings are normalised so a checkout on Windows does not report every
     migration as modified. */
  return createHash('sha256').update(contents.replace(/\r\n/g, '\n')).digest('hex');
}

async function ensureMigrationsTable(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      name       TEXT        NOT NULL,
      checksum   TEXT        NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function getApplied(client: pg.PoolClient): Promise<Map<string, AppliedMigration>> {
  const result = await client.query<AppliedMigration>(
    'SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version',
  );
  return new Map(result.rows.map((row) => [row.version, row]));
}

/**
 * Verify that no already-applied migration has been edited since it ran.
 *
 * This is the check that prevents the "works in staging, broken in production"
 * class of schema drift.
 */
async function verifyChecksums(
  files: MigrationFile[],
  applied: Map<string, AppliedMigration>,
): Promise<void> {
  const problems: string[] = [];

  for (const file of files) {
    const record = applied.get(file.version);
    if (record === undefined) continue;

    const actual = checksum(await readFile(file.path, 'utf8'));
    if (actual !== record.checksum) {
      problems.push(
        `${file.name} was modified after it was applied on ` +
          `${record.applied_at.toISOString()}.\n` +
          `      expected checksum ${record.checksum}\n` +
          `      actual checksum   ${actual}\n` +
          `      Applied migrations are immutable. Add a NEW migration instead.`,
      );
    }
  }

  if (problems.length > 0) {
    throw new Error(`Migration integrity check failed:\n\n  - ${problems.join('\n\n  - ')}`);
  }
}

async function up(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    /* Session-level advisory lock. Held until explicitly released or the
       connection closes, so a crashed migrator cannot wedge the lock forever. */
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);

    await ensureMigrationsTable(client);
    const files = await loadMigrationFiles();
    const applied = await getApplied(client);

    await verifyChecksums(files, applied);

    const pending = files.filter((f) => !applied.has(f.version));

    if (pending.length === 0) {
      console.log('Schema is up to date; no migrations to apply.');
      return;
    }

    console.log(`Applying ${pending.length} migration(s)...`);

    for (const file of pending) {
      const sql = await readFile(file.path, 'utf8');
      const started = Date.now();

      /* Each migration is its own transaction: a failure leaves no partial
         DDL behind. */
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [file.version, file.name, checksum(sql)],
        );
        await client.query('COMMIT');
        console.log(`  applied ${file.name} (${Date.now() - started}ms)`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(
          `Migration ${file.name} failed and was rolled back: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    console.log('Migrations complete.');
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

async function down(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [ADVISORY_LOCK_KEY]);
    await ensureMigrationsTable(client);

    const result = await client.query<{ version: string; name: string }>(
      'SELECT version, name FROM schema_migrations ORDER BY version DESC LIMIT 1',
    );
    const last = result.rows[0];

    if (last === undefined) {
      console.log('No migrations to roll back.');
      return;
    }

    const downPath = join(MIGRATIONS_DIR, last.name.replace(/\.sql$/, '.down.sql'));

    let sql: string;
    try {
      sql = await readFile(downPath, 'utf8');
    } catch {
      throw new Error(
        `No rollback script found at ${downPath}.\n` +
          `Every migration must ship with a .down.sql, or it cannot be rolled ` +
          `back during an incident.`,
      );
    }

    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('DELETE FROM schema_migrations WHERE version = $1', [last.version]);
      await client.query('COMMIT');
      console.log(`Rolled back ${last.name}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

async function status(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await ensureMigrationsTable(client);
    const files = await loadMigrationFiles();
    const applied = await getApplied(client);

    console.log('\nMigration status\n');
    for (const file of files) {
      const record = applied.get(file.version);
      if (record === undefined) {
        console.log(`  PENDING  ${file.name}`);
        continue;
      }
      const actual = checksum(await readFile(file.path, 'utf8'));
      const drift = actual === record.checksum ? '' : '  <-- MODIFIED SINCE APPLIED';
      console.log(`  applied  ${file.name}  ${record.applied_at.toISOString()}${drift}`);
    }
    console.log('');
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'up';
  const connectionString = process.env['DATABASE_URL'];

  if (connectionString === undefined || connectionString === '') {
    console.error('DATABASE_URL is not set. Copy .env.example to .env and configure it.');
    process.exit(1);
  }

  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 10_000,
  });

  try {
    switch (command) {
      case 'up':
        await up(pool);
        break;
      case 'down':
        await down(pool);
        break;
      case 'status':
        await status(pool);
        break;
      default:
        console.error(`Unknown command "${command}". Expected: up | down | status`);
        process.exit(1);
    }
  } catch (error) {
    console.error(`\n${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

await main();
