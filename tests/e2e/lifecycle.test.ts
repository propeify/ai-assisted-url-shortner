/**
 * Full link lifecycle through the real HTTP stack.
 *
 * The app is booted in-process with `buildContext` + `buildServer` and driven
 * with `app.inject()`. Nothing is stubbed: real routing, real hooks, real
 * helmet and CORS plugins, real error handler, real PostgreSQL.
 *
 * The path this file walks -- create -> redirect -> analytics -> delete -> 410
 * -- is the one that crosses every layer and every reliability tier, so it is
 * the one that catches wiring defects the unit suite structurally cannot see:
 * a route registered under the wrong prefix, a header set on the wrong reply,
 * a presenter that drops a field the contract requires.
 *
 * DESTINATIONS ARE IP LITERALS ON PURPOSE. `DestinationUrl` skips DNS entirely
 * for an address literal, so these tests never touch a resolver and cannot
 * fail on a CI runner with no egress.
 */

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { insertApiKey, insertOwner, truncateAll } from '../support/fixtures.js';
import { bootTestApp, expectProblem, type TestApp } from '../support/harness.js';

const DESTINATION = 'https://93.184.216.34/campaign/landing';

let harness: TestApp;
let apiKey: string;

beforeAll(async () => {
  harness = await bootTestApp(inject('testDatabaseUrl'));
  await truncateAll(harness.ctx.db);

  const ownerId = await insertOwner(harness.ctx.db);
  const seeded = await insertApiKey(harness.ctx.db, ownerId, {
    hasher: harness.ctx.apiKeyHasher,
  });
  apiKey = seeded.plaintext;
});

afterAll(async () => {
  await truncateAll(harness.ctx.db);
  await harness.close();
});

interface LinkPayload {
  id: string;
  shortCode: string;
  shortUrl: string;
  destinationUrl: string;
  status: string;
  redirectStatus: number;
  isCustomAlias: boolean;
  createdAt: string;
  expiresAt: string | null;
}

async function createLink(body: Record<string, unknown>): Promise<LinkPayload> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/v1/links',
    headers: { 'x-api-key': apiKey },
    payload: body,
  });

  expect(response.statusCode).toBe(201);
  return response.json<LinkPayload>();
}

describe('create -> redirect -> analytics -> delete -> gone', () => {
  it('walks the whole lifecycle', async () => {
    /* --- Create --------------------------------------------------------- */
    const created = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: DESTINATION },
    });

    expect(created.statusCode).toBe(201);
    const link = created.json<LinkPayload>();

    /* The Location header points at the created RESOURCE, per HTTP semantics
       -- not at the short URL, which is a different thing entirely and is
       carried in the body. Conflating the two is the usual mistake here. */
    expect(created.headers['location']).toBe(`/api/v1/links/${link.id}`);

    expect(link).toMatchObject({
      destinationUrl: DESTINATION,
      status: 'active',
      redirectStatus: 302,
      isCustomAlias: false,
      expiresAt: null,
    });
    expect(link.shortUrl).toBe(`http://localhost:3111/${link.shortCode}`);
    expect(link.shortCode).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    /* --- Redirect (Tier 0, unauthenticated) ------------------------------ */
    const redirect = await harness.app.inject({
      method: 'GET',
      url: `/${link.shortCode}`,
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36' },
    });

    /* 302, not 301. A 301 is cached by the browser indefinitely, which
       destroys click analytics and makes takedown impossible -- the client
       simply stops asking us. */
    expect(redirect.statusCode).toBe(302);
    expect(redirect.headers['location']).toBe(DESTINATION);

    /* Takedown latency is bounded by whatever intermediaries may cache. */
    expect(redirect.headers['cache-control']).toBe('public, max-age=0');

    /* Our path must not leak to the destination in a Referer header. */
    expect(redirect.headers['referrer-policy']).toBe('no-referrer');

    /* --- Analytics (Tier 2) ---------------------------------------------- */
    /* The click is buffered, never awaited by the redirect. Flushing and
       rolling up explicitly is how this test stays deterministic: waiting for
       the background interval would make it a timing test. */
    await harness.ctx.clickRecorder.flush();

    const from = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const to = new Date(Date.now() + 2 * 60 * 60 * 1000);
    await harness.ctx.analytics.rollup(from, to, 'hour');

    const analytics = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/links/${link.id}/analytics?from=${from.toISOString()}&to=${to.toISOString()}`,
      headers: { 'x-api-key': apiKey },
    });

    expect(analytics.statusCode).toBe(200);
    const report = analytics.json<{
      linkId: string;
      shortCode: string;
      totalClicks: number;
      humanClicks: number;
      timeSeries: unknown[];
      deviceBreakdown: { value: string; count: number }[];
      _approximation: string;
    }>();

    expect(report.linkId).toBe(link.id);
    expect(report.shortCode).toBe(link.shortCode);
    expect(report.totalClicks).toBe(1);
    expect(report.humanClicks).toBe(1);
    expect(report.timeSeries).toHaveLength(1);
    expect(report.deviceBreakdown).toContainEqual({ value: 'desktop', count: 1 });

    /* The caveat is stated in the payload, not only in the docs: a consumer
       that treats these figures as exact will draw wrong conclusions. */
    expect(report._approximation).toContain('lower-bound');

    /* --- Delete (the abuse takedown path) -------------------------------- */
    const deleted = await harness.app.inject({
      method: 'DELETE',
      url: `/api/v1/links/${link.id}`,
      headers: { 'x-api-key': apiKey },
    });
    expect(deleted.statusCode).toBe(204);

    /* --- Gone, not missing ----------------------------------------------- */
    /* Cache invalidation happens BEFORE the delete responds, so the caller is
       never told the link is dead while this replica is still redirecting it.
       If invalidation were moved after the response -- or dropped -- this
       assertion sees a 302 from the local cache tier. */
    const afterDelete = await harness.app.inject({
      method: 'GET',
      url: `/${link.shortCode}`,
    });

    /* 410, never 404: the code was valid and is now permanently dead. A 404
       invites a retry with a corrected code; a 410 does not. */
    expectProblem(afterDelete, { status: 410, code: 'LINK_GONE' });

    /* The row is retained so the analytics keep their referent. */
    const analyticsAfterDelete = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/links/${link.id}/analytics`,
      headers: { 'x-api-key': apiKey },
    });
    expect(analyticsAfterDelete.statusCode).toBe(200);
    expect(analyticsAfterDelete.json<{ totalClicks: number }>().totalClicks).toBe(1);
  });

  it('answers 404 for a code that never existed', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/zzzzzzz' });
    expectProblem(response, { status: 404, code: 'LINK_NOT_FOUND' });
  });

  it('answers 410 for a link that has expired', async () => {
    const link = await createLink({
      url: 'https://93.184.216.34/expiring',
      alias: 'expire-soon',
      expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });

    /* Expiry is moved into the past in the database rather than by waiting.
       A test that sleeps for a TTL is a test that is slow when it passes and
       flaky when the machine is loaded. */
    await harness.ctx.db.query(
      'test.force_expiry',
      "UPDATE links SET expires_at = now() - interval '1 hour' WHERE id = $1",
      [link.id],
    );
    await harness.ctx.cache.invalidate(link.shortCode);

    const response = await harness.app.inject({ method: 'GET', url: `/${link.shortCode}` });
    const problem = expectProblem(response, { status: 410, code: 'LINK_GONE' });
    expect(problem.errors).toMatchObject({ reason: 'expired' });
  });
});

describe('create options', () => {
  it('honours an explicit redirect status override', async () => {
    const link = await createLink({
      url: 'https://93.184.216.34/permanent',
      alias: 'perma-link',
      redirectStatus: 301,
    });
    expect(link.redirectStatus).toBe(301);
    expect(link.isCustomAlias).toBe(true);

    const redirect = await harness.app.inject({ method: 'GET', url: '/perma-link' });
    expect(redirect.statusCode).toBe(301);
  });

  it('preserves alias case while reserving it case-insensitively', async () => {
    const link = await createLink({ url: 'https://93.184.216.34/case', alias: 'MixedCase' });
    expect(link.shortCode).toBe('MixedCase');

    /* Resolution is case-insensitive... */
    const lower = await harness.app.inject({ method: 'GET', url: '/mixedcase' });
    expect(lower.statusCode).toBe(302);

    /* ...and so is the uniqueness check, so the lower-cased form cannot be
       claimed by anyone else. */
    const squat = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/squat', alias: 'mixedcase' },
    });
    expectProblem(squat, { status: 409, code: 'ALIAS_UNAVAILABLE' });
  });

  it('rejects an expiry that is already in the past', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: {
        url: 'https://93.184.216.34/stale',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
    });
    expectProblem(response, { status: 422, code: 'VALIDATION_FAILED' });
  });

  it('rejects an unknown body property rather than ignoring it', async () => {
    /* `additionalProperties: false`. Silently ignoring an unrecognised field
       means a client that misspells `expiresAt` gets a link that never
       expires and no indication anything went wrong. */
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/typo', expiredAt: '2030-01-01T00:00:00Z' },
    });
    expectProblem(response, { status: 422, code: 'VALIDATION_FAILED' });
  });
});

describe('listing', () => {
  it('clamps an oversized limit instead of rejecting it', async () => {
    /* A caller asking for 10,000 rows gets 100, not an error. The cap protects
       the database either way, and rejecting would break a naive integration
       for no additional safety. */
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links?limit=10000',
      headers: { 'x-api-key': apiKey },
    });

    expect(response.statusCode).toBe(200);
    const page = response.json<{ items: LinkPayload[]; nextCursor: string | null }>();
    expect(page.items.length).toBeLessThanOrEqual(100);
    expect(page).toHaveProperty('nextCursor');
  });

  it('paginates by cursor without repeating an item', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links?limit=1',
      headers: { 'x-api-key': apiKey },
    });
    const first = response.json<{ items: LinkPayload[]; nextCursor: string | null }>();
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();

    const next = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/links?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? '')}`,
      headers: { 'x-api-key': apiKey },
    });
    const second = next.json<{ items: LinkPayload[] }>();
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  });

  it('excludes deleted links from the listing', async () => {
    const link = await createLink({ url: 'https://93.184.216.34/to-remove', alias: 'remove-me' });

    await harness.app.inject({
      method: 'DELETE',
      url: `/api/v1/links/${link.id}`,
      headers: { 'x-api-key': apiKey },
    });

    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links?limit=100',
      headers: { 'x-api-key': apiKey },
    });
    const ids = response.json<{ items: LinkPayload[] }>().items.map((l) => l.id);
    expect(ids).not.toContain(link.id);
  });
});

describe('operational endpoints', () => {
  /**
   * Liveness must never touch a dependency. If it did, a database blip would
   * make the orchestrator kill every healthy replica, converting a recoverable
   * dependency outage into a total outage and a crash-loop.
   */
  it('reports liveness without consulting anything', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/live' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: 'alive',
      service: 'url-shortener-api-test',
    });
  });

  it('reports readiness from PostgreSQL alone', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/ready' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ready' });
  });

  /**
   * Redis is down for this entire suite, and the service reports `degraded`
   * with HTTP 200. That combination is the contract: an operator needs to see
   * the degradation, and an automated consumer must not treat it as failure.
   */
  it('reports degraded with 200 while Redis is unavailable', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(
      response.json<{ status: string; checks: { database: string; redis: string } }>(),
    ).toMatchObject({
      status: 'degraded',
      checks: { database: 'up', redis: 'down' },
    });
  });

  /**
   * No metric may be labelled with a short code, link id, API key or URL --
   * those are unbounded label sets that destroy the Prometheus instance
   * pointed at them. Asserted against a code this suite actually created.
   */
  it('exposes metrics with no unbounded labels', async () => {
    const link = await createLink({ url: 'https://93.184.216.34/metrics-probe' });
    await harness.app.inject({ method: 'GET', url: `/${link.shortCode}` });

    const response = await harness.app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('redirect_total');
    expect(response.body).not.toContain(link.shortCode);
    expect(response.body).not.toContain(link.id);
    expect(response.body).not.toContain(apiKey);
  });
});

describe('documented but unimplemented', () => {
  /**
   * NOT A PASSING TEST -- a recorded gap.
   *
   * openapi.yaml documents an `Idempotency-Key` header on POST /api/v1/links
   * ("a retry carrying the same key returns the original response"; "a replay
   * with the same key but a different body is rejected with 409"), and the
   * schema ships an `idempotency_keys` table for it. Neither is wired up:
   * `registerLinkRoutes` never reads the header, so a retried POST mints a
   * SECOND link.
   *
   * Left as a skip rather than deleted so the divergence between the contract
   * and the implementation stays visible in the test report.
   */
  it.skip('returns the original response for a replayed Idempotency-Key', () => {
    /* Enable once the header is honoured in registerLinkRoutes. */
  });
});
