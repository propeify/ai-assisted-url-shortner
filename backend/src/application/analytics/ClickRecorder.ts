import { randomUUID } from 'node:crypto';

import type {
  AnalyticsRepository,
  ClickEvent,
  DeviceType,
} from '../../domain/analytics/ClickEvent.js';
import type { AppLogger } from '../../infrastructure/observability/logger.js';
import type { Metrics } from '../../infrastructure/observability/metrics.js';
import type { VisitorHasher } from '../../infrastructure/security/hashing.js';

export interface RawClick {
  readonly linkId: string;
  readonly shortCode: string;
  readonly ip: string;
  readonly userAgent: string;
  readonly referrer: string | null;
}

export interface ClickRecorderOptions {
  readonly repository: AnalyticsRepository;
  readonly visitorHasher: VisitorHasher;
  readonly metrics: Metrics;
  readonly logger: AppLogger;
  readonly maxBufferedEvents: number;
  readonly flushIntervalMs: number;
  readonly flushBatchSize: number;
  readonly dropOnFull: boolean;
  readonly stripReferrerQuery: boolean;
  readonly botDetectionEnabled: boolean;
  readonly enabled: boolean;
  readonly now?: () => Date;
}

/**
 * Buffered, asynchronous click recorder -- Tier 2.
 *
 * THE CENTRAL DESIGN DECISION, stated plainly: when the buffer is full, events
 * are DROPPED. Not queued to disk, not back-pressured, not retried
 * indefinitely. Dropped.
 *
 * This looks like data loss because it is data loss, and it is deliberate.
 * NFR-8 makes the asymmetry explicit: a lost click statistic is acceptable, a
 * failed redirect is not. The alternative -- applying back-pressure -- means a
 * slow database converts into slow redirects, and then into failed redirects.
 * The analytics tail would be wagging the availability dog.
 *
 * Every drop is COUNTED and alerted on. A silent drop would be a bug; a
 * measured, bounded, visible one is a trade-off.
 */
export class ClickRecorder {
  private buffer: ClickEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  private flushing = false;
  private closed = false;

  private readonly now: () => Date;

  constructor(private readonly options: ClickRecorderOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Record a click.
   *
   * SYNCHRONOUS AND NON-THROWING BY CONTRACT. The redirect path calls this
   * without awaiting it, so anything that could throw here would surface as an
   * unhandled rejection and take the process down.
   */
  record(click: RawClick): void {
    if (!this.options.enabled || this.closed) return;

    try {
      if (this.buffer.length >= this.options.maxBufferedEvents) {
        if (this.options.dropOnFull) {
          this.options.metrics.analyticsDropped.inc({ reason: 'buffer_full' });
          return;
        }
        /* dropOnFull=false: drop the OLDEST instead, preserving recency.
           Still a drop -- there is no configuration in which the redirect
           path waits for analytics. */
        this.buffer.shift();
        this.options.metrics.analyticsDropped.inc({ reason: 'buffer_full_evicted_oldest' });
      }

      this.buffer.push(this.toEvent(click));
      this.options.metrics.analyticsBufferSize.set(this.buffer.length);

      if (this.buffer.length >= this.options.flushBatchSize) {
        void this.flush();
      }
    } catch (error) {
      /* Defence in depth. Even a defect in event construction must not reach
         the redirect path. */
      this.options.metrics.analyticsDropped.inc({ reason: 'record_error' });
      this.options.logger.warn({ err: error }, 'Failed to buffer click event');
    }
  }

  private toEvent(click: RawClick): ClickEvent {
    const occurredAt = this.now();
    const isBot = this.options.botDetectionEnabled && looksLikeBot(click.userAgent);

    return {
      eventId: randomUUID(),
      linkId: click.linkId,
      shortCode: click.shortCode,
      /* Server-authoritative timestamp. Client clocks are wrong often enough
         that trusting them corrupts every time-series bucket. */
      occurredAt,
      visitorHash: this.options.visitorHasher.hash(
        click.ip,
        click.userAgent,
        click.linkId,
        occurredAt,
      ),
      countryCode: null,
      referrerHost: this.normaliseReferrer(click.referrer),
      deviceType: classifyDevice(click.userAgent, isBot),
      browserName: null,
      osName: null,
      isBot,
    };
  }

  /**
   * Reduce a referrer to its host.
   *
   * Query strings are stripped because referrers routinely carry session
   * tokens, password-reset codes and PII. Storing a full referrer means
   * storing other sites' secrets.
   */
  private normaliseReferrer(referrer: string | null): string | null {
    if (referrer === null || referrer === '') return null;
    if (!this.options.stripReferrerQuery) return referrer.slice(0, 253);

    try {
      return new URL(referrer).hostname.toLowerCase().slice(0, 253);
    } catch {
      return null;
    }
  }

  /** Begin periodic flushing. */
  start(): void {
    if (!this.options.enabled || this.timer !== undefined) return;

    this.timer = setInterval(() => {
      void this.flush();
    }, this.options.flushIntervalMs);

    /* unref so a pending flush timer never holds the process open during
       shutdown. */
    this.timer.unref();
  }

  /**
   * Flush buffered events.
   *
   * Never throws. A failed flush drops its batch rather than retrying
   * indefinitely -- an unbounded retry queue is just a memory leak that ends
   * in an OOM kill, which would take the redirect path down with it.
   */
  async flush(): Promise<void> {
    if (this.flushing || this.buffer.length === 0) return;

    this.flushing = true;
    const batch = this.buffer.splice(0, this.options.flushBatchSize);
    this.options.metrics.analyticsBufferSize.set(this.buffer.length);

    const stopTimer = this.options.metrics.analyticsFlushDuration.startTimer();

    try {
      await this.options.repository.insertEvents(batch);
      this.options.metrics.analyticsFlush.inc({ result: 'success' });
    } catch (error) {
      this.options.metrics.analyticsFlush.inc({ result: 'failure' });
      this.options.metrics.analyticsDropped.inc({ reason: 'flush_failed' });
      this.options.logger.warn(
        { err: error, batchSize: batch.length },
        'Analytics flush failed; batch discarded',
      );
    } finally {
      stopTimer();
      this.flushing = false;
    }
  }

  /**
   * Stop and drain.
   *
   * Called during graceful shutdown. Best-effort: a final flush is attempted
   * so an ordinary deploy does not lose the in-flight buffer, but shutdown is
   * never blocked on it succeeding.
   */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    while (this.buffer.length > 0) {
      const before = this.buffer.length;
      await this.flush();
      if (this.buffer.length >= before) break; // no progress; stop rather than spin
    }
  }

  get bufferedCount(): number {
    return this.buffer.length;
  }
}

/**
 * Bot classification.
 *
 * Deliberately simple substring matching against known automated agents.
 * Slack, WhatsApp, Twitter/X and every link scanner fetch each shared URL at
 * least once, so without this the analytics are dominated by unfurler traffic
 * and are actively misleading (OR-2).
 *
 * Heuristic and imperfect by nature: user agents are self-reported. Events are
 * FLAGGED rather than discarded, so totals stay auditable and the classifier
 * can be revised retrospectively against retained data.
 */
const BOT_SIGNATURES = [
  'bot',
  'crawler',
  'spider',
  'slurp',
  'curl',
  'wget',
  'python-requests',
  'go-http-client',
  'java/',
  'okhttp',
  'headlesschrome',
  'phantomjs',
  'slackbot',
  'whatsapp',
  'telegrambot',
  'discordbot',
  'twitterbot',
  'facebookexternalhit',
  'linkedinbot',
  'embedly',
  'preview',
  'monitor',
  'pingdom',
  'uptimerobot',
  'lighthouse',
  'gtmetrix',
];

export function looksLikeBot(userAgent: string): boolean {
  if (userAgent === '') return true; // a real browser always sends one
  const lower = userAgent.toLowerCase();
  return BOT_SIGNATURES.some((signature) => lower.includes(signature));
}

export function classifyDevice(userAgent: string, isBot: boolean): DeviceType {
  if (isBot) return 'bot';
  if (userAgent === '') return 'unknown';

  const lower = userAgent.toLowerCase();
  if (lower.includes('ipad') || lower.includes('tablet')) return 'tablet';
  if (lower.includes('mobi') || lower.includes('android') || lower.includes('iphone')) {
    return 'mobile';
  }
  if (lower.includes('mozilla') || lower.includes('webkit')) return 'desktop';
  return 'unknown';
}
