/**
 * Rollback is a flag flip.
 *
 * The migration plan claims that reverting v1.1 costs one configuration change
 * and no data work: `links` was never altered, so a code issued from the pool is
 * indistinguishable from any other code once it is stored, and the read path --
 * which never had an opinion about how a code was produced -- cannot tell that
 * anything changed.
 *
 * A claim of reversibility that has not been executed is a hypothesis. This file
 * executes it: create under `pool`, tear the process down, boot the SAME
 * database under `random`, and assert the pool-issued codes still resolve while
 * new creations return to the v1.0 format.
 *
 * The two apps are booted sequentially against one schema on purpose. Each has
 * its own in-process LRU, so the second app resolves the first app's codes from
 * PostgreSQL with a cold cache -- if resolution depended on anything the
 * creating process held in memory, this is where it would show.
 */

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { insertApiKey, insertOwner, seedCodePool, truncateAll } from '../support/fixtures.js';
import { bootTestApp, type TestApp } from '../support/harness.js';

const POOL_CODES = ['r0000aaa', 'r0000bbb', 'r0000ccc', 'r0000ddd'] as const;

const DESTINATIONS = [
  'https://93.184.216.34/rollback/one',
  'https://93.184.216.34/rollback/two',
] as const;

interface LinkPayload {
  id: string;
  shortCode: string;
  destinationUrl: string;
}

let apiKey: string;
/** Codes issued by the `pool` deployment, carried across the flag flip. */
const issuedUnderPool: string[] = [];

let poolApp: TestApp;
let randomApp: TestApp;

beforeAll(async () => {
  const databaseUrl = inject('testDatabaseUrl');

  /* --- Phase 1: running on v1.1 ----------------------------------------- */
  poolApp = await bootTestApp(databaseUrl, {
    CODE_STRATEGY: 'pool',
    CODE_POOL_LENGTH: '8',
  });

  await truncateAll(poolApp.ctx.db);

  const ownerId = await insertOwner(poolApp.ctx.db);
  const seeded = await insertApiKey(poolApp.ctx.db, ownerId, {
    hasher: poolApp.ctx.apiKeyHasher,
  });
  apiKey = seeded.plaintext;

  await seedCodePool(poolApp.ctx.db, [...POOL_CODES]);

  for (const destination of DESTINATIONS) {
    const created = await poolApp.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: destination },
    });
    if (created.statusCode !== 201) {
      throw new Error(`pool-phase create failed: ${created.statusCode} ${created.body}`);
    }
    issuedUnderPool.push(created.json<LinkPayload>().shortCode);
  }

  /* --- The rollback ------------------------------------------------------ *
   * Shut the v1.1 deployment down and bring the previous configuration back
   * against the identical database. No migration is run in between; that is
   * the point. `code_pool` is simply left in place, unused and inert, exactly
   * as it would be during a real revert. */
  await poolApp.close();

  randomApp = await bootTestApp(databaseUrl, { CODE_STRATEGY: 'random' });
});

afterAll(async () => {
  await truncateAll(randomApp.ctx.db);
  await randomApp.close();
});

describe('the pool deployment', () => {
  it('issued 8-character codes from the pool', () => {
    expect(issuedUnderPool).toHaveLength(DESTINATIONS.length);
    for (const code of issuedUnderPool) {
      expect(code).toHaveLength(8);
      expect(POOL_CODES).toContain(code);
    }
  });
});

describe('after flipping back to CODE_STRATEGY=random', () => {
  it('is genuinely running the v1.0 strategy', () => {
    expect(randomApp.ctx.env.CODE_STRATEGY).toBe('random');
    expect(randomApp.ctx.codeAllocator.strategy).toBe('random');
    /* No pool adapter is even constructed, so nothing can accidentally claim
       from a table the rolled-back deployment is not supposed to be using. */
    expect(randomApp.ctx.codePool).toBeNull();
  });

  /**
   * The assertion the rollback claim rests on. These codes were produced by a
   * mechanism the running process no longer contains -- and it does not matter,
   * because resolution reads `links` and nothing else.
   */
  it('still resolves every code issued under pool', async () => {
    expect(issuedUnderPool).toHaveLength(DESTINATIONS.length);

    for (const [index, code] of issuedUnderPool.entries()) {
      const response = await randomApp.app.inject({ method: 'GET', url: `/${code}` });

      expect(response.statusCode).toBe(302);
      expect(response.headers['location']).toBe(DESTINATIONS[index]);
    }
  });

  it('issues v1.0-format codes again for new links', async () => {
    const created = await randomApp.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/rollback/after' },
    });

    expect(created.statusCode).toBe(201);
    const link = created.json<LinkPayload>();

    /* Back to SHORT_CODE_LENGTH, and not drawn from the pool. */
    expect(link.shortCode).toHaveLength(7);
    expect(POOL_CODES).not.toContain(link.shortCode as (typeof POOL_CODES)[number]);

    const redirect = await randomApp.app.inject({ method: 'GET', url: `/${link.shortCode}` });
    expect(redirect.statusCode).toBe(302);
  });

  /**
   * The rolled-back deployment must not touch the pool at all. If it kept
   * claiming, the unclaimed count would fall and a subsequent roll-FORWARD
   * would find codes marked as issued that no link references -- a slow leak
   * that is invisible until the pool empties.
   */
  it('claims nothing further from the pool', async () => {
    const unclaimed = await randomApp.ctx.db.query<{ count: string }>(
      'test.count_unclaimed',
      'SELECT count(*)::text AS count FROM code_pool WHERE claimed_at IS NULL',
    );

    /* Exactly the codes not consumed during the pool phase remain. */
    expect(unclaimed.rows[0]?.count).toBe(String(POOL_CODES.length - DESTINATIONS.length));
  });

  /**
   * And the schema rollback itself is safe to defer indefinitely: dropping
   * `code_pool` (002.down.sql) removes nothing the read path uses. Asserted
   * structurally rather than by running the migration, which the migrations
   * suite already covers against its own scratch schema.
   */
  it('has no foreign key from links to code_pool', async () => {
    const fks = await randomApp.ctx.db.query<{ conname: string }>(
      'test.links_fks',
      `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class t ON t.oid = c.confrelid
        WHERE c.conrelid = 'links'::regclass AND c.contype = 'f' AND t.relname = 'code_pool'`,
    );

    expect(fks.rows).toHaveLength(0);
  });
});
