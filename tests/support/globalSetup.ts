/**
 * Global setup for the integration/e2e project.
 *
 * Creates one throwaway schema per RUN (not per file), migrates it with the
 * real migration runner, and hands its connection string to the workers. Doing
 * it once amortises the ~1s migration cost across every file while still
 * guaranteeing that a run never inherits state from a previous one.
 *
 * The teardown drops the schema unconditionally, including after a failing run.
 * Leaving debris behind is how a suite starts failing for reasons unrelated to
 * the change under test.
 */

import pg from 'pg';
import type { TestProject } from 'vitest/node';

import { BASE_DATABASE_URL, runMigration, uniqueSchemaName, withSchema } from './schema.js';

declare module 'vitest' {
  interface ProvidedContext {
    /** Connection string scoped to this run's throwaway schema. */
    testDatabaseUrl: string;
    /** The database the throwaway schema lives in. Used to create more of them. */
    baseDatabaseUrl: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const schema = uniqueSchemaName('aus_test');
  const admin = new pg.Pool({ connectionString: BASE_DATABASE_URL, max: 1 });

  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
  } catch (error) {
    await admin.end();
    throw new Error(
      `Could not create the test schema "${schema}" in ${redact(BASE_DATABASE_URL)}.\n` +
        `The integration and e2e suites require a reachable PostgreSQL. Start it and ` +
        `apply migrations, or set TEST_DATABASE_URL.\n` +
        `Cause: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const testDatabaseUrl = withSchema(BASE_DATABASE_URL, schema);

  try {
    await runMigration(testDatabaseUrl, 'up');
  } catch (error) {
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    throw error;
  }

  project.provide('testDatabaseUrl', testDatabaseUrl);
  project.provide('baseDatabaseUrl', BASE_DATABASE_URL);

  return async (): Promise<void> => {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  };
}

/** Keep the password out of a failure message that lands in CI logs. */
function redact(url: string): string {
  return url.replace(/\/\/[^@/]*@/, '//***@');
}
