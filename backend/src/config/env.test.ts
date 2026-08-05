import { describe, expect, it } from 'vitest';

import { ConfigurationError, parseEnv } from './env.js';

/**
 * The configuration gate is the first thing that runs and the last thing that
 * gets attention, so it is tested against the failures that actually reach
 * production: placeholder secrets that were never rotated, empty strings from
 * a container orchestrator, and settings that are individually valid but
 * mutually incoherent.
 */

/** Minimum viable environment: every variable without a safe default. */
const baseEnv: NodeJS.ProcessEnv = {
  SHORTENER_BASE_URL: 'http://localhost:3000',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  SHORT_CODE_ALPHABET: '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
  API_KEY_HASH_PEPPER: 'a'.repeat(64),
  VISITOR_HASH_SECRET: 'b'.repeat(64),
};

const withEnv = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...baseEnv,
  ...overrides,
});

describe('parseEnv', () => {
  it('accepts a minimal valid environment and applies documented defaults', () => {
    const env = parseEnv(withEnv());

    expect(env.NODE_ENV).toBe('development');
    expect(env.HTTP_PORT).toBe(3000);
    expect(env.SHORT_CODE_LENGTH).toBe(7);
    expect(env.DEFAULT_REDIRECT_STATUS).toBe(302);
    expect(env.SSRF_BLOCK_PRIVATE_NETWORKS).toBe(true);
    expect(env.ANALYTICS_DROP_ON_FULL).toBe(true);
  });

  it('reports every problem at once rather than failing on the first', () => {
    /* Discovering misconfiguration one variable per restart is the specific
       operational misery this behaviour exists to prevent. */
    let caught: ConfigurationError | undefined;
    try {
      parseEnv({
        SHORTENER_BASE_URL: 'not-a-url',
        SHORT_CODE_ALPHABET: 'aab',
        API_KEY_HASH_PEPPER: 'short',
      });
    } catch (error) {
      caught = error as ConfigurationError;
    }

    expect(caught).toBeInstanceOf(ConfigurationError);
    expect(caught!.problems.length).toBeGreaterThanOrEqual(4);
    expect(caught!.message).toContain('SHORTENER_BASE_URL');
    expect(caught!.message).toContain('DATABASE_URL');
  });

  describe('secret handling', () => {
    it.each([
      ['API_KEY_HASH_PEPPER', 'CHANGE_ME_generate_with_openssl_rand_hex_32'],
      ['VISITOR_HASH_SECRET', 'CHANGE_ME_generate_with_openssl_rand_hex_32'],
    ])('rejects %s when it still holds the .env.example placeholder', (key, value) => {
      /* The placeholder is a valid 32+ character string, so a length-only
         check would accept it and the service would boot with a key that is
         published in the repository. */
      expect(() => parseEnv(withEnv({ [key]: value }))).toThrow(ConfigurationError);
    });

    it.each(['API_KEY_HASH_PEPPER', 'VISITOR_HASH_SECRET'])(
      'rejects %s when it is too short to be a real secret',
      (key) => {
        expect(() => parseEnv(withEnv({ [key]: 'tooshort' }))).toThrow(ConfigurationError);
      },
    );

    it('has no default for either secret', () => {
      const { API_KEY_HASH_PEPPER: _p, ...withoutPepper } = baseEnv;
      expect(() => parseEnv(withoutPepper)).toThrow(ConfigurationError);
    });
  });

  describe('empty-string handling', () => {
    it('treats an empty variable as absent so defaults still apply', () => {
      /* Kubernetes and docker-compose routinely deliver an unset variable as
         "" rather than omitting it. Without this, every default is bypassed
         and boot fails with a type error instead of using the fallback. */
      const env = parseEnv(withEnv({ HTTP_PORT: '', LOG_LEVEL: '' }));
      expect(env.HTTP_PORT).toBe(3000);
      expect(env.LOG_LEVEL).toBe('info');
    });

    it('still rejects an empty value for a variable with no default', () => {
      expect(() => parseEnv(withEnv({ DATABASE_URL: '' }))).toThrow(ConfigurationError);
    });
  });

  describe('coercion', () => {
    it.each([
      ['true', true],
      ['TRUE', true],
      ['1', true],
      ['yes', true],
      ['false', false],
      ['0', false],
      ['no', false],
    ])('parses boolean %s', (raw, expected) => {
      expect(parseEnv(withEnv({ LOCAL_CACHE_ENABLED: raw })).LOCAL_CACHE_ENABLED).toBe(expected);
    });

    it('rejects a non-boolean string rather than coercing it', () => {
      /* Boolean('false') is true. Naive coercion would silently enable a
         feature the operator explicitly disabled. */
      expect(() => parseEnv(withEnv({ LOCAL_CACHE_ENABLED: 'maybe' }))).toThrow(ConfigurationError);
    });

    it('rejects a non-numeric port rather than coercing it to NaN', () => {
      expect(() => parseEnv(withEnv({ HTTP_PORT: 'abc' }))).toThrow(ConfigurationError);
    });

    it('rejects a port outside the valid range', () => {
      expect(() => parseEnv(withEnv({ HTTP_PORT: '70000' }))).toThrow(ConfigurationError);
    });

    it('parses and de-duplicates comma-separated lists', () => {
      const env = parseEnv(withEnv({ RESERVED_CODES: ' api , health ,api,  , admin ' }));
      expect(env.RESERVED_CODES).toEqual(['api', 'health', 'admin']);
    });
  });

  describe('short-code alphabet', () => {
    it('rejects an alphabet containing duplicates', () => {
      /* Duplicates skew the distribution of generated codes, reducing the
         effective keyspace below the collision analysis in NFR-12. */
      expect(() => parseEnv(withEnv({ SHORT_CODE_ALPHABET: 'aabc' }))).toThrow(ConfigurationError);
    });

    it('rejects an alphabet too small to give an adequate keyspace', () => {
      expect(() => parseEnv(withEnv({ SHORT_CODE_ALPHABET: 'abc' }))).toThrow(ConfigurationError);
    });
  });

  describe('cross-field validation', () => {
    it('rejects a pool minimum above its maximum', () => {
      expect(() => parseEnv(withEnv({ PG_POOL_MIN: '50', PG_POOL_MAX: '10' }))).toThrow(
        /PG_POOL_MIN/,
      );
    });

    it('rejects an alias minimum length above its maximum', () => {
      expect(() =>
        parseEnv(withEnv({ CUSTOM_ALIAS_MIN_LENGTH: '30', CUSTOM_ALIAS_MAX_LENGTH: '10' })),
      ).toThrow(/CUSTOM_ALIAS_MIN_LENGTH/);
    });

    it('rejects a flush batch larger than the buffer that feeds it', () => {
      /* A batch bigger than the buffer can never be filled, so the flush
         would only ever fire on the timer -- silently changing the latency
         characteristics of the whole analytics pipeline. */
      expect(() =>
        parseEnv(
          withEnv({
            ANALYTICS_BUFFER_MAX_EVENTS: '100',
            ANALYTICS_FLUSH_BATCH_SIZE: '500',
          }),
        ),
      ).toThrow(/ANALYTICS_FLUSH_BATCH_SIZE/);
    });

    it('rejects URL schemes beyond http and https', () => {
      /* Allowing javascript: or data: destinations turns every redirect into
         a stored-XSS delivery mechanism. */
      expect(() => parseEnv(withEnv({ ALLOWED_URL_SCHEMES: 'http,https,javascript' }))).toThrow(
        /ALLOWED_URL_SCHEMES/,
      );
    });
  });

  describe('production hardening', () => {
    const prodEnv = (overrides: NodeJS.ProcessEnv = {}) =>
      withEnv({ NODE_ENV: 'production', LOG_PRETTY: 'false', ...overrides });

    it('refuses to disable the SSRF guard in production', () => {
      /* Without this the service becomes a general-purpose SSRF primitive:
         shorten http://169.254.169.254/... and any server-side consumer that
         follows the link leaks cloud instance credentials. */
      expect(() => parseEnv(prodEnv({ SSRF_BLOCK_PRIVATE_NETWORKS: 'false' }))).toThrow(
        /SSRF_BLOCK_PRIVATE_NETWORKS/,
      );
    });

    it('permits disabling the SSRF guard outside production', () => {
      /* Integration tests need to point at a loopback fixture server. */
      const env = parseEnv(withEnv({ NODE_ENV: 'test', SSRF_BLOCK_PRIVATE_NETWORKS: 'false' }));
      expect(env.SSRF_BLOCK_PRIVATE_NETWORKS).toBe(false);
    });

    it('refuses pretty logging in production', () => {
      expect(() => parseEnv(prodEnv({ LOG_PRETTY: 'true' }))).toThrow(/LOG_PRETTY/);
    });

    it('refuses a wildcard CORS origin in production', () => {
      expect(() => parseEnv(prodEnv({ CORS_ALLOWED_ORIGINS: '*' }))).toThrow(
        /CORS_ALLOWED_ORIGINS/,
      );
    });

    it('accepts a correctly hardened production environment', () => {
      const env = parseEnv(prodEnv({ CORS_ALLOWED_ORIGINS: 'https://app.example.com' }));
      expect(env.NODE_ENV).toBe('production');
      expect(env.CORS_ALLOWED_ORIGINS).toEqual(['https://app.example.com']);
    });
  });

  describe('redirect status', () => {
    it('defaults to 302 so that analytics and takedown keep working', () => {
      /* A 301 is cached by the browser indefinitely: the client stops asking
         us, which destroys click analytics and makes takedown impossible. */
      expect(parseEnv(withEnv()).DEFAULT_REDIRECT_STATUS).toBe(302);
    });

    it.each(['301', '307', '308'])('permits %s as an explicit override', (status) => {
      expect(parseEnv(withEnv({ DEFAULT_REDIRECT_STATUS: status })).DEFAULT_REDIRECT_STATUS).toBe(
        Number.parseInt(status, 10),
      );
    });

    it('rejects a status that is not a redirect', () => {
      expect(() => parseEnv(withEnv({ DEFAULT_REDIRECT_STATUS: '200' }))).toThrow(
        ConfigurationError,
      );
    });
  });
});
