import type { FastifyReply, FastifyRequest } from 'fastify';

import type { AppServer } from '../types.js';

import type { ApiKey } from '../../domain/apikey/ApiKey.js';
import { LinkNotFoundError, ValidationError } from '../../domain/shared/errors.js';
import type { AppContext } from '../../composition.js';

/**
 * Link management API (Tier 1).
 *
 * Every route here authenticates and authorises. The redirect route
 * deliberately does neither -- short links are public by definition -- and
 * keeping the two in separate modules stops that asymmetry from being read as
 * an oversight.
 */

interface CreateLinkBody {
  url: string;
  alias?: string;
  expiresAt?: string;
  redirectStatus?: number;
  metadata?: Record<string, string>;
}

const createLinkSchema = {
  body: {
    type: 'object',
    required: ['url'],
    additionalProperties: false,
    properties: {
      /* Absolute transport ceiling only -- deliberately ABOVE the configurable
         URL_MAX_LENGTH so the domain validator owns the length policy and the
         rejection is consistently UNSAFE_URL/too_long. Duplicating the limit
         here made the error code depend on which check happened to fire
         first, which changed with configuration. */
      url: { type: 'string', minLength: 1, maxLength: 8192 },
      alias: { type: 'string', minLength: 1, maxLength: 64 },
      expiresAt: { type: 'string', format: 'date-time' },
      redirectStatus: { type: 'integer', enum: [301, 302, 307, 308] },
      metadata: {
        type: 'object',
        additionalProperties: { type: 'string', maxLength: 512 },
        /* Bounded so metadata cannot be used as free storage. */
        maxProperties: 20,
      },
    },
  },
} as const;

export function registerLinkRoutes(app: AppServer, ctx: AppContext): void {
  /** Authenticate, then attach the key for the handler. */
  const authenticate = async (request: FastifyRequest): Promise<ApiKey> => {
    const header = request.headers[ctx.env.API_KEY_HEADER.toLowerCase()];
    const presented = Array.isArray(header) ? header[0] : header;
    return ctx.authenticate.execute(presented);
  };

  const shortUrl = (code: string): string =>
    `${ctx.env.SHORTENER_BASE_URL.replace(/\/+$/, '')}/${code}`;

  const present = (link: {
    id: string;
    shortCode: { value: string };
    destination: { value: string };
    status: string;
    redirectStatus: number;
    isCustomAlias: boolean;
    createdAt: Date;
    expiresAt: Date | null;
  }) => ({
    id: link.id,
    shortCode: link.shortCode.value,
    shortUrl: shortUrl(link.shortCode.value),
    destinationUrl: link.destination.value,
    status: link.status,
    redirectStatus: link.redirectStatus,
    isCustomAlias: link.isCustomAlias,
    createdAt: link.createdAt.toISOString(),
    expiresAt: link.expiresAt?.toISOString() ?? null,
  });

  /* --- Create ------------------------------------------------------------ */
  app.post<{ Body: CreateLinkBody }>(
    '/links',
    { schema: createLinkSchema },
    async (request, reply: FastifyReply) => {
      const key = await authenticate(request);
      ctx.authenticate.authorize(key, 'links:write');
      await ctx.rateLimiter.consumeWrite(key.id);

      const { url, alias, expiresAt, redirectStatus, metadata } = request.body;

      let parsedExpiry: Date | undefined;
      if (expiresAt !== undefined) {
        parsedExpiry = new Date(expiresAt);
        if (Number.isNaN(parsedExpiry.getTime())) {
          throw new ValidationError('expiresAt must be a valid ISO 8601 timestamp');
        }
      }

      const link = await ctx.createLink.execute({
        destinationUrl: url,
        ownerId: key.ownerId,
        customAlias: alias,
        expiresAt: parsedExpiry,
        redirectStatus: redirectStatus as 301 | 302 | 307 | 308 | undefined,
        metadata,
      });

      await ctx.audit.record({
        actorId: key.id,
        action: 'link.create',
        resource: 'link',
        resourceId: link.id,
        details: { shortCode: link.shortCode.value },
      });

      /* Location header points at the created resource, per HTTP semantics --
         not at the short URL, which is a different thing entirely. */
      void reply.header('Location', `/api/v1/links/${link.id}`);
      return reply.status(201).send(present(link));
    },
  );

  /* --- List -------------------------------------------------------------- */
  app.get<{ Querystring: { cursor?: string; limit?: string; search?: string } }>(
    '/links',
    async (request, reply) => {
      const key = await authenticate(request);
      ctx.authenticate.authorize(key, 'links:read');
      await ctx.rateLimiter.consumeRead(key.id);

      const rawLimit = Number.parseInt(request.query.limit ?? '20', 10);
      /* Clamped rather than rejected: a caller asking for 10,000 rows gets
         100, not an error. The cap protects the database regardless. */
      const limit = Number.isNaN(rawLimit) ? 20 : Math.min(Math.max(rawLimit, 1), 100);

      const result = await ctx.links.list({
        ownerId: key.ownerId,
        cursor: request.query.cursor,
        limit,
        search: request.query.search,
      });

      return reply.send({
        items: result.items.map(present),
        nextCursor: result.nextCursor,
      });
    },
  );

  /* --- Read -------------------------------------------------------------- */
  app.get<{ Params: { id: string } }>('/links/:id', async (request, reply) => {
    const key = await authenticate(request);
    ctx.authenticate.authorize(key, 'links:read');

    const link = await ctx.links.findById(request.params.id);

    /* A link belonging to another tenant returns 404, not 403. Returning 403
       would confirm the id exists, which is an enumeration oracle across
       tenant boundaries. */
    if (link?.ownerId !== key.ownerId) {
      throw new LinkNotFoundError(request.params.id);
    }

    return reply.send(present(link));
  });

  /* --- Delete ------------------------------------------------------------ */
  app.delete<{ Params: { id: string } }>('/links/:id', async (request, reply) => {
    const key = await authenticate(request);
    ctx.authenticate.authorize(key, 'links:write');

    const link = await ctx.links.findById(request.params.id);
    if (link?.ownerId !== key.ownerId) {
      throw new LinkNotFoundError(request.params.id);
    }

    const deleted = await ctx.links.softDelete(link.id, key.ownerId, new Date());
    if (!deleted) throw new LinkNotFoundError(request.params.id);

    /* Cache invalidation is the takedown path. It must happen before the
       response, or the caller is told the link is dead while it is still
       redirecting. */
    await ctx.cache.invalidate(link.shortCode.value);

    await ctx.audit.record({
      actorId: key.id,
      action: 'link.delete',
      resource: 'link',
      resourceId: link.id,
      details: { shortCode: link.shortCode.value },
    });

    return reply.status(204).send();
  });

  /* --- Analytics --------------------------------------------------------- */
  app.get<{
    Params: { id: string };
    Querystring: { from?: string; to?: string; granularity?: string };
  }>('/links/:id/analytics', async (request, reply) => {
    const key = await authenticate(request);
    ctx.authenticate.authorize(key, 'analytics:read');
    await ctx.rateLimiter.consumeRead(key.id);

    const link = await ctx.links.findById(request.params.id);
    if (link?.ownerId !== key.ownerId) {
      throw new LinkNotFoundError(request.params.id);
    }

    const to = request.query.to !== undefined ? new Date(request.query.to) : new Date();
    const from =
      request.query.from !== undefined
        ? new Date(request.query.from)
        : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);

    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new ValidationError('from and to must be valid ISO 8601 timestamps');
    }
    if (from >= to) {
      throw new ValidationError('from must be earlier than to');
    }

    const granularity = request.query.granularity === 'day' ? 'day' : 'hour';

    const analytics = await ctx.analytics.getLinkAnalytics({
      linkId: link.id,
      from,
      to,
      granularity,
    });

    if (analytics === null) throw new LinkNotFoundError(request.params.id);

    return reply.send({
      ...analytics,
      firstClickAt: analytics.firstClickAt?.toISOString() ?? null,
      lastClickAt: analytics.lastClickAt?.toISOString() ?? null,
      timeSeries: analytics.timeSeries.map((bucket) => ({
        ...bucket,
        bucketStart: bucket.bucketStart.toISOString(),
      })),
      /* Stated in the payload, not just the docs. A consumer that treats
           these as exact will draw wrong conclusions. */
      _approximation:
        'uniqueVisitors is a lower-bound approximation; bot traffic is excluded from human counts',
    });
  });
}
