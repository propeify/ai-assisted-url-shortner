import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import Fastify from 'fastify';
import { randomUUID } from 'node:crypto';

import { DomainError } from '../domain/shared/errors.js';
import { serialiseError } from '../infrastructure/observability/logger.js';
import type { AppContext } from '../composition.js';
import { domainErrorToProblem, unexpectedErrorToProblem } from './problem.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLinkRoutes } from './routes/links.js';
import { registerRedirectRoutes } from './routes/redirect.js';
import type { AppServer } from './types.js';

/**
 * HTTP server assembly.
 *
 * Plugin order is significant and is not arbitrary:
 *
 *   1. Correlation id  -- everything after it must be able to log one
 *   2. Security headers
 *   3. CORS
 *   4. Error handler   -- must wrap every route
 *   5. Health routes   -- static, must not be shadowed
 *   6. API routes      -- static prefix
 *   7. Redirect route  -- parameterised catch-all, registered LAST
 */
interface FastifyLikeError {
  readonly message: string;
  readonly statusCode?: number;
  readonly validation?: unknown;
}

/** Narrow an unknown throwable to Fastify's decorated error shape, or null. */
function asFastifyError(error: unknown): FastifyLikeError | null {
  if (error instanceof Error) {
    const candidate = error as Error & { statusCode?: number; validation?: unknown };
    return {
      message: candidate.message,
      ...(candidate.statusCode === undefined ? {} : { statusCode: candidate.statusCode }),
      ...(candidate.validation === undefined ? {} : { validation: candidate.validation }),
    };
  }
  return null;
}

export async function buildServer(ctx: AppContext): Promise<AppServer> {
  const { env, logger } = ctx;

  const app = Fastify({
    loggerInstance: logger,
    /* Trust proxy headers only when explicitly configured. Trusting them from
       the open internet lets any client spoof its source IP, which would
       defeat per-IP rate limiting outright. */
    trustProxy: env.TRUST_PROXY,
    requestTimeout: env.REQUEST_TIMEOUT_MS,
    /* Use an inbound x-request-id when present so a trace spans services;
       generate one otherwise. */
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      const inbound = Array.isArray(header) ? header[0] : header;
      return inbound !== undefined && inbound.length > 0 && inbound.length <= 200
        ? inbound
        : randomUUID();
    },
    disableRequestLogging: false,
    /* Fastify's default ajv config sets `removeAdditional: true`, which
       silently STRIPS unknown body properties rather than rejecting them.
       That makes `additionalProperties: false` in a route schema a no-op, and
       it means a client that misspells `alias` as `aliass` gets a 201 with a
       generated code and no indication anything was wrong. Rejecting is the
       safer contract: a typo in a request should fail loudly. */
    ajv: {
      customOptions: {
        removeAdditional: false,
        coerceTypes: 'array',
        allErrors: false,
      },
    },
    /* Bound the body size. The API accepts small JSON documents; anything
       larger is either a mistake or an attempt to exhaust memory. */
    bodyLimit: 64 * 1024,
  });

  /* --- Correlation id echoed to the caller ------------------------------- */
  app.addHook('onRequest', (request, reply, done) => {
    void reply.header('x-request-id', request.id);
    done();
  });

  /* --- Security headers -------------------------------------------------- */
  await app.register(helmet, {
    /* The API serves JSON and redirects, never HTML, so a restrictive CSP
       costs nothing and closes the gap if an error page ever renders markup. */
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
      },
    },
    /* HSTS only in production: sending it from a local http listener would
       pin the browser to https for localhost and break development. */
    hsts:
      env.NODE_ENV === 'production'
        ? { maxAge: 31_536_000, includeSubDomains: true, preload: true }
        : false,
    referrerPolicy: { policy: 'no-referrer' },
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  /* --- CORS -------------------------------------------------------------- */
  await app.register(cors, {
    /* An explicit allowlist. `origin: true` reflects any origin, which with
       credentials in play is equivalent to disabling CORS. */
    origin: env.CORS_ALLOWED_ORIGINS.length > 0 ? [...env.CORS_ALLOWED_ORIGINS] : false,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', env.API_KEY_HEADER, 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'Retry-After'],
    maxAge: 86_400,
  });

  /* --- Central error handler ---------------------------------------------
     `error` is typed as `unknown` rather than FastifyError: anything at all
     can be thrown, and assuming an Error shape here is how an error handler
     ends up throwing its own TypeError while handling an error. */
  app.setErrorHandler((error: unknown, request, reply) => {
    const requestId = String(request.id);

    if (error instanceof DomainError) {
      const problem = domainErrorToProblem(error, requestId);

      /* 4xx is caller error and logs at warn; 5xx is our defect and logs at
         error with a stack. Logging 404s at error level is how alerting
         becomes noise that everyone learns to ignore. */
      const level = problem.status >= 500 ? 'error' : 'warn';
      request.log[level](
        { err: serialiseError(error, env.NODE_ENV !== 'production'), code: error.code },
        'Request failed',
      );

      if (problem.retryAfter !== undefined) {
        void reply.header('Retry-After', String(problem.retryAfter));
      }

      return reply.status(problem.status).type('application/problem+json').send(problem);
    }

    /* Fastify decorates its own errors with `validation` and `statusCode`.
       Narrowed through a predicate rather than casts so a thrown string or
       plain object falls through to the opaque 500 branch below. */
    const fastifyError = asFastifyError(error);

    if (fastifyError?.validation !== undefined) {
      request.log.warn({ err: serialiseError(error, true) }, 'Request validation failed');
      return reply.status(422).type('application/problem+json').send({
        type: 'https://errors.url-shortener.dev/validation-failed',
        title: 'Validation Failed',
        status: 422,
        detail: fastifyError.message,
        instance: requestId,
        code: 'VALIDATION_FAILED',
      });
    }

    const statusCode = fastifyError?.statusCode ?? 500;
    if (statusCode < 500) {
      request.log.warn({ err: serialiseError(error, true) }, 'Client error');
      return reply
        .status(statusCode)
        .type('application/problem+json')
        .send({
          type: 'https://errors.url-shortener.dev/client-error',
          title: 'Client Error',
          status: statusCode,
          detail: fastifyError?.message ?? 'Request could not be processed',
          instance: requestId,
          code: 'CLIENT_ERROR',
        });
    }

    /* Unexpected. Full detail to the log, nothing to the client. */
    request.log.error({ err: serialiseError(error, true) }, 'Unhandled error');
    return reply
      .status(500)
      .type('application/problem+json')
      .send(unexpectedErrorToProblem(requestId));
  });

  app.setNotFoundHandler((request, reply) => {
    return reply
      .status(404)
      .type('application/problem+json')
      .send({
        type: 'https://errors.url-shortener.dev/not-found',
        title: 'Not Found',
        status: 404,
        detail: 'No route matches this request',
        instance: String(request.id),
        code: 'ROUTE_NOT_FOUND',
      });
  });

  /* --- Routes ------------------------------------------------------------ */
  registerHealthRoutes(app, ctx);
  await app.register(
    /* Typed as AppServer: Fastify's plugin signature defaults to the base
       instance, which does not carry our logger parameterisation. */
    (instance: AppServer, _opts, done) => {
      registerLinkRoutes(instance, ctx);
      done();
    },
    { prefix: '/api/v1' },
  );

  /* Registered last: the parameterised catch-all must not shadow anything. */
  registerRedirectRoutes(app, {
    resolver: ctx.resolveLink,
    clicks: ctx.clickRecorder,
    metrics: ctx.metrics,
    redirectCacheMaxAge: env.REDIRECT_CACHE_MAX_AGE_SECONDS,
  });

  return app;
}
