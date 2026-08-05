/**
 * Domain error taxonomy.
 *
 * The domain layer must not know about HTTP. It raises errors that describe
 * *what went wrong in business terms*; a single mapper in the HTTP layer
 * translates them into status codes and RFC 7807 problem documents.
 *
 * The alternative -- throwing HTTP-shaped errors from services -- couples the
 * domain to a delivery mechanism and makes the same logic unusable from the
 * worker, the CLI, or a future gRPC surface.
 *
 * Every error carries a stable machine-readable `code`. Clients branch on that
 * code, never on the human-readable message, so messages can be reworded
 * without breaking an integration.
 */

export type ErrorCategory =
  /** Caller sent something invalid. Retrying unchanged will fail again. */
  | 'validation'
  /** Caller is not authenticated. */
  | 'unauthenticated'
  /** Caller is authenticated but not permitted. */
  | 'forbidden'
  /** Target does not exist. */
  | 'not_found'
  /** Target existed and is permanently gone. */
  | 'gone'
  /** Request conflicts with current state. */
  | 'conflict'
  /** Caller exceeded a quota. Retry after a delay. */
  | 'rate_limited'
  /** A dependency failed. Not the caller's fault; may succeed on retry. */
  | 'unavailable'
  /** A defect. Should never reach a client uncaught. */
  | 'internal';

export abstract class DomainError extends Error {
  abstract readonly code: string;
  abstract readonly category: ErrorCategory;

  /**
   * Structured, non-sensitive context attached to the error.
   *
   * Anything placed here may be logged AND returned to the caller, so it must
   * never contain secrets, credentials, or another tenant's data.
   */
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
    this.details = Object.freeze({ ...details });
    /* Restores the prototype chain across the ES5 downlevel boundary so that
       `instanceof` works reliably on subclasses. */
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /** Whether a caller can sensibly retry the identical request. */
  get retryable(): boolean {
    return this.category === 'unavailable' || this.category === 'rate_limited';
  }
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                  */
/* -------------------------------------------------------------------------- */

export class ValidationError extends DomainError {
  readonly code = 'VALIDATION_FAILED';
  readonly category = 'validation' as const;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, details);
  }
}

/**
 * The submitted URL was rejected by an ingress safety rule.
 *
 * Deliberately distinct from a generic ValidationError: these rejections are
 * security events and are logged and alerted on differently. A spike in
 * SSRF-blocked submissions is an attack signal, not a usability problem.
 */
export class UnsafeUrlError extends DomainError {
  readonly code = 'UNSAFE_URL';
  readonly category = 'validation' as const;

  /** Which rule rejected it. Used for security metrics and alert routing. */
  readonly reason: UnsafeUrlReason;

  constructor(reason: UnsafeUrlReason, message: string, details: Record<string, unknown> = {}) {
    super(message, { ...details, reason });
    this.reason = reason;
  }
}

export type UnsafeUrlReason =
  | 'scheme_not_allowed'
  | 'malformed'
  | 'too_long'
  | 'private_network'
  | 'dns_resolution_failed'
  | 'embedded_credentials'
  | 'self_referencing';

/* -------------------------------------------------------------------------- */
/* Links                                                                       */
/* -------------------------------------------------------------------------- */

export class LinkNotFoundError extends DomainError {
  readonly code = 'LINK_NOT_FOUND';
  readonly category = 'not_found' as const;

  constructor(shortCode: string) {
    super(`No link exists for code "${shortCode}"`, { shortCode });
  }
}

/**
 * The link existed but is no longer resolvable.
 *
 * Maps to HTTP 410 Gone rather than 404. The distinction is meaningful to
 * callers: 404 invites a retry with a corrected code, 410 states that the code
 * was valid and is now permanently dead.
 */
export type LinkGoneReason = 'expired' | 'deleted' | 'disabled';

export class LinkGoneError extends DomainError {
  readonly code = 'LINK_GONE';
  readonly category = 'gone' as const;

  /* Named `reason`, not `cause`: `Error.cause` is a built-in field with
     different semantics (the underlying error), and shadowing it would make
     `new LinkGoneError(...).cause` mean two different things depending on
     where you read it from. */
  readonly reason: LinkGoneReason;

  constructor(shortCode: string, reason: LinkGoneReason) {
    super(`Link "${shortCode}" is no longer available (${reason})`, { shortCode, reason });
    this.reason = reason;
  }
}

export class AliasUnavailableError extends DomainError {
  readonly code = 'ALIAS_UNAVAILABLE';
  readonly category = 'conflict' as const;

  constructor(alias: string, reason: 'taken' | 'reserved') {
    super(
      reason === 'reserved'
        ? `Alias "${alias}" is reserved and cannot be used`
        : `Alias "${alias}" is already taken`,
      { alias, reason },
    );
  }
}

/**
 * Code generation exhausted its retry budget.
 *
 * This is deliberately a hard failure. The alternative -- widening the search
 * or overwriting -- risks silently reassigning a code that is already in use,
 * which would redirect existing traffic to a different destination. Failing
 * loudly is the only safe outcome.
 */
export class CodeGenerationExhaustedError extends DomainError {
  readonly code = 'CODE_GENERATION_EXHAUSTED';
  readonly category = 'internal' as const;

  constructor(attempts: number) {
    super(
      `Failed to generate an unused short code after ${attempts} attempts. ` +
        `This indicates the keyspace is saturated or the generator is not random.`,
      { attempts },
    );
  }
}

/**
 * The pre-generated code pool has no unclaimed codes left.
 *
 * Categorised `unavailable`, not `internal`, and the distinction is the whole
 * point: this is a PROVISIONING failure, not a defect. The refill job tops the
 * pool up, so the identical request succeeds once it has run -- which is
 * exactly what `retryable` means to a client.
 *
 * There is deliberately NO fallback to random generation. Falling back would
 * make an empty pool invisible, which is how a capacity problem becomes an
 * incident: the alert never fires, the pool never refills, and the first
 * symptom is whatever breaks next. Failing loudly keeps the cost of an
 * under-provisioned pool proportional to the mistake.
 */
export class CodePoolExhaustedError extends DomainError {
  readonly code = 'CODE_POOL_EXHAUSTED';
  readonly category = 'unavailable' as const;

  constructor() {
    super(
      'The short-code pool is exhausted. No unclaimed codes remain; the refill ' +
        'job must run before new links can be created.',
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Authentication and authorization                                            */
/* -------------------------------------------------------------------------- */

export class UnauthenticatedError extends DomainError {
  readonly code = 'UNAUTHENTICATED';
  readonly category = 'unauthenticated' as const;

  constructor(message = 'A valid API key is required') {
    super(message);
  }
}

export class ForbiddenError extends DomainError {
  readonly code = 'FORBIDDEN';
  readonly category = 'forbidden' as const;

  constructor(message = 'You do not have permission to perform this action') {
    super(message);
  }
}

export class RateLimitExceededError extends DomainError {
  readonly code = 'RATE_LIMIT_EXCEEDED';
  readonly category = 'rate_limited' as const;

  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number, limit: number) {
    super(`Rate limit of ${limit} requests per minute exceeded`, {
      retryAfterSeconds,
      limit,
    });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/* -------------------------------------------------------------------------- */
/* Infrastructure                                                              */
/* -------------------------------------------------------------------------- */

/**
 * A dependency the request could not proceed without is unavailable.
 *
 * Raised only when there is no degraded path left. A Redis outage does NOT
 * raise this -- the redirect falls through to PostgreSQL. This is reserved for
 * the case where every tier has been exhausted.
 */
export class DependencyUnavailableError extends DomainError {
  readonly code = 'DEPENDENCY_UNAVAILABLE';
  readonly category = 'unavailable' as const;

  constructor(dependency: string, message?: string, details: Record<string, unknown> = {}) {
    super(message ?? `${dependency} is currently unavailable`, { ...details, dependency });
  }
}

/** Narrowing helper for `catch` blocks, which receive `unknown` under strict mode. */
export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}
