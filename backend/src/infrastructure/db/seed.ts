/**
 * Development seed.
 *
 * Creates an owner and issues one API key. The plaintext is printed ONCE and
 * never stored -- the same guarantee the production key-issuance path makes,
 * exercised here so the two cannot drift apart.
 *
 * Refuses to run against NODE_ENV=production. A seed script that can be
 * pointed at production is a loaded gun; the guard costs three lines.
 */

import { randomUUID } from 'node:crypto';

import pg from 'pg';

import { ConfigurationError, parseEnv } from '../../config/env.js';
import { ApiKeyHasher } from '../security/hashing.js';

async function main(): Promise<void> {
  let env;
  try {
    env = parseEnv();
  } catch (error) {
    if (error instanceof ConfigurationError) {
      console.error('Invalid configuration:\n');
      for (const problem of error.problems) console.error(`  - ${problem}`);
      process.exit(1);
    }
    throw error;
  }

  if (env.NODE_ENV === 'production') {
    console.error('Refusing to seed a production environment.');
    process.exit(1);
  }

  const pool = new pg.Pool({ connectionString: env.DATABASE_URL, max: 1 });
  const hasher = new ApiKeyHasher(env.API_KEY_HASH_PEPPER, env.API_KEY_PREFIX);

  try {
    const ownerId = randomUUID();
    const email = 'dev@example.com';

    /* Idempotent: re-running must not fail or create a duplicate tenant. */
    const owner = await pool.query<{ id: string }>(
      `INSERT INTO owners (id, email, name) VALUES ($1, $2, $3)
       ON CONFLICT (lower(email)) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [ownerId, email, 'Development Owner'],
    );

    const resolvedOwnerId = owner.rows[0]?.id ?? ownerId;
    const { plaintext, hash, keyPrefix } = hasher.generate();

    await pool.query(
      `INSERT INTO api_keys (id, owner_id, name, key_hash, key_prefix, scopes)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        resolvedOwnerId,
        'development',
        hash,
        keyPrefix,
        ['links:write', 'links:read', 'analytics:read'],
      ],
    );

    console.log('\nSeed complete.\n');
    console.log(`  owner id : ${resolvedOwnerId}`);
    console.log(`  email    : ${email}`);
    console.log(`  API key  : ${plaintext}`);
    console.log('\nThis key is shown once and is not recoverable.\n');
  } finally {
    await pool.end();
  }
}

await main();
