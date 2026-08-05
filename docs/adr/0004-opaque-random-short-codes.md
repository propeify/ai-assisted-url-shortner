# 0004 — Opaque random short codes

**Status:** Accepted — 2026-08-04

## Context

Short codes must be short, unique, and cheap to generate. The default textbook
answer is a base62 encoding of a monotonic counter or database sequence.

That answer ships a data breach. Sequential codes let anyone walk the corpus:
increment the code, follow the redirect, and read every link every tenant has
created. Short links routinely carry password resets, invoices, signed document
URLs and private drafts. **Enumerability is not an aesthetic concern; it is the
security property of the identifier** (recorded as A-8 and in §1.6 of the
requirements analysis).

The competing pressure is collision handling: random codes collide, sequential
ones do not.

## Options considered

| Option                                       | Enumerable | Collisions | Assessment                                                                 |
| -------------------------------------------- | ---------- | ---------- | -------------------------------------------------------------------------- |
| base62 of a database sequence                 | Yes        | None       | Full corpus enumeration. Rejected on security grounds alone.               |
| Hash of the destination URL, truncated        | No         | Yes        | Makes the same URL always produce the same code, which leaks that a URL has been shortened before and breaks per-campaign codes (A-4). |
| Encrypted/permuted counter (Feistel, Hashids) | No         | None       | Attractive: no collisions and no enumeration. Adds a keyed permutation whose key becomes a new secret to rotate, and whose compromise retroactively re-enumerates everything. |
| **CSPRNG-random code over a fixed alphabet**  | No         | Yes        | Collisions must be handled — which the database already does correctly ([ADR 0010](0010-postgres-unique-constraint-as-sole-arbiter.md)). |

## Decision

Codes are drawn uniformly from a 62-character alphabet, 7 characters long, using
`crypto.randomInt` — implemented in
`backend/src/infrastructure/security/ShortCodeGenerator.ts`. Configuration:
`SHORT_CODE_ALPHABET`, `SHORT_CODE_LENGTH`, `SHORT_CODE_MAX_RETRIES`.

`Math.random` is rejected for two independent reasons: it is predictable from a
handful of outputs, and `Math.floor(Math.random() * n)` is not uniform over an
arbitrary modulus — it biases toward lower indices, which shrinks the effective
keyspace.

### The capacity analysis, corrected

The intuitive justification for 7 characters is: 100M links in a 3.5×10¹²
keyspace is 0.0028% occupancy, therefore collisions are negligible.
**That reasoning is wrong**, and it was wrong in the Phase-1 analysis before it
was corrected here.

By the birthday bound, a collision becomes more likely than not at
√(2N ln 2) ≈ **1.88 million** generated codes — not 100 million. At the design
corpus the probability that at least one collision has occurred is
indistinguishable from 1. Collisions will happen thousands of times.

What is actually negligible is a different quantity: the probability that a
**single generation attempt** hits a code already taken, which equals the
occupancy ratio.

| Quantity                                        | Value at 100M links |
| ----------------------------------------------- | ------------------- |
| Keyspace (62⁷)                                  | 3.52×10¹²           |
| Birthday threshold (collision more likely than not) | ~1.88×10⁶       |
| P(at least one collision has occurred)          | ≈ 1                 |
| P(a single attempt collides) = occupancy        | 2.84×10⁻⁵           |
| Expected retries per creation                   | 0.000028            |
| P(exhausting the 5-attempt budget)              | 1.8×10⁻²³           |

**The design is correct because of the unique constraint plus bounded retry, not
because the keyspace avoids collisions — which it does not.** Both figures are
exposed as separate methods (`occupancyRatio`, `collisionProbability`,
`birthdayThreshold`, `exhaustionProbability`) precisely because conflating them
is the mistake this record exists to prevent.

## Consequences

- Codes cannot be enumerated; guessing one is a 3.5×10¹² search per attempt,
  and the negative cache plus per-IP limits make scanning expensive.
- Creation involves a retry loop. `code_generation_retries_total` is the
  leading indicator that the keyspace is filling; `code_generation_exhausted_total`
  is a hard failure and pages.
- Codes carry no ordering information, so nothing can infer creation order or
  corpus size from a code.
- Growing `SHORT_CODE_LENGTH` is backward compatible (old codes keep working,
  the shape regex allows 1–64 characters) — this is the seam exercised by the
  brownfield scenario in [`docs/09-scenarios.md`](../09-scenarios.md).
- Verified by `backend/src/infrastructure/security/ShortCodeGenerator.test.ts`,
  part of the 217 passing backend unit tests.

## References

- A-8, NFR-12, TR-4 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- [ADR 0010](0010-postgres-unique-constraint-as-sole-arbiter.md)
