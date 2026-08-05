/**
 * Database fixtures.
 *
 * Rows are inserted with explicit SQL rather than through the repositories.
 * A fixture built with the same code the test is asserting on cannot catch a
 * defect in that code -- a broken INSERT would produce a broken fixture and a
 * green test.
 */

import { randomUUID } from 'node:crypto';

import type { Database } from '../../backend/src/infrastructure/db/pool.js';
import type { ApiKeyScope } from '../../backend/src/domain/apikey/ApiKey.js';
import { ApiKeyHasher } from '../../backend/src/infrastructure/security/hashing.js';

/** Every table the suite writes to, in dependency order. */
const TABLES = [
  'code_pool',
  'idempotency_keys',
  'audit_log',
  'click_dimensions',
  'click_rollups',
  'click_events',
  'links',
  'api_keys',
  'owners',
] as const;

/**
 * Reset the schema between files.
 *
 * TRUNCATE rather than DELETE: it also resets the `audit_log` BIGSERIAL, and a
 * test asserting on identifiers must not depend on how many rows an earlier
 * file happened to write.
 */
export async function truncateAll(db: Database): Promise<void> {
  await db.query('test.truncate', `TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
}

export async function insertOwner(db: Database, email?: string): Promise<string> {
  const id = randomUUID();
  await db.query('test.insert_owner', 'INSERT INTO owners (id, email, name) VALUES ($1, $2, $3)', [
    id,
    email ?? `owner-${id}@example.test`,
    'Test Owner',
  ]);
  return id;
}

export interface SeedLinkOptions {
  readonly destination: string;
  readonly shortCode: string;
  readonly isCustomAlias?: boolean;
  readonly redirectStatus?: 301 | 302 | 307 | 308;
}

/**
 * Insert a link row directly, bypassing every application code path.
 *
 * This is what makes the backward-compatibility contract test meaningful. A
 * link created through `POST /api/v1/links` is, by construction, a link the
 * CURRENT code knows how to make -- so it cannot demonstrate that a row written
 * by the PREVIOUS version still resolves. Writing the row with raw SQL is the
 * only way to seed a genuine v1.0 artefact from a v1.1 process.
 *
 * @returns the new link's id.
 */
export async function insertLink(
  db: Database,
  ownerId: string,
  options: SeedLinkOptions,
): Promise<string> {
  const id = randomUUID();

  await db.query(
    'test.insert_link',
    `INSERT INTO links (id, short_code, destination_url, owner_id, redirect_status, is_custom_alias)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      options.shortCode,
      options.destination,
      ownerId,
      options.redirectStatus ?? 302,
      options.isCustomAlias ?? false,
    ],
  );

  return id;
}

/** Seed unclaimed codes into the v1.1 pool without going through the worker. */
export async function seedCodePool(db: Database, codes: readonly string[]): Promise<void> {
  await db.query(
    'test.seed_code_pool',
    `INSERT INTO code_pool (code) SELECT unnest($1::TEXT[]) ON CONFLICT DO NOTHING`,
    [[...codes]],
  );
}

export interface SeededApiKey {
  readonly id: string;
  readonly ownerId: string;
  /** The plaintext credential. Only ever available here, as in production. */
  readonly plaintext: string;
  readonly hash: string;
}

export interface SeedApiKeyOptions {
  readonly scopes?: readonly ApiKeyScope[];
  readonly expiresAt?: Date | null;
  readonly revokedAt?: Date | null;
  readonly hasher?: ApiKeyHasher;
}

export async function insertApiKey(
  db: Database,
  ownerId: string,
  options: SeedApiKeyOptions = {},
): Promise<SeededApiKey> {
  /* The pepper must match the one the application under test is configured
     with, or the hash will never be found. Callers pass their own hasher; the
     fallback exists only for repository tests that never authenticate. */
  const hasher = options.hasher ?? new ApiKeyHasher('a'.repeat(64), 'usk_');
  const { plaintext, hash, keyPrefix } = hasher.generate();
  const id = randomUUID();

  await db.query(
    'test.insert_api_key',
    `INSERT INTO api_keys (id, owner_id, name, key_hash, key_prefix, scopes, expires_at, revoked_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      ownerId,
      'test key',
      hash,
      keyPrefix,
      options.scopes ?? ['links:write', 'links:read', 'analytics:read'],
      options.expiresAt ?? null,
      options.revokedAt ?? null,
    ],
  );

  return { id, ownerId, plaintext, hash };
}
