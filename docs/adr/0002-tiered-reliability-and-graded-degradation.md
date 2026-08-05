# 0002 — Tiered reliability and graded degradation

**Status:** Accepted — 2026-08-04

## Context

"Reliability features" is one phrase in the brief and is recorded as **A-2**,
the largest ambiguity in the decomposition. It has to be normalised into
something testable.

The load shape decides the answer. Reads outnumber writes ~200:1 (NFR-4), a
redirect sits inside a human's page load, and a link creation is a transactional
write behind an API key. Giving both paths one availability number either
over-engineers the write path or under-serves the read path.

Two failure modes drive the design:

- A dependency outage that is *survivable* (Redis) must not be converted into an
  outage that is not.
- A dependency outage that is *not* survivable (Postgres, cold cache) must fail
  fast rather than hang. A hung request holds a connection and makes the outage
  worse.

## Options considered

| Option                                                        | Assessment                                                                                     |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| One service, one SLO, all dependencies required                | Simplest. Any Redis blip becomes a redirect outage. Readiness would remove healthy replicas for a cache problem, which is strictly worse than serving slowly. |
| Split into separate deployables per tier                       | Achieves isolation, at the cost of a second deployment unit, a second image and cross-service contracts — for a system that is not yet operationally large. |
| One deployable, three reliability **tiers** with pre-decided degradation | Isolation is enforced by the dependency graph and the composition root rather than by process boundaries. Testable by injecting a failing adapter. |

## Decision

Three tiers, one process, degradation decided at design time and encoded in
code paths that a unit test can drive.

| Tier | Path            | Target availability | Synchronous dependencies          |
| ---- | --------------- | ------------------- | --------------------------------- |
| 0    | `GET /{code}`   | 99.95%              | in-process LRU → Redis → Postgres |
| 1    | Write/admin API | 99.9%               | Postgres                          |
| 2    | Analytics       | Best effort         | none                              |

Behaviour under partial failure, and the file that implements it:

| Failure                   | Behaviour                                        | Implemented in                                                          |
| ------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------- |
| Redis unreachable         | Breaker opens, cache reads degrade to a miss, Postgres serves | `backend/src/infrastructure/cache/TieredLinkCache.ts`, `.../resilience/CircuitBreaker.ts` |
| Postgres down, cache warm | Redis and LRU keep serving redirects              | `backend/src/application/links/ResolveLinkService.ts`                    |
| Postgres down, cache cold | `503` with a retryable problem document, no hang  | `ResolveLinkService.execute` → `DependencyUnavailableError`              |
| Rate-limit store down     | Fail **open**, degradation counted                | `backend/src/infrastructure/ratelimit/RateLimiter.ts`                    |
| Analytics buffer full     | Events dropped, counter incremented               | [ADR 0003](0003-analytics-is-lossy-under-duress.md)                      |

Three supporting decisions follow from the same principle and are part of this
record:

1. **Readiness excludes Redis.** `/ready`
   (`backend/src/http/routes/health.ts`) checks Postgres only. Failing readiness
   on a Redis outage would drain every replica out of the load balancer for a
   condition the architecture explicitly survives.
2. **Liveness checks nothing.** `/live` performs no I/O. A liveness probe that
   touches a dependency turns a database blip into an orchestrator-driven kill
   of every healthy replica.
3. **`/health` reports `degraded` with HTTP 200.** The service is serving; an
   operator needs to see it, an automated consumer must not treat it as failure.

## Consequences

- The redirect path was measured serving from the degraded path (no Redis,
  in-process LRU) at **13,263 rps, p50 3.38 ms, p95 6.07 ms, p99 8.93 ms,
  p99.9 18.97 ms, 100% success over 132,668 requests** at 50 concurrent for 10s.
  Degradation costs latency headroom, not availability.
- Every degraded mode increments `degraded_operations_total`, so no degradation
  is silent. See [`docs/07-monitoring-guide.md`](../07-monitoring-guide.md).
- A Redis outage means **no rate limiting** on the write path by default
  (`RATE_LIMIT_FAIL_CLOSED=false`). This is an accepted, invertible trade;
  see [`docs/03-operations-runbook.md`](../03-operations-runbook.md).
- Local (in-process) cache invalidation cannot be broadcast to other replicas.
  A deleted link can keep redirecting on other nodes for up to
  `LOCAL_CACHE_TTL_MS` (default 5,000 ms). Documented, bounded, and the reason
  the local TTL is seconds while the Redis TTL is hours.
- Ports-and-adapters layering is now load-bearing, not stylistic: the tests for
  these paths inject a throwing repository rather than stopping a container.

## References

- [ADR 0003](0003-analytics-is-lossy-under-duress.md), [ADR 0009](0009-no-message-broker-in-v1.md)
- [`architecture.md` §2.1–2.2](../../architecture.md)
- NFR-7, NFR-8, A-2 in [`docs/01-requirements-analysis.md`](../01-requirements-analysis.md)
