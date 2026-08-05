import {
  hasScope,
  isApiKeyUsable,
  type ApiKey,
  type ApiKeyRepository,
  type ApiKeyScope,
} from '../../domain/apikey/ApiKey.js';
import { ForbiddenError, UnauthenticatedError } from '../../domain/shared/errors.js';
import { LruCache } from '../../infrastructure/cache/LruCache.js';
import type { Metrics } from '../../infrastructure/observability/metrics.js';
import type { ApiKeyHasher } from '../../infrastructure/security/hashing.js';

export interface AuthenticateApiKeyOptions {
  readonly repository: ApiKeyRepository;
  readonly hasher: ApiKeyHasher;
  readonly metrics: Metrics;
  readonly cacheTtlSeconds: number;
  readonly cacheMaxEntries?: number;
  readonly now?: () => Date;
}

/**
 * API key authentication.
 *
 * TWO THINGS HERE ARE DELIBERATE AND EASY TO GET WRONG.
 *
 * 1. THE CACHE TTL IS THE REVOCATION WINDOW.
 *    Verifying a key on every request means a database round trip on the auth
 *    path of every API call. Caching removes that, but it also means a REVOKED
 *    key keeps working until its entry expires. The TTL is therefore not a
 *    performance knob -- it is the upper bound on how long a compromised key
 *    stays live after revocation. Sixty seconds is the default, and it is
 *    short for that reason rather than an arbitrary round number.
 *
 * 2. FAILURES ARE INDISTINGUISHABLE FROM THE OUTSIDE.
 *    A malformed key, an unknown key, a revoked key and an expired key all
 *    produce the same 401 with the same message. Differentiating them tells an
 *    attacker which of their guesses was a real key that has since been
 *    revoked -- which is exactly the signal they need to know they have found
 *    a valid key format and a real account. The distinction IS recorded, but
 *    only in metrics and logs where defenders can see it.
 */
export class AuthenticateApiKey {
  private readonly cache: LruCache<ApiKey>;
  private readonly now: () => Date;

  constructor(private readonly options: AuthenticateApiKeyOptions) {
    this.now = options.now ?? (() => new Date());
    this.cache = new LruCache<ApiKey>({
      maxEntries: options.cacheMaxEntries ?? 5000,
      defaultTtlMs: options.cacheTtlSeconds * 1000,
    });
  }

  /**
   * Authenticate a presented key.
   *
   * @throws UnauthenticatedError -- always with the same generic message.
   */
  async execute(presented: string | undefined): Promise<ApiKey> {
    if (presented === undefined || presented === '') {
      this.options.metrics.authFailures.inc({ reason: 'missing' });
      throw new UnauthenticatedError();
    }

    /* Cheap shape check before any hashing or I/O, so junk input cannot force
       a database lookup. */
    if (!this.options.hasher.looksLikeKey(presented)) {
      this.options.metrics.authFailures.inc({ reason: 'malformed' });
      throw new UnauthenticatedError();
    }

    const hash = this.options.hasher.hash(presented);

    /* Keyed by HASH, never by plaintext: the cache must not hold a credential
       in a form that a heap dump would reveal. */
    let key = this.cache.get(hash);

    if (key === undefined) {
      const found = await this.options.repository.findByHash(hash);

      if (found === null) {
        this.options.metrics.authFailures.inc({ reason: 'unknown' });
        throw new UnauthenticatedError();
      }

      key = found;
      this.cache.set(hash, key);
    }

    /* Usability is re-checked on every request, including on a cache hit: an
       expiry that falls INSIDE the cache window must still take effect. Only
       revocation is subject to the TTL delay, because that changes a row the
       cache cannot observe. */
    if (!isApiKeyUsable(key, this.now())) {
      this.cache.delete(hash);
      this.options.metrics.authFailures.inc({
        reason: key.revokedAt !== null ? 'revoked' : 'expired',
      });
      throw new UnauthenticatedError();
    }

    /* Fire-and-forget: a failure to record usage must never fail an otherwise
       valid request. */
    void this.options.repository.touchLastUsed(key.id, this.now()).catch(() => undefined);

    return key;
  }

  /**
   * Assert a scope.
   *
   * Separate from authentication so the two failures stay distinct: 401 means
   * "we do not know who you are", 403 means "we know, and you may not". Merging
   * them makes a permissions problem look like a credentials problem, which
   * sends integrators down the wrong path entirely.
   */
  authorize(key: ApiKey, required: ApiKeyScope): void {
    if (!hasScope(key, required)) {
      throw new ForbiddenError(`This API key lacks the required scope "${required}"`);
    }
  }

  /** Immediate eviction, so revocation can bypass the TTL when it matters. */
  invalidate(plaintext: string): void {
    this.cache.delete(this.options.hasher.hash(plaintext));
  }

  invalidateAll(): void {
    this.cache.clear();
  }
}
