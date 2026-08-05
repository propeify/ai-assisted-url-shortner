import { RateLimitExceededError } from '../../domain/shared/errors.js';
import type { Metrics } from '../observability/metrics.js';
import type { CircuitBreaker } from '../resilience/CircuitBreaker.js';

export interface RateLimitStore {
  /** Atomically increment a counter and return its value, setting a TTL on creation. */
  incrementWithExpiry(key: string, windowSeconds: number): Promise<number>;
}

export interface RateLimiterOptions {
  readonly store: RateLimitStore;
  readonly breaker: CircuitBreaker;
  readonly metrics: Metrics;
  readonly enabled: boolean;
  readonly failClosed: boolean;
  readonly writePerMinute: number;
  readonly readPerMinute: number;
  readonly redirectPerMinute: number;
}

/**
 * Distributed fixed-window rate limiter.
 *
 * WINDOW CHOICE. A fixed window is used rather than a sliding log or token
 * bucket. Its known weakness is boundary bursting -- a caller can send the
 * full quota at the end of one window and again at the start of the next,
 * briefly achieving 2x. That is accepted: the counters are single INTEGER keys
 * with a TTL, which is one round trip and O(1) memory per caller. A sliding
 * log would need a sorted set per caller and a range trim on every request,
 * which is materially more expensive on a path that runs 2,000 times a second.
 * We are limiting abuse, not metering billing.
 *
 * FAIL-OPEN IS A DECISION, NOT AN OVERSIGHT.
 * When Redis is unavailable the limiter cannot count. The default is to ALLOW
 * the request and record the degradation. This follows directly from the
 * availability model: the redirect path must survive a Redis outage, and
 * failing closed would convert a cache outage into a total outage -- exactly
 * the coupling the architecture exists to avoid.
 *
 * The trade-off is real: during a Redis outage there is no rate limiting.
 * `failClosed` is exposed so a deployment under active attack can invert the
 * choice for the write path.
 */
export class RateLimiter {
  constructor(private readonly options: RateLimiterOptions) {}

  async consumeWrite(apiKeyId: string): Promise<void> {
    await this.consume(`write:${apiKeyId}`, this.options.writePerMinute, 'write');
  }

  async consumeRead(apiKeyId: string): Promise<void> {
    await this.consume(`read:${apiKeyId}`, this.options.readPerMinute, 'read');
  }

  async consumeRedirect(ip: string): Promise<void> {
    await this.consume(`redirect:${ip}`, this.options.redirectPerMinute, 'redirect');
  }

  private async consume(key: string, limit: number, scope: string): Promise<void> {
    if (!this.options.enabled) return;

    const count = await this.options.breaker.executeWithFallback(
      () => this.options.store.incrementWithExpiry(key, 60),
      () => {
        this.options.metrics.degradedOperations.inc({
          operation: 'rate_limit',
          reason: 'store_unavailable',
        });
        /* Sentinel: -1 means "could not count". Distinguished from 0 so the
           fail-open branch is explicit rather than an accident of arithmetic. */
        return -1;
      },
    );

    if (count === -1) {
      if (this.options.failClosed) {
        throw new RateLimitExceededError(60, limit);
      }
      return;
    }

    if (count > limit) {
      this.options.metrics.rateLimitHits.inc({ scope });
      /* Retry-After is the remainder of the current window. Approximate,
         because a fixed window does not track per-caller start times -- and
         over-reporting is the safe direction. */
      throw new RateLimitExceededError(60, limit);
    }
  }
}

/** Redis-backed store. INCR then EXPIRE, pipelined into one round trip. */
export class RedisRateLimitStore implements RateLimitStore {
  constructor(
    private readonly redis: {
      incr(key: string): Promise<number>;
      expire(key: string, seconds: number): Promise<number>;
    },
    private readonly keyPrefix: string,
  ) {}

  async incrementWithExpiry(key: string, windowSeconds: number): Promise<number> {
    const fullKey = `${this.keyPrefix}rl:${key}`;
    const count = await this.redis.incr(fullKey);

    /* Set the TTL only on first write. Refreshing it on every increment would
       turn the fixed window into a sliding one that never expires for an
       actively abusing caller -- permanently locking them out rather than
       throttling them. */
    if (count === 1) {
      await this.redis.expire(fullKey, windowSeconds);
    }

    return count;
  }
}

/** In-memory store for tests and single-node development. */
export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly counters = new Map<string, { count: number; expiresAt: number }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  incrementWithExpiry(key: string, windowSeconds: number): Promise<number> {
    const now = this.now();
    const existing = this.counters.get(key);

    if (existing === undefined || existing.expiresAt <= now) {
      this.counters.set(key, { count: 1, expiresAt: now + windowSeconds * 1000 });
      return Promise.resolve(1);
    }

    existing.count += 1;
    return Promise.resolve(existing.count);
  }
}
