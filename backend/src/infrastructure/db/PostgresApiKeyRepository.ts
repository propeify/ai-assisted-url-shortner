import type { ApiKey, ApiKeyRepository, ApiKeyScope } from '../../domain/apikey/ApiKey.js';
import type { Database, QueryRow } from './pool.js';

interface ApiKeyRow extends QueryRow {
  id: string;
  owner_id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
}

const COLUMNS = `
  id, owner_id, name, key_prefix, scopes,
  created_at, last_used_at, expires_at, revoked_at
`;

function toDomain(row: ApiKeyRow): ApiKey {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    scopes: row.scopes as ApiKeyScope[],
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  };
}

export class PostgresApiKeyRepository implements ApiKeyRepository {
  constructor(private readonly db: Database) {}

  /**
   * Authentication lookup.
   *
   * Note that `key_hash` is never selected. The hash is used as the WHERE
   * predicate and then discarded -- there is no reason for it to travel back
   * to the application, and not selecting it means it cannot end up in a log
   * line, an error object, or a serialised response.
   */
  async findByHash(keyHash: string): Promise<ApiKey | null> {
    const result = await this.db.query<ApiKeyRow>(
      'apikey.find_by_hash',
      `SELECT ${COLUMNS} FROM api_keys WHERE key_hash = $1`,
      [keyHash],
    );
    const row = result.rows[0];
    return row === undefined ? null : toDomain(row);
  }

  async findById(id: string): Promise<ApiKey | null> {
    const result = await this.db.query<ApiKeyRow>(
      'apikey.find_by_id',
      `SELECT ${COLUMNS} FROM api_keys WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : toDomain(row);
  }

  async listByOwner(ownerId: string): Promise<readonly ApiKey[]> {
    const result = await this.db.query<ApiKeyRow>(
      'apikey.list_by_owner',
      `SELECT ${COLUMNS} FROM api_keys WHERE owner_id = $1 ORDER BY created_at DESC`,
      [ownerId],
    );
    return result.rows.map(toDomain);
  }

  async insert(key: ApiKey, keyHash: string): Promise<ApiKey> {
    const result = await this.db.query<ApiKeyRow>(
      'apikey.insert',
      `INSERT INTO api_keys (id, owner_id, name, key_hash, key_prefix, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${COLUMNS}`,
      [key.id, key.ownerId, key.name, keyHash, key.keyPrefix, key.scopes, key.expiresAt],
    );

    const row = result.rows[0];
    if (row === undefined) throw new Error('Failed to insert API key');
    return toDomain(row);
  }

  /** Ownership is enforced in the predicate, so revocation cannot cross tenants. */
  async revoke(id: string, ownerId: string, now: Date): Promise<boolean> {
    const result = await this.db.query<QueryRow>(
      'apikey.revoke',
      `UPDATE api_keys SET revoked_at = $3
        WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL`,
      [id, ownerId, now],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Record usage.
   *
   * Coarsened to one write per minute per key. Updating on every request would
   * mean a row write on the authentication path of every single API call --
   * pure write amplification for a field nobody reads at that resolution.
   */
  async touchLastUsed(id: string, now: Date): Promise<void> {
    /* The `$2::timestamptz` cast is required, not cosmetic. Without it
       PostgreSQL cannot infer a type for the parameter inside the arithmetic
       expression and rejects the statement with
       "operator does not exist: timestamp with time zone < interval".
       Because this call is deliberately fire-and-forget, that failure never
       surfaced to a caller -- the query simply never ran, and last_used_at
       silently stayed null. Found by inspecting error logs after an
       end-to-end run; it is invisible to any test that does not assert on
       the column afterwards. */
    await this.db.query<QueryRow>(
      'apikey.touch_last_used',
      `UPDATE api_keys SET last_used_at = $2::timestamptz
        WHERE id = $1
          AND (last_used_at IS NULL OR last_used_at < $2::timestamptz - interval '1 minute')`,
      [id, now],
    );
  }
}
