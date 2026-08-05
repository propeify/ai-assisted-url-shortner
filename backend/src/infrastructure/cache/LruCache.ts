/**
 * Bounded in-process LRU cache with per-entry TTL.
 *
 * This is the innermost cache tier and the last line of defence in the
 * degradation model: when Redis AND PostgreSQL are both unavailable, this is
 * what keeps the hottest links redirecting.
 *
 * It also solves the hot-key problem (TR-2). A viral link concentrates traffic
 * on a single Redis key; without a local tier, every one of those requests
 * crosses the network. With it, they are answered from memory.
 *
 * IMPLEMENTATION NOTE -- why a plain Map.
 * JavaScript's Map preserves insertion order and lets a key be moved to the
 * most-recent position by delete-then-set. That gives O(1) get, set and evict
 * without a hand-written doubly-linked list, and without a dependency. The
 * eviction victim is always the first key the iterator yields.
 *
 * Not thread-safe, and does not need to be: Node executes this on a single
 * thread and none of these operations await.
 */

interface Entry<V> {
  value: V;
  /** Epoch milliseconds after which the entry is stale. */
  expiresAt: number;
}

export interface LruCacheOptions {
  readonly maxEntries: number;
  readonly defaultTtlMs: number;
  /** Injectable clock. Tests must not depend on wall-clock timing. */
  readonly now?: () => number;
}

export interface LruCacheStats {
  readonly size: number;
  readonly maxEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly expirations: number;
}

export class LruCache<V> {
  private readonly entries = new Map<string, Entry<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly now: () => number;

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expirations = 0;

  constructor(options: LruCacheOptions) {
    if (options.maxEntries < 0) {
      throw new Error('maxEntries must not be negative');
    }
    this.maxEntries = options.maxEntries;
    this.defaultTtlMs = options.defaultTtlMs;
    this.now = options.now ?? (() => Date.now());
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);

    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }

    if (entry.expiresAt <= this.now()) {
      /* Lazy expiry. A background sweep would add a timer and a wakeup for
         every cache instance; expiring on read costs nothing extra because the
         lookup has already happened. */
      this.entries.delete(key);
      this.expirations += 1;
      this.misses += 1;
      return undefined;
    }

    /* Move to most-recently-used. */
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: V, ttlMs?: number): void {
    /* A zero-capacity cache is a valid configuration meaning "disabled". */
    if (this.maxEntries === 0) return;

    /* Delete first so that re-setting an existing key moves it to the end
       rather than updating in place and keeping its old position. */
    this.entries.delete(key);

    const effectiveTtl = ttlMs ?? this.defaultTtlMs;
    if (effectiveTtl <= 0) return;

    this.entries.set(key, { value, expiresAt: this.now() + effectiveTtl });

    while (this.entries.size > this.maxEntries) {
      /* Map iteration order is insertion order, so the first key is the
         least-recently-used. */
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
      this.evictions += 1;
    }
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  has(key: string): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      this.expirations += 1;
      return false;
    }
    return true;
  }

  get size(): number {
    return this.entries.size;
  }

  stats(): LruCacheStats {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expirations: this.expirations,
    };
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.expirations = 0;
  }
}
