import { randomUUID } from 'node:crypto';

import {
  DestinationUrl,
  type DnsResolver,
  type UrlPolicy,
} from '../../domain/link/DestinationUrl.js';
import type { Link } from '../../domain/link/Link.js';
import type { LinkRepository } from '../../domain/link/LinkRepository.js';
import { ShortCode, type ShortCodePolicy } from '../../domain/link/ShortCode.js';
import {
  AliasUnavailableError,
  CodeGenerationExhaustedError,
  UnsafeUrlError,
  ValidationError,
} from '../../domain/shared/errors.js';
import type { TieredLinkCache } from '../../infrastructure/cache/TieredLinkCache.js';
import type { Metrics } from '../../infrastructure/observability/metrics.js';
import type { ShortCodeGenerator } from '../../infrastructure/security/ShortCodeGenerator.js';

export interface CreateLinkCommand {
  readonly destinationUrl: string;
  readonly ownerId: string;
  readonly customAlias?: string | undefined;
  readonly expiresAt?: Date | undefined;
  readonly redirectStatus?: 301 | 302 | 307 | 308 | undefined;
  readonly metadata?: Record<string, string> | undefined;
}

export interface CreateLinkDependencies {
  readonly links: LinkRepository;
  readonly cache: TieredLinkCache;
  readonly generator: ShortCodeGenerator;
  readonly dnsResolver: DnsResolver;
  readonly metrics: Metrics;
  readonly urlPolicy: UrlPolicy;
  readonly codePolicy: ShortCodePolicy;
  readonly maxRetries: number;
  readonly dnsTimeoutMs: number;
  readonly defaultRedirectStatus: 301 | 302 | 307 | 308;
  readonly now: () => Date;
}

/**
 * Link creation (Tier 1).
 *
 * Ordering here is deliberate and is a security property in its own right:
 *
 *   1. Cheap synchronous validation  -- no I/O, rejects most bad input
 *   2. Alias/reserved-word checks    -- no I/O
 *   3. DNS resolution for SSRF       -- network, so it runs LAST among checks
 *   4. Insert with bounded retry     -- database
 *
 * Running DNS before the cheap checks would let an attacker force a resolution
 * per request with trivially malformed input, turning this endpoint into a DNS
 * amplification vector against arbitrary nameservers.
 */
export class CreateLinkService {
  constructor(private readonly deps: CreateLinkDependencies) {}

  async execute(command: CreateLinkCommand): Promise<Link> {
    const now = this.deps.now();

    /* --- 1. Destination validation (synchronous) --- */
    let destination: DestinationUrl;
    try {
      destination = DestinationUrl.parse(command.destinationUrl, this.deps.urlPolicy);
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        this.deps.metrics.urlRejected.inc({ reason: error.reason });
      }
      throw error;
    }

    /* --- 2. Expiry sanity --- */
    if (command.expiresAt !== undefined && command.expiresAt.getTime() <= now.getTime()) {
      throw new ValidationError('expiresAt must be in the future', {
        expiresAt: command.expiresAt.toISOString(),
      });
    }

    /* --- 3. SSRF check (network I/O, deliberately last) --- */
    try {
      await destination.assertResolvesSafely(
        this.deps.urlPolicy,
        this.deps.dnsResolver,
        this.deps.dnsTimeoutMs,
      );
    } catch (error) {
      if (error instanceof UnsafeUrlError) {
        this.deps.metrics.urlRejected.inc({ reason: error.reason });
      }
      throw error;
    }

    /* --- 4. Persist --- */
    const link =
      command.customAlias !== undefined
        ? await this.insertWithAlias(command, destination, now)
        : await this.insertWithGeneratedCode(command, destination, now);

    this.deps.metrics.linksCreated.inc({
      alias_type: command.customAlias !== undefined ? 'custom' : 'generated',
    });

    /* Write-through so the link is immediately resolvable from cache. Failure
       here is not fatal -- the next redirect simply reads through. */
    await this.deps.cache.set(
      link.shortCode.value,
      link.toCacheEntry(),
      link.secondsUntilExpiry(now),
    );

    return link;
  }

  private async insertWithAlias(
    command: CreateLinkCommand,
    destination: DestinationUrl,
    _now: Date,
  ): Promise<Link> {
    /* Throws AliasUnavailableError('reserved') for denylisted words. */
    const code = ShortCode.parseAlias(command.customAlias!, this.deps.codePolicy);

    const link = await this.deps.links.insertIfCodeAvailable({
      id: randomUUID(),
      shortCode: code,
      destination: destination.value,
      ownerId: command.ownerId,
      redirectStatus: command.redirectStatus ?? this.deps.defaultRedirectStatus,
      isCustomAlias: true,
      expiresAt: command.expiresAt ?? null,
      metadata: command.metadata ?? {},
    });

    if (link === null) {
      /* The constraint rejected it: someone else holds this alias. A custom
         alias is NOT retried -- the caller asked for a specific string and
         silently substituting another would be surprising. */
      throw new AliasUnavailableError(command.customAlias!, 'taken');
    }

    return link;
  }

  /**
   * Generate a code, retrying on collision.
   *
   * The retry loop is the mechanism that makes the keyspace analysis work.
   * Collisions across the corpus are CERTAIN at scale (see ShortCodeGenerator);
   * what makes that harmless is that each individual attempt collides with
   * probability ~2.8e-5, so the loop essentially never runs twice.
   */
  private async insertWithGeneratedCode(
    command: CreateLinkCommand,
    destination: DestinationUrl,
    _now: Date,
  ): Promise<Link> {
    for (let attempt = 0; attempt < this.deps.maxRetries; attempt += 1) {
      const candidate = this.deps.generator.generate();

      /* Skip a generated code that collides with a reserved route. Astronomically
         unlikely, but a redirect shadowing /health would be a genuinely
         confusing outage. */
      if (this.deps.codePolicy.reservedCodes.has(candidate.toLowerCase())) continue;

      const link = await this.deps.links.insertIfCodeAvailable({
        id: randomUUID(),
        shortCode: ShortCode.fromTrusted(candidate),
        destination: destination.value,
        ownerId: command.ownerId,
        redirectStatus: command.redirectStatus ?? this.deps.defaultRedirectStatus,
        isCustomAlias: false,
        expiresAt: command.expiresAt ?? null,
        metadata: command.metadata ?? {},
      });

      if (link !== null) return link;

      this.deps.metrics.codeGenerationRetries.inc();
    }

    /* Fail loudly. Widening the search or overwriting would risk reassigning a
       code already in use, silently redirecting existing traffic elsewhere. */
    this.deps.metrics.codeGenerationExhausted.inc();
    throw new CodeGenerationExhaustedError(this.deps.maxRetries);
  }
}
