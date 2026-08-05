# 0009 — No message broker in v1

**Status:** Accepted — 2026-08-04

## Context

The analytics pipeline is a producer (the redirect handler) and a consumer
(batch insert plus rollup). The conventional answer is a broker: Kafka for
durability and replay, RabbitMQ or Redis Streams for simpler queueing.

The relevant numbers from the NFR envelope:

| Quantity                    | Value                                    |
| --------------------------- | ---------------------------------------- |
| Peak redirect rate (NFR-5)  | 2,000 RPS                                |
| Event size                  | ~200 bytes                               |
| Peak event throughput       | ~400 KB/s                                |
| Required durability (NFR-8) | at-least-once, **lossy under duress acceptable** |
| Required freshness (NFR-9)  | ≤ 60 s lag                               |

The durability requirement is the deciding fact. A broker's headline feature is
that it does **not** lose messages. This system has already decided that losing
click events under pressure is correct ([ADR 0003](0003-analytics-is-lossy-under-duress.md)).
Buying durability for data that is deliberately discardable is paying for a
property that is not wanted.

## Options considered

| Option                        | Operational cost                                          | Fit                                                                     |
| ----------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| Kafka                          | Cluster, ZooKeeper/KRaft, partition/retention tuning, consumer-group management, a second on-call surface | Solves replay and multi-consumer fan-out. Neither is required. |
| RabbitMQ                       | Broker cluster, queue/exchange topology, DLQ policy         | Lighter than Kafka, still an additional stateful dependency to run, patch and monitor. |
| Redis Streams                  | Reuses an existing dependency                               | Would make analytics depend on Redis — and the architecture explicitly requires the system to keep working with Redis down ([ADR 0002](0002-tiered-reliability-and-graded-degradation.md)). Coupling Tier 2 to the component most likely to be missing is backwards. |
| Postgres as the queue (`SKIP LOCKED`) | No new dependency                                   | Adds a write per event plus a poll loop; the write is the thing being batched away. |
| **In-process bounded buffer, batch flush to Postgres** | None                              | Meets throughput and freshness. Drop-on-full is the wanted semantic, not a compromise. |

## Decision

An in-process bounded buffer flushed in batches to PostgreSQL —
`backend/src/application/analytics/ClickRecorder.ts`, with the aggregation jobs
in `backend/src/worker.ts`.

Sizing: `ANALYTICS_BUFFER_MAX_EVENTS=10000`, `ANALYTICS_FLUSH_BATCH_SIZE=500`,
`ANALYTICS_FLUSH_INTERVAL_MS=1000`. At 2,000 RPS across replicas, a 10,000-event
buffer holds several seconds of a single replica's traffic — enough to absorb a
flush stall, not enough to hide a sustained one.

**The substitution seam is deliberate.** The recorder depends on the
`AnalyticsRepository` interface (`backend/src/domain/analytics/ClickEvent.ts`),
and the concrete implementation is chosen in one place
(`backend/src/composition.ts`). A broker-backed implementation replaces one
constructor argument.

## Consequences

- One fewer stateful system to run, patch, secure and page on.
- No replay. If a flush fails, its batch is gone — consistent with
  [ADR 0003](0003-analytics-is-lossy-under-duress.md), and counted as
  `analytics_events_dropped_total{reason="flush_failed"}`.
- Events are buffered **per replica**, so buffer depth is a per-pod metric.
  `analytics_buffer_size` must be read per instance, not summed.
- Events are lost on `SIGKILL`; a graceful `SIGTERM` drains first
  (`composition.ts` `close()` flushes before closing datastores).
- **This decision has a scale ceiling.** It is sized for 2,000 RPS. If the
  envelope moves materially, or if click data becomes billing-relevant, this ADR
  is superseded — the buffer is not tuned into a broker.
- Recorded as a known limitation in `architecture.md` §3, not as an oversight.

## References

- NFR-5, NFR-8, NFR-9, TR-3 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
- [ADR 0003](0003-analytics-is-lossy-under-duress.md), [ADR 0002](0002-tiered-reliability-and-graded-degradation.md)
