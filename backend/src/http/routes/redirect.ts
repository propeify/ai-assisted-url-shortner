import type { FastifyReply, FastifyRequest } from 'fastify';

import type { AppServer } from '../types.js';

import { ResolveLinkService } from '../../application/links/ResolveLinkService.js';
import type { ClickRecorder } from '../../application/analytics/ClickRecorder.js';
import type { Metrics } from '../../infrastructure/observability/metrics.js';

/** Node exposes a repeated header as an array; normalise to a single value. */
function firstHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

interface RedirectRouteDeps {
  readonly resolver: ResolveLinkService;
  readonly clicks: ClickRecorder;
  readonly metrics: Metrics;
  readonly redirectCacheMaxAge: number;
}

/**
 * The redirect route -- Tier 0.
 *
 * This handler is the hot path and is written to a different standard from the
 * rest of the API: no request body parsing, no authentication, no schema
 * validation beyond a regex, and nothing on the critical path that can block.
 *
 * REGISTERED LAST. Fastify matches static routes before parameterised ones, so
 * `/health` and `/api/...` win over `/:code` regardless of order -- but
 * registering this last makes the intent explicit to the next reader rather
 * than relying on framework subtleties.
 */
export function registerRedirectRoutes(app: AppServer, deps: RedirectRouteDeps): void {
  const handler = async (
    request: FastifyRequest<{ Params: { code: string } }>,
    reply: FastifyReply,
  ): Promise<FastifyReply> => {
    const stopTimer = deps.metrics.redirectDuration.startTimer();
    const { code } = request.params;

    try {
      const resolved = await deps.resolver.execute(code);

      /* Cache-Control is kept tiny even on a 301. Takedown latency is bounded
         by whatever intermediaries are allowed to cache, and a link that
         cannot be killed quickly is a liability (PR-1). */
      void reply.header('Cache-Control', `public, max-age=${deps.redirectCacheMaxAge}`);

      /* Stop referrers leaking our path to the destination. */
      void reply.header('Referrer-Policy', 'no-referrer');

      deps.metrics.redirectTotal.inc({
        result: 'success',
        status: String(resolved.redirectStatus),
      });
      stopTimer({ result: 'success' });

      /* THE ORDERING THAT MATTERS.
         The click is recorded AFTER the response is prepared and is not
         awaited. Analytics is Tier 2: it must never add latency to, or be able
         to fail, a redirect. `record` is synchronous and non-throwing by
         contract -- it buffers in memory and returns. */
      deps.clicks.record({
        linkId: resolved.link.id,
        shortCode: resolved.link.shortCode.value,
        ip: request.ip,
        userAgent: firstHeader(request.headers['user-agent']) ?? '',
        /* A duplicated header arrives as an array. Taking [0] rather than
           joining avoids a crafted duplicate turning into a single oversized
           value downstream. */
        referrer:
          firstHeader(request.headers.referer) ?? firstHeader(request.headers['referrer']) ?? null,
      });

      return await reply.redirect(resolved.link.destination.value, resolved.redirectStatus);
    } catch (error) {
      const result = ResolveLinkService.classifyFailure(error);
      deps.metrics.redirectTotal.inc({ result, status: '0' });
      stopTimer({ result });
      /* Rethrown to the central error handler so every failure produces the
         same problem-document shape as the rest of the API. */
      throw error;
    }
  };

  /* HEAD is served by the same handler. Fastify derives HEAD from GET, and the
     handler is idempotent -- but note that a HEAD still records a click. That
     is intentional: unfurlers and scanners use HEAD, and they are classified
     as bots downstream rather than silently discarded here, which keeps totals
     auditable. */
  app.get<{ Params: { code: string } }>(
    '/:code',
    {
      schema: {
        params: {
          type: 'object',
          properties: {
            /* Bound at the route level so pathological input never reaches the
               service layer. */
            code: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
          },
          required: ['code'],
        },
      },
    },
    handler,
  );
}
