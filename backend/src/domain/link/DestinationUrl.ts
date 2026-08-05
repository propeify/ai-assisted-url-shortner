import { UnsafeUrlError } from '../shared/errors.js';

/**
 * A validated destination URL.
 *
 * This is the ingress safety boundary, and it is the most security-sensitive
 * type in the system. An unguarded URL shortener is not merely a convenience
 * with a bug -- it is a weapon:
 *
 *   SSRF        Shorten `http://169.254.169.254/latest/meta-data/iam/...` and
 *               any server-side consumer that follows the link exfiltrates
 *               cloud instance credentials. The shortener launders the request
 *               through its own trusted-looking domain.
 *
 *   Stored XSS  A `javascript:` destination executes in the victim's origin
 *               the moment the redirect is followed.
 *
 *   Credential  `https://user:pass@evil.example` renders in some clients as
 *   confusion   though the host were `user`, enabling convincing phishing.
 *
 * Validation is split in two, because the two halves have very different
 * costs:
 *
 *   `parse`     Synchronous, no I/O. Shape, scheme, length, credentials.
 *   `assertResolvesSafely`  Asynchronous DNS resolution, run only after the
 *               cheap checks pass, so malformed input never costs a lookup.
 *
 * Note the deliberate limit documented on `assertResolvesSafely`: DNS-level
 * validation cannot fully close the rebinding window. See that method.
 */

export interface UrlPolicy {
  readonly maxLength: number;
  readonly allowedSchemes: ReadonlySet<string>;
  readonly blockPrivateNetworks: boolean;
  readonly blockSelfReferencing: boolean;
  /** Host of this service, used to reject self-referencing links. */
  readonly ownHost: string;
}

export class DestinationUrl {
  /**
   * The normalised absolute URL.
   *
   * Normalisation matters for security, not tidiness: the host is punycode-
   * encoded so that a Unicode homograph cannot slip past a later string
   * comparison against an allow/deny list.
   */
  readonly value: string;

  /** Punycode-normalised, lowercased hostname. */
  readonly host: string;

  readonly scheme: string;

  private constructor(value: string, host: string, scheme: string) {
    this.value = value;
    this.host = host;
    this.scheme = scheme;
  }

  toString(): string {
    return this.value;
  }

  toJSON(): string {
    return this.value;
  }

  /**
   * Synchronous validation. No network I/O.
   */
  static parse(raw: string, policy: UrlPolicy): DestinationUrl {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new UnsafeUrlError('malformed', 'Destination URL is required');
    }

    const trimmed = raw.trim();

    /* Length is checked FIRST, before parsing. A multi-megabyte string can
       make URL parsing and any subsequent regex expensive; rejecting on length
       makes that a non-issue. */
    if (trimmed.length > policy.maxLength) {
      throw new UnsafeUrlError(
        'too_long',
        `Destination URL exceeds the maximum of ${policy.maxLength} characters`,
        { length: trimmed.length, maxLength: policy.maxLength },
      );
    }

    let parsed: URL;
    try {
      /* WHATWG URL applies IDNA/punycode normalisation to the hostname during
         construction, which is exactly the normalisation the checks below
         depend on. */
      parsed = new URL(trimmed);
    } catch {
      throw new UnsafeUrlError(
        'malformed',
        'Destination must be a valid absolute URL including a scheme',
      );
    }

    /* `URL` keeps the trailing colon: "https:". */
    const scheme = parsed.protocol.slice(0, -1).toLowerCase();

    if (!policy.allowedSchemes.has(scheme)) {
      throw new UnsafeUrlError(
        'scheme_not_allowed',
        `Scheme "${scheme}" is not permitted. Allowed: ${[...policy.allowedSchemes].join(', ')}`,
        { scheme },
      );
    }

    /* Reject embedded credentials. Beyond the phishing risk, storing them
       would place third-party secrets in our database and our logs. */
    if (parsed.username !== '' || parsed.password !== '') {
      throw new UnsafeUrlError(
        'embedded_credentials',
        'Destination URL must not contain embedded credentials',
      );
    }

    const host = parsed.hostname.toLowerCase();

    if (host === '') {
      throw new UnsafeUrlError('malformed', 'Destination URL must include a host');
    }

    /* A link pointing back at this service creates a redirect loop, and a
       chain of them is an amplification vector against our own infrastructure. */
    if (policy.blockSelfReferencing && host === policy.ownHost.toLowerCase()) {
      throw new UnsafeUrlError(
        'self_referencing',
        'Destination URL must not point back at this service',
        { host },
      );
    }

    /* Literal IP destinations are checked here without DNS, since there is
       nothing to resolve. Hostnames are checked in `assertResolvesSafely`. */
    if (policy.blockPrivateNetworks) {
      const literal = stripIpv6Brackets(host);
      if (isIpLiteral(literal) && isPrivateAddress(literal)) {
        throw new UnsafeUrlError(
          'private_network',
          'Destination URL must not target a private or reserved network',
          { host },
        );
      }
    }

    return new DestinationUrl(parsed.toString(), host, scheme);
  }

  /**
   * Resolve the hostname and reject private, loopback, link-local, and cloud
   * metadata addresses.
   *
   * KNOWN LIMITATION -- DNS rebinding.
   * This check resolves the name at creation time. An attacker controlling the
   * authoritative DNS server can return a public address now and a private one
   * later (a short-TTL flip), so a name that passes here can still point
   * inward when a consumer eventually follows the link. Closing that fully
   * requires pinning the validated IP and enforcing it at connection time,
   * which is only possible in the component that actually makes the request --
   * and this service never fetches destinations, it only redirects to them.
   *
   * The check is therefore a strong filter against opportunistic abuse, not a
   * complete defence, and it is documented as such rather than overstated. The
   * residual risk is recorded in the risk register as TR-5.
   *
   * @param resolver Injected so tests can exercise every branch without DNS.
   */
  async assertResolvesSafely(
    policy: UrlPolicy,
    resolver: DnsResolver,
    timeoutMs: number,
  ): Promise<void> {
    if (!policy.blockPrivateNetworks) return;

    const bare = stripIpv6Brackets(this.host);

    /* Already validated synchronously in `parse`. */
    if (isIpLiteral(bare)) return;

    let addresses: string[];
    try {
      addresses = await withTimeout(resolver.resolve(this.host), timeoutMs);
    } catch (error) {
      /* Fail CLOSED. An unresolvable host is either a typo or a deliberate
         attempt to defeat the check by making resolution unreliable; neither
         is worth accepting. */
      throw new UnsafeUrlError('dns_resolution_failed', `Could not resolve host "${this.host}"`, {
        host: this.host,
        cause: error instanceof Error ? error.message : 'unknown',
      });
    }

    if (addresses.length === 0) {
      throw new UnsafeUrlError(
        'dns_resolution_failed',
        `Host "${this.host}" did not resolve to any address`,
        { host: this.host },
      );
    }

    /* EVERY resolved address must be safe, not merely the first. A host with
       one public and one private A record would otherwise pass while still
       being usable to reach the private one. */
    for (const address of addresses) {
      if (isPrivateAddress(address)) {
        throw new UnsafeUrlError(
          'private_network',
          `Host "${this.host}" resolves to a private or reserved address`,
          { host: this.host },
        );
      }
    }
  }

  /** Wrap a value already validated and persisted. */
  static fromTrusted(value: string): DestinationUrl {
    const parsed = new URL(value);
    return new DestinationUrl(value, parsed.hostname.toLowerCase(), parsed.protocol.slice(0, -1));
  }
}

/* -------------------------------------------------------------------------- */
/* DNS port                                                                    */
/* -------------------------------------------------------------------------- */

export interface DnsResolver {
  /** Resolve a hostname to every A and AAAA address. */
  resolve(hostname: string): Promise<string[]>;
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${ms}ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------------- */
/* Address classification                                                      */
/*                                                                            */
/* Implemented directly rather than pulled from a dependency: this is the      */
/* highest-severity control in the system, it is a few dozen lines, and every  */
/* branch is covered by tests. A supply-chain compromise of a transitive       */
/* "is-private-ip" package would silently disable the SSRF guard.              */
/* -------------------------------------------------------------------------- */

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export function isIpLiteral(host: string): boolean {
  return IPV4_PATTERN.test(host) || host.includes(':');
}

function parseIpv4(address: string): [number, number, number, number] | undefined {
  const match = IPV4_PATTERN.exec(address);
  if (!match) return undefined;

  const octets = match.slice(1, 5).map((o) => Number.parseInt(o, 10));
  if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return undefined;

  return octets as [number, number, number, number];
}

/**
 * True for any address that must not be reachable through a shortened link.
 *
 * Covers RFC 1918 private ranges, loopback, link-local (which includes the
 * cloud metadata endpoint at 169.254.169.254), CGNAT, multicast, broadcast,
 * and the IPv6 equivalents including IPv4-mapped forms.
 */
export function isPrivateAddress(address: string): boolean {
  const normalised = stripIpv6Brackets(address.trim().toLowerCase());

  const v4 = parseIpv4(normalised);
  if (v4) return isPrivateIpv4(v4);

  if (normalised.includes(':')) return isPrivateIpv6(normalised);

  /* Not a recognisable address. Treated as unsafe: this function is a security
     control, and an unparseable input must never be reported as safe. */
  return true;
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;

  if (a === 0) return true; // 0.0.0.0/8      "this network"
  if (a === 10) return true; // 10.0.0.0/8     RFC 1918
  if (a === 127) return true; // 127.0.0.0/8    loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10  CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12  RFC 1918
  if (a === 192 && b === 0) return true; // 192.0.0.0/24   IETF protocol assignments
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15  benchmarking
  if (a >= 224) return true; // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255

  return false;
}

function isPrivateIpv6(address: string): boolean {
  /* Strip any zone index: fe80::1%eth0 */
  const bare = address.split('%')[0] ?? address;

  if (bare === '::' || bare === '::1') return true; // unspecified, loopback

  /* IPv4-mapped (::ffff:10.0.0.1) and IPv4-compatible forms must be unwrapped
     and re-checked, or 127.0.0.1 reaches the network wrapped in IPv6. */
  const mapped = /^::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(bare);
  if (mapped?.[1]) {
    const v4 = parseIpv4(mapped[1]);
    return v4 ? isPrivateIpv4(v4) : true;
  }

  /* Some resolvers emit the mapped form in hex: ::ffff:7f00:1 */
  if (bare.startsWith('::ffff:')) return true;

  const firstHextet = bare.split(':')[0] ?? '';

  if (firstHextet.startsWith('fe8') || firstHextet.startsWith('fe9')) return true; // fe80::/10
  if (firstHextet.startsWith('fea') || firstHextet.startsWith('feb')) return true; // link-local
  if (firstHextet.startsWith('fc') || firstHextet.startsWith('fd')) return true; // fc00::/7 ULA
  if (firstHextet.startsWith('ff')) return true; // ff00::/8 multicast

  return false;
}
