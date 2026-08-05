# 0012 — Keyset pagination, not OFFSET

**Status:** Accepted — 2026-08-04

## Context

`GET /api/v1/links` lists a tenant's links, newest first (FR-9). At the design
corpus a single tenant can hold a large fraction of 100M rows.

`LIMIT n OFFSET m` has two defects, and the second is the one that actually
hurts:

1. **Cost grows with page number.** PostgreSQL must produce and discard every
   skipped row. Page 10,000 reads 200,000 rows to return 20. The `EXPLAIN` plan
   looks fine; the latency does not.
2. **Results are incoherent under concurrent writes.** A link created while a
   caller pages through shifts every subsequent row by one, so an item is
   silently skipped. A deletion duplicates one. The caller has no way to detect
   either.

Because links are created continuously and listed newest-first, defect 2 is not
a corner case — it is the normal case for an active tenant.

## Options considered

| Option                                | Page-10,000 cost | Stable under writes | Assessment                                                     |
| ------------------------------------- | ---------------- | ------------------- | --------------------------------------------------------------- |
| `LIMIT/OFFSET`                         | O(offset)        | No                  | Rejected on both counts.                                        |
| `OFFSET` + snapshot/materialised view  | O(offset)        | Yes                 | Adds server-side state per paging session. Disproportionate.    |
| Page-number API over a cached id list  | O(1) after build | Partially           | A per-caller cache to keep warm and invalidate; needs Redis, which Tier 1 should not require. |
| **Keyset (seek) cursor**               | O(limit)         | Yes                 | Cannot jump to an arbitrary page number.                        |

## Decision

Keyset pagination over `(created_at, id)`, implemented in
`PostgresLinkRepository.list`
(`backend/src/infrastructure/db/PostgresLinkRepository.ts`):

```sql
WHERE owner_id = $1
  AND (created_at, id) < ($2::timestamptz, $3::uuid)
ORDER BY created_at DESC, id DESC
LIMIT $4
```

backed by

```sql
CREATE INDEX links_owner_created_idx ON links (owner_id, created_at DESC, id DESC);
```

Four details that make it correct:

- **`id` is a tiebreaker, not decoration.** `created_at` is not unique; two
  links created in the same millisecond would make the sort non-deterministic
  and the cursor ambiguous. The row comparison maps directly onto the index.
- **The cursor is opaque.** `{createdAt, id}` is JSON, base64url-encoded, so
  callers do not build dependencies on its shape and cannot forge a scan.
- **A malformed cursor restarts from the beginning** rather than returning a
  500. It is caller error, not a server fault.
- **`limit + 1` rows are fetched** to determine whether a further page exists,
  avoiding a second `COUNT` over the same predicate.

The route (`backend/src/http/routes/links.ts`) clamps `limit` to 1–100 rather
than rejecting out-of-range values: a caller asking for 10,000 rows gets 100,
not an error, and the database is protected either way.

## Consequences

- Page *n* costs the same as page 1. The pathological deep-page latency is
  structurally absent, not merely untested.
- No skipped or duplicated items when links are created or deleted mid-listing.
- **No jump-to-page-N.** The API offers `nextCursor` and nothing else; the
  console renders "Load more" rather than numbered pages
  (`frontend/src/App.tsx`). This is the real cost and it is accepted.
- No total count is returned. `COUNT(*)` over a tenant's links at corpus scale
  is its own expensive query; `countByOwner` exists but is not on the list path.
- Any future list endpoint must follow the same shape. Checklist item in
  [`CONTRIBUTING.md`](../../CONTRIBUTING.md).

## References

- FR-9, NFR-6 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- `openapi/openapi.yaml` — `listLinks` cursor parameter
