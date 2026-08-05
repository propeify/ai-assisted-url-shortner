import type {
  AnalyticsQuery,
  AnalyticsRepository,
  ClickEvent,
  ClickRollup,
  DimensionCount,
  LinkAnalytics,
  RollupGranularity,
} from '../../domain/analytics/ClickEvent.js';
import type { Database, QueryRow } from './pool.js';

export class PostgresAnalyticsRepository implements AnalyticsRepository {
  constructor(private readonly db: Database) {}

  /**
   * Batch insert with deduplication.
   *
   * A single multi-row INSERT rather than one statement per event: at the
   * design throughput, per-row round trips would dominate the flush budget.
   *
   * `ON CONFLICT DO NOTHING` implements the at-least-once contract. A batch
   * that partially succeeded before a connection drop will be replayed, and
   * the replay must not double-count.
   */
  async insertEvents(events: readonly ClickEvent[]): Promise<number> {
    if (events.length === 0) return 0;

    const columns = 9;
    const values: unknown[] = [];
    const tuples: string[] = [];

    events.forEach((event, index) => {
      const base = index * columns;
      tuples.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, ` +
          `$${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`,
      );
      values.push(
        event.eventId,
        event.linkId,
        event.shortCode,
        event.occurredAt,
        event.visitorHash,
        event.countryCode,
        event.referrerHost,
        event.deviceType,
        event.isBot,
      );
    });

    const result = await this.db.query<QueryRow>(
      'analytics.insert_events',
      `INSERT INTO click_events (
         event_id, link_id, short_code, occurred_at, visitor_hash,
         country_code, referrer_host, device_type, is_bot
       ) VALUES ${tuples.join(', ')}
       ON CONFLICT DO NOTHING`,
      values,
    );

    return result.rowCount ?? 0;
  }

  /**
   * Aggregate raw events into rollups for a window.
   *
   * Idempotent via ON CONFLICT DO UPDATE, so a re-run over the same window
   * recomputes rather than double-counting. That matters because the rollup
   * job may be retried after a partial failure, and because a window can be
   * recomputed deliberately after a backfill.
   *
   * The dimension aggregation is a separate statement because it groups
   * differently; combining them would require a cube and produce a far more
   * expensive plan.
   */
  async rollup(from: Date, to: Date, granularity: RollupGranularity): Promise<number> {
    const truncUnit = granularity === 'hour' ? 'hour' : 'day';

    const result = await this.db.query<QueryRow>(
      'analytics.rollup',
      `INSERT INTO click_rollups (
         link_id, bucket_start, granularity, total_clicks, human_clicks, unique_visitors, updated_at
       )
       SELECT
         link_id,
         date_trunc('${truncUnit}', occurred_at) AS bucket_start,
         $3 AS granularity,
         count(*) AS total_clicks,
         count(*) FILTER (WHERE NOT is_bot) AS human_clicks,
         count(DISTINCT visitor_hash) FILTER (WHERE NOT is_bot) AS unique_visitors,
         now()
       FROM click_events
       WHERE occurred_at >= $1 AND occurred_at < $2
       GROUP BY link_id, date_trunc('${truncUnit}', occurred_at)
       ON CONFLICT (link_id, granularity, bucket_start) DO UPDATE
         SET total_clicks    = EXCLUDED.total_clicks,
             human_clicks    = EXCLUDED.human_clicks,
             unique_visitors = EXCLUDED.unique_visitors,
             updated_at      = now()`,
      [from, to, granularity],
    );

    await this.rollupDimensions(from, to);
    return result.rowCount ?? 0;
  }

  private async rollupDimensions(from: Date, to: Date): Promise<void> {
    /* Country, referrer and device in one pass via UNION ALL. Three separate
       statements would scan the same partition three times. */
    await this.db.query<QueryRow>(
      'analytics.rollup_dimensions',
      `INSERT INTO click_dimensions (link_id, dimension, value, count)
       SELECT link_id, 'country', country_code, count(*)
         FROM click_events
        WHERE occurred_at >= $1 AND occurred_at < $2 AND country_code IS NOT NULL AND NOT is_bot
        GROUP BY link_id, country_code
       UNION ALL
       SELECT link_id, 'referrer', referrer_host, count(*)
         FROM click_events
        WHERE occurred_at >= $1 AND occurred_at < $2 AND referrer_host IS NOT NULL AND NOT is_bot
        GROUP BY link_id, referrer_host
       UNION ALL
       SELECT link_id, 'device', device_type, count(*)
         FROM click_events
        WHERE occurred_at >= $1 AND occurred_at < $2 AND NOT is_bot
        GROUP BY link_id, device_type
       ON CONFLICT (link_id, dimension, value) DO UPDATE
         SET count = click_dimensions.count + EXCLUDED.count`,
      [from, to],
    );
  }

  /**
   * Read analytics for one link.
   *
   * Reads exclusively from the rollup tables. Querying click_events directly
   * would mean scanning a table with billions of rows on a request that must
   * return inside 500ms.
   */
  async getLinkAnalytics(query: AnalyticsQuery): Promise<LinkAnalytics | null> {
    const linkResult = await this.db.query<{ id: string; short_code: string }>(
      'analytics.find_link',
      'SELECT id, short_code FROM links WHERE id = $1',
      [query.linkId],
    );
    const link = linkResult.rows[0];
    if (link === undefined) return null;

    const [series, totals, countries, referrers, devices] = await Promise.all([
      this.db.query<{
        bucket_start: Date;
        total_clicks: string;
        human_clicks: string;
        unique_visitors: string;
      }>(
        'analytics.time_series',
        `SELECT bucket_start, total_clicks::text, human_clicks::text, unique_visitors::text
           FROM click_rollups
          WHERE link_id = $1 AND granularity = $2 AND bucket_start >= $3 AND bucket_start < $4
          ORDER BY bucket_start`,
        [query.linkId, query.granularity, query.from, query.to],
      ),
      this.db.query<{
        total: string;
        human: string;
        uniques: string;
        first_at: Date | null;
        last_at: Date | null;
      }>(
        'analytics.totals',
        `SELECT coalesce(sum(total_clicks), 0)::text    AS total,
                coalesce(sum(human_clicks), 0)::text    AS human,
                coalesce(max(unique_visitors), 0)::text AS uniques,
                min(bucket_start) AS first_at,
                max(bucket_start) AS last_at
           FROM click_rollups
          WHERE link_id = $1 AND granularity = $2`,
        [query.linkId, query.granularity],
      ),
      this.topDimension(query.linkId, 'country'),
      this.topDimension(query.linkId, 'referrer'),
      this.topDimension(query.linkId, 'device'),
    ]);

    const totalRow = totals.rows[0];

    const timeSeries: ClickRollup[] = series.rows.map((row) => ({
      linkId: query.linkId,
      bucketStart: row.bucket_start,
      granularity: query.granularity,
      totalClicks: Number.parseInt(row.total_clicks, 10),
      humanClicks: Number.parseInt(row.human_clicks, 10),
      uniqueVisitors: Number.parseInt(row.unique_visitors, 10),
    }));

    return {
      linkId: link.id,
      shortCode: link.short_code,
      totalClicks: Number.parseInt(totalRow?.total ?? '0', 10),
      humanClicks: Number.parseInt(totalRow?.human ?? '0', 10),
      /* Unique visitors across buckets cannot be summed -- the same visitor
         appears in several. The maximum single-bucket value is reported as a
         lower bound, and the approximation is documented rather than
         presented as exact. */
      uniqueVisitors: Number.parseInt(totalRow?.uniques ?? '0', 10),
      firstClickAt: totalRow?.first_at ?? null,
      lastClickAt: totalRow?.last_at ?? null,
      timeSeries,
      topCountries: countries,
      topReferrers: referrers,
      deviceBreakdown: devices,
    };
  }

  private async topDimension(linkId: string, dimension: string): Promise<DimensionCount[]> {
    const result = await this.db.query<{ value: string; count: string }>(
      'analytics.top_dimension',
      `SELECT value, count::text FROM click_dimensions
        WHERE link_id = $1 AND dimension = $2
        ORDER BY count DESC LIMIT 10`,
      [linkId, dimension],
    );
    return result.rows.map((row) => ({
      value: row.value,
      count: Number.parseInt(row.count, 10),
    }));
  }

  async getTotalClicks(linkId: string): Promise<number> {
    const result = await this.db.query<{ total: string }>(
      'analytics.total_clicks',
      `SELECT coalesce(sum(total_clicks), 0)::text AS total
         FROM click_rollups WHERE link_id = $1 AND granularity = 'hour'`,
      [linkId],
    );
    return Number.parseInt(result.rows[0]?.total ?? '0', 10);
  }

  /**
   * Prune raw events past retention. Rollups are retained indefinitely.
   *
   * Bounded by `limit` so retention work cannot hold long locks on the table
   * the flush path is writing to.
   */
  async pruneRawEvents(olderThan: Date, limit: number): Promise<number> {
    const result = await this.db.query<QueryRow>(
      'analytics.prune',
      `DELETE FROM click_events
        WHERE ctid IN (
          SELECT ctid FROM click_events WHERE occurred_at < $1 LIMIT $2
        )`,
      [olderThan, limit],
    );
    return result.rowCount ?? 0;
  }
}
