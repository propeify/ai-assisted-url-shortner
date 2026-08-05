# 0003 — Analytics is lossy under duress

**Status:** Accepted — 2026-08-04

## Context

FR-3 ("analytics") expands into a subsystem: counts, time series, dimensional
breakdown, unique-visitor approximation, bot classification. All of it is fed by
one event emitted on the hot path.

The hot path is Tier 0 ([ADR 0002](0002-tiered-reliability-and-graded-degradation.md)).
Anything it waits on becomes part of its availability. A click burst of 100x
baseline, or a slow analytics write, must not turn into slow redirects — and
then into failed redirects.

NFR-8 states the asymmetry directly: acknowledged links must never be lost;
click events are at-least-once and **lossy under duress is acceptable**.

## Options considered

| Option                                        | Assessment                                                                                                                    |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Synchronous insert per click                   | One write per redirect at 200:1 read:write. Couples Tier 0 availability to Tier 2. Rejected outright.                          |
| Unbounded in-memory queue                      | No back-pressure, but an outage in the flush target makes the queue a memory leak that ends in an OOM kill — which takes the redirect path with it. |
| Bounded queue with back-pressure               | Bounded memory, but a slow database becomes slow redirects. Trades an availability failure for a latency failure on the wrong tier. |
| Bounded queue, **drop on full**                | Bounded memory, no back-pressure. Cost is data loss, precisely when the system is under most stress.                            |
| Spill to local disk                            | Preserves events but adds a durability surface, a disk to fill, and a recovery path — for data explicitly declared non-critical. |

## Decision

A bounded in-process buffer that **drops events when full**, implemented in
`backend/src/application/analytics/ClickRecorder.ts`.

Specifics that make it safe:

- `record()` is **synchronous and non-throwing by contract**. The redirect
  handler (`backend/src/http/routes/redirect.ts`) calls it without `await`,
  after the response is prepared. An exception here would surface as an
  unhandled rejection and end the process.
- The buffer is capped by `ANALYTICS_BUFFER_MAX_EVENTS` (default 10,000) and
  flushed by `ANALYTICS_FLUSH_INTERVAL_MS` / `ANALYTICS_FLUSH_BATCH_SIZE`.
- A **failed flush discards its batch** rather than retrying indefinitely. An
  unbounded retry queue is the same memory leak by another name.
- `ANALYTICS_DROP_ON_FULL=false` does not enable back-pressure; it changes
  *which* event is dropped (oldest instead of newest). There is no configuration
  in which the redirect path waits for analytics.
- Every drop increments `analytics_events_dropped_total`, labelled by reason
  (`buffer_full`, `buffer_full_evicted_oldest`, `flush_failed`, `record_error`).
- Shutdown drains the buffer **before** the datastores close
  (`backend/src/composition.ts`, `close()`), so an ordinary deploy does not lose
  the in-flight buffer.

## Consequences

- Under sustained overload of the analytics path, click counts under-report.
  The API says so in the payload: `GET /api/v1/links/{id}/analytics` returns an
  `_approximation` field (`backend/src/http/routes/links.ts`).
- A drop is a **design signal, not a bug report**. The alert on
  `analytics_events_dropped_total` routes to the capacity entry in
  [`docs/03-operations-runbook.md`](../03-operations-runbook.md), not to a
  correctness investigation.
- The trade-off is only defensible because it is measured. A silent drop would
  be a defect; this one is counted, alerted, and stated in the response body.
- Events are lost on `SIGKILL` (no graceful shutdown). Bounded by the flush
  interval — at most ~1 s of events per replica.
- If click data ever becomes billing-relevant, this ADR must be superseded, not
  tuned. See [ADR 0009](0009-no-message-broker-in-v1.md) for the substitution
  path.

## References

- TR-3, NFR-8, OR-2 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- [ADR 0002](0002-tiered-reliability-and-graded-degradation.md), [ADR 0008](0008-no-raw-ip-storage.md)
