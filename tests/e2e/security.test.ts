/**
 * Ingress safety, authentication and tenant isolation, end to end.
 *
 * An unguarded URL shortener is not a convenience with a bug -- it is a weapon.
 * It launders an attacker's request through a trusted-looking domain, which is
 * exactly what makes SSRF and stored XSS through this endpoint worth more to an
 * attacker than the same payload sent directly.
 *
 * Every case here is asserted through the HTTP surface rather than against
 * `DestinationUrl` directly. The unit suite already proves the classifier is
 * correct; what this file proves is that the classifier is actually WIRED IN --
 * a validator that is never called is the most common way a control of this
 * kind fails.
 */

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { insertApiKey, insertOwner, truncateAll } from '../support/fixtures.js';
import {
  bootTestApp,
  expectProblem,
  type ProblemDocumentShape,
  type TestApp,
} from '../support/harness.js';

let harness: TestApp;

/** Full-scope key for the primary tenant. */
let apiKey: string;
/** A second tenant, used for the cross-tenant assertions. */
let otherApiKey: string;
/** Valid credential deliberately missing `links:write`. */
let readOnlyKey: string;
let revokedKey: string;
let expiredKey: string;

let ownedLinkId = '';

beforeAll(async () => {
  harness = await bootTestApp(inject('testDatabaseUrl'));
  const { ctx } = harness;
  await truncateAll(ctx.db);

  const ownerId = await insertOwner(ctx.db);
  const otherOwnerId = await insertOwner(ctx.db);

  apiKey = (await insertApiKey(ctx.db, ownerId, { hasher: ctx.apiKeyHasher })).plaintext;
  otherApiKey = (await insertApiKey(ctx.db, otherOwnerId, { hasher: ctx.apiKeyHasher })).plaintext;
  readOnlyKey = (
    await insertApiKey(ctx.db, ownerId, {
      hasher: ctx.apiKeyHasher,
      scopes: ['links:read', 'analytics:read'],
    })
  ).plaintext;
  revokedKey = (
    await insertApiKey(ctx.db, ownerId, {
      hasher: ctx.apiKeyHasher,
      revokedAt: new Date('2026-01-01T00:00:00Z'),
    })
  ).plaintext;
  expiredKey = (
    await insertApiKey(ctx.db, ownerId, {
      hasher: ctx.apiKeyHasher,
      expiresAt: new Date('2026-01-01T00:00:00Z'),
    })
  ).plaintext;

  const created = await harness.app.inject({
    method: 'POST',
    url: '/api/v1/links',
    headers: { 'x-api-key': apiKey },
    payload: { url: 'https://93.184.216.34/owned', alias: 'owned-link' },
  });
  ownedLinkId = created.json<{ id: string }>().id;
});

afterAll(async () => {
  await truncateAll(harness.ctx.db);
  await harness.close();
});

async function attemptCreate(url: string, key = apiKey): Promise<ProblemDocumentShape> {
  const response = await harness.app.inject({
    method: 'POST',
    url: '/api/v1/links',
    headers: { 'x-api-key': key },
    payload: { url },
  });
  return expectProblem(response, { status: 422, code: 'UNSAFE_URL' });
}

/* -------------------------------------------------------------------------- */
/* SSRF                                                                        */
/* -------------------------------------------------------------------------- */

describe('SSRF', () => {
  /**
   * The cloud metadata endpoint is the highest-value SSRF target there is:
   * `http://169.254.169.254/latest/meta-data/iam/security-credentials/` hands
   * out instance credentials to anything that asks from inside the VPC. A
   * shortener that will mint a link to it turns every server-side consumer of
   * short links into an exfiltration channel.
   */
  it('rejects the cloud metadata address', async () => {
    const problem = await attemptCreate(
      'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    );
    expect(problem.errors).toMatchObject({ reason: 'private_network' });
  });

  it('rejects loopback', async () => {
    const problem = await attemptCreate('http://127.0.0.1:8080/admin');
    expect(problem.errors).toMatchObject({ reason: 'private_network' });
  });

  it('rejects RFC 1918 space', async () => {
    const problem = await attemptCreate('http://10.0.0.1/internal');
    expect(problem.errors).toMatchObject({ reason: 'private_network' });
  });

  /**
   * IPv6-wrapped loopback. Checking only the dotted-quad form is the classic
   * bypass: `::ffff:127.0.0.1` reaches the same interface.
   */
  it('rejects IPv4-mapped IPv6 loopback', async () => {
    const problem = await attemptCreate('http://[::ffff:127.0.0.1]/internal');
    expect(problem.errors).toMatchObject({ reason: 'private_network' });
  });

  /**
   * DNS FAILS CLOSED. An unresolvable hostname is either a typo or a deliberate
   * attempt to make resolution unreliable so the check is skipped. Neither is
   * worth accepting, so the request is rejected rather than allowed through
   * unvalidated.
   *
   * `.invalid` is reserved by RFC 2606 and is guaranteed never to resolve, so
   * this assertion does not depend on the runner's DNS returning any
   * particular answer.
   */
  it('rejects a hostname that does not resolve', async () => {
    const problem = await attemptCreate('https://definitely-not-a-host.invalid/page');
    expect(problem.errors).toMatchObject({ reason: 'dns_resolution_failed' });
  });
});

/* -------------------------------------------------------------------------- */
/* Stored XSS and credential confusion                                         */
/* -------------------------------------------------------------------------- */

describe('scheme and credential restrictions', () => {
  /**
   * A `javascript:` destination executes in the victim's origin the moment the
   * redirect is followed. The allowlist -- rather than a denylist of known-bad
   * schemes -- is what makes this closed by default against `vbscript:`,
   * `file:` and whatever the next one is.
   */
  it('rejects the javascript scheme', async () => {
    const problem = await attemptCreate('javascript:alert(document.domain)');
    expect(problem.errors).toMatchObject({ reason: 'scheme_not_allowed', scheme: 'javascript' });
  });

  it('rejects the data scheme', async () => {
    const problem = await attemptCreate(
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    );
    expect(problem.errors).toMatchObject({ reason: 'scheme_not_allowed', scheme: 'data' });
  });

  it('rejects the file scheme', async () => {
    const problem = await attemptCreate('file:///etc/passwd');
    expect(problem.errors).toMatchObject({ reason: 'scheme_not_allowed' });
  });

  /**
   * `https://accounts.google.com@evil.example/` renders in several clients as
   * though the host were `accounts.google.com`. Beyond the phishing value,
   * accepting it would put third-party credentials into our database and our
   * logs.
   */
  it('rejects embedded credentials', async () => {
    const problem = await attemptCreate('https://user:secret@93.184.216.34/dashboard');
    expect(problem.errors).toMatchObject({ reason: 'embedded_credentials' });
  });

  /** A chain of self-referencing links is an amplification vector against us. */
  it('rejects a destination pointing back at this service', async () => {
    const problem = await attemptCreate('http://localhost:3111/abc123');
    expect(problem.errors).toMatchObject({ reason: 'self_referencing' });
  });

  it('rejects a URL longer than the configured maximum', async () => {
    const problem = await attemptCreate(`https://93.184.216.34/${'a'.repeat(3000)}`);
    expect(problem.errors).toMatchObject({ reason: 'too_long' });
  });

  /**
   * A destination that survives validation is stored and echoed back verbatim.
   * Confirms the rejections above are the reason bad input does not land --
   * not some incidental normalisation that could be removed tomorrow.
   */
  it('accepts and preserves a well-formed https destination', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/a/b?q=1&r=2#frag' },
    });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ destinationUrl: string }>().destinationUrl).toBe(
      'https://93.184.216.34/a/b?q=1&r=2#frag',
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Reserved aliases                                                            */
/* -------------------------------------------------------------------------- */

describe('reserved aliases', () => {
  /**
   * A link at `/health` or `/metrics` would shadow an operational endpoint --
   * or, worse, look like one. Rejected with 409 rather than 422 because the
   * alias is well-formed; it is simply not available.
   */
  it.each(['admin', 'health', 'metrics', 'docs'])(
    'rejects the reserved alias %s',
    async (alias) => {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/links',
        headers: { 'x-api-key': apiKey },
        payload: { url: 'https://93.184.216.34/reserved', alias },
      });
      const problem = expectProblem(response, { status: 409, code: 'ALIAS_UNAVAILABLE' });
      expect(problem.errors).toMatchObject({ reason: 'reserved' });
    },
  );

  it('rejects a reserved alias regardless of case', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/reserved', alias: 'AdMiN' },
    });
    expectProblem(response, { status: 409, code: 'ALIAS_UNAVAILABLE' });
  });

  it('distinguishes taken from reserved', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': apiKey },
      payload: { url: 'https://93.184.216.34/dup', alias: 'owned-link' },
    });
    const problem = expectProblem(response, { status: 409, code: 'ALIAS_UNAVAILABLE' });
    expect(problem.errors).toMatchObject({ reason: 'taken' });
  });
});

/* -------------------------------------------------------------------------- */
/* Authentication                                                              */
/* -------------------------------------------------------------------------- */

describe('authentication', () => {
  /**
   * THE ORACLE TEST.
   *
   * Missing, malformed, unknown, revoked and expired credentials must produce
   * responses that are indistinguishable to the caller. Any difference -- a
   * different `detail`, a different `code`, even a different `errors` object --
   * tells an attacker which of their guesses was a real key that has since been
   * revoked, which is exactly the signal they need to know they have found a
   * valid key format and a live account.
   *
   * The distinction IS recorded, but only in the metrics and logs where
   * defenders can see it and attackers cannot.
   */
  it('returns byte-identical 401s for every kind of credential failure', async () => {
    const attempts: [string, Record<string, string>][] = [
      ['missing', {}],
      ['empty', { 'x-api-key': '' }],
      ['malformed', { 'x-api-key': 'not-even-close' }],
      ['wrong prefix', { 'x-api-key': 'sk_live_0123456789abcdefghijklmnop' }],
      ['well-formed but unknown', { 'x-api-key': `usk_${'A'.repeat(43)}` }],
      ['revoked', { 'x-api-key': revokedKey }],
      ['expired', { 'x-api-key': expiredKey }],
    ];

    const bodies = new Set<string>();

    for (const [label, headers] of attempts) {
      const response = await harness.app.inject({
        method: 'GET',
        url: '/api/v1/links',
        headers,
      });

      const problem = expectProblem(response, { status: 401, code: 'UNAUTHENTICATED' });

      /* `instance` is a per-request correlation id and is expected to differ;
         everything else must not. */
      const { instance: _instance, ...invariant } = problem;
      bodies.add(`${label === '' ? '' : ''}${JSON.stringify(invariant)}`);
    }

    expect(bodies.size).toBe(1);
  });

  /**
   * 401 and 403 stay distinct. Merging them makes a permissions problem look
   * like a credentials problem, and sends integrators to rotate a key that was
   * never the issue.
   */
  it('answers 403, not 401, for a valid key that lacks the scope', async () => {
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/links',
      headers: { 'x-api-key': readOnlyKey },
      payload: { url: 'https://93.184.216.34/no-scope' },
    });
    expectProblem(response, { status: 403, code: 'FORBIDDEN' });
  });

  it('leaves the redirect path unauthenticated', async () => {
    /* A short link that required a credential would not be a short link. */
    const response = await harness.app.inject({ method: 'GET', url: '/owned-link' });
    expect(response.statusCode).toBe(302);
  });

  it('never echoes the presented key back to the caller', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links',
      headers: { 'x-api-key': revokedKey },
    });
    expect(response.body).not.toContain(revokedKey);
    expect(response.body).not.toContain(revokedKey.slice(0, 12));
  });
});

/* -------------------------------------------------------------------------- */
/* Tenant isolation                                                            */
/* -------------------------------------------------------------------------- */

describe('tenant isolation', () => {
  /**
   * 404, NOT 403.
   *
   * Returning 403 would confirm that the id exists, which is an enumeration
   * oracle across tenant boundaries: an attacker with any valid key could walk
   * ids and learn which ones are real. The response must be identical to the
   * one for an id that does not exist at all.
   */
  it("hides another tenant's link behind a 404 on read", async () => {
    const foreign = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/links/${ownedLinkId}`,
      headers: { 'x-api-key': otherApiKey },
    });
    const foreignProblem = expectProblem(foreign, { status: 404, code: 'LINK_NOT_FOUND' });

    const nonexistent = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links/00000000-0000-4000-8000-000000000000',
      headers: { 'x-api-key': otherApiKey },
    });
    const nonexistentProblem = expectProblem(nonexistent, {
      status: 404,
      code: 'LINK_NOT_FOUND',
    });

    /* Same shape, same code, same title. Only the id inside `detail`/`errors`
       differs, because that is the id the caller already supplied. */
    expect(foreignProblem.title).toBe(nonexistentProblem.title);
    expect(foreignProblem.type).toBe(nonexistentProblem.type);
  });

  it('refuses a cross-tenant delete with 404 and leaves the link serving', async () => {
    const response = await harness.app.inject({
      method: 'DELETE',
      url: `/api/v1/links/${ownedLinkId}`,
      headers: { 'x-api-key': otherApiKey },
    });
    expectProblem(response, { status: 404, code: 'LINK_NOT_FOUND' });

    const stillWorks = await harness.app.inject({ method: 'GET', url: '/owned-link' });
    expect(stillWorks.statusCode).toBe(302);
  });

  it('refuses cross-tenant analytics with 404', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/links/${ownedLinkId}/analytics`,
      headers: { 'x-api-key': otherApiKey },
    });
    expectProblem(response, { status: 404, code: 'LINK_NOT_FOUND' });
  });

  it('scopes the listing to the calling tenant', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links?limit=100',
      headers: { 'x-api-key': otherApiKey },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ items: unknown[] }>().items).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Error envelope                                                              */
/* -------------------------------------------------------------------------- */

describe('problem documents', () => {
  it('answers an unrouted path with a problem document', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });
    expectProblem(response, { status: 404, code: 'ROUTE_NOT_FOUND' });
  });

  it('answers an invalid analytics range with a problem document', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/v1/links/${ownedLinkId}/analytics?from=2030-01-01T00:00:00Z&to=2020-01-01T00:00:00Z`,
      headers: { 'x-api-key': apiKey },
    });
    expectProblem(response, { status: 422, code: 'VALIDATION_FAILED' });
  });

  /**
   * A short code outside the permitted character set is rejected by the route
   * schema before it reaches the service layer, so pathological input never
   * costs a cache or database lookup. It surfaces as 422 rather than the 404 a
   * reader of the OpenAPI document might expect for `GET /{code}` -- recorded
   * here because the distinction is real and callers see it.
   */
  it('rejects a malformed short code at the route boundary', async () => {
    const response = await harness.app.inject({ method: 'GET', url: '/a%20b%21' });
    expectProblem(response, { status: 422, code: 'VALIDATION_FAILED' });
  });

  /**
   * Internal exception text routinely contains table names, file paths and
   * query fragments. None of it may reach a client; the detail goes to the log
   * under the same correlation id the client is given.
   */
  it('never leaks internal detail through an error response', async () => {
    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/links/not-a-uuid',
      headers: { 'x-api-key': apiKey },
    });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    const body = response.body.toLowerCase();
    for (const leak of ['select ', 'insert into', 'postgres', 'pg_', '/users/', 'node_modules']) {
      expect(body).not.toContain(leak);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Requires Redis                                                              */
/* -------------------------------------------------------------------------- */

describe('rate limiting', () => {
  /**
   * SKIPPED: needs Redis.
   *
   * The limiter's counters live in Redis, and with the store unreachable the
   * limiter FAILS OPEN by design -- so with no Redis this test could only ever
   * assert that no 429 is produced, which is the opposite of what it is for.
   * `degradation.test.ts` covers the fail-open half of this behaviour with an
   * injected store; the 429 half needs a real one.
   *
   * Run with a reachable Redis and TEST_REDIS_URL set to enable it.
   */
  it.skip('answers 429 with Retry-After once the write quota is exhausted', () => {
    /* Requires TEST_REDIS_URL to point at a live Redis. */
  });
});
