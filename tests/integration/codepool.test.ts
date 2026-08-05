/**
 * PoolCodeAllocator against a real PostgreSQL.
 *
 * Every property asserted here is a property of the DATABASE, not of the
 * TypeScript. `FOR UPDATE SKIP LOCKED` either lets N sessions claim N distinct
 * rows without blocking each other or it does not, and no in-memory fake can
 * answer that question -- a fake would simply reimplement the guarantee it is
 * supposed to be checking, and would pass whether or not the real query is
 * correct.
 *
 * The three claims:
 *   1. Concurrent claims never hand out the same code.
 *   2. An exhausted pool throws and does NOT fall back to random generation.
 *   3. Refill is idempotent -- running it twice does not duplicate.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';

import { CodePoolExhaustedError } from '../../backend/src/domain/shared/errors.js';
import { PoolCodeAllocator } from '../../backend/src/infrastructure/codes/PoolCodeAllocator.js';
import type { Database } from '../../backend/src/infrastructure/db/pool.js';
import { ShortCodeGenerator } from '../../backend/src/infrastructure/security/ShortCodeGenerator.js';
import { seedCodePool } from '../support/fixtures.js';
import { createTestDatabase, type TestDatabase } from '../support/harness.js';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

let harness: TestDatabase;
let db: Database;
let allocator: PoolCodeAllocator;

beforeAll(() => {
  harness = createTestDatabase(inject('testDatabaseUrl'));
  db = harness.db;
  allocator = new PoolCodeAllocator({
    db,
    metrics: harness.metrics,
    generator: new ShortCodeGenerator({ alphabet: ALPHABET, length: 8 }),
  });
});

beforeEach(async () => {
  await db.query('test.clear_code_pool', 'DELETE FROM code_pool');
});

afterAll(async () => {
  await db.query('test.clear_code_pool', 'DELETE FROM code_pool');
  await harness.close();
});

async function unclaimedCount(): Promise<number> {
  const result = await db.query<{ count: string }>(
    'test.count_unclaimed',
    'SELECT count(*)::text AS count FROM code_pool WHERE claimed_at IS NULL',
  );
  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

async function totalCount(): Promise<number> {
  const result = await db.query<{ count: string }>(
    'test.count_all',
    'SELECT count(*)::text AS count FROM code_pool',
  );
  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

describe('atomic claim', () => {
  /**
   * THE concurrency test named in the migration plan's regression-risk table.
   *
   * Two replicas claiming the same code would issue two links with one short
   * code -- caught by the unique index on insert, but only after the second
   * caller has already been told which code it got. The claim must be the
   * arbiter, not the insert.
   *
   * 20 parallel claims are fired without awaiting in sequence, so they contend
   * on the same partial index at the same time. The pool holds exactly 20
   * codes, so anything less than a perfect 20-of-20 distinct result is a
   * failure: a duplicate proves the lock is wrong, and a null proves rows were
   * skipped that should have been claimable.
   */
  it('never hands the same code to two concurrent claimers', async () => {
    const seeded = Array.from({ length: 20 }, (_, i) => `cc${String(i).padStart(6, '0')}`);
    await seedCodePool(db, seeded);

    const claimed = await Promise.all(Array.from({ length: 20 }, () => allocator.allocate()));

    expect(claimed).toHaveLength(20);
    expect(new Set(claimed).size).toBe(20);
    /* Every claim came from the pool -- none was invented. */
    expect([...claimed].sort()).toEqual([...seeded].sort());

    /* And the pool agrees: nothing unclaimed, every row stamped. */
    expect(await unclaimedCount()).toBe(0);
    expect(await totalCount()).toBe(20);
  });

  it('marks a claimed code so it can never be claimed again', async () => {
    await seedCodePool(db, ['solitary']);

    expect(await allocator.allocate()).toBe('solitary');
    await expect(allocator.allocate()).rejects.toBeInstanceOf(CodePoolExhaustedError);
  });
});

describe('exhaustion', () => {
  /**
   * The load-bearing negative assertion of the whole design.
   *
   * A fallback to random generation on an empty pool would look like
   * resilience and behave like a hidden regression: the pool would silently
   * stop being used, `code_pool_available` would sit at zero unnoticed, and the
   * capacity cliff v1.1 exists to remove would be back with no signal at all.
   * Exhaustion must be a 503 that someone has to act on.
   */
  it('throws on an empty pool and does not fall back to random', async () => {
    expect(await totalCount()).toBe(0);

    await expect(allocator.allocate()).rejects.toBeInstanceOf(CodePoolExhaustedError);

    /* The proof that no fallback occurred: a random generator would have
       returned a string. Assert the rejection carries the pool's own error
       code, not the generic generation-exhausted one, so the two failures stay
       distinguishable in an incident. */
    await expect(allocator.allocate()).rejects.toMatchObject({
      code: 'CODE_POOL_EXHAUSTED',
      category: 'unavailable',
    });
  });

  it('is exhausted when every remaining row is already claimed', async () => {
    await seedCodePool(db, ['aaaaaaaa', 'bbbbbbbb']);
    await allocator.allocate();
    await allocator.allocate();

    expect(await totalCount()).toBe(2);
    await expect(allocator.allocate()).rejects.toBeInstanceOf(CodePoolExhaustedError);
  });
});

describe('refill', () => {
  /**
   * Idempotence, asserted on the operation the job actually performs.
   *
   * The refill job is scheduled on an interval and will be re-run after a
   * crash, a rolling restart, or simply because two workers are up. Inserting
   * the same batch twice must be a no-op, or a resumed job double-counts its
   * own progress and the pool accumulates duplicate work.
   */
  it('does not duplicate when the same batch is inserted twice', async () => {
    const codes = ['dup00001', 'dup00002', 'dup00003'];

    expect(await allocator.insert(codes)).toBe(3);
    expect(await totalCount()).toBe(3);

    /* Second pass: ON CONFLICT DO NOTHING, so zero rows and no error. */
    expect(await allocator.insert(codes)).toBe(0);
    expect(await totalCount()).toBe(3);
  });

  it('is a no-op once the pool is at its low-water mark', async () => {
    const first = await allocator.refill(25, 1000);
    expect(first).toBe(25);
    expect(await unclaimedCount()).toBe(25);

    /* Running twice must not top up again — the mark is already met. */
    expect(await allocator.refill(25, 1000)).toBe(0);
    expect(await unclaimedCount()).toBe(25);
    expect(await totalCount()).toBe(25);
  });

  it('resumes a partial fill rather than restarting it', async () => {
    /* Simulates a crashed pass that inserted 10 of the 30 required. */
    await allocator.refill(10, 1000);
    expect(await unclaimedCount()).toBe(10);

    const topUp = await allocator.refill(30, 1000);
    expect(topUp).toBe(20);
    expect(await unclaimedCount()).toBe(30);
  });

  it('respects the batch bound so no pass holds a long transaction', async () => {
    expect(await allocator.refill(1000, 40)).toBe(40);
    expect(await unclaimedCount()).toBe(40);
  });

  it('generates codes that are neither sequential nor ordered by insertion', async () => {
    await allocator.refill(200, 1000);

    const rows = await db.query<{ code: string }>(
      'test.read_pool',
      'SELECT code FROM code_pool ORDER BY code',
    );
    const codes = rows.rows.map((r) => r.code);

    expect(codes).toHaveLength(200);
    expect(codes.every((c) => c.length === 8)).toBe(true);

    /* Enumerability is a security property (ADR-0004). If the generator were a
       counter, adjacent codes would differ by one character in the last
       position; over 200 samples that is unmistakable. */
    let adjacentSharePrefix = 0;
    for (let i = 1; i < codes.length; i += 1) {
      if (codes[i]!.slice(0, 7) === codes[i - 1]!.slice(0, 7)) adjacentSharePrefix += 1;
    }
    expect(adjacentSharePrefix).toBe(0);

    /* And the alphabet is honoured, so nothing outside the URL-safe set can
       reach `links.short_code`. */
    expect(codes.every((c) => [...c].every((ch) => ALPHABET.includes(ch)))).toBe(true);
  });

  it('refills a pool that has been drained by claims', async () => {
    await allocator.refill(5, 1000);
    for (let i = 0; i < 5; i += 1) await allocator.allocate();

    expect(await unclaimedCount()).toBe(0);
    /* Claimed rows are retained, so the top-up counts only UNCLAIMED codes --
       otherwise the pool would appear full while being unable to issue
       anything. */
    expect(await allocator.refill(5, 1000)).toBe(5);
    expect(await unclaimedCount()).toBe(5);
    expect(await totalCount()).toBe(10);
  });
});
