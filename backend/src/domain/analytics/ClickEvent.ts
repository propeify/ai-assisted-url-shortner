/**
 * Click analytics domain types.
 *
 * PRIVACY IS A TYPE-LEVEL CONSTRAINT HERE.
 *
 * There is no `ipAddress` field on `ClickEvent`, and that absence is load
 * bearing. An IP address is personal data under GDPR (Breyer, C-582/14), so a
 * raw IP must never reach persistence. The type simply does not offer a place
 * to put one -- a developer who tries to store an IP has to change this
 * interface, which is a reviewable act rather than an oversight.
 *
 * What is stored instead is `visitorHash`: a keyed hash over (IP, user-agent,
 * link) using a secret that rotates on a schedule. Rotation is what stops the
 * hash from becoming a durable identifier, which would make it personal data
 * again by another name.
 */

/** Device class, coarse by design -- finer detail is not needed and raises risk. */
export type DeviceType = 'desktop' | 'mobile' | 'tablet' | 'bot' | 'unknown';

export interface ClickEvent {
  readonly linkId: string;
  readonly shortCode: string;

  /** Server-authoritative. Never trusted from the client -- clocks lie. */
  readonly occurredAt: Date;

  /**
   * Rotating keyed hash approximating a unique visitor. NOT reversible to an
   * IP, and NOT stable across rotation windows.
   */
  readonly visitorHash: string;

  /** ISO 3166-1 alpha-2, or null. Country granularity only. */
  readonly countryCode: string | null;

  /** Referrer ORIGIN only -- query string stripped, as it leaks tokens/PII. */
  readonly referrerHost: string | null;

  readonly deviceType: DeviceType;
  readonly browserName: string | null;
  readonly osName: string | null;

  /**
   * Whether this looks like automated traffic.
   *
   * Flagged, never dropped. Slack, WhatsApp, Twitter and every link scanner
   * fetch each shared URL at least once; counting those as human clicks makes
   * the analytics actively misleading. Retaining them separately keeps totals
   * auditable and lets the classifier be revised retrospectively.
   */
  readonly isBot: boolean;

  /**
   * Idempotency key for at-least-once delivery.
   *
   * The buffer may flush a batch that partially succeeded, so the consumer
   * must tolerate replays. Deduplication is by this key.
   */
  readonly eventId: string;
}

/** A time-bucketed aggregate row. Analytics queries read these, never raw events. */
export interface ClickRollup {
  readonly linkId: string;
  readonly bucketStart: Date;
  readonly granularity: RollupGranularity;
  readonly totalClicks: number;
  readonly humanClicks: number;
  readonly uniqueVisitors: number;
}

export type RollupGranularity = 'hour' | 'day';

export interface DimensionCount {
  readonly value: string;
  readonly count: number;
}

/** The analytics response for a single link. */
export interface LinkAnalytics {
  readonly linkId: string;
  readonly shortCode: string;
  readonly totalClicks: number;
  readonly humanClicks: number;
  readonly uniqueVisitors: number;
  readonly firstClickAt: Date | null;
  readonly lastClickAt: Date | null;
  readonly timeSeries: readonly ClickRollup[];
  readonly topCountries: readonly DimensionCount[];
  readonly topReferrers: readonly DimensionCount[];
  readonly deviceBreakdown: readonly DimensionCount[];
}

export interface AnalyticsQuery {
  readonly linkId: string;
  readonly from: Date;
  readonly to: Date;
  readonly granularity: RollupGranularity;
}

/**
 * Persistence port for analytics.
 *
 * Writes and reads are separated at the interface level because they have
 * completely different characteristics: writes are high-volume, batched, and
 * tolerate loss; reads are low-volume, latency-sensitive, and must be exact
 * over whatever was retained.
 */
export interface AnalyticsRepository {
  /**
   * Persist a batch of events.
   *
   * MUST be idempotent on `eventId`. Delivery is at-least-once, so a retried
   * batch that partially succeeded will replay rows.
   *
   * @returns Number of events newly persisted (excluding deduplicated replays).
   */
  insertEvents(events: readonly ClickEvent[]): Promise<number>;

  /** Aggregate raw events into rollups for a window. Idempotent -- safe to re-run. */
  rollup(from: Date, to: Date, granularity: RollupGranularity): Promise<number>;

  getLinkAnalytics(query: AnalyticsQuery): Promise<LinkAnalytics | null>;

  /** Total click count, served from rollups. */
  getTotalClicks(linkId: string): Promise<number>;

  /** Delete raw events older than the retention cutoff. Rollups are retained. */
  pruneRawEvents(olderThan: Date, limit: number): Promise<number>;
}
