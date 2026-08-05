/**
 * Migration reversibility.
 *
 * A rollback script is only useful if it has been run. The usual failure is
 * that `.down.sql` was written once, never executed, and quietly drifted out of
 * step with the forward migration -- so the one time it is needed, mid-incident
 * and under pressure, it fails or leaves debris behind.
 *
 * This test runs up -> down -> up against a scratch schema and compares full
 * structural snapshots. Anything the rollback forgets to drop shows up as a
 * difference after the second `up`, or as a leftover object after `down`.
 *
 * It uses its OWN schema rather than the shared one, because it deliberately
 * destroys everything in it.
 */

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { runMigration, uniqueSchemaName, withSchema } from '../support/schema.js';

let admin: pg.Pool;
let scratch: pg.Pool;
let schema: string;
let scratchUrl: string;

beforeAll(async () => {
  const baseUrl = inject('baseDatabaseUrl');
  schema = uniqueSchemaName('aus_mig');
  scratchUrl = withSchema(baseUrl, schema);

  admin = new pg.Pool({ connectionString: baseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  scratch = new pg.Pool({ connectionString: scratchUrl, max: 1 });
});

afterAll(async () => {
  await scratch.end();
  await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await admin.end();
});

/* -------------------------------------------------------------------------- */
/* Structural snapshot                                                         */
/* -------------------------------------------------------------------------- */

interface SchemaSnapshot {
  readonly tables: string[];
  readonly columns: string[];
  readonly indexes: string[];
  readonly constraints: string[];
}

/**
 * Everything an application can depend on, in a stable order.
 *
 * Index definitions and check-constraint expressions are included, not just
 * their names: a rollback that recreated `links_short_code_lower_key` as a
 * case-SENSITIVE index would keep the name and silently reopen the squatting
 * hole a name-only comparison would miss.
 */
async function snapshot(pool: pg.Pool, schemaName: string): Promise<SchemaSnapshot> {
  const tables = await pool.query<{ v: string }>(
    `SELECT c.relname || ':' || c.relkind AS v
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
      ORDER BY 1`,
    [schemaName],
  );

  const columns = await pool.query<{ v: string }>(
    `SELECT table_name || '.' || column_name || ':' || data_type || ':' ||
            is_nullable || ':' || coalesce(column_default, '-') AS v
       FROM information_schema.columns
      WHERE table_schema = $1
      ORDER BY 1`,
    [schemaName],
  );

  const indexes = await pool.query<{ v: string }>(
    `SELECT indexname || ' => ' || indexdef AS v
       FROM pg_indexes WHERE schemaname = $1 ORDER BY 1`,
    [schemaName],
  );

  const constraints = await pool.query<{ v: string }>(
    `SELECT c.conname || ' => ' || pg_get_constraintdef(c.oid) AS v
       FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = $1
      ORDER BY 1`,
    [schemaName],
  );

  return {
    tables: tables.rows.map((r) => r.v),
    columns: columns.rows.map((r) => r.v),
    indexes: indexes.rows.map((r) => r.v),
    constraints: constraints.rows.map((r) => r.v),
  };
}

/**
 * Roll the schema all the way back.
 *
 * `down` reverses ONE migration -- the last applied -- which is the right
 * granularity for an incident. A full-reversal assertion therefore has to
 * iterate, and it has to iterate rather than count files, because a migration
 * added later must be included automatically or this test silently stops
 * checking the newest rollback script, which is the one most likely to be wrong.
 */
async function rollBackAll(url: string): Promise<number> {
  for (let applied = 0; applied < 50; applied += 1) {
    const output = await runMigration(url, 'down');
    if (output.includes('No migrations to roll back')) return applied;
  }
  throw new Error('Rollback did not terminate after 50 migrations');
}

async function objectCount(pool: pg.Pool, schemaName: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')`,
    [schemaName],
  );
  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

describe('schema migrations', () => {
  it('produces an identical schema after up -> down -> up', async () => {
    await runMigration(scratchUrl, 'up');
    const afterFirstUp = await snapshot(scratch, schema);

    /* Sanity: the snapshot is worth comparing only if it captured something. */
    expect(afterFirstUp.tables.length).toBeGreaterThan(5);
    expect(afterFirstUp.indexes.length).toBeGreaterThan(5);

    const rolledBack = await rollBackAll(scratchUrl);
    /* Both migrations, not just the newest. A count of 1 would mean 002's
       rollback ran and 001's never did. */
    expect(rolledBack).toBeGreaterThanOrEqual(2);

    /* The rollback must leave NOTHING behind except the runner's own bookkeeping
       table. A forgotten `DROP TABLE` here becomes an object that the next `up`
       collides with -- the failure mode that makes a rollback unusable. */
    const survivors = await snapshot(scratch, schema);
    expect(survivors.tables).toEqual(['schema_migrations:r']);

    await runMigration(scratchUrl, 'up');
    const afterSecondUp = await snapshot(scratch, schema);

    expect(afterSecondUp).toEqual(afterFirstUp);
  });

  /**
   * Extensions are deliberately NOT dropped by the rollback: they are database-
   * scoped and may be in use by another schema, so removing one during a
   * rollback would break unrelated systems. Asserted so the omission reads as
   * a decision rather than an oversight.
   */
  it('leaves shared extensions installed after a rollback', async () => {
    const extensions = await scratch.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto', 'pg_trgm')`,
    );
    expect(extensions.rows.map((r) => r.extname).sort()).toEqual(['pg_trgm', 'pgcrypto']);
  });

  /**
   * The runner is expected to be run by every replica of a rolling deploy at
   * once. A second `up` with nothing pending must be a clean no-op, not an
   * error that fails the deploy of an otherwise healthy replica.
   */
  it('is a no-op when re-run with nothing pending', async () => {
    const before = await objectCount(scratch, schema);
    const output = await runMigration(scratchUrl, 'up');

    expect(output).toContain('up to date');
    expect(await objectCount(scratch, schema)).toBe(before);
  });

  /**
   * The checksum guard. An applied migration is immutable; editing one is the
   * usual cause of schemas that diverge between environments. `status` reports
   * the drift without needing a write.
   */
  it('reports every migration as applied and unmodified', async () => {
    const output = await runMigration(scratchUrl, 'status');

    expect(output).toContain('001_initial_schema.sql');
    expect(output).toContain('002_code_pool.sql');
    expect(output).not.toContain('MODIFIED SINCE APPLIED');
    expect(output).not.toContain('PENDING');
  });

  /**
   * 002 is ADDITIVE, and that is the property the whole migration plan rests
   * on: rollback is a flag flip precisely because `links` was not touched.
   * Asserted structurally rather than by reading the SQL, so an `ALTER TABLE
   * links` smuggled into a later edit of 002 fails here rather than in
   * production.
   */
  it('adds code_pool without altering links', async () => {
    const poolColumns = await scratch.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'code_pool' ORDER BY column_name`,
      [schema],
    );
    expect(poolColumns.rows).toEqual([
      { column_name: 'claimed_at', is_nullable: 'YES' },
      { column_name: 'code', is_nullable: 'NO' },
    ]);

    /* The partial index is what keeps the claim at constant cost as the pool
       drains. A full index would still answer the query, so only the predicate
       distinguishes the two. */
    const indexes = await scratch.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = $1 AND indexname = 'code_pool_unclaimed_idx'`,
      [schema],
    );
    expect(indexes.rows[0]?.indexdef).toContain('WHERE (claimed_at IS NULL)');

    /* `links` still has exactly the v1.0 columns -- no code_pool reference,
       no allocation-strategy marker, nothing to backfill. */
    const linkColumns = await scratch.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = 'links' ORDER BY column_name`,
      [schema],
    );
    expect(linkColumns.rows.map((r) => r.column_name)).toEqual([
      'created_at',
      'deleted_at',
      'destination_url',
      'expires_at',
      'id',
      'is_custom_alias',
      'metadata',
      'owner_id',
      'redirect_status',
      'short_code',
      'status',
    ]);
  });
});
