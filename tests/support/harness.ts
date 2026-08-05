/**
 * Shared harness for the integration and e2e suites.
 *
 * Everything here builds the PRODUCTION objects -- `createDatabase`,
 * `buildContext`, `buildServer` -- and only substitutes configuration. A test
 * harness that assembles its own approximation of the application proves that
 * the approximation works, which is not the claim these suites are making.
 */

import { expect } from 'vitest';

import { buildContext, type AppContext } from '../../backend/src/composition.js';
import { buildServer } from '../../backend/src/http/server.js';
import type { AppServer } from '../../backend/src/http/types.js';
import { createDatabase, type Database } from '../../backend/src/infrastructure/db/pool.js';
import { createLogger } from '../../backend/src/infrastructure/observability/logger.js';
import { Metrics } from '../../backend/src/infrastructure/observability/metrics.js';
import { buildTestEnv } from './testEnv.js';

/* -------------------------------------------------------------------------- */
/* Database                                                                    */
/* -------------------------------------------------------------------------- */

export interface TestDatabase {
  readonly db: Database;
  readonly metrics: Metrics;
  close(): Promise<void>;
}

/** A real pool against the run's throwaway schema. */
export function createTestDatabase(databaseUrl: string): TestDatabase {
  const env = buildTestEnv(databaseUrl);
  const logger = createLogger(env);
  const metrics = new Metrics(env.SERVICE_NAME);
  const db = createDatabase(env, logger, metrics);

  return {
    db,
    metrics,
    close: () => db.close(),
  };
}

/* -------------------------------------------------------------------------- */
/* Application                                                                 */
/* -------------------------------------------------------------------------- */

export interface TestApp {
  readonly ctx: AppContext;
  readonly app: AppServer;
  close(): Promise<void>;
}

/**
 * Boot the real Fastify app in-process.
 *
 * No socket is bound. `app.inject()` drives the whole stack -- hooks, helmet,
 * CORS, the error handler, routing -- without a port, so the suite cannot fail
 * because of a port collision on a busy CI runner and does not need a client.
 */
export async function bootTestApp(
  databaseUrl: string,
  overrides: Record<string, string> = {},
): Promise<TestApp> {
  const env = buildTestEnv(databaseUrl, overrides);
  const ctx = buildContext(env);
  const app = await buildServer(ctx);
  await app.ready();

  return {
    ctx,
    app,
    async close(): Promise<void> {
      await app.close();
      await ctx.close();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Assertions                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Structural view of a `light-my-request` response.
 *
 * Declared here rather than imported so the suite does not depend on a
 * transitive package resolving from this directory.
 */
export interface InjectedResponse {
  readonly statusCode: number;
  readonly headers: Record<string, unknown>;
  readonly body: string;
  json<T = unknown>(): T;
}

export interface ProblemDocumentShape {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  errors?: Record<string, unknown>;
}

/**
 * Assert an RFC 9457 problem document.
 *
 * Checked on EVERY error path in the e2e suite rather than once, because the
 * failure this catches is a single handler that answers with a bare
 * `{ error: "..." }` -- which is invisible until a client tries to branch on
 * `code` and finds it missing.
 */
export function expectProblem(
  response: InjectedResponse,
  expected: { status: number; code: string },
): ProblemDocumentShape {
  expect(response.statusCode).toBe(expected.status);

  /* The media type is part of the contract: a client that content-negotiates
     must be able to tell a problem document from a successful payload without
     inspecting the body. */
  expect(String(response.headers['content-type'])).toContain('application/problem+json');

  const problem = response.json<ProblemDocumentShape>();

  expect(problem).toMatchObject({
    status: expected.status,
    code: expected.code,
  });

  /* RFC 9457 required members, plus the `code` this API adds. Asserted by
     presence and type so a reworded `detail` does not break the suite -- the
     contract is explicit that only `code` is stable. */
  expect(typeof problem.type).toBe('string');
  expect(typeof problem.title).toBe('string');
  expect(typeof problem.detail).toBe('string');
  expect(typeof problem.instance).toBe('string');
  expect(problem.detail.length).toBeGreaterThan(0);

  /* `instance` is the correlation id support will be asked for. If it does not
     match the header the caller was given, the two cannot be joined and the
     field is decorative. */
  expect(problem.instance).toBe(response.headers['x-request-id']);

  return problem;
}
