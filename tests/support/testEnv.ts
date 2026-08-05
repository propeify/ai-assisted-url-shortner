/**
 * Environment construction for tests.
 *
 * Built through the REAL `parseEnv`, never by hand-rolling an `Env` object.
 * A literal cast would let a test run against a configuration the application
 * would refuse to boot with, so the suite could pass while production could
 * not start -- which is the opposite of what an integration test is for.
 */

import { parseEnv, type Env } from '../../backend/src/config/env.js';

/**
 * Secrets used only by the suite.
 *
 * Real 32-byte values rather than the `.env.example` placeholders, because
 * `requiredSecret` explicitly rejects anything starting with `CHANGE_ME`.
 */
const TEST_PEPPER = 'a'.repeat(64);
const TEST_VISITOR_SECRET = 'b'.repeat(64);

export function buildTestEnv(
  databaseUrl: string,
  overrides: Record<string, string> = {},
): Env {
  return parseEnv({
    NODE_ENV: 'test',
    /* Silent by default: a failing assertion should be the only thing on the
       terminal. Set LOG_LEVEL when debugging a specific test. */
    LOG_LEVEL: process.env['TEST_LOG_LEVEL'] ?? 'silent',
    LOG_PRETTY: 'false',

    SERVICE_NAME: 'url-shortener-api-test',
    SHORTENER_BASE_URL: 'http://localhost:3111',
    HTTP_PORT: '3111',

    DATABASE_URL: databaseUrl,
    PG_POOL_MAX: '10',
    PG_POOL_MIN: '0',

    /* Redis is deliberately NOT required by this suite. Pointed at a port
       nothing listens on with aggressive timeouts, so the degraded path is
       what actually gets exercised and every test still finishes quickly. */
    REDIS_URL: process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:6399',
    REDIS_CONNECT_TIMEOUT_MS: '150',
    REDIS_COMMAND_TIMEOUT_MS: '100',
    REDIS_BREAKER_FAILURE_THRESHOLD: '1',

    SHORT_CODE_ALPHABET:
      '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
    RESERVED_CODES: 'api,health,healthz,ready,live,metrics,docs,admin',

    API_KEY_HASH_PEPPER: TEST_PEPPER,
    VISITOR_HASH_SECRET: TEST_VISITOR_SECRET,

    CORS_ALLOWED_ORIGINS: 'http://localhost:5173',

    ...overrides,
  });
}
