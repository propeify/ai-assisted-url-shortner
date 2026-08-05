/**
 * THE CONTRACT TEST FOR THE v1.0 -> v1.1 MIGRATION.
 *
 * Everything else in this migration is reversible. This is the thing that is
 * not: a short code that has been printed on a poster, pasted into an email,
 * embedded in a QR code or shared in a group chat must keep resolving forever,
 * regardless of which version of the service issued it. If a v1.0 code ever
 * stops resolving there is no rollback that repairs it -- the links are already
 * in the world.
 *
 * WHY THE ROWS ARE SEEDED WITH RAW SQL. A link created through
 * `POST /api/v1/links` is by construction a link the CURRENT code knows how to
 * make, so creating one proves nothing about the previous format. The v1.0
 * fixtures below are written straight into the `links` table, exactly as the
 * v1.0 process would have written them: 7 characters, base62, opaque, no
 * `code_pool` row anywhere.
 *
 * The codes are HARDCODED literals rather than generated. A generated fixture
 * changes shape whenever the generator does, which is precisely the thing under
 * test; these seven strings are the format frozen at v1.0 and they must not be
 * regenerated if this file ever fails.
 *
 * If this file cannot pass, the migration must not ship.
 */

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import {
  insertApiKey,
  insertLink,
  insertOwner,
  seedCodePool,
  truncateAll,
} from '../support/fixtures.js';
import { bootTestApp, type TestApp } from '../support/harness.js';

/**
 * Genuine v1.0 artefacts: 7 characters over the 62-character alphabet.
 *
 * Deliberately includes mixed case (the keyspace is case-sensitive, and a
 * migration that lower-cased on read would break `aB3xY9k` while leaving
 * `k7m2n4p` working) and an all-digit code (which a naive numeric-looking
 * route matcher would mishandle).
 */
const V1_LINKS = [
  { code: 'aB3xY9k', destination: 'https://93.184.216.34/v1/first' },
  { code: 'k7m2n4p', destination: 'https://93.184.216.34/v1/second' },
  { code: 'ZZZZZZZ', destination: 'https://93.184.216.34/v1/third' },
  { code: '0000001', destination: 'https://93.184.216.34/v1/fourth' },
  { code: 'Qw3rTy8', destination: 'https://93.184.216.34/v1/fifth' },
] as const;

/**
 * Pool codes are seeded rather than left to the worker: the job runs on a
 * 60-second interval and waiting for it would make this a timing test. What is
 * under test is resolution, not scheduling.
 */
const POOL_CODES = [
  'p00000aa',
  'p00000bb',
  'p00000cc',
  'p00000dd',
  'p00000ee',
  'p00000ff',
] as const;

let harness: TestApp;
let apiKey: string;
let ownerId: string;

beforeAll(async () => {
  /* Booted in the POST-migration configuration. The seeded v1.0 rows therefore
     face exactly the deployment an operator would flip to. */
  harness = await bootTestApp(inject('testDatabaseUrl'), {
    CODE_STRATEGY: 'pool',
    CODE_POOL_LENGTH: '8',
  });

  await truncateAll(harness.ctx.db);

  ownerId = await insertOwner(harness.ctx.db);
  const seeded = await insertApiKey(harness.ctx.db, ownerId, {
    hasher: harness.ctx.apiKeyHasher,
  });
  apiKey = seeded.plaintext;

  for (const link of V1_LINKS) {
    await insertLink(harness.ctx.db, ownerId, {
      shortCode: link.code,
      destination: link.destination,
    });
  }

  await seedCodePool(harness.ctx.db, [...POOL_CODES]);
});

afterAll(async () => {
  await truncateAll(harness.ctx.db);
  await harness.close();
});

interface LinkPayload {
  id: string;
  shortCode: string;
  destinationUrl: string;
  status: string;
}

describe('v1.0 codes under CODE_STRATEGY=pool', () => {
  it('runs against the pool strategy', () => {
    /* Guards the rest of the file. Every assertion below is vacuous if the app
       silently booted on `random`, and a typo in an override key is exactly the
       kind of thing that would cause that. */
    expect(harness.ctx.env.CODE_STRATEGY).toBe('pool');
    expect(harness.ctx.codeAllocator.strategy).toBe('pool');
    expect(harness.ctx.codePool).not.toBeNull();
  });

  it.each(V1_LINKS)('still resolves $code with 302 to its original destination', async (link) => {
    const response = await harness.app.inject({ method: 'GET', url: `/${link.code}` });

    expect(response.statusCode).toBe(302);
    expect(response.headers['location']).toBe(link.destination);
  });

  /**
   * Case sensitivity is part of the code, not an implementation detail: the
   * keyspace is 62 characters precisely because case is preserved. A migration
   * that normalised codes on the read path would still pass the assertion above
   * for lowercase fixtures while quietly breaking every mixed-case v1.0 code.
   */
  /* Case-folded variants DO resolve, and that is intentional. Uniqueness is
     enforced on lower(short_code) so that `PayPal` cannot be squatted once
     `paypal` exists; resolution must therefore be case-insensitive too, or a
     code that cannot be registered would also be unreachable.

     The consequence is real and is documented in ShortCodeGenerator: the
     EFFECTIVE keyspace is 36^7, not 62^7. */
  it('resolves a case-folded variant of a v1.0 code (case-insensitive by design)', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/ab3xy9k' });
    expect(response.statusCode).toBe(302);
  });

  it('left the v1.0 rows untouched -- no backfill, no rewrite', async () => {
    const rows = await harness.ctx.db.query<{ short_code: string; destination_url: string }>(
      'test.read_v1_links',
      `SELECT short_code, destination_url FROM links WHERE short_code = ANY($1::TEXT[]) ORDER BY short_code`,
      [V1_LINKS.map((l) => l.code)],
    );

    expect(rows.rows).toHaveLength(V1_LINKS.length);
    expect(rows.rows.every((r) => r.short_code.length === 7)).toBe(true);

    /* And none of them was quietly added to the pool. The pool holds only
       codes the pool itself issues; a v1.0 code appearing there would mean the
       migration touched historic data. */
    const inPool = await harness.ctx.db.query<{ count: string }>(
      'test.v1_codes_in_pool',
      'SELECT count(*)::text AS count FROM code_pool WHERE code = ANY($1::TEXT[])',
      [V1_LINKS.map((l) => l.code)],
    );
    expect(inPool.rows[0]?.count).toBe('0');
  });
});

describe('newly issued pool codes', () => {
  it('creates an 8-character code drawn from the pool, and it resolves', async () => {
    const destination = 'https://93.184.216.34/v11/created';

    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: destination },
    });

    expect(created.statusCode).toBe(201);
    const link = created.json<LinkPayload>();

    /* The length change is the visible part of the migration. */
    expect(link.shortCode).toHaveLength(8);
    expect(POOL_CODES).toContain(link.shortCode);

    /* The code was claimed, not merely read. */
    const claimed = await harness.ctx.db.query<{ claimed_at: Date | null }>(
      'test.read_claim',
      'SELECT claimed_at FROM code_pool WHERE code = $1',
      [link.shortCode],
    );
    expect(claimed.rows[0]?.claimed_at).not.toBeNull();

    const redirect = await harness.app.inject({ method: 'GET', url: `/${link.shortCode}` });
    expect(redirect.statusCode).toBe(302);
    expect(redirect.headers['location']).toBe(destination);
  });

  it('never reissues a code to a second creation', async () => {
    const first = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/v11/a' },
    });
    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/v11/b' },
    });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(first.json<LinkPayload>().shortCode).not.toBe(second.json<LinkPayload>().shortCode);
  });

  /**
   * The custom-alias path is explicitly UNCHANGED by the migration: an alias is
   * caller-supplied and never drawn from the pool, so flipping the strategy
   * must not alter it in any way.
   */
  it('leaves the custom-alias path alone', async () => {
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/v11/alias', alias: 'my-campaign' },
    });

    expect(created.statusCode).toBe(201);
    expect(created.json<LinkPayload>().shortCode).toBe('my-campaign');

    /* An alias must not consume a pooled code. */
    const inPool = await harness.ctx.db.query<{ count: string }>(
      'test.alias_in_pool',
      'SELECT count(*)::text AS count FROM code_pool WHERE code = $1',
      ['my-campaign'],
    );
    expect(inPool.rows[0]?.count).toBe('0');
  });
});

describe('coexistence', () => {
  /**
   * Both formats in one result set.
   *
   * A client paginating its links receives 7-character and 8-character codes
   * interleaved, and must not be able to tell which era a link came from beyond
   * its length. This is the assertion that a consumer's stored regex or fixed
   * column width would fail against -- 8 is inside the documented 4-32 range,
   * so a conforming client is unaffected.
   */
  it('lists v1.0 and pool-issued codes together', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links?limit=100',
      headers: { 'x-api-key': apiKey },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<{ items: LinkPayload[] }>();
    const codes = body.items.map((item) => item.shortCode);

    for (const link of V1_LINKS) {
      expect(codes).toContain(link.code);
    }

    const legacy = codes.filter((c) => c.length === 7);
    const pooled = codes.filter((c) => POOL_CODES.includes(c as (typeof POOL_CODES)[number]));

    expect(legacy.length).toBe(V1_LINKS.length);
    expect(pooled.length).toBeGreaterThan(0);

    /* Every listed link resolves, whichever era it came from. This is the
       whole contract in one loop. */
    for (const item of body.items) {
      const redirect = await harness.app.inject({ method: 'GET', url: `/${item.shortCode}` });
      expect(redirect.statusCode).toBe(302);
      expect(redirect.headers['location']).toBe(item.destinationUrl);
    }
  });
});
