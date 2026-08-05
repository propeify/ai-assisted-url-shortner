import { AliasUnavailableError, ValidationError } from '../shared/errors.js';

/**
 * A short code -- the opaque token that identifies a link.
 *
 * Modelled as a value object rather than a bare string so that an unvalidated
 * string can never reach a repository lookup. The type system enforces that
 * every code touching the database has passed shape validation, which closes
 * an injection surface at the type level rather than by convention.
 */

export interface ShortCodePolicy {
  readonly minLength: number;
  readonly maxLength: number;
  readonly reservedCodes: ReadonlySet<string>;
}

/**
 * Permitted characters.
 *
 * Restricted to base62 plus `-` and `_`, which is the URL-safe set that
 * survives copy/paste, QR encoding, and being auto-linked by chat clients
 * without percent-encoding. Anything outside this set is rejected before it
 * reaches a query.
 */
const CODE_PATTERN = /^[A-Za-z0-9_-]+$/;

export class ShortCode {
  /**
   * The code exactly as stored and served.
   *
   * Case is PRESERVED: `aB3xY9k` and `ab3xy9k` are different codes, which is
   * what keeps the full 62-character keyspace available.
   */
  readonly value: string;

  private constructor(value: string) {
    this.value = value;
  }

  /**
   * The uniqueness key.
   *
   * Case-INSENSITIVE, while storage is case-sensitive. The asymmetry is
   * deliberate: it prevents an attacker from registering `PayPal` once
   * `paypal` exists and passing the result off as the legitimate link. The
   * database enforces this with a unique index on `lower(short_code)`.
   */
  get uniquenessKey(): string {
    return this.value.toLowerCase();
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }

  equals(other: ShortCode): boolean {
    return this.uniquenessKey === other.uniquenessKey;
  }

  /**
   * Validate a code arriving from an untrusted source (a redirect request).
   *
   * Cheap and total: shape only, no I/O. Called before any cache or database
   * lookup so that a malformed code costs nothing and cannot be used to probe
   * for behaviour differences.
   */
  static parse(raw: string, policy: ShortCodePolicy): ShortCode {
    if (typeof raw !== 'string') {
      throw new ValidationError('Short code must be a string');
    }

    if (raw.length < policy.minLength || raw.length > policy.maxLength) {
      throw new ValidationError(
        `Short code must be between ${policy.minLength} and ${policy.maxLength} characters`,
        { length: raw.length },
      );
    }

    if (!CODE_PATTERN.test(raw)) {
      throw new ValidationError(
        'Short code may contain only letters, digits, hyphen and underscore',
      );
    }

    return new ShortCode(raw);
  }

  /**
   * Validate a caller-supplied custom alias.
   *
   * Everything `parse` checks, plus the reserved-word denylist. The denylist is
   * applied only here because generated codes are drawn from a random keyspace
   * and are separately checked against it at generation time -- a redirect
   * lookup for a reserved word should 404 normally, not raise a conflict.
   */
  static parseAlias(raw: string, policy: ShortCodePolicy): ShortCode {
    const code = ShortCode.parse(raw, policy);

    if (policy.reservedCodes.has(code.uniquenessKey)) {
      throw new AliasUnavailableError(raw, 'reserved');
    }

    return code;
  }

  /**
   * Wrap a value already known to be valid, e.g. one read back from the
   * database. Skips validation because re-validating trusted storage on every
   * read is pure overhead on the hot path.
   *
   * Only ever call this with data that came from our own persistence layer.
   */
  static fromTrusted(value: string): ShortCode {
    return new ShortCode(value);
  }

  /** Non-throwing variant for hot paths that branch on validity. */
  static isValidShape(raw: string, policy: ShortCodePolicy): boolean {
    return (
      raw.length >= policy.minLength && raw.length <= policy.maxLength && CODE_PATTERN.test(raw)
    );
  }
}
