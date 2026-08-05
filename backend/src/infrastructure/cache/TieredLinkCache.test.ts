import { describe, expect, it, vi } from 'vitest';

import type { CachedLink } from '../../domain/link/Link.js';
import { Metrics } from '../observability/metrics.js';
import { CircuitBreaker } from '../resilience/CircuitBreaker.js';
import { TieredLinkCache, type RedisLike } from './TieredLinkCache.js';

/**
 * These tests encode the reliability contract, not just cache behaviour.
 * The central claim being verified is: a Redis outage costs latency, never
 * correctness and never availability.
 */

const link: CachedLink = {
  id: 'link-1',
  shortCode: 'abc1234',
  destination: 'https://example.com/',
  ownerId: 'owner-1',
  status: 'active',
  redirectStatus: 302,
  expiresAt: null,
};

/** In-memory Redis double with controllable failure. */
function fakeRedis() {
  const store = new Map<string, string>();
  let failing = false;

  const guard = <T>(fn: () => T): Promise<T> =>
    failing ? Promise.reject(new Error('redis down')) : Promise.resolve(fn());

  const redis: RedisLike = {
    get: (key) => guard(() => store.get(key) ?? null),
    set: (key, value) => guard(() => store.set(key, value)),
    del: (...keys) =>
      guard(() => {
        let removed = 0;
        for (const key of keys) if (store.delete(key)) removed += 1;
        return removed;
      }),
    ping: () => guard(() => 'PONG'),
  };

  return {
    redis,
    store,
    fail: () => {
      failing = true;
    },
    recover: () => {
      failing = false;
    },
  };
}

function build(overrides: { localEnabled?: boolean; localTtlMs?: number } = {}) {
  const backing = fakeRedis();
  const metrics = new Metrics('test');
  const breaker = new CircuitBreaker({
    name: 'redis',
    failureThreshold: 3,
    resetTimeoutMs: 10_000,
  });

  const cache = new TieredLinkCache({
    redis: backing.redis,
    breaker,
    metrics,
    keyPrefix: 'test:',
    ttlSeconds: 3600,
    negativeTtlSeconds: 30,
    localEnabled: overrides.localEnabled ?? true,
    localMaxEntries: 100,
    localTtlMs: overrides.localTtlMs ?? 5000,
  });

  return { cache, backing, breaker, metrics };
}

describe('TieredLinkCache', () => {
  describe('basic tiering', () => {
    it('misses on an unknown code', async () => {
      const { cache } = build();
      expect(await cache.get('nope123')).toEqual({ kind: 'miss' });
    });

    it('serves from the local tier after a set', async () => {
      const { cache } = build();
      await cache.set('abc1234', link);

      const result = await cache.get('abc1234');
      expect(result).toEqual({ kind: 'hit', link, tier: 'local' });
    });

    it('falls back to Redis when the local tier is disabled', async () => {
      const { cache } = build({ localEnabled: false });
      await cache.set('abc1234', link);

      const result = await cache.get('abc1234');
      expect(result).toEqual({ kind: 'hit', link, tier: 'redis' });
    });

    it('back-fills the local tier from a Redis hit', async () => {
      const { cache, backing } = build();
      backing.store.set('test:link:abc1234', JSON.stringify(link));

      const first = await cache.get('abc1234');
      expect(first).toMatchObject({ tier: 'redis' });

      const second = await cache.get('abc1234');
      expect(second).toMatchObject({ tier: 'local' });
    });

    it('is case-insensitive, matching the uniqueness rule', async () => {
      /* Without this, /AbC and /abc would occupy separate entries for one
         link and invalidation would clear only one of them. */
      const { cache } = build();
      await cache.set('AbC1234', link);
      expect(await cache.get('abc1234')).toMatchObject({ kind: 'hit' });
      expect(await cache.get('ABC1234')).toMatchObject({ kind: 'hit' });
    });
  });

  describe('negative caching', () => {
    it('records and returns a known-absent code', async () => {
      /* Without negative caching, an enumeration scan turns every 404 into a
         database query -- the cheapest DoS available against this design. */
      const { cache } = build();
      await cache.setNegative('gone123');

      expect(await cache.get('gone123')).toEqual({ kind: 'negative', tier: 'local' });
    });

    it('distinguishes a negative entry from a miss', async () => {
      const { cache } = build();
      await cache.setNegative('gone123');

      const negative = await cache.get('gone123');
      const miss = await cache.get('other12');

      expect(negative.kind).toBe('negative');
      expect(miss.kind).toBe('miss');
    });

    it('survives a round trip through Redis', async () => {
      const { cache, backing } = build({ localEnabled: false });
      await cache.setNegative('gone123');
      expect(backing.store.get('test:link:gone123')).toBeDefined();
      expect(await cache.get('gone123')).toEqual({ kind: 'negative', tier: 'redis' });
    });
  });

  describe('degradation when Redis fails', () => {
    it('returns a miss rather than throwing', async () => {
      /* THE core reliability contract: a cache failure must never surface as
         an error, only as a fall-through to the database. */
      const { cache, backing } = build();
      backing.fail();

      await expect(cache.get('abc1234')).resolves.toEqual({ kind: 'miss' });
    });

    it('does not throw on set', async () => {
      const { cache, backing } = build();
      backing.fail();
      await expect(cache.set('abc1234', link)).resolves.toBeUndefined();
    });

    it('still serves from the local tier while Redis is down', async () => {
      /* This is the "PostgreSQL and Redis both gone, still redirecting"
         property in the degradation table. */
      const { cache, backing } = build();
      await cache.set('abc1234', link);
      backing.fail();

      expect(await cache.get('abc1234')).toEqual({ kind: 'hit', link, tier: 'local' });
    });

    it('opens the circuit and stops calling Redis after repeated failures', async () => {
      const { cache, backing, breaker } = build({ localEnabled: false });
      backing.fail();

      for (let i = 0; i < 3; i += 1) await cache.get('abc1234');
      expect(breaker.isOpen).toBe(true);

      const spy = vi.spyOn(backing.redis, 'get');
      await cache.get('abc1234');
      /* Rejected by the breaker without touching the dependency -- this is
         what prevents timeout pile-up from saturating the event loop. */
      expect(spy).not.toHaveBeenCalled();
    });

    it('records degradation in metrics rather than failing silently', async () => {
      const { cache, backing, metrics } = build({ localEnabled: false });
      backing.fail();
      await cache.get('abc1234');

      const scraped = await metrics.scrape();
      expect(scraped).toContain('degraded_operations_total');
      expect(scraped).toContain('redis_unavailable');
    });

    it('recovers once Redis returns', async () => {
      const { cache, backing, breaker } = build({ localEnabled: false });
      backing.fail();
      for (let i = 0; i < 3; i += 1) await cache.get('abc1234');

      backing.recover();
      breaker.reset();

      await cache.set('abc1234', link);
      expect(await cache.get('abc1234')).toMatchObject({ kind: 'hit' });
    });
  });

  describe('corrupt entries', () => {
    it('treats unparseable JSON as a miss and evicts it', async () => {
      /* Can happen after a deploy that changes the cached shape, or a partial
         write. Must not propagate as an error to the redirect path. */
      const { cache, backing } = build({ localEnabled: false });
      backing.store.set('test:link:abc1234', '{not valid json');

      expect(await cache.get('abc1234')).toEqual({ kind: 'miss' });
      expect(backing.store.has('test:link:abc1234')).toBe(false);
    });
  });

  describe('invalidation', () => {
    it('clears both local and Redis tiers', async () => {
      const { cache, backing } = build();
      await cache.set('abc1234', link);

      await cache.invalidate('abc1234');

      expect(backing.store.has('test:link:abc1234')).toBe(false);
      expect(await cache.get('abc1234')).toEqual({ kind: 'miss' });
    });

    it('does not throw when Redis is unavailable', async () => {
      const { cache, backing } = build();
      await cache.set('abc1234', link);
      backing.fail();

      await expect(cache.invalidate('abc1234')).resolves.toBeUndefined();
      /* The local tier is still cleared even though the broadcast failed. */
      expect(await cache.get('abc1234')).toEqual({ kind: 'miss' });
    });
  });

  describe('TTL clamping', () => {
    it('never caches a link for longer than it lives', async () => {
      /* Caching past expiry would keep serving a link that has already
         expired -- a correctness bug, not just a staleness one. */
      const { cache, backing } = build({ localEnabled: false });
      const setSpy = vi.spyOn(backing.redis, 'set');

      await cache.set('abc1234', link, 60);

      expect(setSpy).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'EX', 60);
    });

    it('uses the default TTL when the link does not expire', async () => {
      const { cache, backing } = build({ localEnabled: false });
      const setSpy = vi.spyOn(backing.redis, 'set');

      await cache.set('abc1234', link);

      expect(setSpy).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'EX', 3600);
    });

    it('skips caching entirely for an already-expired link', async () => {
      const { cache, backing } = build();
      const setSpy = vi.spyOn(backing.redis, 'set');

      await cache.set('abc1234', link, 0);

      expect(setSpy).not.toHaveBeenCalled();
      expect(await cache.get('abc1234')).toEqual({ kind: 'miss' });
    });
  });
});
