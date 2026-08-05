/**
 * API entrypoint.
 *
 * Responsible for three things and nothing else: validate configuration, start
 * the server, and shut it down cleanly.
 *
 * GRACEFUL SHUTDOWN IS THE SUBSTANCE HERE (NFR-11: no 5xx during deploy).
 * The sequence is:
 *
 *   1. Mark not-ready      -> /ready returns 503, the load balancer drains us
 *   2. Wait a drain delay  -> in-flight requests routed to us before the LB
 *                             noticed still land somewhere that answers
 *   3. Stop accepting, finish in-flight requests
 *   4. Flush the analytics buffer
 *   5. Close datastore connections
 *
 * Skipping step 2 is the usual cause of 502s during a rolling deploy: the pod
 * stops accepting connections before the load balancer has removed it from the
 * pool, so requests already in flight arrive at a closed socket.
 */

import { ConfigurationError, parseEnv } from './config/env.js';
import { buildContext } from './composition.js';
import { buildServer } from './http/server.js';

/** Time between failing readiness and refusing connections. */
const DRAIN_DELAY_MS = 5000;

async function main(): Promise<void> {
  /* --- Configuration ----------------------------------------------------- */
  let env;
  try {
    env = parseEnv();
  } catch (error) {
    /* The logger does not exist yet -- it is configured from the very values
       that failed to parse -- so this is the one place stderr is correct. */
    if (error instanceof ConfigurationError) {
      console.error('\nFailed to start: invalid configuration\n');
      for (const problem of error.problems) console.error(`  - ${problem}`);
      console.error('\nSee .env.example for the full configuration contract.\n');
      process.exit(1);
    }
    throw error;
  }

  const ctx = buildContext(env);
  const app = await buildServer(ctx);

  /* --- Start ------------------------------------------------------------- */
  try {
    await app.listen({ host: env.HTTP_HOST, port: env.HTTP_PORT });
    ctx.logger.info(
      {
        port: env.HTTP_PORT,
        baseUrl: env.SHORTENER_BASE_URL,
        nodeEnv: env.NODE_ENV,
      },
      'Server listening',
    );
  } catch (error) {
    ctx.logger.fatal({ err: error }, 'Failed to bind');
    await ctx.close();
    process.exit(1);
  }

  /* --- Shutdown ---------------------------------------------------------- */
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    /* A second signal during shutdown means the operator wants out now. */
    if (shuttingDown) {
      ctx.logger.warn({ signal }, 'Second signal received; exiting immediately');
      process.exit(1);
    }
    shuttingDown = true;

    ctx.logger.info({ signal }, 'Shutdown initiated; draining');
    ctx.beginShutdown();

    /* Hard ceiling. If a drain hangs, exiting non-zero is better than a pod
       that never terminates and blocks the whole rollout. */
    const forceExit = setTimeout(() => {
      ctx.logger.error('Graceful shutdown exceeded its budget; forcing exit');
      process.exit(1);
    }, env.SHUTDOWN_GRACE_PERIOD_MS);
    forceExit.unref();

    try {
      /* Let the load balancer observe the failing readiness probe before the
         socket closes. */
      await new Promise((resolve) => setTimeout(resolve, DRAIN_DELAY_MS));

      await app.close();
      ctx.logger.info('HTTP server closed');

      await ctx.close();
      ctx.logger.info('Shutdown complete');

      clearTimeout(forceExit);
      process.exit(0);
    } catch (error) {
      ctx.logger.error({ err: error }, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  /* An unhandled rejection leaves the process in an unknown state. Logging and
     exiting lets the orchestrator replace it with a known-good one; carrying
     on risks serving from corrupted state. */
  process.on('unhandledRejection', (reason) => {
    ctx.logger.fatal({ err: reason }, 'Unhandled rejection; exiting');
    void shutdown('unhandledRejection');
  });

  process.on('uncaughtException', (error) => {
    ctx.logger.fatal({ err: error }, 'Uncaught exception; exiting');
    process.exit(1);
  });
}

await main();
