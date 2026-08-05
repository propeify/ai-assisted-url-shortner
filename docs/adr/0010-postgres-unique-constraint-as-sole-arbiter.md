# 0010 — The PostgreSQL unique constraint is the sole arbiter of code uniqueness

**Status:** Accepted — 2026-08-04

## Context

Two situations produce a contested short code:

- A generated code collides with an existing one. Rare per attempt
  (2.84×10⁻⁵), certain in aggregate — see
  [ADR 0004](0004-opaque-random-short-codes.md).
- Two callers request the same custom alias concurrently.

The instinctive implementation is check-then-write:

```
SELECT 1 FROM links WHERE lower(short_code) = $1;   -- free?
INSERT INTO links (...);                            -- take it
```

This is a TOCTOU race. Two concurrent requests both observe the code as free,
both insert, and one gets a constraint violation anyway — except now it arrives
as an unhandled driver error and surfaces to the caller as a **500** rather than
a clean **409**. The check has not prevented the race; it has only made the
failure worse and less honest.

Serialising creation through application-level locking (advisory lock, Redis
lock, mutex) would work and would make link creation depend on a lock service
that Tier 1 does not otherwise need — and on Redis, which the architecture
assumes may be absent.

## Options considered

| Option                                     | Race-free | Failure mode                                     | Assessment                                              |
| ------------------------------------------ | --------- | ------------------------------------------------ | -------------------------------------------------------- |
| `SELECT` then `INSERT`                      | No        | 500 under concurrency                            | Rejected.                                                |
| `SELECT ... FOR UPDATE` on a lock row       | Yes       | Serialises all creation on one row               | Turns a 20-RPS write path into a queue behind one lock.  |
| Redis distributed lock                      | Mostly    | Depends on Redis; lock expiry edge cases         | Adds a dependency the write path does not need.          |
| Serializable isolation                      | Yes       | Serialisation failures require a retry loop anyway | Same retry loop, more contention, more surprise.       |
| **`INSERT ... ON CONFLICT DO NOTHING RETURNING`** | Yes | Empty result set = "taken"                    | One statement, no lock, no error path.                   |

## Decision

The unique index is the only mechanism that decides who owns a code:

```sql
CREATE UNIQUE INDEX links_short_code_lower_key ON links (lower(short_code));
```

(`backend/src/infrastructure/db/migrations/001_initial_schema.sql`)

Creation uses a single statement whose empty result *is* the conflict signal —
`PostgresLinkRepository.insertIfCodeAvailable`:

```sql
INSERT INTO links (...) VALUES (...)
ON CONFLICT DO NOTHING
RETURNING ...
```

`null` means the code is taken. No exception is thrown, no error string is
parsed, and there is no window between checking and taking.

`CreateLinkService` (`backend/src/application/links/CreateLinkService.ts`)
handles the two cases differently, and the asymmetry is deliberate:

| Case            | On conflict                                                      |
| --------------- | ---------------------------------------------------------------- |
| Generated code  | Retry up to `SHORT_CODE_MAX_RETRIES` (5), then fail loud with `CODE_GENERATION_EXHAUSTED` |
| Custom alias    | **No retry** — `409 ALIAS_UNAVAILABLE`. The caller asked for a specific string; substituting another silently would be surprising. |

**The index is case-insensitive while storage is case-sensitive.** That
asymmetry is a security control: it preserves the full 62-character keyspace
while preventing an attacker registering `PayPal` once `paypal` exists and
passing the result off as the legitimate link (A-7). `findByCode` queries
`lower(short_code) = $1` so the planner uses this index rather than falling back
to a sequential scan on a 100M-row table.

The same principle is applied to authorization: `softDelete` and `revoke` put
`owner_id = $2` in the `WHERE` clause of the write itself, rather than checking
ownership in a preceding query. The check cannot be bypassed and cannot be
forgotten on one code path out of five.

## Consequences

- Concurrent creation is correct without any lock, and correctness does not
  depend on Redis or on application code ordering.
- Exhausting the retry budget fails loudly rather than widening the search or
  overwriting — reassigning a live code would silently redirect existing traffic
  elsewhere.
- `code_generation_retries_total` becomes a direct measurement of keyspace
  occupancy, which is the early-warning signal for code-length growth.
- The `409` path is only reachable for custom aliases, which makes the API
  semantics predictable for integrators.
- Any future write path that introduces a code must use the same statement
  shape. This is a checklist item in [`CONTRIBUTING.md`](../../CONTRIBUTING.md).

## References

- TR-4, A-7, §1.4 edge cases in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- [ADR 0004](0004-opaque-random-short-codes.md)
