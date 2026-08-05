/**
 * PostgresLinkRepository against a real PostgreSQL.
 *
 * These properties CANNOT be tested with an in-memory fake. Every one of them
 * is a guarantee the database provides -- a unique index on `lower(short_code)`,
 * row comparison semantics, `FOR UPDATE SKIP LOCKED` -- and a fake would simply
 * reimplement the assertion it is supposed to be checking.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';

import { ShortCode } from '../../backend/src/domain/link/ShortCode.js';
import type { NewLinkRecord } from '../../backend/src/domain/link/LinkRepository.js';
import { PostgresLinkRepository } from '../../backend/src/infrastructure/db/PostgresLinkRepository.js';
import type { Database } from '../../backend/src/infrastructure/db/pool.js';
import { insertOwner, truncateAll } from '../support/fixtures.js';
import { createTestDatabase, type TestDatabase } from '../support/harness.js';

let harness: TestDatabase;
let db: Database;
let links: PostgresLinkRepository;
let ownerId: string;
let otherOwnerId: string;

beforeAll(async () => {
  harness = createTestDatabase(inject('testDatabaseUrl'));
  db = harness.db;
  links = new PostgresLinkRepository(db);
  await truncateAll(db);
  ownerId = await insertOwner(db);
  otherOwnerId = await insertOwner(db);
});

afterEach(async () => {
  await db.query('test.clear_links', 'DELETE FROM links');
});

afterAll(async () => {
  await truncateAll(db);
  await harness.close();
});

function newLink(overrides: Partial<NewLinkRecord> = {}): NewLinkRecord {
  return {
    id: randomUUID(),
    shortCode: ShortCode.fromTrusted(randomUUID().slice(0, 7)),
    destination: 'https://example.test/destination',
    ownerId,
    redirectStatus: 302,
    isCustomAlias: false,
    expiresAt: null,
    metadata: {},
    ...overrides,
  };
}

/** Force a deterministic sort key. Pagination must not depend on wall-clock. */
async function setCreatedAt(id: string, iso: string): Promise<void> {
  await db.query(
    'test.set_created_at',
    'UPDATE links SET created_at = $2::timestamptz WHERE id = $1',
    [id, iso],
  );
}

describe('insertIfCodeAvailable', () => {
  /**
   * The TOCTOU property the unique index exists to guarantee.
   *
   * A SELECT-then-INSERT implementation passes a sequential test and fails
   * here: several concurrent requests all observe the alias as free, all
   * insert, and the ones that lose surface a raw constraint violation as a 500
   * instead of a clean 409. Only a genuinely concurrent test can tell the two
   * implementations apart.
   */
  it('admits exactly one of N concurrent inserts of the same alias', async () => {
    const alias = ShortCode.fromTrusted('raceMe1');
    const attempts = 8;

    const results = await Promise.all(
      Array.from({ length: attempts }, () =>
        links.insertIfCodeAvailable(newLink({ shortCode: alias, isCustomAlias: true })),
      ),
    );

    const winners = results.filter((link) => link !== null);
    expect(winners).toHaveLength(1);

    /* And the losers must be `null`, not a rejected promise: the service layer
       maps null to 409 and has no handler for a thrown pg error. */
    expect(results.filter((link) => link === null)).toHaveLength(attempts - 1);

    const stored = await db.query<{ count: string }>(
      'test.count',
      "SELECT count(*)::text AS count FROM links WHERE lower(short_code) = 'raceme1'",
    );
    expect(stored.rows[0]?.count).toBe('1');
  });

  /**
   * Case-insensitive uniqueness with case-sensitive storage.
   *
   * Catches the squatting attack the asymmetry exists to prevent: registering
   * `PayPal` once `paypal` is taken and passing the result off as legitimate.
   */
  it('rejects an alias that differs only in case', async () => {
    const first = await links.insertIfCodeAvailable(
      newLink({ shortCode: ShortCode.fromTrusted('paypal'), isCustomAlias: true }),
    );
    expect(first).not.toBeNull();

    const squat = await links.insertIfCodeAvailable(
      newLink({ shortCode: ShortCode.fromTrusted('PayPal'), isCustomAlias: true }),
    );
    expect(squat).toBeNull();

    /* Storage stays case-sensitive -- the winner keeps the case it was created
       with. Lower-casing on write would silently shrink the keyspace. */
    expect(first?.shortCode.value).toBe('paypal');
  });

  it('resolves a code case-insensitively', async () => {
    await links.insertIfCodeAvailable(
      newLink({ shortCode: ShortCode.fromTrusted('MiXeDcS'), isCustomAlias: true }),
    );

    const found = await links.findByCode(ShortCode.fromTrusted('mixedcs'));
    expect(found?.shortCode.value).toBe('MiXeDcS');
  });
});

describe('list (keyset pagination)', () => {
  /**
   * The instability OFFSET would introduce.
   *
   * With `LIMIT 2 OFFSET 2`, inserting a newer row between page 1 and page 2
   * shifts every subsequent row down one position, so the caller sees item #2
   * twice and never sees item #4. Keyset pagination anchors on the last row's
   * sort key, so the second page is unaffected by anything inserted ahead of
   * it. This test fails loudly if the implementation is ever "optimised" back
   * to OFFSET.
   */
  it('is unaffected by a row inserted mid-pagination', async () => {
    const created: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const link = await links.insertIfCodeAvailable(newLink());
      expect(link).not.toBeNull();
      /* Descending by created_at: index 0 is the NEWEST. */
      await setCreatedAt(link!.id, `2026-01-0${String(4 - index)}T00:00:00Z`);
      created.push(link!.id);
    }

    const page1 = await links.list({ ownerId, limit: 2 });
    expect(page1.items.map((l) => l.id)).toEqual([created[0], created[1]]);
    expect(page1.nextCursor).not.toBeNull();

    /* The disruption: a brand-new row that sorts ahead of the entire result
       set, inserted after page 1 was served. */
    const intruder = await links.insertIfCodeAvailable(newLink());
    await setCreatedAt(intruder!.id, '2026-01-09T00:00:00Z');

    const page2 = await links.list({ ownerId, limit: 2, cursor: page1.nextCursor! });

    expect(page2.items.map((l) => l.id)).toEqual([created[2], created[3]]);
    expect(page2.items.map((l) => l.id)).not.toContain(intruder!.id);
    expect(page2.nextCursor).toBeNull();
  });

  /**
   * A cursor is documented as opaque, so a client that mangles one is a caller
   * error -- but answering it with a 500 turns a client bug into a page. The
   * repository treats an undecodable cursor as "start from the beginning".
   */
  it('treats a malformed cursor as the first page rather than failing', async () => {
    await links.insertIfCodeAvailable(newLink());

    const result = await links.list({ ownerId, limit: 10, cursor: 'not-a-cursor' });
    expect(result.items).toHaveLength(1);
  });

  it('excludes soft-deleted links by default and other owners always', async () => {
    const mine = await links.insertIfCodeAvailable(newLink());
    const theirs = await links.insertIfCodeAvailable(newLink({ ownerId: otherOwnerId }));
    await links.softDelete(mine!.id, ownerId, new Date());

    const visible = await links.list({ ownerId, limit: 10 });
    expect(visible.items).toHaveLength(0);

    const withDeleted = await links.list({ ownerId, limit: 10, includeDeleted: true });
    expect(withDeleted.items.map((l) => l.id)).toEqual([mine!.id]);
    expect(withDeleted.items.map((l) => l.id)).not.toContain(theirs!.id);
  });
});

describe('softDelete', () => {
  /**
   * Ownership is in the UPDATE predicate, not in a preceding SELECT.
   *
   * This is the test that fails if someone "simplifies" the statement by
   * dropping `owner_id = $2` on the assumption the caller already checked --
   * at which point any authenticated tenant can take down any link in the
   * system by id.
   */
  it('refuses to delete a link belonging to another owner', async () => {
    const link = await links.insertIfCodeAvailable(newLink());

    const deleted = await links.softDelete(link!.id, otherOwnerId, new Date());
    expect(deleted).toBe(false);

    const after = await links.findById(link!.id);
    expect(after?.status).toBe('active');
    expect(after?.deletedAt).toBeNull();
  });

  it('soft-deletes for the owner and is not repeatable', async () => {
    const link = await links.insertIfCodeAvailable(newLink());
    const now = new Date('2026-06-01T12:00:00Z');

    expect(await links.softDelete(link!.id, ownerId, now)).toBe(true);

    const after = await links.findById(link!.id);
    expect(after?.status).toBe('deleted');
    expect(after?.deletedAt?.toISOString()).toBe(now.toISOString());

    /* The row is retained so click analytics keep their referent -- and the
       second call reports "nothing to do" rather than succeeding again, which
       is what lets the route return 404 for a double delete. */
    expect(await links.softDelete(link!.id, ownerId, now)).toBe(false);
  });
});

describe('expireBatch', () => {
  /**
   * The bound is the point of the method.
   *
   * An unbounded UPDATE over the links table holds row locks against the table
   * the redirect path reads from; at production size that is a multi-minute
   * stall on Tier 0. If the LIMIT is ever dropped, this test reports 5 instead
   * of 2.
   */
  it('transitions no more rows than the limit allows', async () => {
    const past = new Date('2020-01-01T00:00:00Z');
    for (let index = 0; index < 5; index += 1) {
      await links.insertIfCodeAvailable(newLink({ expiresAt: past }));
    }

    const first = await links.expireBatch(new Date('2026-01-01T00:00:00Z'), 2);
    expect(first).toBe(2);

    const second = await links.expireBatch(new Date('2026-01-01T00:00:00Z'), 2);
    expect(second).toBe(2);

    const third = await links.expireBatch(new Date('2026-01-01T00:00:00Z'), 2);
    expect(third).toBe(1);

    /* Nothing is left, and a fourth sweep is a no-op rather than an error. */
    expect(await links.expireBatch(new Date('2026-01-01T00:00:00Z'), 2)).toBe(0);
  });

  it('leaves unexpired and already-deleted links alone', async () => {
    const future = await links.insertIfCodeAvailable(
      newLink({ expiresAt: new Date('2099-01-01T00:00:00Z') }),
    );
    const perpetual = await links.insertIfCodeAvailable(newLink());
    const deleted = await links.insertIfCodeAvailable(
      newLink({ expiresAt: new Date('2020-01-01T00:00:00Z') }),
    );
    await links.softDelete(deleted!.id, ownerId, new Date());

    const swept = await links.expireBatch(new Date('2026-01-01T00:00:00Z'), 100);
    expect(swept).toBe(0);

    expect((await links.findById(future!.id))?.status).toBe('active');
    expect((await links.findById(perpetual!.id))?.status).toBe('active');
    /* A deleted link must NOT be flipped to `disabled`: the schema's
       links_deleted_consistency constraint would reject it, and the 410 reason
       reported to callers would silently change. */
    expect((await links.findById(deleted!.id))?.status).toBe('deleted');
  });
});

describe('countByOwner', () => {
  it('counts only the owner\'s live links', async () => {
    await links.insertIfCodeAvailable(newLink());
    const gone = await links.insertIfCodeAvailable(newLink());
    await links.insertIfCodeAvailable(newLink({ ownerId: otherOwnerId }));
    await links.softDelete(gone!.id, ownerId, new Date());

    expect(await links.countByOwner(ownerId)).toBe(1);
    expect(await links.countByOwner(otherOwnerId)).toBe(1);
  });
});
