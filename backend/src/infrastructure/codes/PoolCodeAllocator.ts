import type { CodeAllocator } from '../../domain/link/CodeAllocator.js';
import { CodePoolExhaustedError } from '../../domain/shared/errors.js';
import type { Database, QueryRow } from '../db/pool.js';
import type { Metrics } from '../observability/metrics.js';
import type { ShortCodeGenerator } from '../security/ShortCodeGenerator.js';

/**
 * v1.1 allocation: claim a code from a pre-generated pool.
 *
 * WHY THIS EXISTS. v1.0 generates a random code and retries on unique-constraint
 * conflict. The per-attempt conflict probability equals keyspace occupancy, so
 * the retry loop is invisible at 100M links (2.84e-5) and merely expensive at
 * 1B (2.84e-4) -- but at ~3B links, 85% occupancy, generation becomes a loop
 * that regularly exhausts its budget and answers 500. That is a capacity cliff,
 * and it arrives without warning because nothing about it is gradual. Claiming
 * from a pool removes the loop entirely: capacity becomes a provisioning
 * question with a gauge and an alert, instead of a probability that quietly
 * stops being small.
 *
 * WHY THE CLAIM IS SHAPED THE WAY IT IS.
 * `FOR UPDATE SKIP LOCKED` is the entire concurrency design. Without SKIP
 * LOCKED, N replicas all select the same lowest unclaimed row and serialise
 * behind one lock, converting a horizontally-scaled write path into a single
 * queue. With it, each replica takes the first row nobody else is holding and
 * they proceed in parallel. The `UPDATE ... WHERE code = (subquery) RETURNING`
 * shape keeps select-and-claim in ONE statement, so there is no window between
 * choosing a code and marking it taken.
 */

interface CodeRow extends QueryRow {
  code: string;
}

interface CountRow extends QueryRow {
  count: string;
}

export interface PoolCodeAllocatorDependencies {
  readonly db: Database;
  readonly metrics: Metrics;
  /** Configured at CODE_POOL_LENGTH. Supplies the pool's randomness. */
  readonly generator: ShortCodeGenerator;
}

export class PoolCodeAllocator implements CodeAllocator {
  readonly strategy = 'pool' as const;

  constructor(private readonly deps: PoolCodeAllocatorDependencies) {}

  /**
   * Claim exactly one code, atomically.
   *
   * The claim is a single statement and therefore its own transaction. The row
   * lock is taken and released within it, so a replica that dies mid-claim
   * cannot strand a code in a locked-but-unclaimed state.
   */
  async allocate(): Promise<string> {
    const result = await this.deps.db.query<CodeRow>(
      'code_pool.claim',
      `UPDATE code_pool SET claimed_at = now()
        WHERE code = (SELECT code FROM code_pool WHERE claimed_at IS NULL
                      ORDER BY code LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING code`,
    );

    const row = result.rows[0];

    if (row === undefined) {
      /* Empty pool. This throws; it does NOT quietly generate a random code.
         A fallback would hide the exhaustion, and an exhaustion nobody sees is
         a capacity problem that never gets fixed. */
      this.deps.metrics.codePoolClaims.inc({ result: 'exhausted' });
      throw new CodePoolExhaustedError();
    }

    this.deps.metrics.codePoolClaims.inc({ result: 'success' });
    return row.code;
  }

  /** Unclaimed codes remaining. Drives the gauge and the refill decision. */
  async countUnclaimed(): Promise<number> {
    const result = await this.deps.db.query<CountRow>(
      'code_pool.count_unclaimed',
      'SELECT count(*)::text AS count FROM code_pool WHERE claimed_at IS NULL',
    );

    const available = Number.parseInt(result.rows[0]?.count ?? '0', 10);
    this.deps.metrics.codePoolAvailable.set(available);
    return available;
  }

  /**
   * Insert a batch of codes into the pool.
   *
   * `ON CONFLICT DO NOTHING` is what makes the refill job idempotent AND
   * resumable: a job that crashes halfway through leaves the codes it did
   * insert in place, and re-running inserts only the remainder. It also means a
   * generator that happens to repeat a code -- or that regenerates one already
   * issued and claimed -- silently contributes nothing instead of failing the
   * whole batch.
   *
   * @returns the number of rows actually inserted.
   */
  async insert(codes: readonly string[]): Promise<number> {
    if (codes.length === 0) return 0;

    const result = await this.deps.db.query(
      'code_pool.insert',
      `INSERT INTO code_pool (code)
       SELECT unnest($1::TEXT[])
       ON CONFLICT (code) DO NOTHING`,
      [[...codes]],
    );

    return result.rowCount ?? 0;
  }

  /**
   * Top the pool up towards `lowWaterMark`, inserting at most `batchSize` codes.
   *
   * Bounded on purpose. An unbounded top-up to a 100k mark would be one
   * enormous INSERT holding a long transaction against the table the creation
   * path claims from; the job instead makes progress in small passes and
   * converges over as many ticks as it needs. Nothing depends on the pool being
   * full, only on it being non-empty.
   *
   * @returns the number of codes inserted this pass.
   */
  async refill(lowWaterMark: number, batchSize: number): Promise<number> {
    const available = await this.countUnclaimed();
    if (available >= lowWaterMark) return 0;

    const deficit = Math.min(lowWaterMark - available, batchSize);

    /* Deduplicated in memory first. Without this a duplicate inside one batch
       makes the INSERT report fewer rows than it generated, and the job would
       under-count its own progress. */
    const codes = new Set<string>();
    /* The attempt cap stops a misconfigured generator (a one-character
       alphabet, say) from spinning forever trying to produce distinct codes. */
    for (let attempts = 0; codes.size < deficit && attempts < deficit * 4; attempts += 1) {
      codes.add(this.deps.generator.generate());
    }

    const inserted = await this.insert([...codes]);
    this.deps.metrics.codePoolAvailable.set(available + inserted);
    return inserted;
  }
}
