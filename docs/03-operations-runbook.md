# 03 — Operations runbook

For the person holding the pager. Every incident entry is **SYMPTOM →
DIAGNOSIS → ACTION**. Alerts in
[`docs/07-monitoring-guide.md`](07-monitoring-guide.md) link here by section
number.

**The one thing to internalise:** this service is designed to keep redirecting
while its dependencies fail. Several conditions that look like incidents are the
design working. Each entry states plainly whether it warrants waking someone.

---

## 0. Orientation

| Question                          | Where                                                            |
| --------------------------------- | ---------------------------------------------------------------- |
| Is the process alive?             | `GET /live` — no I/O, cannot fail while the event loop turns      |
| Should it take traffic?           | `GET /ready` — Postgres only; **Redis is deliberately excluded**  |
| What is actually wrong?           | `GET /health` — DB, Redis, circuits, cache stats, buffer depth, pool |
| Numbers                           | `GET /metrics` (Prometheus)                                       |
| What happened                     | `audit_log` table; structured logs keyed by `x-request-id`        |

The three endpoints answer three different questions and conflating them is
expensive (`backend/src/http/routes/health.ts`). `/live` never checks a
dependency — if it did, a database blip would make Kubernetes kill every healthy
replica and turn a recoverable outage into a crash loop. `/health` reports
`degraded` with HTTP **200**, because the service *is* serving and an automated
consumer must not treat it as failure.

Degradation tiers, restated:

| Tier | Path            | If it is down                                     |
| ---- | --------------- | ------------------------------------------------- |
| 0    | `GET /{code}`   | Page immediately. This is the product.            |
| 1    | Write/admin API | Page during business hours; redirects are unaffected. |
| 2    | Analytics       | Ticket. Never page.                               |

**Section index**

| §  | Condition                                     | Page? |
| -- | --------------------------------------------- | ----- |
| 1  | Deploy                                        | —     |
| 2  | Rollback                                      | —     |
| 3  | What a bad deploy looks like                  | Yes   |
| 4  | Redis down                                    | **No** |
| 5  | PostgreSQL down                               | Yes   |
| 6  | Redis **and** PostgreSQL down                 | Yes   |
| 7  | `analytics_events_dropped_total` rising       | No    |
| 8  | Circuit breaker open                          | Depends on which |
| 9  | Rate-limit store unavailable                  | No    |
| 10 | Migration advisory lock stuck                 | Deploy-blocking |
| 11 | Hot-key latency spike                         | No    |
| 12 | Abuse / phishing takedown                     | Yes   |
| 13 | `code_generation_exhausted_total` > 0         | Yes   |
| 14 | Rotating `API_KEY_HASH_PEPPER`                | —     |
| 15 | Standing caveats                              | —     |

---

## 1. Deploy

Rolling, health-gated. Target: no redirect 5xx during deploy (NFR-11).

1. **Gate.** CI must be green: format, lint, typecheck, unit tests with
   coverage, integration + e2e against real PostgreSQL, migration reversibility
   (up → down → up), `npm audit`, gitleaks over full history, SBOM, image build,
   Trivy scan, and a non-root assertion (`.github/workflows/ci.yml`). The single
   required check is `ci-passed`.
   **These gates have never actually executed** — see
   [`docs/10-production-readiness.md`](10-production-readiness.md) blocker 1.
2. **Migrate first, and only expansively.** `make migrate`. The runner takes
   advisory lock `8675309`, so concurrent replicas serialise. Only migrations
   that the *currently running* version tolerates may ship with a rolling
   deploy — see [`docs/02-developer-guide.md` §5](02-developer-guide.md).
3. **Roll.** Replace replicas one at a time. Each new pod must pass `/ready`
   (Postgres reachable, not shutting down) before the next is replaced.
4. **Drain on the way out.** See §1.1.
5. **Watch for 10 minutes.** `redirect_total{result!="success"}`,
   `redirect_duration_seconds` p99, `analytics_events_dropped_total`,
   `db_pool_connections{state="waiting"}`.

**Verify after deploy** — the end-to-end path that has been checked by hand:
create a link → follow it → expect **302** → delete it → follow again → expect
**410**.

### 1.1 The graceful-shutdown sequence

`backend/src/index.ts` and `composition.ts`. On `SIGTERM` or `SIGINT`:

| Step | Action                                        | Why it is in this position                                                |
| ---- | --------------------------------------------- | -------------------------------------------------------------------------- |
| 1    | `ctx.beginShutdown()` → `/ready` returns 503   | The load balancer starts draining this replica                            |
| 2    | Wait `DRAIN_DELAY_MS` = **5,000 ms** (constant in `index.ts`, not configurable) | Requests already routed here before the LB noticed still land somewhere that answers. Skipping this step is the usual cause of 502s during a rolling deploy |
| 3    | `app.close()` — stop accepting, finish in-flight | —                                                                        |
| 4    | `clickRecorder.close()` — final analytics flush | Runs **before** the datastores close, or the flush has nothing to write to and every ordinary deploy loses the buffer |
| 5    | `redis.disconnect()`, `db.close()`             | —                                                                          |
| —    | Hard ceiling: `SHUTDOWN_GRACE_PERIOD_MS` (15,000 ms) then `process.exit(1)` | A pod that never terminates blocks the whole rollout; exiting non-zero is the better failure |

Two operational consequences:

- The orchestrator's `terminationGracePeriodSeconds` / compose
  `stop_grace_period` must **exceed** `SHUTDOWN_GRACE_PERIOD_MS`, or the drain is
  cut short and buffered click events are lost.
- A **second** signal during shutdown exits immediately with status 1. That is
  the deliberate escape hatch when an operator wants out now.

An unhandled promise rejection also triggers the same shutdown path, and an
uncaught exception exits immediately. Both are logged at `fatal`.

---

## 2. Rollback

| Situation                                     | Action                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------- |
| Bad build, schema unchanged                    | Redeploy the previous image tag. Nothing else to undo.                 |
| Bad build, migration applied but backward compatible | Redeploy previous image. **Leave the schema.** An expansive migration is safe under the old code; rolling it back during an incident is the riskier move. |
| Migration itself is the problem                | `npm run migrate:down --workspace=backend` rolls back exactly one migration inside a transaction, then redeploy. |
| Bad config                                     | Fix the value and restart. The process refuses to boot on invalid config, so a bad value fails fast rather than half-working. |

Rollback is only safe because up → down → up is asserted in CI and has been
verified by hand on real PostgreSQL 14. A migration with no `.down.sql` cannot
be rolled back at all — `migrate down` errors rather than guessing.

---

## 3. What a bad deploy looks like

Recognise it early; the first two minutes are the cheap ones.

| Signature                                                                 | Almost certainly                                        | Do                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------- | ----------------------------------- |
| New pods never reach `Ready`; `/live` 200, `/ready` 503                    | Postgres unreachable *from the new pods* — credentials, network policy, or `PG_SSL` | §5, then roll back                |
| Pods crash-loop **before** binding a port; stderr shows `Failed to start: invalid configuration` followed by a bulleted list | A missing or placeholder secret, or a `crossValidate` failure. Working as designed — the config validator refuses to boot | Fix the value. Never "unblock" by weakening the check |
| Pods crash-loop with `ERR_MODULE_NOT_FOUND`                                | A relative import without its `.js` extension escaped `NodeNext` | Roll back; fix at source           |
| Deploy hangs at the migration step with no output                          | §10 advisory lock                                        | §10                                 |
| `redirect_total{result="not_found"}` jumps at cutover while total RPS is flat | The new build changed code shape, casing, or route ordering — real links are now 404 | Roll back immediately. This is corpus-wide damage |
| 502s during the roll, redirect 5xx otherwise normal                        | Grace period shorter than `SHUTDOWN_GRACE_PERIOD_MS`, so step 2 of §1.1 is being cut | Fix the orchestrator setting, not the app |
| `analytics_events_dropped_total` jumps once per pod replacement, then flat  | The final flush did not complete. Cosmetic; analytics only | Note it; do not roll back           |
| Everything healthy but p99 up 3–5× and `cache_lookup_total{tier="local"}` misses spike | Expected for a few minutes: new pods start with an empty in-process LRU | Wait. Do **not** restart more pods  |

The last row is worth internalising. Restarting pods is the instinctive response
to a latency spike and is exactly wrong here — the in-process LRU is the tier
carrying the load, and a restart throws it away.

---

## 4. Redis is down — **DO NOT PAGE**

**Symptom.** `circuit_breaker_state{circuit="redis"} = 2`;
`degraded_operations_total{reason="redis_unavailable"}` climbing;
`cache_lookup_total{tier="redis",result="miss"}` share rising toward 100%;
redirect p99 up; `/health` reports `status: "degraded"` with HTTP **200**;
`/ready` still returns 200.

Note there is **no** `tier="database"` label — the cache emits `local` and
`redis` only. A read that misses both tiers falls through to PostgreSQL, and its
cost shows up in `db_query_duration_seconds` and `redirect_duration_seconds`, not
in `cache_lookup_total`.

**Diagnosis.** Expected, designed behaviour. The breaker
(`backend/src/infrastructure/resilience/CircuitBreaker.ts`) has opened so calls
fail instantly instead of parking on a 250 ms timeout — at 2,000 RPS a
timeout-based failure would leave ~500 requests waiting on a dependency already
known to be down, saturate the event loop, and convert a cache outage into a
total outage.

`TieredLinkCache.get` never throws: a Redis failure degrades to a **miss**, and
the caller falls through to PostgreSQL. That is why a cache outage costs latency
rather than errors.

Redirects continue to serve: in-process LRU first, then Postgres. The degraded
path was measured at **13,263 rps, p50 3.38 ms, p95 6.07 ms, p99 8.93 ms,
p99.9 18.97 ms, 100% success over 132,668 requests** (50 concurrent, 10 s, no
Redis). Cache attribution during that run: **156,474 local-LRU hits against 231
misses** — the in-process tier carried the entire load.

**Action.**

1. Confirm redirects are still succeeding: `redirect_total{result="success"}`
   should be flat, not falling. If it is falling, this is §5 or §6, not §4.
2. Restore Redis at normal working priority. The breaker probes with exactly one
   request every `REDIS_BREAKER_RESET_TIMEOUT_MS` (10 s) and closes on success —
   no restart or manual intervention is needed.
3. **Note the side effect:** with Redis unavailable the rate limiter cannot count
   and **fails open** by default (`RATE_LIMIT_FAIL_CLOSED=false`). See §9.
4. Do not disable the local cache, do not fail readiness, do not restart pods.
   Restarting empties the in-process LRU that is currently absorbing the load.

**Escalate to a page only if** redirect success rate drops, or if Redis is down
while Postgres is also unhealthy (§6).

> Honest caveat: Redis has **never been exercised against a real Redis server**
> in this build — the tests use fakes, and the measured run above had Redis
> absent entirely. Breaker *recovery* against real Redis is unverified
> ([`docs/10-production-readiness.md`](10-production-readiness.md) blocker 3).

---

## 5. PostgreSQL is down

**Symptom.** `/ready` returns 503, replicas leave the load-balancer pool;
`redirect_total{result="unavailable"}` rising;
`degraded_operations_total{operation="resolve",reason="database_unavailable"}`;
`db_pool_connections{state="waiting"}` pinned; writes return 503.

**Diagnosis.** Two very different situations:

| Cache state              | Behaviour                                                          | Severity |
| ------------------------ | ------------------------------------------------------------------ | -------- |
| Warm (Redis and/or LRU)  | Hot links keep redirecting from cache; only misses fail            | Serious, serving |
| Cold                     | Redirects return 503 + `Retry-After`, fast, never hanging          | Total outage |

Writes fail with **503** (`DependencyUnavailableError` → `unavailable` → 503 in
`http/problem.ts`). `ResolveLinkService` fails fast rather than hanging on
purpose — a hung request holds a connection and makes the outage worse.

**Action.**

1. **Page.** This is Tier 0 and Tier 1.
2. Check `/health` on a replica: `checks.database`, `dbPool`.
3. Determine whether it is the database or the path to it: connection limit,
   credentials, network, disk.
4. **Do not restart the API pods.** Their in-process LRU is the only thing still
   serving. A restart discards it and converts a partial outage into a total one.
   This is the single most common instinctive mistake here.
5. If it is pool exhaustion rather than a dead database, look for a long-running
   query in `pg_stat_activity` — the statement timeout is
   `PG_STATEMENT_TIMEOUT_MS` (5,000 ms), so anything older than that is either a
   worker job or something that escaped the timeout.
6. Recovery: readiness returns to 200 automatically once `SELECT 1` succeeds. No
   manual step.
7. RPO 5 min / RTO 30 min. If restore is required, `links` is the only table
   whose loss is not tolerable; `click_events` loss is acceptable
   ([ADR 0003](adr/0003-analytics-is-lossy-under-duress.md)).
   **No restore drill has ever been run** — RPO/RTO are configuration claims,
   not measured ones.

---

## 6. Redis **and** PostgreSQL are down

**Symptom.** `/ready` 503 everywhere; `/health` `unhealthy` with both checks
`down`; `circuit_breaker_state{circuit="redis"} = 2`; a *fraction* of redirects
still return 302 while the rest return 503.

**Diagnosis.** This is the floor of the degradation model. Only the in-process
LRU is left:

| Property         | Value                                                      |
| ---------------- | ---------------------------------------------------------- |
| Capacity         | `LOCAL_CACHE_MAX_ENTRIES` = 10,000 entries **per replica**  |
| Entry lifetime   | `LOCAL_CACHE_TTL_MS` = 5,000 ms                             |
| Therefore serves | Only codes hit within the last 5 seconds, on *that* replica |

The practical consequence: the hottest handful of links keep working; everything
else returns 503 + `Retry-After`. Because the TTL is 5 s, the served set shrinks
continuously unless traffic keeps re-warming it. Two replicas will serve
*different* subsets, so a client may see a link work and then fail on the next
request — that is expected, not a routing bug.

**Action.**

1. **Page. This is a total outage in progress.**
2. **Do not restart, redeploy, or scale the API.** Every one of those actions
   empties the only cache still serving traffic. Scaling *up* is actively
   harmful: new replicas start cold and dilute the hit rate.
3. Restore **PostgreSQL first**, not Redis. Postgres is the system of record;
   once it is back, redirects resolve from it and Redis re-warms on its own.
   Redis holds nothing that is not reconstructible from Postgres.
4. Watch `redirect_total{result="success"}` recover before restoring Redis.
5. Only once both are healthy, verify `/health` reads `healthy` and the redis
   breaker has closed (it probes once per 10 s and closes on the first success).

---

## 7. Analytics buffer filling / events dropping

**Symptom.** `analytics_buffer_size` climbing toward
`ANALYTICS_BUFFER_MAX_EVENTS` (10,000, **per replica**);
`analytics_events_dropped_total` increasing;
`analytics_flush_total{result="failure"}` non-zero; `/health` →
`analyticsBuffered` high.

**Diagnosis.** Drop-on-full is a **decision, not a defect**
([ADR 0003](adr/0003-analytics-is-lossy-under-duress.md)). The counter exists so
the trade-off is visible. Read the drop reason label
(`application/analytics/ClickRecorder.ts`):

| `reason`                     | Means                                              |
| ---------------------------- | -------------------------------------------------- |
| `buffer_full`                | Producing faster than flushing; **newest** dropped |
| `buffer_full_evicted_oldest` | Same, with `ANALYTICS_DROP_ON_FULL=false`          |
| `flush_failed`               | The batch insert threw; batch discarded, not retried |
| `record_error`               | Defect constructing an event — investigate as a bug |

**First decide: spike or sustained.** They have different causes and different
responses.

| Shape                                                    | Read it as                                                   | Response |
| -------------------------------------------------------- | ------------------------------------------------------------ | -------- |
| A single step, then flat (`increase(...[5m])` returns to 0) | A traffic burst or one failed flush. Self-correcting        | Note the count in the incident log. **No action.** |
| Bumps aligned with pod restarts                           | Final flush did not complete during shutdown                 | Check the grace period (§1.1)                       |
| Sustained non-zero rate over 15+ min with `reason="buffer_full"` | Ingest genuinely exceeds flush throughput             | Tune, in the order below                            |
| Sustained with `reason="flush_failed"`                    | Postgres is the problem, wearing a different hat             | Go to §5                                            |

**Action.**

1. **Do not page.** Redirects are unaffected by construction; verify that with
   `redirect_total` before doing anything else.
2. `flush_failed` → look at Postgres: is `click_events` writable, is the pool
   exhausted? Usually §5.
3. Sustained `buffer_full` with healthy flushes → raise
   `ANALYTICS_FLUSH_BATCH_SIZE` and/or lower `ANALYTICS_FLUSH_INTERVAL_MS`
   first. Raise `ANALYTICS_BUFFER_MAX_EVENTS` only after confirming memory
   headroom — the buffer is heap, and `crossValidate` will reject a batch size
   larger than the buffer.
4. `record_error` → a real bug. Capture the log line and file it; the recorder
   catches it so the redirect path cannot be affected.
5. Record the drop count in the incident notes. Analytics for that window are an
   undercount, and someone will ask.

---

## 8. Circuit breaker open

**Symptom.** `circuit_breaker_state{circuit=…} = 2` (0=closed, 1=half_open,
2=open); log line `Circuit breaker state changed`.

**Diagnosis.** Two breakers exist (`backend/src/composition.ts`):

| Circuit            | Guards                    | Consequence when open                      | Section |
| ------------------ | ------------------------- | ------------------------------------------ | ------- |
| `redis`            | link cache reads/writes   | Degraded, still serving                    | §4      |
| `rate_limit_store` | rate-limit counters       | No rate limiting (fail-open default)       | §9      |

Opening requires `REDIS_BREAKER_FAILURE_THRESHOLD` (5) **consecutive** failures.
It is a statement about the dependency, not about this service.

**Action.**

1. Identify which circuit; the consequence differs entirely.
2. `GET /health` → `circuits` shows `state`, `consecutiveFailures`,
   `totalSuccesses`, `totalFailures`, `totalRejections`.
3. Fix the dependency. Recovery is automatic: after
   `REDIS_BREAKER_RESET_TIMEOUT_MS` the breaker admits exactly **one** probe;
   success closes it, failure re-opens and restarts the full timer. Admitting
   full load on recovery would re-saturate a dependency that is only just back.
4. A breaker that flaps (open → closed → open) means the dependency is
   *marginal*, not failed. Investigate latency and timeouts
   (`REDIS_COMMAND_TIMEOUT_MS=250`) rather than availability.
5. `CircuitBreaker.reset()` forces the breaker closed. It exists as an escape
   hatch; using it while the dependency is still sick simply re-creates the
   pile-up the breaker prevents.

---

## 9. Rate-limit store unavailable

**Symptom.**
`degraded_operations_total{operation="rate_limit",reason="store_unavailable"}`
rising; `rate_limit_hits_total` drops to zero;
`circuit_breaker_state{circuit="rate_limit_store"} = 2`.

**Diagnosis.** Redis is the counter store. When it is unreachable the limiter
cannot count, and the default is to **allow** the request
(`RATE_LIMIT_FAIL_CLOSED=false`,
`backend/src/infrastructure/ratelimit/RateLimiter.ts`). The failure is explicit,
not accidental: the store returns a `-1` sentinel meaning "could not count", and
the fail-open branch tests for it.

This is deliberate. Failing closed would convert a cache outage into a total
outage, which is the exact coupling the architecture exists to avoid. **The
trade-off is real — during a Redis outage there is effectively no rate
limiting.**

**Action.**

1. Restore Redis (§4).
2. If the outage coincides with an active abuse incident, invert the trade: set
   `RATE_LIMIT_FAIL_CLOSED=true` and restart. Write and admin calls are then
   rejected with 429 while the store is unavailable; **redirects are unaffected**
   either way, because the redirect path does not consult the limiter at all
   today (§15).
3. Revert `RATE_LIMIT_FAIL_CLOSED` once Redis is healthy. Leaving it on means a
   future Redis blip takes the write API down.

---

## 10. Migration advisory lock stuck

**Symptom.** A deploy hangs at the migration step; no output; other replicas
also blocked.

**Diagnosis.** `migrate.ts` holds PostgreSQL session-level advisory lock
`8675309` for the duration of `up` and `down`. A second migrator blocks until it
is released. The lock lives only as long as its session, so a *crashed* migrator
cannot wedge it permanently — but a *hung* one can hold it indefinitely.

**Action.**

```sql
-- Who holds it?
SELECT pid, state, wait_event_type, query, now() - query_start AS age
  FROM pg_stat_activity
 WHERE pid IN (
   SELECT pid FROM pg_locks
    WHERE locktype = 'advisory' AND objid = 8675309
 );
```

1. If a migration is genuinely running (a long `CREATE INDEX`), **wait**. Killing
   it mid-DDL is worse; each migration is transactional, so an interrupted one
   rolls back cleanly, but the deploy still fails and you have gained nothing.
2. If the session is `idle` or its pod is gone,
   `SELECT pg_terminate_backend(<pid>);` releases the lock. Prefer
   `pg_terminate_backend` over `pg_advisory_unlock` from another session — the
   lock is session-scoped and cannot be released from outside its owner.
3. Then `npm run migrate:status --workspace=backend`. It reports applied,
   pending, and any file **`MODIFIED SINCE APPLIED`**. That marker means someone
   edited an applied migration; that is the real problem, and the fix is a new
   migration, never an edit.
4. Never delete rows from `schema_migrations` to "unstick" a deploy. That is how
   environments silently diverge, and the checksum check exists specifically to
   catch it.

---

## 11. Hot-key latency spike

**Symptom.** `redirect_duration_seconds` p99 spikes while overall RPS is normal
or slightly elevated; `cache_lookup_total{result="miss"}` spikes in bursts that
correlate with cache TTL boundaries, and `db_query_duration_seconds` follows.

**Diagnosis.** A viral link's cache entry expires and every concurrent request
misses at once — a stampede onto one row. Two mitigations already exist:

- `Singleflight`
  (`backend/src/infrastructure/resilience/singleflight.ts`) coalesces concurrent
  misses for the same code into **one** database query.
- The in-process LRU absorbs repeat hits without touching Redis.

So a spike here means either the coalescing window is being exceeded across many
replicas, or the local cache is too small for the working set.

**Action.**

1. Check `cache_lookup_total{tier="local",result="miss"}` against `hit`. A high
   local miss ratio with a small working set means `LOCAL_CACHE_MAX_ENTRIES`
   (10,000) is too small — raise it.
2. Check whether it really is one key. The metrics deliberately carry **no
   per-link labels** (cardinality discipline — see
   [`docs/07-monitoring-guide.md`](07-monitoring-guide.md) §2). Identify the hot
   code from access logs or `click_rollups`, never from Prometheus.
3. Raising `CACHE_TTL_SECONDS` (3,600) reduces expiry stampedes but widens the
   staleness window after a delete. Do not raise it during an abuse incident.
4. If the destination itself is failing, there is nothing to do here — this
   service only issues the redirect.
5. Known unknown: hot-key eviction at 100M links is **unmeasured**. The measured
   run used 12 codes, which fit entirely in cache.

---

## 12. Abuse / phishing takedown

**Symptom.** Report from a user, a registrar, a browser-safety vendor, or a
spike in `url_rejected_total{reason="private_network"}` (someone probing for
SSRF).

**Diagnosis.** PR-1 is the existential risk in this product class: sustained
phishing abuse gets the domain blocklisted by browsers, which kills **every link
in the corpus at once**. Takedown speed matters more than investigation depth.

**Action — kill first, investigate second.**

1. Delete the link:
   ```
   DELETE /api/v1/links/{id}     (X-API-Key: an owner-scoped key)
   ```
   This soft-deletes the row (`PostgresLinkRepository.softDelete`, scoped by
   `owner_id` **in the statement**), invalidates the in-process cache on that
   replica and the Redis entry globally, and writes an `audit_log` record.
2. **Know the window.** `TieredLinkCache.invalidate` clears tier 1 on *this*
   replica and tier 2 globally. It **cannot** clear tier 1 on other replicas —
   there is no broadcast channel between them, and a pub/sub invalidation channel
   was considered and rejected for v1. Other replicas therefore keep serving the
   link for up to `LOCAL_CACHE_TTL_MS` (**5 s**). After that it returns **410
   Gone**.
3. If seconds matter, restart the replicas *after* the delete to clear tier 1
   immediately. Safe here, because the delete is already persisted — this is the
   one situation in this runbook where restarting pods is correct.
4. Verify: `curl -si https://<host>/<code>` → expect **410**. Check from more
   than one replica, or wait out the 5 s window.
5. Identify blast radius: the offending link's `owner_id`, then
   `GET /api/v1/links` for that owner, and `audit_log` for `link.create` entries
   from the same `actor_id`.
6. If the key is compromised or the tenant is malicious, revoke the API key
   (`api_keys.revoked_at`). Revocation takes effect within
   `API_KEY_CACHE_TTL_SECONDS` (60 s) — **that TTL is the revocation window**,
   not a performance setting.
7. Record everything. `audit_log` is append-only and is the artifact a registrar
   or vendor will ask for. See
   [`docs/04-security-guide.md`](04-security-guide.md) §4.3 for what they
   specifically want.

**What this service will not do:** block the destination category outright.
Being an open redirect is inherent to the product; managing it operationally is
the design, and blocking would delete the product
([`architecture.md` §2.3](../architecture.md)).

---

## 13. `code_generation_exhausted_total` > 0

**Symptom.** `code_generation_exhausted_total` is non-zero; link creation returns
**500** with code `CODE_GENERATION_EXHAUSTED`; `code_generation_retries_total`
has usually been rising for some time beforehand.

**Diagnosis.** `CreateLinkService` generates a random code, inserts it, and lets
the unique constraint arbitrate. On conflict it retries up to
`SHORT_CODE_MAX_RETRIES` (5). Exhausting that budget is a **hard failure by
design** — the alternative, widening the search or overwriting, risks silently
reassigning a code that is already in use and redirecting existing traffic
somewhere else (`domain/shared/errors.ts`, `CodeGenerationExhaustedError`).

Three possible causes, in order of likelihood:

| Cause                                 | Distinguishing signal                                                    |
| ------------------------------------- | ------------------------------------------------------------------------ |
| The generator is not actually random  | Retries rise *immediately* after a deploy that touched `ShortCodeGenerator` or `SHORT_CODE_ALPHABET`; codes repeat visibly |
| Keyspace pressure (genuine saturation)| `code_generation_retries_total` per creation has been climbing slowly for weeks; `links` row count is within an order of magnitude of `62^SHORT_CODE_LENGTH` |
| Alphabet or length misconfigured      | `SHORT_CODE_LENGTH` reduced, or `SHORT_CODE_ALPHABET` shortened, in a recent config change |

At the design corpus the expected retry rate is **2.84×10⁻⁵ per creation**, and
a 5-attempt budget fails with probability 1.8×10⁻²³
([ADR 0004](adr/0004-opaque-random-short-codes.md)). Any observable retry rate is
therefore far outside the model, and this counter reaching non-zero is a real
signal, not noise.

**Action.**

1. **Page.** Link creation is failing for real users, and the cause is either a
   broken CSPRNG or a saturated keyspace — both need an engineer.
2. Check the config first, it is the cheapest: `SHORT_CODE_LENGTH`,
   `SHORT_CODE_ALPHABET`, `SHORT_CODE_MAX_RETRIES`. A recent change here explains
   it instantly.
3. Compare `rate(code_generation_retries_total[1h])` against
   `rate(links_created_total[1h])`. A ratio meaningfully above 10⁻⁴ means the
   distribution is not uniform — suspect the generator, not the keyspace.
4. Immediate mitigation for genuine keyspace pressure: **increase
   `SHORT_CODE_LENGTH`**. This is safe and backward-compatible — existing codes
   keep resolving because lookup is by exact match, and only newly minted codes
   are longer. Raising `SHORT_CODE_MAX_RETRIES` instead only buys a little time
   and hides the trend.
5. Do **not** work around it by allowing overwrite. Reassigning a live code
   redirects existing published traffic to a different destination.

---

## 14. Rotating `API_KEY_HASH_PEPPER`

> **WARNING. A naive rotation revokes every API key in the system, instantly and
> irreversibly.**

`api_keys.key_hash` is `HMAC-SHA256(pepper, plaintext)`
(`infrastructure/security/hashing.ts`). Changing the pepper invalidates every
stored hash, and the plaintext keys **cannot be re-hashed because they were never
stored** — a key exists in plaintext exactly once, in the response that created
it. There is no recovery path and no "undo" beyond restoring the previous pepper
value.

Rotate only when the pepper is believed compromised. The full procedures are in
[`docs/04-security-guide.md` §3.2](04-security-guide.md); the operational
summary:

| Path                            | Customer impact                 | Requires        |
| ------------------------------- | ------------------------------- | --------------- |
| **A — dual-pepper migration**   | None                            | A code change   |
| **B — forced reissue**          | Every key stops working at cutover | Nothing        |

**Path A, the dual-pepper migration, step by step.**

1. Add `API_KEY_HASH_PEPPER_PREVIOUS` to `config/env.ts` and `.env.example`
   (same commit — §7 of the developer guide).
2. Change `AuthenticateApiKey` to verify against the **current** pepper first,
   then fall back to the previous one.
3. On a successful match against the *previous* pepper, transparently rewrite
   that row's `key_hash` using the new pepper. This is what makes the migration
   self-completing: every key that is used migrates itself.
4. Deploy. Set `API_KEY_HASH_PEPPER` to the new value and
   `API_KEY_HASH_PEPPER_PREVIOUS` to the old one.
5. Wait longer than the longest realistic key idle period. Weeks, not hours — a
   key used quarterly is a key that will break if you cut over in a day.
6. Query for rows still holding old-pepper hashes. Contact those owners directly
   and reissue; do not silently strand them.
7. Remove `API_KEY_HASH_PEPPER_PREVIOUS` and delete the fallback code path.
   Leaving it in place means the compromised pepper still authenticates.

Step 7 is the one that gets forgotten, and skipping it means the rotation
accomplished nothing.

**Path B** is announce a cutover window → change the pepper → deploy → reissue
every key. Use it only when the compromise is confirmed and immediate.

Either way, `key_prefix` (8 base64url characters, 48 bits of a 256-bit secret)
lets an owner identify *which* of their keys is which without ever exposing the
key. `VISITOR_HASH_SECRET` and `POSTGRES_PASSWORD` rotate under different rules —
see [`docs/04-security-guide.md` §3](04-security-guide.md).

---

## 15. Standing caveats an operator must know

| Caveat                                                                                       | Consequence                                              |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `RateLimiter.consumeRedirect` is implemented but **not wired into the redirect route**         | No per-IP redirect limit today, regardless of `RATE_LIMIT_REDIRECT_PER_IP_PER_MIN`. Edge/WAF rate limiting is the only redirect-path control |
| Rate limiting fails **open** by default                                                        | A Redis outage removes write-path limits (§9)            |
| Local cache invalidation is not broadcast                                                      | Up to 5 s of post-delete redirects on other replicas (§12) |
| Analytics is per-replica buffered                                                              | `analytics_buffer_size` must not be summed across pods   |
| `country_code` is always `NULL` (`GEOIP_ENABLED=false`, no lookup implemented)                  | Country breakdowns are empty; not a data-loss incident   |
| `TRACING_ENABLED` / `OTEL_*` are parsed but not implemented                                    | There are no traces to look for                          |
| `Idempotency-Key` is contract-only; no handler reads it                                        | A retried create mints a second link                     |
| Single region                                                                                  | Region loss is a total outage, bounded by RPO 5 min / RTO 30 min |
| CI has never run; no container has ever been built; no Terraform has been applied; no restore drill has been performed | Every deployment-path claim in §1 is designed, not proven |
