import { DomainError, type ErrorCategory } from '../domain/shared/errors.js';

/**
 * RFC 7807 / RFC 9457 Problem Details.
 *
 * One mapper, in one place, converting domain errors to HTTP. The domain layer
 * stays ignorant of status codes, and no handler can invent its own error
 * shape -- which is how APIs end up returning four different error formats
 * depending on which endpoint failed.
 *
 * THE INFORMATION-DISCLOSURE RULE.
 * An unexpected error returns a generic message and nothing else. Internal
 * exception text routinely contains table names, file paths, connection
 * strings and query fragments, all of which are reconnaissance material. The
 * detail goes to the log, keyed by the same `instance` correlation id that the
 * client receives, so support can join the two without the client ever seeing
 * the internals.
 */

export interface ProblemDocument {
  /** URI identifying the problem type. Stable; clients may branch on it. */
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  /** Correlation id. Matches the `x-request-id` header and the log entry. */
  readonly instance: string;
  /** Stable machine-readable code. Prefer this over parsing `detail`. */
  readonly code: string;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly retryAfter?: number;
}

const CATEGORY_STATUS: Record<ErrorCategory, number> = {
  validation: 422,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  gone: 410,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
};

const CATEGORY_TITLE: Record<ErrorCategory, string> = {
  validation: 'Validation Failed',
  unauthenticated: 'Authentication Required',
  forbidden: 'Forbidden',
  not_found: 'Not Found',
  gone: 'Gone',
  conflict: 'Conflict',
  rate_limited: 'Too Many Requests',
  unavailable: 'Service Unavailable',
  internal: 'Internal Server Error',
};

const PROBLEM_BASE = 'https://errors.url-shortener.dev';

export function problemTypeUri(code: string): string {
  return `${PROBLEM_BASE}/${code.toLowerCase().replace(/_/g, '-')}`;
}

/**
 * Map a domain error to a problem document.
 *
 * `internal` is special-cased: its message is replaced, because the whole
 * point of that category is that the cause is a defect whose details must not
 * leave the process.
 */
export function domainErrorToProblem(error: DomainError, requestId: string): ProblemDocument {
  const status = CATEGORY_STATUS[error.category];
  const isInternal = error.category === 'internal';

  const base: ProblemDocument = {
    type: problemTypeUri(error.code),
    title: CATEGORY_TITLE[error.category],
    status,
    detail: isInternal
      ? 'An internal error occurred. Quote the instance id when reporting this.'
      : error.message,
    instance: requestId,
    code: error.code,
  };

  /* Details are echoed only for caller-fixable categories. For `internal` they
     may describe internal state. */
  if (!isInternal && Object.keys(error.details).length > 0) {
    return { ...base, errors: error.details };
  }

  return base;
}

/** Problem document for an error that is not a DomainError -- always opaque. */
export function unexpectedErrorToProblem(requestId: string): ProblemDocument {
  return {
    type: problemTypeUri('INTERNAL_ERROR'),
    title: 'Internal Server Error',
    status: 500,
    detail: 'An unexpected error occurred. Quote the instance id when reporting this.',
    instance: requestId,
    code: 'INTERNAL_ERROR',
  };
}

/** Problem document for request-schema validation performed by the HTTP layer. */
export function validationProblem(
  requestId: string,
  detail: string,
  errors?: Record<string, unknown>,
): ProblemDocument {
  return {
    type: problemTypeUri('VALIDATION_FAILED'),
    title: 'Validation Failed',
    status: 422,
    detail,
    instance: requestId,
    code: 'VALIDATION_FAILED',
    ...(errors === undefined ? {} : { errors }),
  };
}

export function isDomainErrorLike(error: unknown): error is DomainError {
  return error instanceof DomainError;
}
