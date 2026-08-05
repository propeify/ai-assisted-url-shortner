/**
 * Allocation port for short codes.
 *
 * The seam that makes the v1.0 -> v1.1 migration a configuration change rather
 * than a rewrite. v1.0 generated a code and let the unique constraint arbitrate
 * on insert; v1.1 claims a code from a pre-generated pool. Both are `allocate()`
 * from the caller's point of view, and neither the read path, the cache, nor
 * the `links` table has an opinion about which one produced a given code.
 *
 * `strategy` is exposed deliberately. The creation path needs it -- and ONLY
 * it -- to decide how many insert attempts are worth making: a random code can
 * legitimately lose a race against an existing row, whereas a pooled code was
 * already unique when it was claimed. Callers must not branch on it for
 * anything else; that would reintroduce the coupling this interface removes.
 */
export interface CodeAllocator {
  /**
   * Produce a code that is not currently issued.
   *
   * The guarantee is deliberately weak for `random` (a code no *generator*
   * knows to be taken) and strong for `pool` (a code the *database* has just
   * marked as claimed). The caller still inserts under the unique constraint,
   * because that constraint remains the sole arbiter (ADR-0010).
   *
   * Throws rather than returning null when no code can be produced. A silent
   * fallback would mask exactly the capacity signal this design exists to make
   * visible.
   */
  allocate(): Promise<string>;

  readonly strategy: 'random' | 'pool';
}
