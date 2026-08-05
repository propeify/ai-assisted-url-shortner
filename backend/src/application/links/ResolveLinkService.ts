import { Link } from '../../domain/link/Link.js';
import type { LinkRepository } from '../../domain/link/LinkRepository.js';
import { ShortCode, type ShortCodePolicy } from '../../domain/link/ShortCode.js';
import {
  DependencyUnavailableError,
  LinkGoneError,
  LinkNotFoundError,
} from '../../domain/shared/errors.js';
import type { TieredLinkCache } from '../../infrastructure/cache/TieredLinkCache.js';
import type { Metrics } from '../../infrastructure/observability/metrics.js';
import { Singleflight } from '../../infrastructure/resilience/singleflight.js';

export interface ResolveLinkDependencies {
  readonly links: LinkRepository;
  readonly cache: TieredLinkCache;
  readonly metrics: Metrics;
  readonly codePolicy: ShortCodePolicy;
  readonly now: () => Date;
}

export interface ResolvedLink {
  readonly link: Link;
  readonly redirectStatus: 301 | 302 | 307 | 308;
  readonly servedFrom: 'local' | 'redis' | 'database';
}

/**
 * Redirect resolution -- Tier 0, the hot path.
 *
 * Everything about this class is shaped by one constraint: it must keep
 * working when the things behind it do not.
 *
 *   cache hit                  -> serve
 *   cache negative             -> 404 without touching the database
 *   cache miss, database up    -> serve, back-fill cache
 *   cache miss, database down  -> 503, fast, never a hang
 *
 * The singleflight wrapper is what stops a hot key from converting a cache
 * expiry into a database stampede. When a viral link's entry expires, the
 * 2,000 requests that miss simultaneously collapse into ONE query.
 */
export class ResolveLinkService {
  private readonly inflight = new Singleflight<Link | null>();

  constructor(private readonly deps: ResolveLinkDependencies) {}

  async execute(rawCode: string): Promise<ResolvedLink> {
    const now = this.deps.now();

    /* Shape validation before any I/O. A malformed code costs nothing, and
       rejecting it here means garbage traffic cannot reach the database. */
    if (!ShortCode.isValidShape(rawCode, this.deps.codePolicy)) {
      throw new LinkNotFoundError(rawCode);
    }

    const code = ShortCode.fromTrusted(rawCode);

    /* --- Cache tiers --- */
    const cached = await this.deps.cache.get(rawCode);

    if (cached.kind === 'negative') {
      throw new LinkNotFoundError(rawCode);
    }

    if (cached.kind === 'hit') {
      const link = Link.fromCacheEntry(cached.link);
      /* Expiry is re-checked on read even though the cache TTL is clamped:
         the clamp bounds staleness, it does not eliminate it, and serving an
         expired link is a correctness failure rather than a stale-data one. */
      link.assertResolvable(now);
      return { link, redirectStatus: link.redirectStatus, servedFrom: cached.tier };
    }

    /* --- Database, coalesced --- */
    let link: Link | null;
    try {
      link = await this.inflight.do(code.uniquenessKey, () => this.deps.links.findByCode(code));
    } catch (error) {
      /* Every tier has been exhausted. Fail fast with a retryable error rather
         than hanging -- a hung request holds a connection and makes the
         outage worse. */
      this.deps.metrics.degradedOperations.inc({
        operation: 'resolve',
        reason: 'database_unavailable',
      });
      throw new DependencyUnavailableError('database', 'Unable to resolve this link right now', {
        cause: error instanceof Error ? error.message : 'unknown',
      });
    }

    if (link === null) {
      /* Cache the absence so an enumeration scan cannot force a query per
         attempt. Fire-and-forget: the 404 must not wait on a cache write. */
      void this.deps.cache.setNegative(rawCode);
      throw new LinkNotFoundError(rawCode);
    }

    /* Back-fill before the resolvability check, so a repeated request for an
       expired link is answered from cache rather than re-querying. */
    void this.deps.cache.set(
      link.shortCode.value,
      link.toCacheEntry(),
      link.secondsUntilExpiry(now),
    );

    /* Throws LinkGoneError (410) for expired/deleted/disabled -- distinct from
       LinkNotFoundError (404), because the two mean different things to a
       caller and only one of them is worth retrying with a corrected code. */
    link.assertResolvable(now);

    return { link, redirectStatus: link.redirectStatus, servedFrom: 'database' };
  }

  /** Distinguishes the two "cannot serve" outcomes for metric labelling. */
  static classifyFailure(error: unknown): 'not_found' | 'gone' | 'unavailable' | 'error' {
    if (error instanceof LinkNotFoundError) return 'not_found';
    if (error instanceof LinkGoneError) return 'gone';
    if (error instanceof DependencyUnavailableError) return 'unavailable';
    return 'error';
  }
}
