# 0008 — No raw IP storage; rotating keyed visitor hash

**Status:** Accepted — 2026-08-04

## Context

FR-27 asks for unique-visitor counts. The obvious implementation stores the
client IP with each click and counts distinct values.

An IP address is **personal data** under GDPR (Breyer, C-582/14) whether or not
the controller can identify the subject alone. Storing one row per click at the
design corpus means ~5 billion IP records with no lawful retention story, a
subject-access surface, an erasure obligation, and a breach that is a
notifiable personal-data breach rather than a leak of counters.

The brief mentions none of this. It is unavoidable in reality (FR-31).

A naive fix — "we hash the IP" — does not work. A hash with a fixed key is a
**stable pseudonym**: it follows one person across every link forever, remains
personal data under a different name, and is trivially re-identifiable because
the IPv4 space is small enough to enumerate against a known key.

## Options considered

| Option                                  | Unique counts | Re-identification risk                        | Assessment                                                  |
| --------------------------------------- | ------------- | --------------------------------------------- | ------------------------------------------------------------ |
| Store raw IP                             | Exact         | Direct                                        | Rejected on legal grounds.                                   |
| Store truncated IP (/24)                 | Approximate   | Reduced, still identifying in sparse ranges   | Still personal data; buys little.                            |
| Unsalted hash of IP                      | Exact         | Full — 2³² preimages is a trivial search      | Worse than truncation: looks safe, is not.                    |
| Fixed-key HMAC of IP                     | Exact         | Stable pseudonym, cross-link tracking         | Rejected; the fixed key is the flaw.                          |
| **Rotating-key HMAC over (IP, UA, linkId)** | Approximate | Bounded to one rotation window, per link      | Chosen.                                                      |
| No unique counts at all                  | None          | None                                          | Drops a requirement rather than solving it.                   |

## Decision

There is **no `ip_address` column** in `click_events`
(`backend/src/infrastructure/db/migrations/001_initial_schema.sql`), and its
absence is load-bearing rather than an omission.

`VisitorHasher` (`backend/src/infrastructure/security/hashing.ts`) computes:

```
HMAC-SHA256(VISITOR_HASH_SECRET, "<window> <ip> <userAgent> <linkId>")
  → base64url, truncated to 22 chars (128 bits)
```

Three properties, each deliberate:

1. **Rotation is the privacy control.** `window = floor(now / VISITOR_HASH_ROTATION_HOURS)`
   (default 24 h). After the window turns, the same person produces a different
   identifier, so correlation is bounded to one window and the identifier is
   genuinely disposable.
2. **The link id is mixed in**, so the same visitor produces a *different* hash
   per link. Cross-link tracking of one person is impossible even inside a
   single window.
3. **Field separators are explicit.** Without them `("ab","c")` and `("a","bc")`
   hash identically and merge two distinct visitors.

The IP is used and discarded — never returned, never logged, never stored.

Two related privacy controls are part of the same decision:

- **Referrer query strings are stripped** to the host
  (`ClickRecorder.normaliseReferrer`, `STRIP_REFERRER_QUERY_STRING=true`).
  Referrers routinely carry session tokens and reset codes; storing a full
  referrer means storing other sites' secrets.
- **Raw events are pruned** on `ANALYTICS_RAW_RETENTION_DAYS` (default 90) by
  the `prune_raw_events` job in `backend/src/worker.ts`, while rollups are
  retained. History survives; the GDPR-relevant rows do not (FR-32).

## Consequences

- Unique-visitor counts are an **approximation and a lower bound**, and the API
  says so in the response body (`_approximation` in
  `backend/src/http/routes/links.ts`). A visitor spanning a rotation boundary is
  counted twice; visitors sharing an IP and user agent are counted once.
- Rotating the secret invalidates historical visitor hashes by design. That is
  the control working, not data loss.
- The 128-bit truncation halves the storage cost of the highest-volume column in
  the database — one row per click, billions of rows.
- Country data would require GeoIP lookup at ingest. `GEOIP_ENABLED` defaults to
  `false` and no lookup is wired in, so `country_code` is currently always
  `NULL` and country breakdowns are empty. Declared, not hidden — see
  [`docs/06-troubleshooting.md`](../06-troubleshooting.md).
- `VISITOR_HASH_SECRET` is a required boot secret with no working default
  (`backend/src/config/env.ts`).

## References

- FR-27, FR-31, FR-32, FR-33 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- [ADR 0007](0007-hmac-not-bcrypt-for-api-keys.md) — the credential hash, kept deliberately separate from this one
- [ADR 0003](0003-analytics-is-lossy-under-duress.md)
