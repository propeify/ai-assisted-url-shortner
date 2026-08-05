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

async function objectCount(pool: pg.Pool, schemaName: string): Promise<number> {
  const result = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')`,
    [schemaName],
  );
  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

describe('001_initial_schema', () => {
  it('produces an identical schema after up -> down -> up', async () => {
    await runMigration(scratchUrl, 'up');
    const afterFirstUp = await snapshot(scratch, schema);

    /* Sanity: the snapshot is worth comparing only if it captured something. */
    expect(afterFirstUp.tables.length).toBeGreaterThan(5);
    expect(afterFirstUp.indexes.length).toBeGreaterThan(5);

    await runMigration(scratchUrl, 'down');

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
    expect(output).not.toContain('MODIFIED SINCE APPLIED');
    expect(output).not.toContain('PENDING');
  });
});
