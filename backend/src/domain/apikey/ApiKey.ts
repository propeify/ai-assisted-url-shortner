/**
 * API key domain types.
 *
 * The plaintext key exists exactly once in this system's lifetime: in the HTTP
 * response that creates it. It is never stored, never logged, and cannot be
 * recovered. Only a peppered hash is persisted, so a database dump on its own
 * yields nothing usable.
 */

export type ApiKeyScope = 'links:write' | 'links:read' | 'analytics:read' | 'admin';

export interface ApiKey {
  readonly id: string;
  readonly ownerId: string;
  readonly name: string;

  /**
   * First few characters of the plaintext, stored in clear.
   *
   * Not a security weakness -- it is a usability necessity. Without it a user
   * with five keys cannot tell which one to revoke. Short enough to be
   * useless for guessing the remainder.
   */
  readonly keyPrefix: string;

  readonly scopes: readonly ApiKeyScope[];
  readonly createdAt: Date;
  readonly lastUsedAt: Date | null;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
}

export function isApiKeyUsable(key: ApiKey, now: Date): boolean {
  if (key.revokedAt !== null) return false;
  if (key.expiresAt !== null && key.expiresAt.getTime() <= now.getTime()) return false;
  return true;
}

export function hasScope(key: ApiKey, required: ApiKeyScope): boolean {
  return key.scopes.includes('admin') || key.scopes.includes(required);
}

/** The result of creating a key -- the only time plaintext is available. */
export interface CreatedApiKey {
  readonly apiKey: ApiKey;
  /** Shown once, then unrecoverable. */
  readonly plaintext: string;
}

export interface ApiKeyRepository {
  /**
   * Look up a key by its hash.
   *
   * The lookup is BY HASH, never by plaintext: the repository never sees an
   * unhashed credential, so a query log or a slow-query trace cannot leak one.
   */
  findByHash(keyHash: string): Promise<ApiKey | null>;

  findById(id: string): Promise<ApiKey | null>;

  listByOwner(ownerId: string): Promise<readonly ApiKey[]>;

  insert(key: ApiKey, keyHash: string): Promise<ApiKey>;

  revoke(id: string, ownerId: string, now: Date): Promise<boolean>;

  /**
   * Record usage.
   *
   * Deliberately fire-and-forget at the call site: a failure to update a
   * timestamp must never fail an otherwise valid authenticated request.
   */
  touchLastUsed(id: string, now: Date): Promise<void>;
}
