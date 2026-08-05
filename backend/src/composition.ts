import { Redis } from 'ioredis';

import { CreateLinkService } from './application/links/CreateLinkService.js';
import { ResolveLinkService } from './application/links/ResolveLinkService.js';
import { AuthenticateApiKey } from './application/auth/AuthenticateApiKey.js';
import { ClickRecorder } from './application/analytics/ClickRecorder.js';
import type { Env } from './config/env.js';
import type { CodeAllocator } from './domain/link/CodeAllocator.js';
import type { UrlPolicy } from './domain/link/DestinationUrl.js';
import type { LinkRepository } from './domain/link/LinkRepository.js';
import type { ShortCodePolicy } from './domain/link/ShortCode.js';
import type { AnalyticsRepository } from './domain/analytics/ClickEvent.js';
import { AuditLog } from './infrastructure/audit/AuditLog.js';
import { TieredLinkCache } from './infrastructure/cache/TieredLinkCache.js';
import { PoolCodeAllocator } from './infrastructure/codes/PoolCodeAllocator.js';
import { RandomCodeAllocator } from './infrastructure/codes/RandomCodeAllocator.js';
import { createDatabase, type Database } from './infrastructure/db/pool.js';
import { PostgresAnalyticsRepository } from './infrastructure/db/PostgresAnalyticsRepository.js';
import { PostgresApiKeyRepository } from './infrastructure/db/PostgresApiKeyRepository.js';
import { PostgresLinkRepository } from './infrastructure/db/PostgresLinkRepository.js';
import { NodeDnsResolver } from './infrastructure/dns/NodeDnsResolver.js';
import { createLogger, type AppLogger } from './infrastructure/observability/logger.js';
import { Metrics, circuitStateValue } from './infrastructure/observability/metrics.js';
import { RateLimiter, RedisRateLimitStore } from './infrastructure/ratelimit/RateLimiter.js';
import { CircuitBreaker } from './infrastructure/resilience/CircuitBreaker.js';
import { ApiKeyHasher, VisitorHasher } from './infrastructure/security/hashing.js';
import { ShortCodeGenerator } from './infrastructure/security/ShortCodeGenerator.js';

/**
 * Composition root.
 *
 * The ONLY place in the application where concrete implementations are chosen
 * and wired together. Every other module receives its collaborators through
 * its constructor and depends on interfaces.
 *
 * That discipline is what makes the reliability model testable: a unit test
 * injects a repository stub that throws, and verifies the redirect still
 * serves from cache. Without it, the only way to test the degradation tiers
 * would be to stop containers -- which is slow, flaky, and impossible in CI
 * without privileged access.
 */

export interface AppContext {
  readonly env: Env;
  readonly logger: AppLogger;
  readonly metrics: Metrics;
  readonly db: Database;
  readonly cache: TieredLinkCache;
  readonly links: LinkRepository;
  readonly analytics: AnalyticsRepository;
  readonly audit: AuditLog;
  readonly authenticate: AuthenticateApiKey;
  readonly rateLimiter: RateLimiter;
  readonly codeAllocator: CodeAllocator;
  /**
   * The pool adapter, or null when CODE_STRATEGY=random.
   *
   * Exposed concretely (not as `CodeAllocator`) because the refill job needs
   * `refill`/`countUnclaimed`, which are pool-specific and have no meaning for
   * the random strategy. Null is the signal the worker uses to skip the job
   * entirely -- there is nothing to refill and, on a v1.0 database, possibly no
   * table to refill it in.
   */
  readonly codePool: PoolCodeAllocator | null;
  readonly createLink: CreateLinkService;
  readonly resolveLink: ResolveLinkService;
  readonly clickRecorder: ClickRecorder;
  readonly apiKeyHasher: ApiKeyHasher;

  redisHealthy(): Promise<boolean>;
  circuitStats(): Record<string, unknown>;
  refreshGauges(): void;
  shuttingDown(): boolean;
  beginShutdown(): void;
  close(): Promise<void>;
}

export function buildContext(env: Env): AppContext {
  const logger = createLogger(env);
  const metrics = new Metrics(env.SERVICE_NAME);

  /* --- Datastores -------------------------------------------------------- */
  const db = createDatabase(env, logger, metrics);

  const redis = new Redis(env.REDIS_URL, {
    ...(env.REDIS_PASSWORD === undefined ? {} : { password: env.REDIS_PASSWORD }),
    connectTimeout: env.REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: env.REDIS_COMMAND_TIMEOUT_MS,
    /* Do not queue commands while disconnected. Queuing means a request waits
       for reconnection instead of failing fast into its fallback -- which is
       precisely the pile-up the circuit breaker exists to prevent. */
    enableOfflineQueue: false,
    /* Bounded retry with a ceiling. ioredis retries forever by default; the
       cap stops a long outage producing an ever-growing backoff that outlives
       the outage itself. */
    retryStrategy: (times: number) => Math.min(times * 200, 5000),
    maxRetriesPerRequest: 1,
    lazyConnect: false,
  });

  /* Without this listener an ECONNREFUSED emits an unhandled 'error' event,
     which terminates the process -- so a Redis restart would kill every
     replica of a service explicitly designed to survive a Redis outage. */
  redis.on('error', (error: Error) => {
    logger.warn({ err: error }, 'Redis connection error (service continues degraded)');
  });

  /* --- Circuit breakers -------------------------------------------------- */
  const onStateChange = (from: string, to: string, name: string): void => {
    logger.warn({ circuit: name, from, to }, 'Circuit breaker state changed');
    metrics.circuitState.set(
      { circuit: name },
      circuitStateValue(to as 'closed' | 'half_open' | 'open'),
    );
  };

  const redisBreaker = new CircuitBreaker({
    name: 'redis',
    failureThreshold: env.REDIS_BREAKER_FAILURE_THRESHOLD,
    resetTimeoutMs: env.REDIS_BREAKER_RESET_TIMEOUT_MS,
    onStateChange,
  });

  const rateLimitBreaker = new CircuitBreaker({
    name: 'rate_limit_store',
    failureThreshold: env.REDIS_BREAKER_FAILURE_THRESHOLD,
    resetTimeoutMs: env.REDIS_BREAKER_RESET_TIMEOUT_MS,
    onStateChange,
  });

  /* --- Policies ---------------------------------------------------------- */
  const ownHost = new URL(env.SHORTENER_BASE_URL).hostname.toLowerCase();

  const urlPolicy: UrlPolicy = {
    maxLength: env.URL_MAX_LENGTH,
    allowedSchemes: new Set(env.ALLOWED_URL_SCHEMES),
    blockPrivateNetworks: env.SSRF_BLOCK_PRIVATE_NETWORKS,
    blockSelfReferencing: env.BLOCK_SELF_REFERENCING_URLS,
    ownHost,
  };

  const codePolicy: ShortCodePolicy = {
    /* CODE_POOL_LENGTH participates even when the pool is off. The redirect
       path parses a code against this policy before any lookup, so a policy
       whose minimum exceeds the pooled length would 422 every pool-issued code
       the moment the flag flipped -- and, worse, would keep doing so after a
       rollback for codes already issued. Widening here costs nothing and makes
       the two strategies mutually resolvable by construction. */
    minLength: Math.min(env.CUSTOM_ALIAS_MIN_LENGTH, env.SHORT_CODE_LENGTH, env.CODE_POOL_LENGTH),
    maxLength: env.CUSTOM_ALIAS_MAX_LENGTH,
    reservedCodes: new Set(env.RESERVED_CODES.map((c) => c.toLowerCase())),
  };

  /* --- Infrastructure ---------------------------------------------------- */
  const cache = new TieredLinkCache({
    redis,
    breaker: redisBreaker,
    metrics,
    keyPrefix: env.REDIS_KEY_PREFIX,
    ttlSeconds: env.CACHE_TTL_SECONDS,
    negativeTtlSeconds: env.CACHE_NEGATIVE_TTL_SECONDS,
    localEnabled: env.LOCAL_CACHE_ENABLED,
    localMaxEntries: env.LOCAL_CACHE_MAX_ENTRIES,
    localTtlMs: env.LOCAL_CACHE_TTL_MS,
  });

  const links = new PostgresLinkRepository(db);
  const analytics = new PostgresAnalyticsRepository(db);
  const apiKeys = new PostgresApiKeyRepository(db);
  const audit = new AuditLog(db, logger);

  const apiKeyHasher = new ApiKeyHasher(env.API_KEY_HASH_PEPPER, env.API_KEY_PREFIX);
  const visitorHasher = new VisitorHasher(env.VISITOR_HASH_SECRET, env.VISITOR_HASH_ROTATION_HOURS);
  const generator = new ShortCodeGenerator({
    alphabet: env.SHORT_CODE_ALPHABET,
    length: env.SHORT_CODE_LENGTH,
  });

  /* --- Code allocation strategy (v1.1 migration) -------------------------- */
  /* The ONLY place the strategy is chosen. Everything downstream -- the
     creation service, the worker job, the tests -- receives a `CodeAllocator`
     and has no way to ask which one it got beyond `strategy`. That is what
     reduces the cutover to this branch. */
  const codePool =
    env.CODE_STRATEGY === 'pool'
      ? new PoolCodeAllocator({
          db,
          metrics,
          /* Same CSPRNG as v1.0, at the pool length. Pooled codes MUST NOT be
             sequential: enumerability is a security property, not an aesthetic
             one (ADR-0004). Pre-generating them changes when the randomness is
             drawn, never whether it is. */
          generator: new ShortCodeGenerator({
            alphabet: env.SHORT_CODE_ALPHABET,
            length: env.CODE_POOL_LENGTH,
          }),
        })
      : null;

  const codeAllocator: CodeAllocator = codePool ?? new RandomCodeAllocator(generator);

  const dnsResolver = new NodeDnsResolver(env.SSRF_DNS_TIMEOUT_MS);

  const rateLimiter = new RateLimiter({
    store: new RedisRateLimitStore(redis, env.REDIS_KEY_PREFIX),
    breaker: rateLimitBreaker,
    metrics,
    enabled: env.RATE_LIMIT_ENABLED,
    failClosed: env.RATE_LIMIT_FAIL_CLOSED,
    writePerMinute: env.RATE_LIMIT_WRITE_PER_KEY_PER_MIN,
    readPerMinute: env.RATE_LIMIT_READ_PER_KEY_PER_MIN,
    redirectPerMinute: env.RATE_LIMIT_REDIRECT_PER_IP_PER_MIN,
  });

  /* --- Application services ---------------------------------------------- */
  const now = (): Date => new Date();

  const authenticate = new AuthenticateApiKey({
    repository: apiKeys,
    hasher: apiKeyHasher,
    metrics,
    cacheTtlSeconds: env.API_KEY_CACHE_TTL_SECONDS,
  });

  const createLink = new CreateLinkService({
    links,
    cache,
    allocator: codeAllocator,
    dnsResolver,
    metrics,
    urlPolicy,
    codePolicy,
    maxRetries: env.SHORT_CODE_MAX_RETRIES,
    dnsTimeoutMs: env.SSRF_DNS_TIMEOUT_MS,
    defaultRedirectStatus: env.DEFAULT_REDIRECT_STATUS,
    now,
  });

  const resolveLink = new ResolveLinkService({ links, cache, metrics, codePolicy, now });

  const clickRecorder = new ClickRecorder({
    repository: analytics,
    visitorHasher,
    metrics,
    logger,
    maxBufferedEvents: env.ANALYTICS_BUFFER_MAX_EVENTS,
    flushIntervalMs: env.ANALYTICS_FLUSH_INTERVAL_MS,
    flushBatchSize: env.ANALYTICS_FLUSH_BATCH_SIZE,
    dropOnFull: env.ANALYTICS_DROP_ON_FULL,
    stripReferrerQuery: env.STRIP_REFERRER_QUERY_STRING,
    botDetectionEnabled: env.ANALYTICS_BOT_DETECTION_ENABLED,
    enabled: env.ANALYTICS_ENABLED,
  });
  clickRecorder.start();

  let shuttingDown = false;

  return {
    env,
    logger,
    metrics,
    db,
    cache,
    links,
    analytics,
    audit,
    authenticate,
    rateLimiter,
    codeAllocator,
    codePool,
    createLink,
    resolveLink,
    clickRecorder,
    apiKeyHasher,

    async redisHealthy(): Promise<boolean> {
      try {
        /* A successful PING is sufficient. Comparing the reply to 'PONG' is
           tautological -- ioredis types it as that literal -- and a failure
           surfaces as a rejection, not as a different reply. */
        await redis.ping();
        return true;
      } catch {
        return false;
      }
    },

    circuitStats() {
      return {
        redis: redisBreaker.stats(),
        rateLimitStore: rateLimitBreaker.stats(),
      };
    },

    refreshGauges() {
      metrics.analyticsBufferSize.set(clickRecorder.bufferedCount);
      metrics.circuitState.set({ circuit: 'redis' }, circuitStateValue(redisBreaker.currentState));
      const pool = db.stats();
      metrics.dbPoolSize.set({ state: 'total' }, pool.total);
      metrics.dbPoolSize.set({ state: 'idle' }, pool.idle);
      metrics.dbPoolSize.set({ state: 'waiting' }, pool.waiting);
    },

    shuttingDown: () => shuttingDown,
    beginShutdown() {
      shuttingDown = true;
    },

    /**
     * Shutdown order matters. Analytics is drained BEFORE the datastores
     * close, or the final flush has nothing to write to and the buffered
     * events are lost on every ordinary deploy.
     */
    async close(): Promise<void> {
      shuttingDown = true;
      await clickRecorder.close();
      redis.disconnect();
      await db.close();
    },
  };
}
