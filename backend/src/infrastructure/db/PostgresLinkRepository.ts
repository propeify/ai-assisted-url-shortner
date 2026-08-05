import { DestinationUrl } from '../../domain/link/DestinationUrl.js';
import { Link, type LinkStatus } from '../../domain/link/Link.js';
import type {
  LinkRepository,
  ListLinksQuery,
  ListLinksResult,
  NewLinkRecord,
} from '../../domain/link/LinkRepository.js';
import { ShortCode } from '../../domain/link/ShortCode.js';
import type { Database, QueryRow } from './pool.js';

interface LinkRow extends QueryRow {
  id: string;
  short_code: string;
  destination_url: string;
  owner_id: string;
  status: string;
  redirect_status: number;
  is_custom_alias: boolean;
  created_at: Date;
  expires_at: Date | null;
  deleted_at: Date | null;
  metadata: Record<string, string>;
}

const SELECT_COLUMNS = `
  id, short_code, destination_url, owner_id, status, redirect_status,
  is_custom_alias, created_at, expires_at, deleted_at, metadata
`;

function toDomain(row: LinkRow): Link {
  return new Link({
    id: row.id,
    shortCode: ShortCode.fromTrusted(row.short_code),
    destination: DestinationUrl.fromTrusted(row.destination_url),
    ownerId: row.owner_id,
    status: row.status as LinkStatus,
    redirectStatus: row.redirect_status as 301 | 302 | 307 | 308,
    isCustomAlias: row.is_custom_alias,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    deletedAt: row.deleted_at,
    metadata: row.metadata,
  });
}

/**
 * Keyset cursor.
 *
 * Encodes the sort key of the last row on the page, base64url'd so callers
 * treat it as opaque and do not build dependencies on its shape.
 */
interface Cursor {
  readonly createdAt: string;
  readonly id: string;
}

function encodeCursor(link: Link): string {
  const cursor: Cursor = { createdAt: link.createdAt.toISOString(), id: link.id };
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): Cursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as Cursor).createdAt === 'string' &&
      typeof (parsed as Cursor).id === 'string'
    ) {
      return parsed as Cursor;
    }
    return null;
  } catch {
    /* A malformed cursor is caller error, not a server fault. Treated as
       "start from the beginning" rather than a 500. */
    return null;
  }
}

export class PostgresLinkRepository implements LinkRepository {
  constructor(private readonly db: Database) {}

  async findByCode(code: ShortCode): Promise<Link | null> {
    /* Matches the case-insensitive unique index. Written as lower(short_code)
       so the planner uses links_short_code_lower_key rather than falling back
       to a sequential scan -- the difference between 0.1ms and a table scan on
       a 100M-row table. */
    const result = await this.db.query<LinkRow>(
      'link.find_by_code',
      `SELECT ${SELECT_COLUMNS} FROM links WHERE lower(short_code) = $1 LIMIT 1`,
      [code.uniquenessKey],
    );

    const row = result.rows[0];
    return row === undefined ? null : toDomain(row);
  }

  async findById(id: string): Promise<Link | null> {
    const result = await this.db.query<LinkRow>(
      'link.find_by_id',
      `SELECT ${SELECT_COLUMNS} FROM links WHERE id = $1`,
      [id],
    );
    const row = result.rows[0];
    return row === undefined ? null : toDomain(row);
  }

  /**
   * Insert, deferring entirely to the unique constraint for conflict detection.
   *
   * `ON CONFLICT DO NOTHING` combined with an empty result set is the ONLY
   * race-free way to express this. A SELECT-then-INSERT has a window in which
   * two concurrent requests both observe the code as free; both then insert
   * and one gets a constraint violation anyway -- except now it surfaces as an
   * unhandled 500 rather than a clean 409.
   */
  async insertIfCodeAvailable(record: NewLinkRecord): Promise<Link | null> {
    const result = await this.db.query<LinkRow>(
      'link.insert',
      `INSERT INTO links (
         id, short_code, destination_url, owner_id,
         redirect_status, is_custom_alias, expires_at, metadata
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT DO NOTHING
       RETURNING ${SELECT_COLUMNS}`,
      [
        record.id,
        record.shortCode.value,
        record.destination,
        record.ownerId,
        record.redirectStatus,
        record.isCustomAlias,
        record.expiresAt,
        JSON.stringify(record.metadata),
      ],
    );

    const row = result.rows[0];
    return row === undefined ? null : toDomain(row);
  }

  /**
   * Keyset pagination.
   *
   * The row comparison `(created_at, id) < ($cursor, $cursorId)` maps directly
   * onto the (owner_id, created_at DESC, id DESC) index, so page 10,000 costs
   * the same as page 1. OFFSET would make the database scan and discard every
   * skipped row, and would silently duplicate or skip items whenever a row is
   * inserted mid-pagination.
   *
   * `id` is included as a tiebreaker because created_at is not unique -- two
   * links created in the same millisecond would otherwise make the sort
   * non-deterministic and the cursor ambiguous.
   */
  async list(query: ListLinksQuery): Promise<ListLinksResult> {
    const conditions = ['owner_id = $1'];
    const values: unknown[] = [query.ownerId];

    if (query.includeDeleted !== true) {
      conditions.push("status <> 'deleted'");
    }

    if (query.search !== undefined && query.search.length > 0) {
      values.push(`%${query.search}%`);
      conditions.push(`destination_url ILIKE $${values.length}`);
    }

    if (query.cursor !== undefined) {
      const cursor = decodeCursor(query.cursor);
      if (cursor !== null) {
        values.push(cursor.createdAt, cursor.id);
        conditions.push(
          `(created_at, id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`,
        );
      }
    }

    /* Fetch one extra row to determine whether a further page exists, without
       a second COUNT query over the same predicate. */
    values.push(query.limit + 1);

    const result = await this.db.query<LinkRow>(
      'link.list',
      `SELECT ${SELECT_COLUMNS}
         FROM links
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT $${values.length}`,
      values,
    );

    const rows = result.rows.slice(0, query.limit);
    const items = rows.map(toDomain);
    const hasMore = result.rows.length > query.limit;
    const last = items[items.length - 1];

    return {
      items,
      nextCursor: hasMore && last !== undefined ? encodeCursor(last) : null,
    };
  }

  /**
   * Soft delete, scoped to the owner.
   *
   * The `owner_id = $2` predicate is the authorization check, enforced in the
   * same statement as the write. Checking ownership in a separate query first
   * leaves a window in which the row could change hands, and -- more
   * practically -- is the kind of check that gets forgotten on one code path
   * out of five. Here it cannot be bypassed.
   */
  async softDelete(id: string, ownerId: string, now: Date): Promise<boolean> {
    const result = await this.db.query<QueryRow>(
      'link.soft_delete',
      `UPDATE links
          SET status = 'deleted', deleted_at = $3
        WHERE id = $1 AND owner_id = $2 AND status <> 'deleted'`,
      [id, ownerId, now],
    );

    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Transition expired links in bounded batches.
   *
   * The LIMIT matters: an unbounded UPDATE over a 100M-row table would hold
   * row locks for minutes against the table the redirect path reads from.
   */
  async expireBatch(now: Date, limit: number): Promise<number> {
    const result = await this.db.query<QueryRow>(
      'link.expire_batch',
      `UPDATE links
          SET status = 'disabled'
        WHERE id IN (
          SELECT id FROM links
           WHERE status = 'active'
             AND expires_at IS NOT NULL
             AND expires_at <= $1
           ORDER BY expires_at
           LIMIT $2
           FOR UPDATE SKIP LOCKED
        )`,
      [now, limit],
    );

    return result.rowCount ?? 0;
  }

  async countByOwner(ownerId: string): Promise<number> {
    const result = await this.db.query<{ count: string }>(
      'link.count_by_owner',
      "SELECT count(*)::text AS count FROM links WHERE owner_id = $1 AND status <> 'deleted'",
      [ownerId],
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  }
}
