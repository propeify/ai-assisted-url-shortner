/**
 * Request coalescing ("singleflight").
 *
 * THE PROBLEM -- cache stampede.
 *
 * A viral link's cache entry expires. In the same millisecond, 2,000 in-flight
 * requests all miss the cache and all issue the same database query. The
 * database receives 2,000 identical queries for one row, the connection pool
 * exhausts, and every OTHER request in the system starts queueing behind it.
 * A single expiring key takes down the whole service.
 *
 * This is not a theoretical concern; it is the standard failure mode of a
 * read-through cache under concentrated load, and it gets worse the more
 * successful the link is.
 *
 * THE FIX.
 *
 * The first caller for a given key performs the work. Every concurrent caller
 * for the same key awaits that same promise. 2,000 requests produce one query.
 *
 * Note the deliberate absence of a timeout here: the wrapped operation is
 * expected to carry its own (the database statement timeout). Adding a second
 * timeout layer would abandon the shared promise while leaving the underlying
 * query running, which makes the stampede worse rather than better.
 */

export class Singleflight<T> {
  private readonly inFlight = new Map<string, Promise<T>>();

  /**
   * Execute `operation` for `key`, sharing the result with concurrent callers.
   */
  async do(key: string, operation: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;

    /* The entry must be registered synchronously, before the first await, or
       another caller can slip in between invocation and registration -- which
       is exactly the race this class exists to close. */
    const promise = (async () => {
      try {
        return await operation();
      } finally {
        /* Cleared in `finally` so a rejection does not leave a poisoned entry
           that every future caller would await and re-reject on. */
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }

  /** Number of distinct operations currently in flight. Exposed for metrics. */
  get pending(): number {
    return this.inFlight.size;
  }

  has(key: string): boolean {
    return this.inFlight.has(key);
  }
}
