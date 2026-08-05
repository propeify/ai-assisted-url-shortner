import type { FastifyInstance } from 'fastify';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import type { AppLogger } from '../infrastructure/observability/logger.js';

/**
 * The concrete Fastify instance type for this application.
 *
 * Supplying our own pino instance via `loggerInstance` parameterises
 * FastifyInstance over that logger type. Route modules typed against the bare
 * `FastifyInstance` therefore fail to accept it, with an error about
 * `childLoggerFactory` that gives no hint of the actual cause.
 *
 * Naming the instantiation once, here, keeps every route module consistent
 * with the server and makes the coupling explicit rather than accidental.
 */
export type AppServer = FastifyInstance<
  Server<typeof IncomingMessage, typeof ServerResponse>,
  IncomingMessage,
  ServerResponse<IncomingMessage>,
  AppLogger
>;
