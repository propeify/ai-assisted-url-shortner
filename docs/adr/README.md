# Architecture Decision Records

One record per irreversible choice. Format is fixed: **Context / Options
considered / Decision / Consequences / Status**.

An ADR is written when reversing the decision would require a data migration, a
breaking API change, or a change to the security posture. Everything else is a
code comment. See [0001](0001-record-architecture-decisions.md) for the rule and
the amendment policy.

| #    | Decision                                                                              | Status   | Primary code                                                        |
| ---- | ------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------- |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions                        | Accepted | `docs/adr/`                                                         |
| [0002](0002-tiered-reliability-and-graded-degradation.md) | Tiered reliability, graded degradation   | Accepted | `backend/src/infrastructure/cache/TieredLinkCache.ts`               |
| [0003](0003-analytics-is-lossy-under-duress.md) | Analytics is lossy under duress                    | Accepted | `backend/src/application/analytics/ClickRecorder.ts`                |
| [0004](0004-opaque-random-short-codes.md) | Opaque random short codes                                | Accepted | `backend/src/infrastructure/security/ShortCodeGenerator.ts`         |
| [0005](0005-immutable-link-destinations.md) | Immutable link destinations                            | Accepted | `backend/src/infrastructure/db/migrations/001_initial_schema.sql`   |
| [0006](0006-302-not-301-default.md) | 302 is the default redirect status                             | Accepted | `backend/src/config/env.ts`                                         |
| [0007](0007-hmac-not-bcrypt-for-api-keys.md) | HMAC-SHA256 for API keys, not a KDF                   | Accepted | `backend/src/infrastructure/security/hashing.ts`                    |
| [0008](0008-no-raw-ip-storage.md) | No raw IP storage; rotating visitor hash                         | Accepted | `backend/src/infrastructure/security/hashing.ts`                    |
| [0009](0009-no-message-broker-in-v1.md) | No message broker in v1                                    | Accepted | `backend/src/application/analytics/ClickRecorder.ts`                |
| [0010](0010-postgres-unique-constraint-as-sole-arbiter.md) | Unique constraint is the sole arbiter    | Accepted | `backend/src/infrastructure/db/PostgresLinkRepository.ts`           |
| [0011](0011-drop-react-router.md) | Drop react-router-dom                                            | Accepted | `frontend/src/App.tsx`                                              |
| [0012](0012-keyset-not-offset-pagination.md) | Keyset pagination, not OFFSET                          | Accepted | `backend/src/infrastructure/db/PostgresLinkRepository.ts`           |

## Reading order

If you read only three: [0002](0002-tiered-reliability-and-graded-degradation.md)
is the architecture, [0004](0004-opaque-random-short-codes.md) contains the
corrected capacity analysis, and [0003](0003-analytics-is-lossy-under-duress.md)
is the trade-off that most often reads as a bug to a new reader.
