import { describe, expect, it } from 'vitest';

import { UnsafeUrlError } from '../shared/errors.js';
import {
  DestinationUrl,
  isPrivateAddress,
  type DnsResolver,
  type UrlPolicy,
} from './DestinationUrl.js';

/**
 * This is the security-critical test suite in the project.
 *
 * Every case below corresponds to a real attack against a URL shortener. A
 * failure here is not a bug, it is a vulnerability, so the suite errs towards
 * over-testing the boundaries.
 */

const policy: UrlPolicy = {
  maxLength: 2048,
  allowedSchemes: new Set(['http', 'https']),
  blockPrivateNetworks: true,
  blockSelfReferencing: true,
  ownHost: 'short.example',
};

const resolverReturning = (addresses: string[]): DnsResolver => ({
  resolve: () => Promise.resolve(addresses),
});

const failingResolver: DnsResolver = {
  resolve: () => Promise.reject(new Error('ENOTFOUND')),
};

describe('DestinationUrl.parse', () => {
  it('accepts an ordinary https URL', () => {
    const url = DestinationUrl.parse('https://example.com/path?a=1', policy);
    expect(url.host).toBe('example.com');
    expect(url.scheme).toBe('https');
  });

  describe('scheme allowlist (stored XSS)', () => {
    it.each([
      'javascript:alert(document.cookie)',
      'JaVaScRiPt:alert(1)',
      'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'ftp://example.com/file',
    ])('rejects %s', (raw) => {
      /* A javascript: destination executes in the victim's origin the moment
         the redirect is followed. */
      expect(() => DestinationUrl.parse(raw, policy)).toThrow(UnsafeUrlError);
    });

    it('reports the scheme as the rejection reason', () => {
      try {
        DestinationUrl.parse('javascript:alert(1)', policy);
        expect.unreachable('should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(UnsafeUrlError);
        expect((error as UnsafeUrlError).reason).toBe('scheme_not_allowed');
      }
    });
  });

  describe('embedded credentials', () => {
    it.each([
      'https://user:pass@evil.example/',
      'https://user@evil.example/',
      'https://paypal.com@evil.example/',
    ])('rejects %s', (raw) => {
      /* The last case is the phishing form: some clients render the string
         before the @ as though it were the host. */
      expect(() => DestinationUrl.parse(raw, policy)).toThrow(
        expect.objectContaining({ reason: 'embedded_credentials' }) as Error,
      );
    });
  });

  describe('malformed input', () => {
    it.each(['', '   ', 'not a url', 'example.com', '//example.com', 'https://'])(
      'rejects %j',
      (raw) => {
        expect(() => DestinationUrl.parse(raw, policy)).toThrow(UnsafeUrlError);
      },
    );
  });

  it('rejects a URL longer than the policy maximum', () => {
    const long = `https://example.com/${'a'.repeat(3000)}`;
    expect(() => DestinationUrl.parse(long, policy)).toThrow(
      expect.objectContaining({ reason: 'too_long' }) as Error,
    );
  });

  it('rejects a link pointing back at this service', () => {
    expect(() => DestinationUrl.parse('https://short.example/abc123', policy)).toThrow(
      expect.objectContaining({ reason: 'self_referencing' }) as Error,
    );
  });

  describe('IP literals (SSRF without DNS)', () => {
    it.each([
      'http://127.0.0.1/',
      'http://127.0.0.1:8080/admin',
      'http://0.0.0.0/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://172.31.255.254/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.64.0.1/',
      'http://[::1]/',
      'http://[fe80::1]/',
      'http://[fc00::1]/',
    ])('rejects %s', (raw) => {
      expect(() => DestinationUrl.parse(raw, policy)).toThrow(
        expect.objectContaining({ reason: 'private_network' }) as Error,
      );
    });

    it('rejects the cloud metadata endpoint specifically', () => {
      /* The canonical SSRF pivot: reaching this endpoint from a trusted
         network yields IAM credentials. */
      expect(() =>
        DestinationUrl.parse(
          'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
          policy,
        ),
      ).toThrow(UnsafeUrlError);
    });

    it.each(['http://8.8.8.8/', 'http://1.1.1.1/', 'https://93.184.216.34/'])(
      'permits public IP literal %s',
      (raw) => {
        expect(() => DestinationUrl.parse(raw, policy)).not.toThrow();
      },
    );
  });

  describe('hostname normalisation', () => {
    it('punycode-encodes a Unicode host', () => {
      /* Normalising before any string comparison prevents a homograph from
         slipping past a later allow/deny check. */
      const url = DestinationUrl.parse('https://münchen.de/', policy);
      expect(url.host).toBe('xn--mnchen-3ya.de');
    });

    it('lowercases the host', () => {
      expect(DestinationUrl.parse('https://EXAMPLE.COM/', policy).host).toBe('example.com');
    });

    it('blocks a self-reference expressed in mixed case', () => {
      expect(() => DestinationUrl.parse('https://SHORT.example/x', policy)).toThrow(
        expect.objectContaining({ reason: 'self_referencing' }) as Error,
      );
    });
  });

  it('permits private addresses when the guard is disabled', () => {
    /* Integration tests need to point at a loopback fixture server. Production
       cannot reach this state -- the config validator refuses to boot. */
    const permissive: UrlPolicy = { ...policy, blockPrivateNetworks: false };
    expect(() => DestinationUrl.parse('http://127.0.0.1:9999/', permissive)).not.toThrow();
  });
});

describe('DestinationUrl.assertResolvesSafely', () => {
  const url = () => DestinationUrl.parse('https://example.com/', policy);

  it('accepts a host resolving only to public addresses', async () => {
    await expect(
      url().assertResolvesSafely(policy, resolverReturning(['93.184.216.34']), 1000),
    ).resolves.toBeUndefined();
  });

  it('rejects a host resolving to a private address', async () => {
    await expect(
      url().assertResolvesSafely(policy, resolverReturning(['10.0.0.5']), 1000),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('rejects when ANY resolved address is private', async () => {
    /* A host with one public and one private A record would otherwise pass
       while remaining usable to reach the private one. */
    await expect(
      url().assertResolvesSafely(policy, resolverReturning(['93.184.216.34', '192.168.1.1']), 1000),
    ).rejects.toThrow(UnsafeUrlError);
  });

  it('fails closed when resolution errors', async () => {
    await expect(url().assertResolvesSafely(policy, failingResolver, 1000)).rejects.toThrow(
      expect.objectContaining({ reason: 'dns_resolution_failed' }) as Error,
    );
  });

  it('fails closed when the host resolves to nothing', async () => {
    await expect(url().assertResolvesSafely(policy, resolverReturning([]), 1000)).rejects.toThrow(
      expect.objectContaining({ reason: 'dns_resolution_failed' }) as Error,
    );
  });

  it('fails closed when resolution exceeds the timeout', async () => {
    /* A hostile authoritative server can hang indefinitely; without a timeout
       that would pin a connection and become a DoS vector. */
    const hanging: DnsResolver = { resolve: () => new Promise<string[]>(() => undefined) };
    await expect(url().assertResolvesSafely(policy, hanging, 20)).rejects.toThrow(
      expect.objectContaining({ reason: 'dns_resolution_failed' }) as Error,
    );
  });

  it('skips resolution for an IP literal, which parse already validated', async () => {
    const literal = DestinationUrl.parse('https://93.184.216.34/', policy);
    let called = false;
    const spy: DnsResolver = {
      resolve: () => {
        called = true;
        return Promise.resolve([]);
      },
    };
    await expect(literal.assertResolvesSafely(policy, spy, 1000)).resolves.toBeUndefined();
    expect(called).toBe(false);
  });

  it('skips resolution entirely when the guard is disabled', async () => {
    const permissive: UrlPolicy = { ...policy, blockPrivateNetworks: false };
    await expect(
      url().assertResolvesSafely(permissive, failingResolver, 1000),
    ).resolves.toBeUndefined();
  });
});

describe('isPrivateAddress', () => {
  it.each([
    ['0.0.0.0', true],
    ['10.255.255.255', true],
    ['127.0.0.1', true],
    ['100.64.0.1', true],
    ['100.127.255.255', true],
    ['169.254.169.254', true],
    ['172.16.0.0', true],
    ['172.31.255.255', true],
    ['192.0.0.1', true],
    ['192.168.255.255', true],
    ['198.18.0.1', true],
    ['224.0.0.1', true],
    ['255.255.255.255', true],
    ['::1', true],
    ['::', true],
    ['fe80::1', true],
    ['fd00::1', true],
    ['ff02::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:10.0.0.1', true],
  ])('classifies %s as private', (address, expected) => {
    expect(isPrivateAddress(address)).toBe(expected);
  });

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '172.15.255.255',
    '172.32.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '192.167.0.1',
    '2606:4700:4700::1111',
  ])('classifies %s as public', (address) => {
    expect(isPrivateAddress(address)).toBe(false);
  });

  it.each(['', 'not-an-address', '999.999.999.999', '10.0.0', 'garbage'])(
    'treats unparseable input %j as private',
    (address) => {
      /* A security control must never report "safe" for input it does not
         understand. */
      expect(isPrivateAddress(address)).toBe(true);
    },
  );

  it('handles an IPv6 zone index', () => {
    expect(isPrivateAddress('fe80::1%eth0')).toBe(true);
  });

  it('is not fooled by boundary values just outside private ranges', () => {
    expect(isPrivateAddress('11.0.0.1')).toBe(false);
    expect(isPrivateAddress('126.255.255.255')).toBe(false);
    expect(isPrivateAddress('128.0.0.1')).toBe(false);
    expect(isPrivateAddress('169.253.255.255')).toBe(false);
    expect(isPrivateAddress('169.255.0.1')).toBe(false);
  });
});
