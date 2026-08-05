/**
 * Background worker entrypoint.
 *
 * Runs the same image as the API with a different command, so the two can
 * never drift to different dependency versions.
 *
 * WHY A SEPARATE PROCESS. These jobs are batch work: they hold connections,
 * scan ranges, and can run for seconds. Running them inside the API process
 * would let a slow rollup consume pool connections that the redirect path
 * needs, coupling Tier 2 work to Tier 0 availability — the exact coupling the
 * architecture exists to prevent.
 *
 * Jobs are:
 *   - idempotent    (a re-run after a crash is safe)
 *   - bounded       (every query has a LIMIT; none can hold a long lock)
 *   - non-overlapping (a run that overruns its interval does not start twice)
 */

import { ConfigurationError, parseEnv } from './config/env.js';
import { buildContext } from './composition.js';

/** Rows touched per job pass. Bounded so no job holds long locks. */
const BATCH_LIMIT = 1000;

interface Job {
  readonly name: string;
  readonly intervalMs: number;
  run(): Promise<number>;
}

function main(): void {
  let env;
  try {
    env = parseEnv();
  } catch (error) {
    if (error instanceof ConfigurationError) {
      console.error('\nWorker failed to start: invalid configuration\n');
      for (const problem of error.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    throw error;
  }

  const ctx = buildContext(env);
  const { logger } = ctx;

  logger.info({ concurrency: env.WORKER_CONCURRENCY }, 'Worker starting');

  const jobs: Job[] = [
    {
      /* Transitions links past their expiry to `disabled`.
         The redirect path ALSO checks expiry on read, so this job is an
         optimisation and a data-hygiene measure, not a correctness
         requirement. If the worker is down, expired links still return 410 —
         the two mechanisms are deliberately redundant. */
      name: 'expire_links',
      intervalMs: 15 * 60 * 1000,
      run: () => ctx.links.expireBatch(new Date(), BATCH_LIMIT),
    },
    {
      /* Aggregates raw events into rollups.
         Recomputes a window that OVERLAPS the previous run. Rollup is
         idempotent (ON CONFLICT DO UPDATE), so overlapping is safe, and it
         closes the gap where an event written just after a run's cutoff would
         otherwise never be counted. */
      name: 'analytics_rollup',
      intervalMs: env.ANALYTICS_ROLLUP_INTERVAL_MS,
      run: async () => {
        const to = new Date();
        const from = new Date(to.getTime() - 2 * env.ANALYTICS_ROLLUP_INTERVAL_MS);
        return ctx.analytics.rollup(from, to, 'hour');
      },
    },
    {
      name: 'analytics_rollup_daily',
      intervalMs: 60 * 60 * 1000,
      run: async () => {
        const to = new Date();
        const from = new Date(to.getTime() - 25 * 60 * 60 * 1000);
        return ctx.analytics.rollup(from, to, 'day');
      },
    },
    {
      /* Deletes raw events past retention. Rollups are retained, so history
         survives while the per-click rows — which are the GDPR-relevant ones —
         are removed on schedule (FR-32). */
      name: 'prune_raw_events',
      intervalMs: 6 * 60 * 60 * 1000,
      run: () => {
        const cutoff = new Date(
          Date.now() - env.ANALYTICS_RAW_RETENTION_DAYS * 24 * 60 * 60 * 1000,
        );
        return ctx.analytics.pruneRawEvents(cutoff, BATCH_LIMIT);
      },
    },
  ];

  /* --- Code pool backfill (v1.1) ------------------------------------------ *
   * Registered ONLY when CODE_STRATEGY=pool. `ctx.codePool` is null otherwise,
   * and on a v1.0 database the `code_pool` table may not exist at all -- a job
   * that ran unconditionally would log an error every minute on every
   * deployment that has not migrated, which is how real alerts get ignored.
   *
   * Idempotent (ON CONFLICT DO NOTHING), resumable (a crashed pass leaves the
   * codes it inserted behind and the next pass tops up the remainder), and
   * bounded (BATCH_LIMIT per pass, so a 100k low-water mark converges over
   * many short transactions instead of one long one holding a lock against
   * the table the creation path claims from).
   *
   * The one-minute interval is a deliberate over-provision: the job is a no-op
   * above the low-water mark, costing a single indexed COUNT, and the pool
   * running dry is a 503 on the creation path. Cheap insurance. */
  const { codePool } = ctx;
  if (codePool !== null) {
    jobs.push({
      name: 'refill_code_pool',
      intervalMs: 60 * 1000,
      run: () => codePool.refill(env.CODE_POOL_LOW_WATER_MARK, BATCH_LIMIT),
    });
  }

  const timers: NodeJS.Timeout[] = [];
  /* Guards against overlap: a pass that outruns its interval must not start a
     second copy of itself and double the load on an already-slow database. */
  const running = new Set<string>();

  const runJob = async (job: Job): Promise<void> => {
    if (running.has(job.name)) {
      logger.warn({ job: job.name }, 'Previous run still in progress; skipping');
      return;
    }

    running.add(job.name);
    const started = Date.now();

    try {
      const affected = await job.run();
      const durationMs = Date.now() - started;

      /* Only log when there was work or it was slow. A job that logs every
         idle pass produces thousands of lines a day and buries the one entry
         that matters. */
      if (affected > 0 || durationMs > 1000) {
        logger.info({ job: job.name, affected, durationMs }, 'Job completed');
      }
    } catch (error) {
      /* A failed job must never take the worker down. The next tick retries;
         a crash-looping worker would also stop every OTHER job. */
      logger.error({ err: error, job: job.name }, 'Job failed; will retry on next tick');
    } finally {
      running.delete(job.name);
    }
  };

  for (const job of jobs) {
    const timer = setInterval(() => void runJob(job), job.intervalMs);
    timers.push(timer);
    logger.info({ job: job.name, intervalMs: job.intervalMs }, 'Job scheduled');
  }

  /* --- Shutdown ---------------------------------------------------------- */
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;

    logger.info({ signal }, 'Worker shutting down');
    for (const timer of timers) clearInterval(timer);

    const forceExit = setTimeout(() => {
      logger.error('Shutdown budget exceeded; forcing exit');
      process.exit(1);
    }, env.SHUTDOWN_GRACE_PERIOD_MS);
    forceExit.unref();

    /* Let in-flight passes finish rather than killing them mid-transaction. */
    const deadline = Date.now() + env.SHUTDOWN_GRACE_PERIOD_MS - 2000;
    while (running.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    await ctx.close();
    clearTimeout(forceExit);
    logger.info('Worker stopped');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  logger.info({ jobCount: jobs.length }, 'Worker ready');
}

main();
