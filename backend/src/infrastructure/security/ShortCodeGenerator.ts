import { randomInt } from 'node:crypto';

/**
 * Short-code generator.
 *
 * Two properties matter, and only one of them is obvious.
 *
 * 1. UNIFORMITY. Codes must be drawn uniformly from the alphabet, or the
 *    effective keyspace shrinks and collisions arrive far earlier than the
 *    capacity analysis predicts.
 *
 * 2. UNPREDICTABILITY -- and this is a security property, not an aesthetic
 *    one. Sequential or guessable codes let anyone walk the entire corpus and
 *    read links belonging to every other tenant. Short links are routinely
 *    used for password resets, invoices, and private documents, so
 *    enumerability is a data breach with extra steps.
 *
 * `crypto.randomInt` is used rather than `Math.random` for both. Beyond being
 * predictable from a handful of outputs, `Math.random` is not uniform over an
 * arbitrary modulus: the naive `Math.floor(Math.random() * n)` biases towards
 * lower indices whenever the range does not divide evenly. `randomInt` rejects
 * out-of-range samples internally and is unbiased.
 */

export interface ShortCodeGeneratorOptions {
  readonly alphabet: string;
  readonly length: number;
}

export class ShortCodeGenerator {
  private readonly alphabet: string;
  private readonly length: number;

  constructor(options: ShortCodeGeneratorOptions) {
    if (options.alphabet.length < 2) {
      throw new Error('Short-code alphabet must contain at least 2 characters');
    }
    if (new Set(options.alphabet).size !== options.alphabet.length) {
      throw new Error('Short-code alphabet must not contain duplicate characters');
    }
    if (options.length < 1) {
      throw new Error('Short-code length must be at least 1');
    }

    this.alphabet = options.alphabet;
    this.length = options.length;
  }

  generate(): string {
    const chars = new Array<string>(this.length);
    for (let i = 0; i < this.length; i += 1) {
      /* randomInt's upper bound is exclusive, and it rejects biased samples
         internally rather than taking a modulus. */
      chars[i] = this.alphabet[randomInt(this.alphabet.length)]!;
    }
    return chars.join('');
  }

  /**
   * Total number of distinct codes at the configured length.
   *
   * At the configured 62^7 this is well inside Number.MAX_SAFE_INTEGER.
   */
  get keyspaceSize(): number {
    return Math.pow(this.alphabet.length, this.length);
  }

  /* ------------------------------------------------------------------------ *
   * CAPACITY ANALYSIS -- and a correction worth stating plainly.
   *
   * The intuitive argument for a 7-character code is "100M links in a 3.5e12
   * keyspace is 0.003% occupancy, so collisions are negligible". That argument
   * is WRONG, and it is wrong in the direction that matters.
   *
   * By the birthday bound, collisions become likely at roughly sqrt(N)
   * generated codes. For N = 62^7 that is about 1.88 MILLION links -- not 100
   * million. At the design corpus of 100M links, the probability that at least
   * one collision has occurred is not small; it is indistinguishable from 1.
   * Collisions will happen thousands of times over the life of the system.
   *
   * The design is nonetheless sound, but for a different reason than
   * occupancy. What actually matters operationally is not "will any collision
   * ever occur" -- it is "will a SINGLE generation attempt hit a code that is
   * already taken", because a collision is caught by the database unique
   * constraint and retried. That probability is exactly the occupancy ratio:
   *
   *     P(one attempt collides) at 100M links = 2.84e-5
   *     expected retries per creation          = 0.000028
   *     P(exhausting a 5-attempt budget)       = 1.8e-23
   *
   * So the correct justification is: collisions are frequent in aggregate,
   * individually rare, and structurally handled. The unique constraint plus a
   * bounded retry is what makes the design correct -- not the keyspace being
   * large enough to avoid collisions, which it is not.
   *
   * Both metrics are exposed below because conflating them is precisely the
   * mistake this comment exists to prevent.
   * ------------------------------------------------------------------------ */

  /**
   * The keyspace that ACTUALLY constrains collisions.
   *
   * SECOND CORRECTION -- found by a backward-compatibility test, after the
   * birthday-bound correction above had already been made.
   *
   * Uniqueness is enforced on `lower(short_code)` (see migration 001), which
   * exists to stop `PayPal` being squatted once `paypal` is taken. That means
   * two generated codes differing only in case are the SAME code. Generating
   * from a 62-character alphabet therefore does not buy a 62^7 keyspace: the
   * codes collapse onto 36 distinct symbols, and the effective keyspace is
   *
   *     36^7 = 78,364,164,096   -- 45x SMALLER than the 62^7 claimed above.
   *
   * Consequences at the 100M design corpus:
   *     per-attempt collision   1.28e-3   (not 2.84e-5)
   *     5-retry exhaustion      3.4e-15   (still negligible)
   *     birthday threshold      ~330,000 links (not ~2.2M)
   *
   * The design still holds -- retry absorbs it comfortably -- but the entropy
   * being advertised is not the entropy being delivered.
   *
   * FIX NOT YET APPLIED: SHORT_CODE_ALPHABET should be reduced to the 36
   * lowercase-alphanumeric characters so that generated entropy matches
   * enforced uniqueness. Changing it is safe for existing links (resolution is
   * already case-insensitive) but is a v1.2 change, not a hotfix, because it
   * alters the code-generation contract. Tracked as a known limitation.
   */
  get effectiveKeyspaceSize(): number {
    const distinct = new Set(this.alphabet.toLowerCase()).size;
    return Math.pow(distinct, this.length);
  }

  /**
   * Fraction of the keyspace consumed by `n` links.
   *
   * This IS the probability that a single `generate()` call produces a code
   * that is already taken, and it is therefore the operationally meaningful
   * number: it determines the retry rate on the creation path.
   */
  occupancyRatio(n: number): number {
    /* Effective, not nominal. Using `keyspaceSize` here understated the retry
       rate by 45x. */
    return n / this.effectiveKeyspaceSize;
  }

  /**
   * Probability that a creation exhausts `maxRetries` consecutive attempts and
   * fails outright, given `n` existing links.
   *
   * This is the figure to check when sizing the retry budget.
   */
  exhaustionProbability(n: number, maxRetries: number): number {
    return Math.pow(this.occupancyRatio(n), maxRetries);
  }

  /**
   * Probability that AT LEAST ONE collision exists among `n` independently
   * generated codes -- the birthday bound.
   *
   * Reaches 1 well before the design corpus size. Retained for capacity
   * reporting and to make the point above concrete; it is NOT the number that
   * should drive the code-length decision.
   *
   * Computed as 1 - exp(-n(n-1)/2N) rather than as an exact product, which
   * underflows and returns a misleading 0 for realistic n.
   */
  collisionProbability(n: number): number {
    if (n < 2) return 0;
    return 1 - Math.exp((-n * (n - 1)) / (2 * this.effectiveKeyspaceSize));
  }

  /**
   * Number of generated codes at which a collision becomes more likely than
   * not -- approximately sqrt(N * 2 * ln 2).
   */
  get birthdayThreshold(): number {
    /* Effective keyspace, for the same reason as occupancyRatio. */
    return Math.sqrt(this.effectiveKeyspaceSize * 2 * Math.LN2);
  }
}
