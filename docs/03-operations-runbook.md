# 03 — Operations runbook

For the person holding the pager. Every entry is **SYMPTOM → DIAGNOSIS →
ACTION**. Alerts in [`docs/07-monitoring-guide.md`](07-monitoring-guide.md) link
here by section number.

**The one thing to internalise:** this service is designed to keep redirecting
while its dependencies fail. Several conditions that look like incidents are
the design working. Each entry below states plainly whether it warrants waking
someone.

---

## 0. Orientation

| Question                          | Where                                                            |
| --------------------------------- | ---------------------------------------------------------------- |
| Is the process alive?             | `GET /live` — no I/O, cannot fail while the event loop turns      |
| Should it take traffic?           | `GET /ready` — Postgres only; **Redis is deliberately excluded**  |
| What is actually wrong?           | `GET /health` — DB, Redis, circuits, cache stats, buffer depth, pool |
| Numbers                           | `GET /metrics` (Prometheus)                                       |
| What happened                     | `audit_log` table; structured logs keyed by `x-request-id`        |

Degradation tiers, restated:

| Tier | Path            | If it is down                                     |
| ---- | --------------- | ------------------------------------------------- |
| 0    | `GET /{code}`   | Page immediately. This is the product.            |
| 1    | Write/admin API | Page during business hours; redirects are unaffected. |
| 2    | Analytics       | Ticket. Never page.                               |

---

## 1. Deploy

Rolling, health-gated. Target: no redirect 5xx during deploy (NFR-11).

1. **Gate.** CI must be green: lint, typecheck, format, unit tests, integration
   tests against real PostgreSQL/Redis, `npm audit --audit-level=high`, secret
   scan, image build, Trivy scan, non-root assertion
   (`.github/workflows/ci.yml`). The single required check is `ci-passed`.
2. **Migrate first, and only expansively.** `npm run migrate --workspace=backend`.
   The runner takes advisory lock `8675309`, so concurrent replicas serialise.
   Only migrations that the *currently running* version tolerates may ship with
   a rolling deploy — see [`docs/02-developer-guide.md` §5](02-developer-guide.md).
3. **Roll.** Replace replicas one at a time. Each new pod must pass `/ready`
   (Postgres reachable, not shutting down) before the next is replaced.
4. **Drain on the way out.** `SIGTERM` triggers, in order:
   `/ready` starts failing → 5 s drain delay → stop accepting → finish in-flight
   → flush analytics buffer → close datastores (`backend/src/index.ts`,
   `composition.ts`). `stop_grace_period` must exceed
   `SHUTDOWN_GRACE_PERIOD_MS` (15,000 ms) or the drain is cut short and the
   buffered click events are lost.
5. **Watch for 10 minutes.** `redirect_total{result!="success"}`,
   `redirect_duration_seconds` p99, `analytics_events_dropped_total`,
   `db_pool_connections{state="waiting"}`.

**Verify after deploy** (the end-to-end path that has been checked by hand):
create a link → follow it → expect **302** → delete it → follow again → expect
**410**.

## 2. Rollback

| Situation                                     | Action                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------- |
| Bad build, schema unchanged                    | Redeploy the previous image tag. Nothing else to undo.                 |
| Bad build, migration applied but backward compatible | Redeploy previous image. **Leave the schema.** An expansive migration is safe under the old code; rolling it back during an incident is the riskier move. |
| Migration itself is the problem                | `npm run migrate:down --workspace=backend` rolls back exactly one migration inside a transaction, then redeploy. |
| Bad config                                     | Fix the value and restart. The process refuses to boot on invalid config, so a bad value fails fast rather than half-working. |

Rollback is only safe because up→down→up is verified in CI and has been verified
on real PostgreSQL 14. If a migration has no `.down.sql`, the runner refused to
apply the deploy path in the first place.

---

## 3. Redis is down — **DO NOT PAGE**

**Symptom.** `circuit_breaker_state{circuit="redis"} = 2`;
`degraded_operations_total{reason="redis_unavailable"}` climbing;
`cache_lookup_total{tier="database"}` share rising; redirect p99 up; `/health`
reports `status: "degraded"` with HTTP **200**; `/ready` still returns 200.

**Diagnosis.** Expected, designed behaviour. The breaker
(`backend/src/infrastructure/resilience/CircuitBreaker.ts`) has opened so calls
fail instantly instead of parking on a 250 ms timeout — at 2,000 RPS a
timeout-based failure would leave ~500 requests waiting on a dependency already
known to be down, saturate the event loop, and convert a cache outage into a
total outage.

Redirects continue to serve: in-process LRU first, then Postgres. The degraded
path was measured at **13,263 rps, p50 3.38 ms, p99 8.93 ms, 100% success over
132,668 requests** (50 concurrent, 10 s, no Redis).

**Action.**

1. Confirm redirects are still succeeding: `redirect_total{result="success"}`
   should be flat, not falling. If it is falling, this is §4, not §3.
2. Restore Redis at normal working priority. The breaker probes with exactly one
   request every `REDIS_BREAKER_RESET_TIMEOUT_MS` (10 s) and closes on success —
   no restart or manual intervention is needed.
3. **Note the side effect:** with Redis unavailable the rate limiter cannot
   count and **fails open** by default (`RATE_LIMIT_FAIL_CLOSED=false`). See §7.
4. Do not disable the local cache, do not fail readiness, do not restart pods.
   Restarting empties the in-process LRU that is currently absorbing the load.

**Escalate to a page only if** redirect success rate drops, or if Redis is down
while Postgres is also unhealthy (§4).

---

## 4. Postgres is down

**Symptom.** `/ready` returns 503, replicas leave the load-balancer pool;
`redirect_total{result="unavailable"}` rising;
`degraded_operations_total{operation="resolve",reason="database_unavailable"}`;
`db_pool_connections{state="waiting"}` pinned; writes return 503.

**Diagnosis.** Two very different situations:

| Cache state              | Behaviour                                                          | Severity |
| ------------------------ | ------------------------------------------------------------------ | -------- |
| Warm (Redis and/or LRU)  | Hot links keep redirecting from cache; only misses fail            | Serious, serving |
| Cold                     | Redirects return 503 + `Retry-After`, fast, never hanging          | Total outage |

`ResolveLinkService` fails fast rather than hanging on purpose — a hung request
holds a connection and makes the outage worse.

**Action.**

1. **Page.** This is Tier 0 and Tier 1.
2. Check `/health` on a replica: `checks.database`, `dbPool`.
3. Determine whether it is the database or the path to it: connection limit
   (`max_connections=100` locally), credentials, network, disk.
4. **Do not restart the API pods.** Their in-process LRU is the only thing still
   serving. A restart discards it and converts a partial outage into a total
   one. This is the single most common instinctive mistake here.
5. If it is pool exhaustion rather than a dead database, look for a long-running
   query (`pg_stat_activity`) — the statement timeout is
   `PG_STATEMENT_TIMEOUT_MS` (5,000 ms), so anything older than that is either
   a worker job or something that escaped the timeout.
6. Recovery: readiness returns to 200 automatically once
   `SELECT 1` succeeds. No manual step.
7. RPO 5 min / RTO 30 min. If restore is required, the links table is the only
   data whose loss is not tolerable; `click_events` loss is acceptable.

---

## 5. Analytics buffer filling / events dropping

**Symptom.** `analytics_buffer_size` climbing toward
`ANALYTICS_BUFFER_MAX_EVENTS` (10,000, **per replica**);
`analytics_events_dropped_total` increasing;
`analytics_flush_total{result="failure"}` non-zero; `/health` →
`analyticsBuffered` high.

**Diagnosis.** Drop-on-full is a **decision, not a defect**
([ADR 0003](adr/0003-analytics-is-lossy-under-duress.md)). The counter exists so
the trade-off is visible. Read the drop reason label:

| `reason`                     | Means                                              |
| ---------------------------- | -------------------------------------------------- |
| `buffer_full`                | Producing faster than flushing; newest dropped     |
| `buffer_full_evicted_oldest` | Same, with `ANALYTICS_DROP_ON_FULL=false`          |
| `flush_failed`               | The batch insert threw; batch discarded, not retried |
| `record_error`               | Defect constructing an event — investigate as a bug |

**Action.**

1. **Do not page.** Redirects are unaffected by construction; verify that with
   `redirect_total` before doing anything else.
2. `flush_failed` → look at Postgres: is `click_events` writable, is the
   partition present (a default partition exists so an insert cannot fail on a
   missing month), is the pool exhausted? Usually this is §4 wearing a different
   hat.
3. `buffer_full` with healthy flushes → sustained traffic above what the flush
   settings drain. Raise `ANALYTICS_FLUSH_BATCH_SIZE` and/or lower
   `ANALYTICS_FLUSH_INTERVAL_MS` first; raise `ANALYTICS_BUFFER_MAX_EVENTS` only
   after confirming memory headroom (the buffer is heap).
4. `record_error` → real bug. Capture the log line and file it; the recorder
   catches it so the redirect path cannot be affected.
5. Record the drop count in the incident notes. Analytics for that window are
   an undercount, and someone will ask.

---

## 6. Circuit breaker open

**Symptom.** `circuit_breaker_state{circuit=…} = 2` (0=closed, 1=half_open,
2=open); log line `Circuit breaker state changed`.

**Diagnosis.** Two breakers exist (`backend/src/composition.ts`):

| Circuit            | Guards                    | Consequence when open                      |
| ------------------ | ------------------------- | ------------------------------------------ |
| `redis`            | link cache reads/writes   | §3 — degraded, still serving               |
| `rate_limit_store` | rate-limit counters       | §7 — no rate limiting (fail-open default)  |

Opening requires `REDIS_BREAKER_FAILURE_THRESHOLD` (5) **consecutive** failures.
It is a statement about the dependency, not about this service.

**Action.**

1. Identify which circuit; the consequence differs entirely.
2. `GET /health` → `circuits` shows `consecutiveFailures`, `totalRejections`,
   and the current state.
3. Fix the dependency. Recovery is automatic: after
   `REDIS_BREAKER_RESET_TIMEOUT_MS` the breaker admits exactly **one** probe;
   success closes it, failure re-opens and restarts the timer. Admitting full
   load on recovery would re-saturate a dependency that is only just back —
   that is why it is one probe.
4. A breaker that flaps (open → closed → open) means the dependency is
   marginal, not failed. Investigate latency and timeouts
   (`REDIS_COMMAND_TIMEOUT_MS=250`) rather than availability.

---

## 7. Rate-limit store unavailable

**Symptom.** `degraded_operations_total{operation="rate_limit",reason="store_unavailable"}`
rising; `rate_limit_hits_total` drops to zero; `circuit_breaker_state{circuit="rate_limit_store"}=2`.

**Diagnosis.** Redis is the counter store. When it is unreachable the limiter
cannot count, and the default is to **allow** the request
(`RATE_LIMIT_FAIL_CLOSED=false`, `backend/src/infrastructure/ratelimit/RateLimiter.ts`).

This is deliberate: failing closed would convert a cache outage into a total
outage, which is the exact coupling the architecture exists to avoid. **The
trade-off is real — during a Redis outage there is effectively no rate
limiting.**

**Action.**

1. Restore Redis (§3).
2. If the outage coincides with an active abuse incident, invert the trade:
   set `RATE_LIMIT_FAIL_CLOSED=true` and restart. Write and admin calls will be
   rejected with 429 while the store is unavailable; **redirects are
   unaffected** either way, because the redirect path does not consult the
   limiter at all today (see §11).
3. Revert `RATE_LIMIT_FAIL_CLOSED` once Redis is healthy. Leaving it on means a
   future Redis blip takes the write API down.

---

## 8. Migration lock stuck

**Symptom.** A deploy hangs at the migration step; no output; other replicas
also blocked.

**Diagnosis.** `migrate.ts` holds PostgreSQL session-level advisory lock
`8675309` for the duration. A second migrator blocks until it is released. A
lock is only held while a session lives, so a crashed migrator cannot wedge it
permanently — but a *hung* one can hold it indefinitely.

**Action.**

```sql
-- Who holds it?
SELECT pid, state, query, now() - query_start AS age
  FROM pg_stat_activity
 WHERE pid IN (
   SELECT pid FROM pg_locks
    WHERE locktype = 'advisory' AND objid = 8675309
 );
```

1. If a migration is genuinely running (long `CREATE INDEX`), **wait**. Killing
   it mid-DDL is worse; each migration is transactional, so an interrupted one
   rolls back cleanly but the deploy still fails.
2. If the session is idle or the pod is gone,
   `SELECT pg_terminate_backend(<pid>);` releases the lock.
3. Then `npm run migrate:status --workspace=backend` — it reports applied,
   pending, and any file **modified since it was applied**. A `MODIFIED` marker
   means someone edited an applied migration; that is the real problem, and the
   fix is a new migration, never an edit.
4. Never delete rows from `schema_migrations` to "unstick" a deploy. That is how
   environments silently diverge.

---

## 9. Hot-key latency spike

**Symptom.** `redirect_duration_seconds` p99 spikes while overall RPS is normal
or slightly elevated; `cache_lookup_total{tier="database"}` spikes in bursts
that correlate with cache TTL boundaries.

**Diagnosis.** A viral link's cache entry expires and every concurrent request
misses at once — a stampede onto one row. Two mitigations already exist:

- `Singleflight` (`backend/src/infrastructure/resilience/singleflight.ts`)
  coalesces concurrent misses for the same code into **one** database query.
- The in-process LRU absorbs repeat hits without touching Redis.

So a spike here means either the coalescing window is being exceeded across many
replicas, or the local cache is too small for the working set.

**Action.**

1. Check `cache_lookup_total{tier="local",result="miss"}` versus `hit`. A high
   local miss ratio with a small working set means `LOCAL_CACHE_MAX_ENTRIES`
   (10,000) is too small — raise it.
2. Check whether it is really one key: the metrics deliberately carry **no
   per-link labels** (cardinality discipline). Identify the hot code from access
   logs or `click_rollups`, not from Prometheus.
3. Raising `CACHE_TTL_SECONDS` (3,600) reduces expiry stampedes but widens the
   staleness window for deletes. Do not raise it during an abuse incident.
4. If the destination itself is the problem (the target site is failing), there
   is nothing to do here — this service only issues the redirect.

---

## 10. Abuse / phishing takedown

**Symptom.** Report from a user, a registrar, a browser-safety vendor, or a
spike in `url_rejected_total{reason="private_network"}` (someone probing for
SSRF).

**Diagnosis.** PR-1 is the existential risk in this product class: sustained
phishing abuse gets the domain blocklisted by browsers, which kills **every link
in the corpus at once**. Takedown speed matters more than investigation depth.

**Action — kill first, investigate second.**

1. Delete the link:
   `DELETE /api/v1/links/{id}` with an owner-scoped key. This soft-deletes the
   row, invalidates the local cache on that replica and the Redis entry
   globally, and writes an audit record.
2. **Know the window.** Other replicas keep their in-process copy for up to
   `LOCAL_CACHE_TTL_MS` (5 s). After that the link returns **410 Gone**. If
   seconds matter, restart the replicas *after* the delete to clear tier 1
   immediately — safe here, because the delete has already been persisted.
3. Verify: `curl -si https://<host>/<code>` → expect `410`.
4. Identify blast radius: the offending link's `owner_id`, then
   `GET /api/v1/links` for that owner, and the `audit_log` for `link.create`
   entries from the same `actor_id`.
5. If the key is compromised or the tenant is malicious, revoke the API key
   (`api_keys.revoked_at`). Revocation takes effect within
   `API_KEY_CACHE_TTL_SECONDS` (60 s) — **that TTL is the revocation window**,
   not a performance setting.
6. Record everything in the incident notes. `audit_log` is append-only and is
   the artifact a registrar or vendor will ask for.

**What this service will not do:** block the destination category outright.
Being an open redirect is inherent to the product; managing it operationally is
the design, and blocking would delete the product
([`architecture.md` §2.3](../architecture.md)).

---

## 11. Standing caveats an operator must know

| Caveat                                                                                       | Consequence                                              |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `RateLimiter.consumeRedirect` is implemented but **not wired into the redirect route**         | No per-IP redirect limit today, regardless of `RATE_LIMIT_REDIRECT_PER_IP_PER_MIN`. Edge/WAF rate limiting is currently the only redirect-path control. |
| Rate limiting fails **open** by default                                                        | A Redis outage removes write-path limits (§7)            |
| Local cache invalidation is not broadcast                                                      | Up to 5 s of post-delete redirects on other replicas     |
| Analytics is per-replica buffered                                                              | `analytics_buffer_size` must not be summed across pods   |
| `country_code` is always `NULL` (`GEOIP_ENABLED=false`, no lookup implemented)                  | Country breakdowns are empty; not a data-loss incident   |
| `TRACING_ENABLED` / `OTEL_*` are parsed but not implemented                                    | There are no traces to look for                          |
| Single region                                                                                  | Region loss is a total outage, bounded by RPO 5 min / RTO 30 min |
