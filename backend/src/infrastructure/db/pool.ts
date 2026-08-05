import pg from 'pg';

import type { Env } from '../../config/env.js';
import type { AppLogger } from '../observability/logger.js';
import type { Metrics } from '../observability/metrics.js';

/**
 * PostgreSQL connection pool.
 *
 * Two configuration choices here are reliability controls rather than
 * performance tuning, and both are easy to omit:
 *
 *  1. STATEMENT TIMEOUT. Without it, one pathological query holds a connection
 *     indefinitely. Repeat that a few times and the pool is exhausted, at
 *     which point every request in the service -- including ones that would
 *     have been fast -- queues behind it. A single slow query becomes a total
 *     outage. The timeout converts that into a handful of failed requests.
 *
 *  2. ERROR HANDLER ON THE POOL ITSELF. `pg` emits 'error' on idle clients
 *     when the server closes a connection (failover, restart, idle timeout).
 *     An unhandled 'error' event on an EventEmitter terminates the Node
 *     process. A routine database restart would therefore crash every replica
 *     without this listener.
 */

/** Type-safe query result row constraint. */
export type QueryRow = Record<string, unknown>;

export interface Database {
  query<T extends QueryRow>(
    operation: string,
    text: string,
    values?: readonly unknown[],
  ): Promise<pg.QueryResult<T>>;

  /** Run `fn` inside a transaction, committing on success and rolling back on throw. */
  transaction<T>(operation: string, fn: (client: TransactionClient) => Promise<T>): Promise<T>;

  healthy(): Promise<boolean>;
  stats(): { total: number; idle: number; waiting: number };
  close(): Promise<void>;
}

export interface TransactionClient {
  query<T extends QueryRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<T>>;
}

export function createDatabase(env: Env, logger: AppLogger, metrics: Metrics): Database {
  const pool = new pg.Pool({
    connectionString: env.DATABASE_URL,
    max: env.PG_POOL_MAX,
    min: env.PG_POOL_MIN,
    idleTimeoutMillis: env.PG_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: env.PG_CONNECT_TIMEOUT_MS,
    /* Applied per connection by the driver. Belt and braces alongside the
       per-query timeout, so a connection acquired outside `query()` is still
       protected. */
    statement_timeout: env.PG_STATEMENT_TIMEOUT_MS,
    ...(env.PG_SSL ? { ssl: { rejectUnauthorized: true } } : {}),
  });

  /* Without this listener a routine database restart crashes the process. */
  pool.on('error', (error) => {
    logger.error({ err: error }, 'Idle database client errored');
  });

  pool.on('connect', () => {
    metrics.dbPoolSize.set({ state: 'total' }, pool.totalCount);
  });

  const recordPoolStats = (): void => {
    metrics.dbPoolSize.set({ state: 'total' }, pool.totalCount);
    metrics.dbPoolSize.set({ state: 'idle' }, pool.idleCount);
    metrics.dbPoolSize.set({ state: 'waiting' }, pool.waitingCount);
  };

  return {
    async query<T extends QueryRow>(
      operation: string,
      text: string,
      values: readonly unknown[] = [],
    ): Promise<pg.QueryResult<T>> {
      const stopTimer = metrics.dbQueryDuration.startTimer({ operation });
      try {
        /* `pg` types `values` as any[]; the readonly array is spread to a
           mutable copy rather than cast, so no `any` enters the call. */
        return await pool.query<T>(text, [...values]);
      } catch (error) {
        logger.error({ err: error, operation }, 'Database query failed');
        throw error;
      } finally {
        stopTimer();
        recordPoolStats();
      }
    },

    async transaction<T>(
      operation: string,
      fn: (client: TransactionClient) => Promise<T>,
    ): Promise<T> {
      const client = await pool.connect();
      const stopTimer = metrics.dbQueryDuration.startTimer({ operation });

      try {
        await client.query('BEGIN');
        const result = await fn({
          query: <R extends QueryRow>(text: string, values: readonly unknown[] = []) =>
            client.query<R>(text, [...values]),
        });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        /* The rollback itself can fail if the connection has already dropped.
           That must not mask the original error, which is the one that
           explains what actually went wrong. */
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          logger.error({ err: rollbackError, operation }, 'Rollback failed after error');
        }
        throw error;
      } finally {
        stopTimer();
        client.release();
        recordPoolStats();
      }
    },

    async healthy(): Promise<boolean> {
      try {
        /* A trivial query, not just a connection check: an established
           connection to a server that cannot execute queries (read-only
           recovery, disk full) would otherwise report healthy. */
        await pool.query('SELECT 1');
        return true;
      } catch (error) {
        logger.warn({ err: error }, 'Database health check failed');
        return false;
      }
    },

    stats() {
      return {
        total: pool.totalCount,
        idle: pool.idleCount,
        waiting: pool.waitingCount,
      };
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}
