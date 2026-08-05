import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Application metrics.
 *
 * Every metric here exists to answer a specific operational question. Metrics
 * that answer no question are cost without benefit -- each one is cardinality
 * in the time-series database forever.
 *
 * CARDINALITY DISCIPLINE.
 * No metric is labelled with a short code, link id, API key, or URL. Those are
 * unbounded label sets: at 100M links, a per-link counter is 100M time series,
 * which will destroy any Prometheus instance it is pointed at. Per-link numbers
 * belong in the analytics tables, which are built for exactly that. Labels here
 * are strictly low-cardinality and enumerable.
 */

export class Metrics {
  readonly registry: Registry;

  /* --- Redirect path (Tier 0) ------------------------------------------- */

  /** Answers: is the redirect path healthy, and what is the outcome mix? */
  readonly redirectTotal: Counter<'result' | 'status'>;

  /** Answers: are we meeting NFR-1 (p99 < 25ms)? */
  readonly redirectDuration: Histogram<'result'>;

  /**
   * Answers: which cache tier is serving traffic?
   *
   * A shift from `local`/`redis` towards `database` is the leading indicator
   * of a cache problem, visible well before latency alerts fire.
   */
  readonly cacheLookup: Counter<'tier' | 'result'>;

  /* --- Reliability ------------------------------------------------------ */

  /** Answers: which degradation tier are we currently operating in? */
  readonly circuitState: Gauge<'circuit'>;

  /** Answers: how often are we shedding work to stay up? */
  readonly degradedOperations: Counter<'operation' | 'reason'>;

  /* --- Analytics (Tier 2) ----------------------------------------------- */

  readonly analyticsBufferSize: Gauge;

  /**
   * Answers: are we losing analytics data?
   *
   * Dropping under pressure is a deliberate design decision (NFR-8), but it
   * must never be SILENT. This counter is what makes the trade-off visible,
   * and it is alerted on.
   */
  readonly analyticsDropped: Counter<'reason'>;

  readonly analyticsFlush: Counter<'result'>;
  readonly analyticsFlushDuration: Histogram;

  /* --- Write path (Tier 1) ---------------------------------------------- */

  readonly linksCreated: Counter<'alias_type'>;

  /**
   * Answers: is the keyspace filling up?
   *
   * Directly validates the capacity analysis in ShortCodeGenerator. A rising
   * retry rate is the earliest warning that the code length needs to grow.
   */
  readonly codeGenerationRetries: Counter;
  readonly codeGenerationExhausted: Counter;

  /**
   * Answers: how long until the code pool runs dry?
   *
   * The v1.1 replacement for watching the retry rate. Where `random` degrades
   * probabilistically and gives no warning until it is already failing, the
   * pool degrades linearly and visibly -- this gauge crossing the low-water
   * mark is the alert, and the refill job is the remedy.
   */
  readonly codePoolAvailable: Gauge;

  /**
   * Answers: is allocation succeeding, and if not, is the pool empty?
   *
   * Labelled `success|exhausted` only. Two enumerable values, no per-link or
   * per-key dimension -- the cardinality rule at the top of this file is not
   * relaxed for the migration.
   */
  readonly codePoolClaims: Counter<'result'>;

  /* --- Security --------------------------------------------------------- */

  /**
   * Answers: are we under attack?
   *
   * A spike in `private_network` rejections is someone probing for SSRF, not a
   * usability problem. Labelled by reason so alerts can route accordingly.
   */
  readonly urlRejected: Counter<'reason'>;

  readonly authFailures: Counter<'reason'>;
  readonly rateLimitHits: Counter<'scope'>;

  /* --- Dependencies ----------------------------------------------------- */

  readonly dbQueryDuration: Histogram<'operation'>;
  readonly dbPoolSize: Gauge<'state'>;

  constructor(serviceName: string) {
    this.registry = new Registry();
    this.registry.setDefaultLabels({ service: serviceName });

    /* Process-level metrics: heap, event-loop lag, GC, file descriptors.
       Event-loop lag in particular is the metric that reveals the failure the
       circuit breaker exists to prevent. */
    collectDefaultMetrics({ register: this.registry });

    const registers = [this.registry];

    this.redirectTotal = new Counter({
      name: 'redirect_total',
      help: 'Redirect requests by outcome',
      labelNames: ['result', 'status'] as const,
      registers,
    });

    this.redirectDuration = new Histogram({
      name: 'redirect_duration_seconds',
      help: 'Redirect handler duration',
      labelNames: ['result'] as const,
      /* Buckets chosen around the NFR-1 targets (p50 5ms, p99 25ms, p99.9
         60ms) rather than prom-client's generic defaults, which have almost no
         resolution below 100ms and would make the SLO unmeasurable. */
      buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
      registers,
    });

    this.cacheLookup = new Counter({
      name: 'cache_lookup_total',
      help: 'Cache lookups by tier and result',
      labelNames: ['tier', 'result'] as const,
      registers,
    });

    this.circuitState = new Gauge({
      name: 'circuit_breaker_state',
      help: 'Circuit breaker state (0=closed, 1=half_open, 2=open)',
      labelNames: ['circuit'] as const,
      registers,
    });

    this.degradedOperations = new Counter({
      name: 'degraded_operations_total',
      help: 'Operations served in a degraded mode',
      labelNames: ['operation', 'reason'] as const,
      registers,
    });

    this.analyticsBufferSize = new Gauge({
      name: 'analytics_buffer_size',
      help: 'Events currently buffered awaiting flush',
      registers,
    });

    this.analyticsDropped = new Counter({
      name: 'analytics_events_dropped_total',
      help: 'Click events discarded rather than back-pressuring the redirect path',
      labelNames: ['reason'] as const,
      registers,
    });

    this.analyticsFlush = new Counter({
      name: 'analytics_flush_total',
      help: 'Analytics flush attempts by result',
      labelNames: ['result'] as const,
      registers,
    });

    this.analyticsFlushDuration = new Histogram({
      name: 'analytics_flush_duration_seconds',
      help: 'Time to flush one analytics batch',
      buckets: [0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
      registers,
    });

    this.linksCreated = new Counter({
      name: 'links_created_total',
      help: 'Links created',
      labelNames: ['alias_type'] as const,
      registers,
    });

    this.codeGenerationRetries = new Counter({
      name: 'code_generation_retries_total',
      help: 'Short-code collisions requiring a retry',
      registers,
    });

    this.codeGenerationExhausted = new Counter({
      name: 'code_generation_exhausted_total',
      help: 'Creations that failed after exhausting the retry budget',
      registers,
    });

    this.codePoolAvailable = new Gauge({
      name: 'code_pool_available',
      help: 'Unclaimed short codes remaining in the pre-generated pool',
      registers,
    });

    this.codePoolClaims = new Counter({
      name: 'code_pool_claims_total',
      help: 'Short-code pool claim attempts by result',
      labelNames: ['result'] as const,
      registers,
    });

    this.urlRejected = new Counter({
      name: 'url_rejected_total',
      help: 'Destination URLs rejected by an ingress safety rule',
      labelNames: ['reason'] as const,
      registers,
    });

    this.authFailures = new Counter({
      name: 'auth_failures_total',
      help: 'Failed authentication attempts',
      labelNames: ['reason'] as const,
      registers,
    });

    this.rateLimitHits = new Counter({
      name: 'rate_limit_hits_total',
      help: 'Requests rejected by a rate limit',
      labelNames: ['scope'] as const,
      registers,
    });

    this.dbQueryDuration = new Histogram({
      name: 'db_query_duration_seconds',
      help: 'Database query duration by logical operation',
      labelNames: ['operation'] as const,
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5],
      registers,
    });

    this.dbPoolSize = new Gauge({
      name: 'db_pool_connections',
      help: 'Database pool connections by state',
      labelNames: ['state'] as const,
      registers,
    });
  }

  /** Prometheus exposition format. */
  async scrape(): Promise<string> {
    return this.registry.metrics();
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  /** Test-support only. */
  reset(): void {
    this.registry.resetMetrics();
  }
}

const CIRCUIT_STATE_VALUES = { closed: 0, half_open: 1, open: 2 } as const;

export function circuitStateValue(state: keyof typeof CIRCUIT_STATE_VALUES): number {
  return CIRCUIT_STATE_VALUES[state];
}
