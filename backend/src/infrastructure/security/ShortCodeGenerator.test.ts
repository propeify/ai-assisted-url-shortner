import { describe, expect, it } from 'vitest';

import { ShortCodeGenerator } from './ShortCodeGenerator.js';

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

describe('ShortCodeGenerator', () => {
  const generator = new ShortCodeGenerator({ alphabet: BASE62, length: 7 });

  describe('construction', () => {
    it.each([
      [{ alphabet: 'a', length: 7 }, /at least 2 characters/],
      [{ alphabet: 'aab', length: 7 }, /duplicate characters/],
      [{ alphabet: BASE62, length: 0 }, /at least 1/],
    ])('rejects invalid options %j', (options, message) => {
      expect(() => new ShortCodeGenerator(options)).toThrow(message);
    });
  });

  it('generates codes of the configured length from the alphabet only', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generator.generate();
      expect(code).toHaveLength(7);
      expect([...code].every((c) => BASE62.includes(c))).toBe(true);
    }
  });

  it('does not repeat across a large sample', () => {
    const codes = new Set(Array.from({ length: 20_000 }, () => generator.generate()));
    expect(codes.size).toBe(20_000);
  });

  describe('unpredictability', () => {
    it('is not sequential', () => {
      /* Sequential codes let anyone enumerate the entire corpus and read
         other tenants' links. This is a security property, not aesthetics. */
      const codes = Array.from({ length: 50 }, () => generator.generate());
      const sorted = [...codes].sort();
      expect(codes).not.toEqual(sorted);
    });

    it('does not share long prefixes between consecutive codes', () => {
      let maxShared = 0;
      let previous = generator.generate();
      for (let i = 0; i < 500; i += 1) {
        const current = generator.generate();
        let shared = 0;
        while (shared < 7 && current[shared] === previous[shared]) shared += 1;
        maxShared = Math.max(maxShared, shared);
        previous = current;
      }
      /* A timestamp- or counter-derived generator would show long stable
         prefixes; random ones essentially never share more than a few. */
      expect(maxShared).toBeLessThanOrEqual(4);
    });
  });

  describe('uniformity', () => {
    it('distributes characters roughly evenly across the alphabet', () => {
      /* A biased generator (the classic Math.floor(Math.random() * n) modulo
         bias) shrinks the effective keyspace and brings collisions forward. */
      const counts = new Map<string, number>();
      const samples = 40_000;
      for (let i = 0; i < samples; i += 1) {
        for (const char of generator.generate()) {
          counts.set(char, (counts.get(char) ?? 0) + 1);
        }
      }

      expect(counts.size).toBe(BASE62.length);

      const total = samples * 7;
      const expected = total / BASE62.length;
      for (const [char, count] of counts) {
        const deviation = Math.abs(count - expected) / expected;
        expect(
          deviation,
          `character "${char}" deviates ${(deviation * 100).toFixed(1)}%`,
        ).toBeLessThan(0.12);
      }
    });

    it('uses every position independently', () => {
      /* Guards against a generator that varies only its last characters. */
      const perPosition = Array.from({ length: 7 }, () => new Set<string>());
      for (let i = 0; i < 2000; i += 1) {
        const code = generator.generate();
        for (let p = 0; p < 7; p += 1) perPosition[p]!.add(code[p]!);
      }
      for (const distinct of perPosition) {
        expect(distinct.size).toBeGreaterThan(50);
      }
    });
  });

  describe('keyspace analysis', () => {
    const CORPUS = 100_000_000; // NFR-6 design target

    it('reports the configured keyspace', () => {
      expect(generator.keyspaceSize).toBe(Math.pow(62, 7));
      expect(generator.keyspaceSize).toBeGreaterThan(3.5e12);
    });

    it('reports an EFFECTIVE keyspace 45x smaller, because uniqueness is case-insensitive', () => {
      /* The flaw a backward-compatibility test exposed: generating from 62
         characters buys nothing when `lower(short_code)` is the unique index.
         The advertised entropy is not the delivered entropy. */
      expect(generator.effectiveKeyspaceSize).toBe(Math.pow(36, 7));
      expect(generator.keyspaceSize / generator.effectiveKeyspaceSize).toBeCloseTo(45, 0);
    });

    it('confirms collisions are CERTAIN at the design corpus size', () => {
      /* This test documents a correction to the original capacity reasoning.
         The intuitive argument -- "0.003% occupancy, so collisions are
         negligible" -- is wrong. By the birthday bound, collisions become
         likely at ~sqrt(N) codes, which is about 1.88M links, not 100M.
         At the design corpus the probability is indistinguishable from 1.

         The design survives this because collisions are caught by the unique
         constraint and retried, not because they do not occur. */
      expect(generator.collisionProbability(CORPUS)).toBeCloseTo(1, 6);
    });

    it('places the birthday threshold around 330k links', () => {
      /* Uses the EFFECTIVE (case-insensitive) keyspace of 36^7, not the
         nominal 62^7 -- see effectiveKeyspaceSize. */
      expect(generator.birthdayThreshold).toBeGreaterThan(3.0e5);
      expect(generator.birthdayThreshold).toBeLessThan(3.6e5);
      /* Two orders of magnitude below the design corpus -- which is exactly
         why the aggregate figure is the wrong one to design against. */
      expect(generator.birthdayThreshold).toBeLessThan(CORPUS / 10);
    });

    it('keeps a SINGLE generation attempt very unlikely to collide', () => {
      /* This is the number that actually governs the creation path: it is the
         per-attempt retry probability. */
      expect(generator.occupancyRatio(CORPUS)).toBeLessThan(1e-2);
      expect(generator.occupancyRatio(CORPUS)).toBeCloseTo(1.276e-3, 5);
    });

    it('makes exhausting the retry budget effectively impossible', () => {
      /* With SHORT_CODE_MAX_RETRIES=5, a hard failure requires five
         consecutive collisions. */
      expect(generator.exhaustionProbability(CORPUS, 5)).toBeLessThan(1e-13);
    });

    it('returns zero collision probability below two codes', () => {
      expect(generator.collisionProbability(0)).toBe(0);
      expect(generator.collisionProbability(1)).toBe(0);
    });

    it('does not underflow to a misleading zero at large n', () => {
      /* Computed via the exponential form precisely so this stays meaningful
         instead of collapsing to 0 through repeated multiplication. */
      expect(generator.collisionProbability(1_000_000_000)).toBeGreaterThan(0.99);
    });

    it('shows a shorter code to be inadequate at scale', () => {
      /* Documents why 7 was chosen. At length 4 the retry rate alone becomes
         operationally significant. */
      const short = new ShortCodeGenerator({ alphabet: BASE62, length: 4 });
      expect(short.occupancyRatio(1_000_000)).toBeGreaterThan(0.05);
      expect(short.exhaustionProbability(1_000_000, 5)).toBeGreaterThan(1e-8);
    });
  });
});
