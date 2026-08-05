/**
 * PostgresApiKeyRepository against a real PostgreSQL.
 *
 * Two of these tests exist because of defects that only a real database can
 * expose: a column that must never be selected, and a parameter that must
 * carry an explicit cast. Neither is observable from a fake.
 */

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from 'vitest';

import { PostgresApiKeyRepository } from '../../backend/src/infrastructure/db/PostgresApiKeyRepository.js';
import type { Database } from '../../backend/src/infrastructure/db/pool.js';
import { insertApiKey, insertOwner, truncateAll } from '../support/fixtures.js';
import { createTestDatabase, type TestDatabase } from '../support/harness.js';

let harness: TestDatabase;
let db: Database;
let repository: PostgresApiKeyRepository;
let ownerId: string;
let otherOwnerId: string;

beforeAll(async () => {
  harness = createTestDatabase(inject('testDatabaseUrl'));
  db = harness.db;
  repository = new PostgresApiKeyRepository(db);
  await truncateAll(db);
  ownerId = await insertOwner(db);
  otherOwnerId = await insertOwner(db);
});

afterEach(async () => {
  await db.query('test.clear_keys', 'DELETE FROM api_keys');
});

afterAll(async () => {
  await truncateAll(db);
  await harness.close();
});

async function readColumn<T>(id: string, column: string): Promise<T | undefined> {
  /* The column name is a literal from this file, never caller input. */
  const result = await db.query<Record<string, T>>(
    'test.read_api_key_column',
    `SELECT ${column} AS value FROM api_keys WHERE id = $1`,
    [id],
  );
  return result.rows[0]?.['value'];
}

describe('findByHash', () => {
  /**
   * `key_hash` must never travel back to the application.
   *
   * The hash is the whole credential once the pepper is known, and an object
   * that carries it will eventually be logged, serialised into an error, or
   * returned by a debug endpoint. The defence is that the SELECT does not list
   * the column at all -- which a `SELECT *` "cleanup" would quietly undo.
   */
  it('never returns the stored hash', async () => {
    const seeded = await insertApiKey(db, ownerId);

    const key = await repository.findByHash(seeded.hash);
    expect(key).not.toBeNull();
    expect(key?.id).toBe(seeded.id);

    const serialised = JSON.stringify(key);
    expect(serialised).not.toContain(seeded.hash);
    expect(Object.keys(key ?? {})).not.toContain('keyHash');
    expect(Object.keys(key ?? {})).not.toContain('key_hash');

    /* The prefix IS returned -- it is the field that lets a user tell which of
       their keys to revoke -- but it must be a prefix, not the key. */
    expect(seeded.plaintext.startsWith(key?.keyPrefix ?? '')).toBe(true);
    expect((key?.keyPrefix ?? '').length).toBeLessThan(seeded.plaintext.length);
  });

  it('returns null for an unknown hash rather than throwing', async () => {
    expect(await repository.findByHash('f'.repeat(64))).toBeNull();
  });

  /**
   * A revoked or expired key is still RETURNED by the repository; the decision
   * to reject it belongs to the authentication service. Filtering here would
   * make the two indistinguishable from "unknown key" in the metrics, which is
   * the only place defenders can see the difference.
   */
  it('returns revoked and expired keys and leaves the verdict to the caller', async () => {
    const revoked = await insertApiKey(db, ownerId, { revokedAt: new Date('2026-01-01') });
    const expired = await insertApiKey(db, ownerId, { expiresAt: new Date('2026-01-01') });

    expect((await repository.findByHash(revoked.hash))?.revokedAt).not.toBeNull();
    expect((await repository.findByHash(expired.hash))?.expiresAt).not.toBeNull();
  });
});

describe('revoke', () => {
  /**
   * Ownership is enforced in the UPDATE predicate. Without `owner_id = $2`,
   * any authenticated tenant could revoke any key in the system by id -- a
   * denial of service against every other tenant.
   */
  it('refuses to revoke a key belonging to another owner', async () => {
    const seeded = await insertApiKey(db, ownerId);

    expect(await repository.revoke(seeded.id, otherOwnerId, new Date())).toBe(false);
    expect(await readColumn<Date | null>(seeded.id, 'revoked_at')).toBeNull();

    /* And the key still authenticates, which is the property that actually
       matters to the victim. */
    expect((await repository.findByHash(seeded.hash))?.revokedAt).toBeNull();
  });

  it('revokes for the owner exactly once', async () => {
    const seeded = await insertApiKey(db, ownerId);
    const now = new Date('2026-05-05T08:00:00.000Z');

    expect(await repository.revoke(seeded.id, ownerId, now)).toBe(true);
    expect((await readColumn<Date>(seeded.id, 'revoked_at'))?.toISOString()).toBe(
      now.toISOString(),
    );

    /* The second call reports false. Reporting true would let a UI claim it
       had just revoked a key that was already dead, hiding the fact that
       someone else revoked it earlier. */
    expect(await repository.revoke(seeded.id, ownerId, new Date())).toBe(false);
  });

  it('reports false for a key id that does not exist', async () => {
    expect(await repository.revoke(randomUUID(), ownerId, new Date())).toBe(false);
  });
});

describe('touchLastUsed', () => {
  /**
   * REGRESSION TEST FOR A REAL DEFECT.
   *
   * The statement compares `last_used_at < $2 - interval '1 minute'`. Without
   * the explicit `$2::timestamptz` cast, PostgreSQL cannot infer a type for the
   * parameter inside that arithmetic and rejects the statement outright. The
   * call site is deliberately fire-and-forget (`void ... .catch(() => undefined)`)
   * so authentication kept succeeding while `last_used_at` silently stayed
   * NULL forever.
   *
   * The defect is invisible to any test that does not read the column back
   * afterwards -- which is precisely why this test asserts on the column and
   * not on the promise resolving.
   */
  it('actually writes the column', async () => {
    const seeded = await insertApiKey(db, ownerId);
    expect(await readColumn<Date | null>(seeded.id, 'last_used_at')).toBeNull();

    const now = new Date('2026-05-05T08:00:00.000Z');
    await repository.touchLastUsed(seeded.id, now);

    expect((await readColumn<Date>(seeded.id, 'last_used_at'))?.toISOString()).toBe(
      now.toISOString(),
    );
  });

  /**
   * Write coarsening. Updating on every request would mean a row write on the
   * authentication path of every single API call -- pure write amplification
   * for a field nobody reads at that resolution.
   */
  it('does not rewrite the column again within the coarsening window', async () => {
    const seeded = await insertApiKey(db, ownerId);
    const first = new Date('2026-05-05T08:00:00.000Z');
    await repository.touchLastUsed(seeded.id, first);

    /* Thirty seconds later: inside the one-minute window, so no write. */
    await repository.touchLastUsed(seeded.id, new Date('2026-05-05T08:00:30.000Z'));
    expect((await readColumn<Date>(seeded.id, 'last_used_at'))?.toISOString()).toBe(
      first.toISOString(),
    );

    /* Ninety seconds later: outside the window, so it advances. */
    const later = new Date('2026-05-05T08:01:30.000Z');
    await repository.touchLastUsed(seeded.id, later);
    expect((await readColumn<Date>(seeded.id, 'last_used_at'))?.toISOString()).toBe(
      later.toISOString(),
    );
  });

  it('is a silent no-op for an unknown key id', async () => {
    await expect(repository.touchLastUsed(randomUUID(), new Date())).resolves.toBeUndefined();
  });
});

describe('listByOwner', () => {
  it('returns only the owner\'s keys and never a hash', async () => {
    const mine = await insertApiKey(db, ownerId);
    await insertApiKey(db, otherOwnerId);

    const keys = await repository.listByOwner(ownerId);
    expect(keys.map((k) => k.id)).toEqual([mine.id]);
    expect(JSON.stringify(keys)).not.toContain(mine.hash);
  });
});
