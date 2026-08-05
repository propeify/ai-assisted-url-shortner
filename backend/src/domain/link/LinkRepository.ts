import type { Link } from './Link.js';
import type { ShortCode } from './ShortCode.js';

/**
 * Persistence port for links.
 *
 * The domain and application layers depend on this interface, never on
 * PostgreSQL. That is what makes the reliability tiers testable: a failing
 * database is injected as a stub implementation in a unit test, rather than
 * simulated by stopping a container in an integration test.
 */

export interface NewLinkRecord {
  readonly id: string;
  readonly shortCode: ShortCode;
  readonly destination: string;
  readonly ownerId: string;
  readonly redirectStatus: 301 | 302 | 307 | 308;
  readonly isCustomAlias: boolean;
  readonly expiresAt: Date | null;
  readonly metadata: Record<string, string>;
}

export interface ListLinksQuery {
  readonly ownerId: string;
  /** Opaque cursor from a previous page. Keyset, not offset -- see below. */
  readonly cursor?: string | undefined;
  readonly limit: number;
  readonly includeDeleted?: boolean | undefined;
  readonly search?: string | undefined;
}

export interface ListLinksResult {
  readonly items: readonly Link[];
  /** Cursor for the next page, or null at the end of the result set. */
  readonly nextCursor: string | null;
}

export interface LinkRepository {
  /**
   * Resolve a code for the redirect path.
   *
   * Returns links in ANY status, including deleted and expired ones. The
   * caller decides how to respond, because the distinction between "never
   * existed" (404) and "existed and is gone" (410) is only possible if the
   * repository surfaces the row rather than filtering it away.
   */
  findByCode(code: ShortCode): Promise<Link | null>;

  findById(id: string): Promise<Link | null>;

  /**
   * Insert a link, failing if the code is already taken.
   *
   * MUST be implemented with a database unique constraint rather than a
   * check-then-insert. Two concurrent requests for the same custom alias will
   * both pass an application-level existence check; only the constraint is a
   * genuine arbiter.
   *
   * @returns The persisted link, or null if the code was already taken.
   */
  insertIfCodeAvailable(record: NewLinkRecord): Promise<Link | null>;

  /**
   * Keyset pagination, deliberately not OFFSET.
   *
   * OFFSET degrades linearly -- the database must scan and discard every
   * skipped row, so page 10,000 of a 100M-row table is a table scan. It is
   * also unstable: a row inserted while paginating shifts every subsequent
   * page and silently duplicates or skips items.
   */
  list(query: ListLinksQuery): Promise<ListLinksResult>;

  /** Soft delete. Rows are retained so analytics keep their referent. */
  softDelete(id: string, ownerId: string, now: Date): Promise<boolean>;

  /**
   * Expire links whose `expires_at` has passed.
   *
   * Batched, so a large sweep cannot hold a long transaction against the
   * table the redirect path reads from.
   *
   * @returns Number of rows transitioned.
   */
  expireBatch(now: Date, limit: number): Promise<number>;

  countByOwner(ownerId: string): Promise<number>;
}
