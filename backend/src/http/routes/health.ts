import type { AppServer } from '../types.js';

import type { AppContext } from '../../composition.js';

/**
 * Health, readiness and liveness.
 *
 * THREE ENDPOINTS, THREE DIFFERENT QUESTIONS. Conflating them is a common and
 * expensive mistake:
 *
 *   /live   "Is this process alive?" Never checks a dependency. If it did, a
 *           database blip would make Kubernetes KILL every healthy replica --
 *           turning a recoverable dependency outage into a total outage and a
 *           crash-loop.
 *
 *   /ready  "Should this replica receive traffic?" Checks dependencies, but
 *           only the ones without which it cannot serve AT ALL. Redis being
 *           down does NOT make us unready: the architecture explicitly
 *           supports serving redirects without it.
 *
 *   /health Human/operator diagnostics. Full detail, never used by an
 *           orchestrator for scheduling decisions.
 */
export function registerHealthRoutes(app: AppServer, ctx: AppContext): void {
  const { env } = ctx;

  /* Liveness: no I/O, no dependencies, cannot fail while the loop turns. */
  app.get(env.LIVENESS_PATH, (_request, reply) =>
    reply.send({ status: 'alive', service: env.SERVICE_NAME }),
  );

  app.get(env.READINESS_PATH, async (_request, reply) => {
    /* PostgreSQL only. Redis is deliberately excluded -- a Redis outage costs
       latency, not availability, so removing replicas from the load balancer
       for it would make things strictly worse. */
    const dbHealthy = await ctx.db.healthy();

    if (!dbHealthy) {
      return reply.status(503).send({ status: 'not_ready', checks: { database: 'down' } });
    }

    /* Refuse traffic once shutdown has begun, so the load balancer drains this
       replica before the process stops accepting connections (NFR-11). */
    if (ctx.shuttingDown()) {
      return reply.status(503).send({ status: 'shutting_down' });
    }

    return reply.send({ status: 'ready', checks: { database: 'up' } });
  });

  app.get(env.HEALTH_PATH, async (_request, reply) => {
    const [dbHealthy, redisHealthy] = await Promise.all([ctx.db.healthy(), ctx.redisHealthy()]);

    /* Degraded is reported as 200, not 503. The service IS serving; an
       operator needs to see the degradation, but an automated consumer must
       not treat it as failure. */
    const status = !dbHealthy ? 'unhealthy' : redisHealthy ? 'healthy' : 'degraded';

    return reply.status(dbHealthy ? 200 : 503).send({
      status,
      service: env.SERVICE_NAME,
      version: env.SERVICE_VERSION,
      uptime: Math.floor(process.uptime()),
      checks: {
        database: dbHealthy ? 'up' : 'down',
        redis: redisHealthy ? 'up' : 'down',
      },
      circuits: ctx.circuitStats(),
      cache: ctx.cache.localStats(),
      analyticsBuffered: ctx.clickRecorder.bufferedCount,
      dbPool: ctx.db.stats(),
    });
  });

  if (env.METRICS_ENABLED) {
    app.get(env.METRICS_PATH, async (_request, reply) => {
      /* Refreshed at scrape time so gauges reflect the current instant rather
         than whenever they were last written. */
      ctx.refreshGauges();
      return reply.type(ctx.metrics.contentType).send(await ctx.metrics.scrape());
    });
  }
}
