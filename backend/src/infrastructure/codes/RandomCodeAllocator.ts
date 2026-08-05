import type { CodeAllocator } from '../../domain/link/CodeAllocator.js';
import type { ShortCodeGenerator } from '../security/ShortCodeGenerator.js';

/**
 * v1.0 allocation, preserved exactly.
 *
 * A thin adapter over `ShortCodeGenerator` and nothing more. It performs no
 * I/O, checks nothing against the database, and makes no attempt to be clever:
 * it generates a candidate and hands it back, leaving the caller to insert it
 * and retry on conflict.
 *
 * That behaviour is load-bearing for the migration. `CODE_STRATEGY=random` is
 * the default and the rollback target, so this class must remain
 * bit-for-bit equivalent to what v1.0 did. Any "improvement" here -- a
 * pre-check for existence, a cached exclusion set -- would mean the rollback
 * path is no longer the code that has been running in production, which is the
 * one thing a rollback must not be.
 */
export class RandomCodeAllocator implements CodeAllocator {
  readonly strategy = 'random' as const;

  constructor(private readonly generator: ShortCodeGenerator) {}

  /* Synchronous work behind an async signature. `Promise.resolve` rather than
     an `async` method so no microtask is introduced on the creation path and
     `require-await` stays satisfied without a suppression. */
  allocate(): Promise<string> {
    return Promise.resolve(this.generator.generate());
  }
}
