import pino, { type Logger, type LoggerOptions } from 'pino';

import type { Env } from '../../config/env.js';

/**
 * Structured logging.
 *
 * REDACTION IS THE POINT.
 *
 * Everything else here is conventional pino setup. The `redact` list is the
 * part that matters: an API key logged once, in one request, is a credential
 * leak into every downstream system that touches logs -- the aggregator, its
 * backups, the SIEM, and whichever third party indexes them. Redaction is
 * configured centrally rather than left to call sites, because the call site
 * that forgets is the one that leaks.
 *
 * Note that redaction paths must be declared explicitly; pino cannot infer
 * that `req.headers['x-api-key']` is sensitive. Any new header or body field
 * carrying a secret must be added here in the same change that introduces it.
 */

export type AppLogger = Logger;

export function createLogger(env: Env): AppLogger {
  const options: LoggerOptions = {
    level: env.LOG_LEVEL,

    base: {
      service: env.SERVICE_NAME,
      version: env.SERVICE_VERSION,
      env: env.NODE_ENV,
    },

    /* ISO timestamps. pino's default is epoch millis, which is cheaper but
       unreadable when someone is grepping logs during an incident. */
    timestamp: pino.stdTimeFunctions.isoTime,

    formatters: {
      /* Emit `level: "info"` rather than `level: 30`. Numeric levels force
         every consumer to carry a lookup table. */
      level: (label) => ({ level: label }),
    },

    redact: {
      paths: [
        // Request headers carrying credentials
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'req.headers["x-forwarded-authorization"]',
        'headers.authorization',
        'headers.cookie',
        'headers["x-api-key"]',

        // Response headers that can set credentials
        'res.headers["set-cookie"]',

        // Anything the application explicitly marks
        'apiKey',
        'plaintext',
        'password',
        'secret',
        'token',
        'pepper',
        '*.apiKey',
        '*.plaintext',
        '*.password',
        '*.secret',
        '*.token',

        // Config objects logged wholesale during boot diagnostics
        'API_KEY_HASH_PEPPER',
        'VISITOR_HASH_SECRET',
        'POSTGRES_PASSWORD',
        'DATABASE_URL',
        'REDIS_PASSWORD',
      ],
      censor: '[REDACTED]',
    },

    ...(env.LOG_PRETTY
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname' },
          },
        }
      : {}),
  };

  return pino(options);
}

/**
 * Reduce an error to a loggable shape.
 *
 * Stack traces are included only outside production. In production they are
 * verbose, and -- more importantly -- they leak filesystem paths and internal
 * module structure into log stores that are often more widely readable than
 * the application itself.
 */
export function serialiseError(error: unknown, includeStack: boolean): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(includeStack && error.stack !== undefined ? { stack: error.stack } : {}),
    };
  }
  return { name: 'UnknownError', message: String(error) };
}
