/**
 * Typed environment configuration.
 *
 * This module is the enforcement point for the contract declared in
 * `.env.example`. It runs once, at boot, before any port is bound or any
 * connection pool is opened.
 *
 * Design rules, in order of importance:
 *
 *  1. FAIL LOUDLY, FAIL EARLY. A malformed or missing value aborts the process
 *     with a report of every problem found -- not the first one. Discovering
 *     misconfiguration one variable per restart is a genuinely miserable
 *     operational experience.
 *
 *  2. NO SECRET HAS A WORKING DEFAULT. A service that boots with a fallback
 *     signing key is more dangerous than one that refuses to boot, because the
 *     failure is silent and reaches production. Secrets are additionally
 *     rejected if they still hold their `.env.example` placeholder value.
 *
 *  3. NON-SECRET DEFAULTS ARE EXPLICIT. Anything with a safe default declares
 *     it here so the full effective configuration is readable in one file.
 */

import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Reusable coercions                                                          */
/*                                                                            */
/* Environment variables are always strings. These helpers convert them while  */
/* still rejecting genuine nonsense: `Number('')` is 0 and `Boolean('false')`  */
/* is true, so naive coercion silently accepts invalid configuration.          */
/* -------------------------------------------------------------------------- */

const boolFromString = z
  .string()
  .trim()
  .toLowerCase()
  .refine((v) => ['true', 'false', '1', '0', 'yes', 'no'].includes(v), {
    message: 'must be a boolean (true/false)',
  })
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const intFromString = (min: number, max: number) =>
  z
    .string()
    .trim()
    .regex(/^-?\d+$/, 'must be an integer')
    .transform((v) => Number.parseInt(v, 10))
    .refine((n) => n >= min && n <= max, {
      message: `must be between ${min} and ${max}`,
    });

const floatFromString = (min: number, max: number) =>
  z
    .string()
    .trim()
    .regex(/^-?\d*\.?\d+$/, 'must be a number')
    .transform((v) => Number.parseFloat(v))
    .refine((n) => n >= min && n <= max, {
      message: `must be between ${min} and ${max}`,
    });

/** Comma-separated list -> trimmed, de-duplicated, non-empty entries. */
const csvList = z.string().transform((v) =>
  Array.from(
    new Set(
      v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    ),
  ),
);

/**
 * A secret that must be supplied and must not still be the shipped placeholder.
 *
 * The placeholder check exists because `CHANGE_ME_...` is a perfectly valid
 * 32-character string -- a length-only check would accept it and the service
 * would boot with a publicly known key committed in `.env.example`.
 */
const requiredSecret = (minLength: number) =>
  z
    .string()
    .min(minLength, `must be at least ${minLength} characters`)
    .refine((v) => !v.startsWith('CHANGE_ME'), {
      message:
        'still holds its .env.example placeholder -- generate a real value with `openssl rand -hex 32`',
    });

/* -------------------------------------------------------------------------- */
/* Schema                                                                      */
/* -------------------------------------------------------------------------- */

const envSchema = z.object({
  /* --- Runtime --- */
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().min(1).default('url-shortener-api'),
  SERVICE_VERSION: z.string().min(1).default('0.1.0'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).default('info'),
  LOG_PRETTY: boolFromString.default('false'),

  /* --- HTTP --- */
  HTTP_HOST: z.string().min(1).default('0.0.0.0'),
  HTTP_PORT: intFromString(1, 65535).default('3000'),
  SHORTENER_BASE_URL: z.string().url('must be an absolute URL'),
  TRUST_PROXY: boolFromString.default('false'),
  SHUTDOWN_GRACE_PERIOD_MS: intFromString(0, 300_000).default('15000'),
  REQUEST_TIMEOUT_MS: intFromString(100, 120_000).default('10000'),
  CORS_ALLOWED_ORIGINS: csvList.default(''),

  /* --- PostgreSQL --- */
  DATABASE_URL: z.string().min(1),
  PG_POOL_MAX: intFromString(1, 500).default('20'),
  PG_POOL_MIN: intFromString(0, 100).default('2'),
  PG_IDLE_TIMEOUT_MS: intFromString(1000, 600_000).default('30000'),
  PG_CONNECT_TIMEOUT_MS: intFromString(100, 60_000).default('5000'),
  PG_STATEMENT_TIMEOUT_MS: intFromString(100, 120_000).default('5000'),
  PG_SSL: boolFromString.default('false'),

  /* --- Redis --- */
  REDIS_URL: z.string().min(1),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_KEY_PREFIX: z.string().default('us:'),
  REDIS_CONNECT_TIMEOUT_MS: intFromString(100, 30_000).default('2000'),
  REDIS_COMMAND_TIMEOUT_MS: intFromString(10, 10_000).default('250'),
  REDIS_BREAKER_FAILURE_THRESHOLD: intFromString(1, 1000).default('5'),
  REDIS_BREAKER_RESET_TIMEOUT_MS: intFromString(100, 600_000).default('10000'),

  /* --- Caching --- */
  CACHE_TTL_SECONDS: intFromString(1, 604_800).default('3600'),
  CACHE_NEGATIVE_TTL_SECONDS: intFromString(1, 3600).default('30'),
  LOCAL_CACHE_ENABLED: boolFromString.default('true'),
  LOCAL_CACHE_MAX_ENTRIES: intFromString(0, 1_000_000).default('10000'),
  LOCAL_CACHE_TTL_MS: intFromString(0, 300_000).default('5000'),

  /* --- Short codes --- */
  SHORT_CODE_LENGTH: intFromString(4, 32).default('7'),
  SHORT_CODE_ALPHABET: z
    .string()
    .min(16, 'alphabet must contain at least 16 characters')
    .refine((v) => new Set(v).size === v.length, {
      message: 'alphabet must not contain duplicate characters',
    }),
  SHORT_CODE_MAX_RETRIES: intFromString(1, 20).default('5'),
  CUSTOM_ALIAS_MIN_LENGTH: intFromString(1, 64).default('4'),
  CUSTOM_ALIAS_MAX_LENGTH: intFromString(1, 128).default('32'),
  RESERVED_CODES: csvList.default('api,health,admin'),

  /* --- Short-code allocation strategy (v1.1 migration) --- */
  /**
   * `random` is v1.0: generate and retry on unique-constraint conflict.
   * `pool` is v1.1: claim a pre-generated code atomically.
   *
   * The default is `random` ON PURPOSE. A flag whose default changes the
   * behaviour of every existing deployment the moment the image is rolled is
   * not a feature flag, it is an unannounced migration. Defaulting to the
   * incumbent means deploying v1.1 changes nothing until someone decides it
   * should, and the rollback is this value rather than a redeploy.
   */
  CODE_STRATEGY: z.enum(['random', 'pool']).default('random'),
  /* 8, not 7. The pool is provisioned rather than probabilistic, so the extra
     character costs nothing at creation time and buys 62x the capacity. Inside
     the documented 4-32 code range, so `ShortCode.parse` and every client
     regex built against the documented range keep working. */
  CODE_POOL_LENGTH: intFromString(4, 32).default('8'),
  /* Refill threshold. The pool is topped up while unclaimed codes fall below
     this; `code_pool_available` crossing it is the alert. */
  CODE_POOL_LOW_WATER_MARK: intFromString(0, 1_000_000_000).default('100000'),

  /* --- Redirect --- */
  DEFAULT_REDIRECT_STATUS: z
    .string()
    .refine((v) => ['301', '302', '307', '308'].includes(v), {
      message: 'must be one of 301, 302, 307, 308',
    })
    .transform((v) => Number.parseInt(v, 10) as 301 | 302 | 307 | 308)
    .default('302'),
  REDIRECT_CACHE_MAX_AGE_SECONDS: intFromString(0, 86_400).default('0'),

  /* --- URL ingress validation --- */
  URL_MAX_LENGTH: intFromString(16, 8192).default('2048'),
  ALLOWED_URL_SCHEMES: csvList.default('http,https'),
  SSRF_BLOCK_PRIVATE_NETWORKS: boolFromString.default('true'),
  SSRF_DNS_TIMEOUT_MS: intFromString(100, 30_000).default('2000'),
  BLOCK_SELF_REFERENCING_URLS: boolFromString.default('true'),

  /* --- Authentication --- */
  API_KEY_HASH_PEPPER: requiredSecret(32),
  API_KEY_HEADER: z.string().min(1).default('X-API-Key'),
  API_KEY_PREFIX: z.string().min(1).default('usk_'),
  API_KEY_CACHE_TTL_SECONDS: intFromString(0, 3600).default('60'),

  /* --- Rate limiting --- */
  RATE_LIMIT_ENABLED: boolFromString.default('true'),
  RATE_LIMIT_REDIRECT_PER_IP_PER_MIN: intFromString(1, 1_000_000).default('600'),
  RATE_LIMIT_WRITE_PER_KEY_PER_MIN: intFromString(1, 1_000_000).default('60'),
  RATE_LIMIT_READ_PER_KEY_PER_MIN: intFromString(1, 1_000_000).default('300'),
  RATE_LIMIT_FAIL_CLOSED: boolFromString.default('false'),

  /* --- Analytics --- */
  ANALYTICS_ENABLED: boolFromString.default('true'),
  ANALYTICS_BUFFER_MAX_EVENTS: intFromString(1, 1_000_000).default('10000'),
  ANALYTICS_FLUSH_INTERVAL_MS: intFromString(50, 60_000).default('1000'),
  ANALYTICS_FLUSH_BATCH_SIZE: intFromString(1, 10_000).default('500'),
  ANALYTICS_DROP_ON_FULL: boolFromString.default('true'),
  ANALYTICS_RAW_RETENTION_DAYS: intFromString(1, 3650).default('90'),
  ANALYTICS_ROLLUP_INTERVAL_MS: intFromString(1000, 3_600_000).default('60000'),
  ANALYTICS_BOT_DETECTION_ENABLED: boolFromString.default('true'),

  /* --- Privacy --- */
  VISITOR_HASH_SECRET: requiredSecret(32),
  VISITOR_HASH_ROTATION_HOURS: intFromString(1, 8760).default('24'),
  STRIP_REFERRER_QUERY_STRING: boolFromString.default('true'),
  GEOIP_ENABLED: boolFromString.default('false'),
  GEOIP_DB_PATH: z.string().default('./data/GeoLite2-Country.mmdb'),

  /* --- Observability --- */
  METRICS_ENABLED: boolFromString.default('true'),
  METRICS_PATH: z.string().startsWith('/').default('/metrics'),
  TRACING_ENABLED: boolFromString.default('false'),
  OTEL_SERVICE_NAME: z.string().default('url-shortener-api'),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().default('http://localhost:4318'),
  OTEL_TRACES_SAMPLER_ARG: floatFromString(0, 1).default('0.05'),
  HEALTH_PATH: z.string().startsWith('/').default('/health'),
  READINESS_PATH: z.string().startsWith('/').default('/ready'),
  LIVENESS_PATH: z.string().startsWith('/').default('/live'),

  /* --- Background jobs --- */
  WORKER_ENABLED: boolFromString.default('true'),
  WORKER_CONCURRENCY: intFromString(1, 64).default('4'),
});

export type Env = z.infer<typeof envSchema>;

/* -------------------------------------------------------------------------- */
/* Cross-field validation                                                      */
/*                                                                            */
/* Constraints that involve more than one variable cannot be expressed on an   */
/* individual field. Each of these represents a configuration that parses      */
/* cleanly but is incoherent at runtime.                                       */
/* -------------------------------------------------------------------------- */

function crossValidate(env: Env): string[] {
  const problems: string[] = [];

  if (env.PG_POOL_MIN > env.PG_POOL_MAX) {
    problems.push(
      `PG_POOL_MIN (${env.PG_POOL_MIN}) must not exceed PG_POOL_MAX (${env.PG_POOL_MAX})`,
    );
  }

  if (env.CUSTOM_ALIAS_MIN_LENGTH > env.CUSTOM_ALIAS_MAX_LENGTH) {
    problems.push(
      `CUSTOM_ALIAS_MIN_LENGTH (${env.CUSTOM_ALIAS_MIN_LENGTH}) must not exceed ` +
        `CUSTOM_ALIAS_MAX_LENGTH (${env.CUSTOM_ALIAS_MAX_LENGTH})`,
    );
  }

  if (env.ANALYTICS_FLUSH_BATCH_SIZE > env.ANALYTICS_BUFFER_MAX_EVENTS) {
    problems.push(
      `ANALYTICS_FLUSH_BATCH_SIZE (${env.ANALYTICS_FLUSH_BATCH_SIZE}) must not exceed ` +
        `ANALYTICS_BUFFER_MAX_EVENTS (${env.ANALYTICS_BUFFER_MAX_EVENTS}) -- ` +
        `a batch larger than the buffer can never be filled`,
    );
  }

  /* A short code is generated from the alphabet, so any reserved word that
     cannot be produced from that alphabet is dead configuration. This is a
     warning-level smell rather than an error, but a reserved code that is
     LONGER than the generated length can still be claimed as a custom alias,
     so the check has real teeth. */
  const alphabet = new Set(env.SHORT_CODE_ALPHABET);
  for (const reserved of env.RESERVED_CODES) {
    if (reserved.length < env.CUSTOM_ALIAS_MIN_LENGTH) continue;
    const claimable = [...reserved].every((c) => alphabet.has(c));
    if (!claimable && reserved.length === env.SHORT_CODE_LENGTH) {
      problems.push(
        `RESERVED_CODES contains "${reserved}", which cannot be produced from ` +
          `SHORT_CODE_ALPHABET -- it is unreachable and should be removed`,
      );
    }
  }

  if (env.SSRF_BLOCK_PRIVATE_NETWORKS === false && env.NODE_ENV === 'production') {
    problems.push(
      'SSRF_BLOCK_PRIVATE_NETWORKS must not be disabled in production -- ' +
        'doing so turns this service into a general-purpose SSRF primitive',
    );
  }

  if (env.ALLOWED_URL_SCHEMES.some((s) => !['http', 'https'].includes(s))) {
    problems.push(
      `ALLOWED_URL_SCHEMES may only contain "http" and "https"; got ` +
        `[${env.ALLOWED_URL_SCHEMES.join(', ')}]. Permitting other schemes ` +
        `(javascript:, data:, file:) enables stored XSS through the redirect.`,
    );
  }

  if (env.NODE_ENV === 'production') {
    if (env.LOG_PRETTY) {
      problems.push('LOG_PRETTY must be false in production -- the log pipeline requires JSON');
    }
    if (env.CORS_ALLOWED_ORIGINS.includes('*')) {
      problems.push('CORS_ALLOWED_ORIGINS must not be "*" in production while API keys are in use');
    }
  }

  return problems;
}

/* -------------------------------------------------------------------------- */
/* Loader                                                                      */
/* -------------------------------------------------------------------------- */

export class ConfigurationError extends Error {
  public readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(
      `Invalid configuration -- ${problems.length} problem(s) found:\n` +
        problems.map((p) => `  - ${p}`).join('\n'),
    );
    this.name = 'ConfigurationError';
    this.problems = problems;
  }
}

/**
 * Parse and validate configuration from a raw environment map.
 *
 * Exported separately from the cached singleton so tests can exercise
 * validation against arbitrary inputs without mutating `process.env`.
 */
export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  /* Zod's `.default()` only applies to `undefined`, not to empty strings. An
     unset variable in a Docker/Kubernetes environment frequently arrives as ""
     rather than absent, which would otherwise bypass every default and produce
     a confusing type error instead of using the intended fallback. */
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value !== '') cleaned[key] = value;
  }

  const parsed = envSchema.safeParse(cleaned);

  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const path = issue.path.join('.') || '(root)';
      return `${path}: ${issue.message}`;
    });
    throw new ConfigurationError(problems);
  }

  const problems = crossValidate(parsed.data);
  if (problems.length > 0) throw new ConfigurationError(problems);

  return parsed.data;
}

let cached: Env | undefined;

/**
 * The validated configuration singleton.
 *
 * Lazily evaluated so that importing this module does not itself trigger
 * validation -- which would make the module unimportable in tests that
 * deliberately supply no environment.
 */
export function getEnv(): Env {
  cached ??= parseEnv();
  return cached;
}

/** Reset the cached singleton. Test-support only. */
export function resetEnvCache(): void {
  cached = undefined;
}
