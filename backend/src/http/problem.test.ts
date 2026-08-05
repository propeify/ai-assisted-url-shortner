import { describe, expect, it } from 'vitest';

import {
  AliasUnavailableError,
  CodeGenerationExhaustedError,
  DependencyUnavailableError,
  LinkGoneError,
  LinkNotFoundError,
  RateLimitExceededError,
  UnauthenticatedError,
  UnsafeUrlError,
  ValidationError,
} from '../domain/shared/errors.js';
import { domainErrorToProblem, unexpectedErrorToProblem } from './problem.js';

const RID = 'req-abc-123';

describe('domainErrorToProblem', () => {
  it.each([
    [new ValidationError('bad input'), 422],
    [new UnauthenticatedError(), 401],
    [new LinkNotFoundError('abc1234'), 404],
    [new LinkGoneError('abc1234', 'expired'), 410],
    [new AliasUnavailableError('taken', 'taken'), 409],
    [new RateLimitExceededError(30, 60), 429],
    [new DependencyUnavailableError('database'), 503],
    [new CodeGenerationExhaustedError(5), 500],
  ])('maps %s to status %i', (error, status) => {
    expect(domainErrorToProblem(error, RID).status).toBe(status);
  });

  it('distinguishes 404 from 410', () => {
    /* 404 invites a retry with a corrected code; 410 states the code was
       valid and is now permanently dead. Collapsing them loses that. */
    expect(domainErrorToProblem(new LinkNotFoundError('x'), RID).status).toBe(404);
    expect(domainErrorToProblem(new LinkGoneError('x', 'deleted'), RID).status).toBe(410);
  });

  it('includes the correlation id as instance', () => {
    expect(domainErrorToProblem(new ValidationError('x'), RID).instance).toBe(RID);
  });

  it('exposes a stable machine-readable code', () => {
    /* Clients branch on `code`, never on `detail`, so messages can be
       reworded without breaking an integration. */
    expect(domainErrorToProblem(new LinkNotFoundError('x'), RID).code).toBe('LINK_NOT_FOUND');
  });

  it('echoes caller-fixable details', () => {
    const problem = domainErrorToProblem(
      new UnsafeUrlError('private_network', 'blocked', { host: 'internal.local' }),
      RID,
    );
    expect(problem.errors).toMatchObject({ reason: 'private_network', host: 'internal.local' });
  });

  describe('information disclosure', () => {
    it('never leaks the message of an internal error', () => {
      /* Internal exception text routinely carries table names, file paths and
         query fragments -- all reconnaissance material. */
      const error = new CodeGenerationExhaustedError(5);
      const problem = domainErrorToProblem(error, RID);

      expect(problem.detail).not.toContain('keyspace');
      expect(problem.detail).not.toContain('generator');
      expect(problem.detail).toContain('instance id');
    });

    it('omits details for an internal error', () => {
      const problem = domainErrorToProblem(new CodeGenerationExhaustedError(5), RID);
      expect(problem.errors).toBeUndefined();
    });

    it('still returns a usable code and instance for internal errors', () => {
      /* Opaque to the client, but joinable to the log entry by support. */
      const problem = domainErrorToProblem(new CodeGenerationExhaustedError(5), RID);
      expect(problem.code).toBe('CODE_GENERATION_EXHAUSTED');
      expect(problem.instance).toBe(RID);
    });
  });

  it('produces a resolvable type URI', () => {
    expect(domainErrorToProblem(new LinkNotFoundError('x'), RID).type).toBe(
      'https://errors.url-shortener.dev/link-not-found',
    );
  });
});

describe('unexpectedErrorToProblem', () => {
  it('is always opaque', () => {
    const problem = unexpectedErrorToProblem(RID);
    expect(problem.status).toBe(500);
    expect(problem.code).toBe('INTERNAL_ERROR');
    expect(problem.errors).toBeUndefined();
    expect(problem.instance).toBe(RID);
  });
});
