import { defineConfig } from 'vitest/config';

/**
 * Test configuration.
 *
 * Two projects, deliberately separated by what they REQUIRE rather than by
 * what they test:
 *
 *   unit        -- no I/O. Pure logic and in-memory fakes. Must run anywhere,
 *                  in milliseconds, with no Docker and no network. This is the
 *                  suite that gates every commit.
 *
 *   integration -- requires a live PostgreSQL and Redis. Cannot run on a
 *                  laptop without the datastore stack up, so it is excluded
 *                  from the default `npm test` and run explicitly in CI where
 *                  service containers are guaranteed.
 *
 * Mixing the two into one suite is the common mistake: it makes the fast
 * feedback loop depend on Docker, and developers respond by not running tests.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          globals: false,
          environment: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.integration.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          globals: false,
          environment: 'node',
          include: [
            'src/**/*.integration.test.ts',
            '../tests/integration/**/*.test.ts',
            /* The e2e suite boots the real Fastify app against the same
               PostgreSQL instance, so it shares this project's prerequisite
               rather than earning one of its own. Splitting it into a separate
               project would mean a second global setup creating a second
               throwaway schema for no benefit. */
            '../tests/e2e/**/*.test.ts',
          ],
          /* Creates a throwaway schema, migrates it, and hands its connection
             string to the workers via `inject('testDatabaseUrl')`. */
          globalSetup: ['../tests/support/globalSetup.ts'],
          /* Integration tests share datastores, so they must not run
             concurrently against the same tables. */
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/index.ts',
        'src/testing/**',
        /* Entrypoints wire dependencies together and are exercised by e2e
           tests; unit-covering them measures nothing useful. */
        'src/index.ts',
        'src/worker.ts',
      ],
      /* Thresholds are a gate, not a target. Set at a level that fails on a
         genuine regression without inviting tests written purely to move the
         number. Raised deliberately across phases as the suite matures. */
      thresholds: {
        lines: 75,
        functions: 75,
        branches: 70,
        statements: 75,
      },
    },
  },
});
