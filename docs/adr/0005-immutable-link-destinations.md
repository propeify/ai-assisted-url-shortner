# 0005 — Immutable link destinations

**Status:** Accepted — 2026-08-04

## Context

"Edit the destination of an existing short link" is a near-universal feature of
commercial shorteners and was derived as FR-10. It is recorded as ambiguity
**A-6**: the brief does not say whether links are mutable.

It is also the cleanest phishing primitive this system could ship. The attack
requires no vulnerability, only the feature:

1. Shorten a benign, reputable destination.
2. Get the short link shared, embedded, whitelisted, printed, or approved by a
   moderator who checked where it pointed.
3. Change the destination to a credential-harvesting page.

Every safety control this service has — SSRF checks, scheme allowlist, audit
logging — runs at *ingress*. A mutation re-runs ingress validation but cannot
re-run the human trust decision that already happened.

## Options considered

| Option                                        | Assessment                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Full mutability (`PATCH /links/{id}`)          | Matches user expectation. Ships the attack above. Also invalidates the cache correctness model — the local-tier TTL window becomes a window in which the *wrong destination* is served, not merely a deleted one. |
| Mutable within a short grace period after creation | Bounds the attack, but the boundary is arbitrary and the implementation must reason about "has this been shared yet", which is unknowable. |
| Mutable with a public change history           | Transparency does not help: the victim clicking the link never sees the history.                                                |
| **Immutable destination; create + delete only** | Costs a genuine feature. Makes cache invalidation a one-way transition and the audit trail complete.                            |

## Decision

Destinations are immutable in v1. There is deliberately **no UPDATE path for
`destination_url`** — not in the repository
(`backend/src/infrastructure/db/PostgresLinkRepository.ts` exposes
`insertIfCodeAvailable`, `softDelete`, `expireBatch` and no destination update),
not in the routes (`backend/src/http/routes/links.ts` registers POST, GET,
DELETE and no PATCH), and not in the OpenAPI contract (`openapi/openapi.yaml`).

Corrections are made by deleting the link and creating a new one. The old code
returns **410 Gone**, which is the honest answer: that link is dead, it did not
silently become something else.

## Consequences

- A typo in a destination costs a new short code. This is the real cost and it
  is accepted.
- Cache correctness simplifies to a single question: does this code still
  resolve? A cached entry can be stale in exactly one direction (a deleted link
  briefly still resolving), never in the dangerous direction (a link resolving
  to a destination its sharers never approved).
- The audit log becomes complete by construction: create and delete are the only
  lifecycle events, both recorded in `backend/src/infrastructure/audit/AuditLog.ts`.
- Users who need a rotating destination are being asked for a different product
  (a managed campaign redirect with its own approval workflow).
- Reversal cost is Medium (per A-6): it requires an API addition, a cache
  invalidation broadcast, and a re-examination of PR-1. If reversed, this ADR is
  superseded, not edited.

## References

- FR-10, A-6, PR-1 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- `backend/src/infrastructure/db/migrations/001_initial_schema.sql` — the `links` table comment states the same constraint at the schema level
- [ADR 0002](0002-tiered-reliability-and-graded-degradation.md) — cache invalidation limits
