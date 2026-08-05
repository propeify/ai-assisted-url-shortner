import { LinkGoneError, type LinkGoneReason } from '../shared/errors.js';
import { DestinationUrl } from './DestinationUrl.js';
import { ShortCode } from './ShortCode.js';

/**
 * The Link aggregate.
 *
 * Deliberately immutable. A link's destination cannot be changed after
 * creation (assumption A-6), because a mutable destination is a ready-made
 * phishing mechanism: shorten something benign, get it shared and trusted,
 * then swap the target. Lifecycle transitions therefore return a NEW instance
 * rather than mutating in place, which also makes the cached copy safe to
 * share across requests without defensive copying.
 */

export type LinkStatus = 'active' | 'deleted' | 'disabled';

export interface LinkProps {
  readonly id: string;
  readonly shortCode: ShortCode;
  readonly destination: DestinationUrl;
  readonly ownerId: string;
  readonly status: LinkStatus;
  readonly redirectStatus: 301 | 302 | 307 | 308;
  readonly isCustomAlias: boolean;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly deletedAt: Date | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export class Link {
  readonly id: string;
  readonly shortCode: ShortCode;
  readonly destination: DestinationUrl;
  readonly ownerId: string;
  readonly status: LinkStatus;
  readonly redirectStatus: 301 | 302 | 307 | 308;
  readonly isCustomAlias: boolean;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly deletedAt: Date | null;
  readonly metadata: Readonly<Record<string, string>>;

  constructor(props: LinkProps) {
    this.id = props.id;
    this.shortCode = props.shortCode;
    this.destination = props.destination;
    this.ownerId = props.ownerId;
    this.status = props.status;
    this.redirectStatus = props.redirectStatus;
    this.isCustomAlias = props.isCustomAlias;
    this.createdAt = props.createdAt;
    this.expiresAt = props.expiresAt;
    this.deletedAt = props.deletedAt;
    this.metadata = Object.freeze({ ...props.metadata });
    Object.freeze(this);
  }

  /**
   * Whether the link has passed its expiry.
   *
   * `now` is injected rather than read from the clock so that expiry logic is
   * deterministically testable and so the same instant is used consistently
   * across a single resolution.
   */
  isExpired(now: Date): boolean {
    return this.expiresAt !== null && this.expiresAt.getTime() <= now.getTime();
  }

  isResolvable(now: Date): boolean {
    return this.status === 'active' && !this.isExpired(now);
  }

  /**
   * Why the link cannot be resolved, or `undefined` if it can.
   *
   * Expiry is reported ahead of status so that an expired-then-deleted link
   * reports the reason the caller can act on.
   */
  unresolvableReason(now: Date): LinkGoneReason | undefined {
    if (this.status === 'deleted') return 'deleted';
    if (this.status === 'disabled') return 'disabled';
    if (this.isExpired(now)) return 'expired';
    return undefined;
  }

  /** Throw the appropriate domain error if this link must not be served. */
  assertResolvable(now: Date): void {
    const reason = this.unresolvableReason(now);
    if (reason) throw new LinkGoneError(this.shortCode.value, reason);
  }

  /** Returns a new instance marked deleted. Never mutates. */
  markDeleted(now: Date): Link {
    return new Link({ ...this.toProps(), status: 'deleted', deletedAt: now });
  }

  markDisabled(): Link {
    return new Link({ ...this.toProps(), status: 'disabled' });
  }

  /**
   * Seconds until expiry, or `undefined` if the link never expires.
   *
   * Used to clamp the cache TTL: caching an entry for longer than its own
   * lifetime would keep serving a link that has already expired.
   */
  secondsUntilExpiry(now: Date): number | undefined {
    if (this.expiresAt === null) return undefined;
    const seconds = Math.floor((this.expiresAt.getTime() - now.getTime()) / 1000);
    return seconds > 0 ? seconds : 0;
  }

  private toProps(): LinkProps {
    return {
      id: this.id,
      shortCode: this.shortCode,
      destination: this.destination,
      ownerId: this.ownerId,
      status: this.status,
      redirectStatus: this.redirectStatus,
      isCustomAlias: this.isCustomAlias,
      createdAt: this.createdAt,
      expiresAt: this.expiresAt,
      deletedAt: this.deletedAt,
      metadata: this.metadata,
    };
  }

  /**
   * Compact representation for the cache.
   *
   * Only the fields the redirect path needs. Caching the full aggregate would
   * multiply memory use on the hot path for data no redirect ever reads.
   */
  toCacheEntry(): CachedLink {
    return {
      id: this.id,
      shortCode: this.shortCode.value,
      destination: this.destination.value,
      ownerId: this.ownerId,
      status: this.status,
      redirectStatus: this.redirectStatus,
      expiresAt: this.expiresAt?.toISOString() ?? null,
    };
  }

  static fromCacheEntry(entry: CachedLink): Link {
    return new Link({
      id: entry.id,
      shortCode: ShortCode.fromTrusted(entry.shortCode),
      destination: DestinationUrl.fromTrusted(entry.destination),
      ownerId: entry.ownerId,
      status: entry.status,
      redirectStatus: entry.redirectStatus,
      isCustomAlias: false,
      createdAt: new Date(0),
      expiresAt: entry.expiresAt === null ? null : new Date(entry.expiresAt),
      deletedAt: null,
      metadata: {},
    });
  }
}

/** Wire format for a cached link. Kept flat and JSON-serialisable. */
export interface CachedLink {
  readonly id: string;
  readonly shortCode: string;
  readonly destination: string;
  readonly ownerId: string;
  readonly status: LinkStatus;
  readonly redirectStatus: 301 | 302 | 307 | 308;
  readonly expiresAt: string | null;
}
