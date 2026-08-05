import { describe, expect, it } from 'vitest';

import { ApiKeyHasher, VisitorHasher } from './hashing.js';

const PEPPER = 'p'.repeat(64);
const SECRET = 's'.repeat(64);

describe('ApiKeyHasher', () => {
  const hasher = new ApiKeyHasher(PEPPER, 'usk_');

  it('refuses a pepper too short to be a real secret', () => {
    expect(() => new ApiKeyHasher('short', 'usk_')).toThrow(/at least 32/);
  });

  describe('generate', () => {
    it('produces a prefixed key with its hash and display prefix', () => {
      const { plaintext, hash, keyPrefix } = hasher.generate();
      expect(plaintext.startsWith('usk_')).toBe(true);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(plaintext.startsWith(keyPrefix)).toBe(true);
    });

    it('never repeats a key', () => {
      const keys = new Set(Array.from({ length: 500 }, () => hasher.generate().plaintext));
      expect(keys.size).toBe(500);
    });

    it('exposes far too little in the display prefix to reconstruct the key', () => {
      const { plaintext, keyPrefix } = hasher.generate();
      expect(keyPrefix.length).toBeLessThan(plaintext.length / 2);
    });
  });

  describe('verify', () => {
    it('accepts the matching plaintext', () => {
      const { plaintext, hash } = hasher.generate();
      expect(hasher.verify(plaintext, hash)).toBe(true);
    });

    it('rejects a different key', () => {
      const a = hasher.generate();
      const b = hasher.generate();
      expect(hasher.verify(a.plaintext, b.hash)).toBe(false);
    });

    it('rejects a malformed stored hash without throwing', () => {
      const { plaintext } = hasher.generate();
      expect(hasher.verify(plaintext, 'not-hex')).toBe(false);
      expect(hasher.verify(plaintext, '')).toBe(false);
    });

    it('rejects a hash of the wrong length without throwing', () => {
      /* timingSafeEqual throws on a length mismatch; that exception must not
         escape and become a 500 on the auth path. */
      const { plaintext } = hasher.generate();
      expect(hasher.verify(plaintext, 'abcdef')).toBe(false);
    });

    it('is bound to the pepper', () => {
      /* A database dump alone must not permit offline verification. */
      const { plaintext, hash } = hasher.generate();
      const other = new ApiKeyHasher('q'.repeat(64), 'usk_');
      expect(other.verify(plaintext, hash)).toBe(false);
    });
  });

  describe('looksLikeKey', () => {
    it.each(['', 'nope', 'usk_', 'usk_short', 'Bearer abc'])('rejects %j', (candidate) => {
      expect(hasher.looksLikeKey(candidate)).toBe(false);
    });

    it('accepts a generated key', () => {
      expect(hasher.looksLikeKey(hasher.generate().plaintext)).toBe(true);
    });
  });
});

describe('VisitorHasher', () => {
  const hasher = new VisitorHasher(SECRET, 24);
  const t0 = new Date('2026-08-04T10:00:00Z');

  it('refuses a secret too short', () => {
    expect(() => new VisitorHasher('short', 24)).toThrow(/at least 32/);
  });

  it('is deterministic within a rotation window', () => {
    const a = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0);
    const b = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', new Date('2026-08-04T18:00:00Z'));
    expect(a).toBe(b);
  });

  it('changes when the rotation window advances', () => {
    /* Rotation is the actual privacy control: without it the hash is a stable
       pseudonym that follows a person forever, which is personal data under
       another name. */
    const a = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0);
    const b = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', new Date('2026-08-06T10:00:00Z'));
    expect(a).not.toBe(b);
  });

  it('differs per link for the same visitor', () => {
    /* Prevents correlating one person across links even inside a window. */
    const a = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0);
    const b = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-2', t0);
    expect(a).not.toBe(b);
  });

  it('differs for different IPs and user agents', () => {
    const base = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0);
    expect(hasher.hash('203.0.113.6', 'Mozilla/5.0', 'link-1', t0)).not.toBe(base);
    expect(hasher.hash('203.0.113.5', 'curl/8.0', 'link-1', t0)).not.toBe(base);
  });

  it('is not vulnerable to field-boundary ambiguity', () => {
    /* Without a separator, ("ab","c") and ("a","bc") would hash identically
       and silently merge two distinct visitors into one. */
    const a = hasher.hash('1.1.1.1', 'ab', 'c', t0);
    const b = hasher.hash('1.1.1.1', 'a', 'bc', t0);
    expect(a).not.toBe(b);
  });

  it('does not leak the input IP', () => {
    const hash = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0);
    expect(hash).not.toContain('203');
    expect(hash).not.toContain('113');
  });

  it('produces a compact fixed-width identifier', () => {
    /* One row per click across billions of rows -- width is a real cost. */
    const hash = hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0);
    expect(hash).toHaveLength(22);
    expect(hash).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('is bound to the secret', () => {
    const other = new VisitorHasher('x'.repeat(64), 24);
    expect(other.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0)).not.toBe(
      hasher.hash('203.0.113.5', 'Mozilla/5.0', 'link-1', t0),
    );
  });

  it('reports the current window start', () => {
    const start = hasher.currentWindowStart(t0);
    expect(start.getTime()).toBeLessThanOrEqual(t0.getTime());
    expect(t0.getTime() - start.getTime()).toBeLessThan(24 * 60 * 60 * 1000);
  });
});
