# 0007 — HMAC-SHA256 for API keys, not bcrypt/Argon2

**Status:** Accepted — 2026-08-04

## Context

Write operations authenticate with an API key (FR-14, A-10). Keys must be stored
such that a database dump does not yield working credentials.

The reflex rule is "never use a fast hash for credentials — use bcrypt, scrypt
or Argon2." That rule exists for **human passwords**, which have low entropy and
are drawn from a small, dictionary-shaped distribution. Making each guess
expensive is the only defence.

An API key here is not a password. `ApiKeyHasher.generate()`
(`backend/src/infrastructure/security/hashing.ts`) emits 32 bytes of CSPRNG
output — 256 bits — base64url-encoded behind a `usk_` prefix. There is no
dictionary and no feasible brute force. A slow KDF buys nothing against the
threat it was designed for.

It also costs something concrete. Keys are verified by **lookup**: hash the
presented key, find the row. A salted KDF produces a different digest per row,
so lookup becomes impossible — verification degrades to scanning every key and
running the KDF against each. That converts an O(1) index hit into an O(n)
KDF-bound scan on the authentication path of **every request**.

## Options considered

| Option                              | Lookup    | Offline attack after DB dump                     | Assessment                                                           |
| ----------------------------------- | --------- | ------------------------------------------------ | -------------------------------------------------------------------- |
| Plain SHA-256                        | O(1)      | Possible — attacker can hash guesses freely       | No server-side secret; rejected.                                     |
| bcrypt / Argon2 (per-row salt)       | O(n) scan | Very expensive                                   | Defends a threat that does not apply, at a cost on every request.    |
| bcrypt with a lookup index on a prefix | O(1)-ish | Very expensive                                   | Reintroduces a plaintext-derived index — the prefix becomes a partial oracle, and the design gets subtle for no gain. |
| **HMAC-SHA256 with a server-side pepper** | O(1) | Requires the pepper, which is not in the database | Chosen.                                                              |

## Decision

`HMAC-SHA256(pepper, plaintext)`, hex-encoded, stored in `api_keys.key_hash`
with a unique index (`api_keys_key_hash_key`). The pepper is
`API_KEY_HASH_PEPPER`, required at boot, minimum 32 characters, and rejected if
it still holds its `.env.example` placeholder (`backend/src/config/env.ts`,
`requiredSecret`).

Supporting properties in `hashing.ts`:

- The pepper lives outside the database (env / secret manager), so a table dump
  alone does not permit offline verification of guessed keys.
- `verify()` uses `timingSafeEqual` with an explicit length check first —
  `timingSafeEqual` throws on length mismatch, which would itself be an oracle.
- `looksLikeKey()` is a cheap prefix/length check that rejects junk before any
  hashing or I/O, so unauthenticated noise cannot force database lookups.
- `key_prefix` stores the first 8 base64url characters (48 bits of a 256-bit
  secret) so a user with several keys can tell which to revoke. It is useless
  for reconstruction.
- `PostgresApiKeyRepository.findByHash` never selects `key_hash`; the hash is a
  WHERE predicate only, so it cannot reach a log line or a serialised response.

## Consequences

- Authentication is one indexed lookup, cached for `API_KEY_CACHE_TTL_SECONDS`
  (default 60) in `backend/src/application/auth/AuthenticateApiKey.ts`.
  **That TTL is the revocation window**, not a performance knob.
- Pepper rotation is a real operation, not a config edit: every stored hash is
  derived from it. The dual-pepper procedure is in
  [`docs/04-security-guide.md`](../04-security-guide.md).
- If the key issuance path is ever changed to accept user-chosen keys, this ADR
  must be superseded — the entropy premise disappears and the reflex rule
  becomes correct again.
- Covered by `backend/src/infrastructure/security/hashing.test.ts`.

## References

- FR-14, A-10, §1.6 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- [ADR 0008](0008-no-raw-ip-storage.md) — the other hash in this file, and why the two are kept apart
