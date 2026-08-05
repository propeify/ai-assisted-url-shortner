import { describe, expect, it } from 'vitest';

import { ApiError } from './api';

describe('ApiError.userMessage', () => {
  const build = (code: string, detail = 'detail', details: Record<string, unknown> = {}) =>
    new ApiError(422, code, detail, 'req-123', details);

  it('explains an unsafe URL without exposing internals', () => {
    expect(build('UNSAFE_URL', 'must not target a private network').userMessage).toContain(
      'private network',
    );
  });

  it('distinguishes a reserved alias from a taken one', () => {
    /* Same status and code; only `reason` differs. Branching on the message
       text instead would break the moment wording changes. */
    expect(build('ALIAS_UNAVAILABLE', '', { reason: 'reserved' }).userMessage).toContain(
      'reserved',
    );
    expect(build('ALIAS_UNAVAILABLE', '', { reason: 'taken' }).userMessage).toContain('taken');
  });

  it('never surfaces internal detail for a server error', () => {
    const message = build('INTERNAL_ERROR', 'relation "links" does not exist').userMessage;
    expect(message).not.toContain('relation');
    expect(message).toContain('req-123');
  });

  it('surfaces the correlation id so support can join to the log', () => {
    expect(build('CODE_GENERATION_EXHAUSTED').userMessage).toContain('req-123');
  });

  it('falls back to the server detail for unmapped codes', () => {
    expect(build('SOMETHING_NEW', 'a new failure').userMessage).toBe('a new failure');
  });
});
