# 07 — Monitoring guide

Every metric this service emits, the question it exists to answer, when it should
wake someone, and which runbook section to open when it does.

Source of truth: `backend/src/infrastructure/observability/metrics.ts`. If a
metric is not in that file it does not exist, regardless of what a dashboard
template suggests.

Runbook sections referenced as **§n** are in
[`docs/03-operations-runbook.md`](03-operations-runbook.md).

---

## 1. Where the signals are

| Surface     | Path                     | Use for                                                          |
| ----------- | ------------------------ | ---------------------------------------------------------------- |
| Metrics     | `GET /metrics`           | Everything below. Registered only when `METRICS_ENABLED=true`     |
| Liveness    | `GET /live`              | Orchestrator restart decisions. No I/O, no dependencies           |
| Readiness   | `GET /ready`             | Load-balancer membership. **PostgreSQL only** — Redis excluded    |
| Diagnostics | `GET /health`            | Human inspection: circuits, cache stats, buffer depth, pool       |
| Audit       | `audit_log` table        | Who created or deleted what, append-only                          |
| Logs        | stdout, pino JSON        | Correlated by `x-request-id`, echoed on every response            |

`/health` returns HTTP **200** while `degraded` and 503 only when PostgreSQL is
down. Do not alert on the `/health` status string; alert on the metrics below.
The string is for the human who has already been paged.

Gauges are refreshed at scrape time (`ctx.refreshGauges()`), not continuously, so
their timestamps track the scrape rather than the last write.

Every series carries a default `service` label from `SERVICE_NAME`.
`collectDefaultMetrics` also exports the standard Node process metrics — heap,
GC, file descriptors, and **event-loop lag**, which is the metric that reveals
the exact failure the circuit breaker exists to prevent.

---

## 2. Cardinality discipline — read this before adding a metric

**No metric in this service is labelled with a short code, link id, API key, or
URL.** That is a hard rule, stated at the top of `metrics.ts`, and it is not
fastidiousness.

At the design corpus of 100M links, one per-link counter is **100 million time
series**. Prometheus holds every active series in memory; a single such metric
would destroy any instance it was pointed at, and the failure arrives as an OOM
kill of the monitoring system during the incident you added the metric to
diagnose.

| Question                          | Answer it with                                      |
| --------------------------------- | ---------------------------------------------------- |
| Is the redirect path healthy?     | Prometheus                                           |
| Which cache tier is serving?      | Prometheus                                           |
| **Which link is hot?**            | `click_rollups` / access logs — **never** Prometheus |
| **Which API key is abusing us?**  | `audit_log` — **never** Prometheus                   |

Every label set below is low-cardinality and enumerable. The values are listed
explicitly in §3 so you can verify that before writing a query.

Two consequences when querying:

- prom-client does not emit a labelled counter series until its first `inc()`.
  A metric that has never fired is **absent**, not zero. Use `or vector(0)` where
  an alert must survive that.
- `analytics_buffer_size` is **per replica**. Summing it across pods produces a
  number that means nothing.

---

## 3. The metric catalogue

### 3.1 Redirect path — Tier 0

| Metric | Type | Labels (values) | Question it answers |
| ------ | ---- | --------------- | -------------------- |
| `redirect_total` | Counter | `result` = `success`, `not_found`, `gone`, `unavailable`, `error`; `status` = the emitted redirect status on success, `0` otherwise | Is the redirect path healthy, and what is the outcome mix? |
| `redirect_duration_seconds` | Histogram | `result` | Are we meeting NFR-1 (p50 < 5 ms, p99 < 25 ms, p99.9 < 60 ms)? |
| `cache_lookup_total` | Counter | `tier` = `local`, `redis`; `result` = `hit`, `miss` | Which cache tier is serving traffic? |

`result` is not a synonym for "error". `not_found` and `gone` are **correct**
outcomes — a mistyped code and a taken-down link respectively. Only `unavailable`
and `error` are service failures, and the SLI in §5 counts them accordingly.

The histogram buckets are `0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
0.5, 1` — chosen around the NFR targets rather than prom-client's defaults, which
have almost no resolution below 100 ms and would make the SLO unmeasurable.

There is **no** `tier="database"` label. A read that misses both cache tiers
falls through to PostgreSQL and shows up in `db_query_duration_seconds`. A rising
`cache_lookup_total{tier="redis",result="miss"}` share is the leading indicator
of a cache problem, visible well before any latency alert fires.

| Alert | Expression sketch | Sev | Runbook |
| ----- | ----------------- | --- | ------- |
| Redirect failure rate > 0.05% for 5 m | see §5 burn-rate alerts | **P1** | §5, §6 |
| Redirect p99 > 25 ms for 10 m | `histogram_quantile(0.99, …) > 0.025` | P2 | §11 |
| Redirect p99 > 60 ms for 5 m | same, `> 0.06` | **P1** | §5, §11 |
| `redirect_total{result="not_found"}` share > 20% for 10 m | corpus damage or an enumeration scan | P2 | §3, [04 §R-4](04-security-guide.md) |
| Local cache hit ratio < 50% for 15 m | working set exceeds `LOCAL_CACHE_MAX_ENTRIES` | P3 | §11 |

### 3.2 Reliability

| Metric | Type | Labels (values) | Question it answers |
| ------ | ---- | --------------- | -------------------- |
| `circuit_breaker_state` | Gauge | `circuit` = `redis`, `rate_limit_store` | Which degradation tier are we operating in? `0` closed, `1` half-open, `2` open |
| `degraded_operations_total` | Counter | `operation` = `cache_get`, `cache_set`, `cache_set_negative`, `cache_invalidate`, `rate_limit`, `resolve`; `reason` = `redis_unavailable`, `corrupt_entry`, `store_unavailable`, `database_unavailable` | How often are we shedding work to stay up? |

These two are the observability half of the degradation model. Every degraded
mode in `architecture.md` §2.2 emits one of them; none of them is silent. That is
the property that makes "graded degradation" auditable rather than aspirational.

| Alert | Expression sketch | Sev | Runbook |
| ----- | ----------------- | --- | ------- |
| `circuit_breaker_state{circuit="redis"} == 2` for 5 m | | **P3 — ticket, do not page** | §4 |
| `circuit_breaker_state{circuit="rate_limit_store"} == 2` for 5 m | | P3 | §9 |
| Either circuit flapping: `changes(circuit_breaker_state[15m]) > 4` | dependency is marginal, not failed | P2 | §8 |
| `degraded_operations_total{reason="database_unavailable"}` increasing | every tier exhausted | **P1** | §5 |
| `degraded_operations_total{reason="corrupt_entry"}` increasing | a deploy changed the cached shape | P2 | §3 |
| `degraded_operations_total{operation="cache_invalidate"}` increasing | invalidations are not reaching Redis — deleted links stay live for the full TTL | **P2, correctness** | §12 |

The last row deserves its severity. A failed *read* against Redis costs latency;
a failed *invalidation* means a taken-down link keeps redirecting for up to
`CACHE_TTL_SECONDS` (3,600 s) instead of `LOCAL_CACHE_TTL_MS` (5 s). That is a
three-orders-of-magnitude difference during a phishing takedown, which is why
`TieredLinkCache.deleteQuietly` surfaces it explicitly.

**Redis open is not a page.** The measured degraded path sustained 13,263 rps at
p99 8.93 ms with Redis absent. Paging on it trains people to ignore the pager.

### 3.3 Analytics — Tier 2

| Metric | Type | Labels (values) | Question it answers |
| ------ | ---- | --------------- | -------------------- |
| `analytics_buffer_size` | Gauge | — | How close is this replica to dropping events? |
| `analytics_events_dropped_total` | Counter | `reason` = `buffer_full`, `buffer_full_evicted_oldest`, `flush_failed`, `record_error` | **Are we losing analytics data?** |
| `analytics_flush_total` | Counter | `result` = `success`, `failure` | Is the drain working? |
| `analytics_flush_duration_seconds` | Histogram | — | Is the drain fast enough to keep up? |

Dropping under pressure is a deliberate decision (NFR-8,
[ADR 0003](adr/0003-analytics-is-lossy-under-duress.md)) — but it must never be
**silent**. `analytics_events_dropped_total` is the counter that makes the
trade-off visible, and it is the reason the trade-off is defensible.

Buckets: `0.005, 0.01, 0.05, 0.1, 0.5, 1, 5`.

| Alert | Expression sketch | Sev | Runbook |
| ----- | ----------------- | --- | ------- |
| Sustained drops: `rate(analytics_events_dropped_total[15m]) > 0` for 15 m | | P3 — **ticket, never page** | §7 |
| Spike only (returns to 0 within 5 m) | do not alert; note it | — | §7 |
| `analytics_events_dropped_total{reason="record_error"}` > 0 | a defect, not saturation | P2 | §7 |
| `analytics_buffer_size > 0.8 * ANALYTICS_BUFFER_MAX_EVENTS` for 10 m | drops are imminent | P3 | §7 |
| `rate(analytics_flush_total{result="failure"}[5m]) > 0` for 10 m | usually PostgreSQL wearing a different hat | P2 | §5, §7 |

**Spike versus sustained is the whole diagnosis here** and the alert must encode
it. A single step in the counter is a traffic burst absorbing correctly; a
sustained non-zero *rate* means ingest genuinely exceeds flush throughput. Alert
on `rate()` over a 15-minute window, never on the raw counter being non-zero —
the counter is monotonic and will be non-zero forever after the first burst.

### 3.4 Write path — Tier 1

| Metric | Type | Labels (values) | Question it answers |
| ------ | ---- | --------------- | -------------------- |
| `links_created_total` | Counter | `alias_type` = `custom`, `generated` | Business volume, and the custom/generated mix |
| `code_generation_retries_total` | Counter | — | **Is the keyspace filling up?** |
| `code_generation_exhausted_total` | Counter | — | Have creations started failing outright? |

These two directly validate the capacity analysis in `ShortCodeGenerator.ts`. At
the design corpus the expected retry rate is **2.84×10⁻⁵ per creation**, so any
observable retry rate is far outside the model. A rising retry rate is the
earliest possible warning that `SHORT_CODE_LENGTH` needs to grow — long before
anything user-visible happens.

| Alert | Expression sketch | Sev | Runbook |
| ----- | ----------------- | --- | ------- |
| `increase(code_generation_exhausted_total[5m]) > 0` | creations are failing with 500 | **P1** | §13 |
| Retry ratio > 10⁻⁴: `rate(code_generation_retries_total[1h]) / rate(links_created_total[1h]) > 0.0001` | non-uniform generator, or genuine saturation | P2 | §13 |
| `rate(links_created_total[1h]) == 0` during business hours | the write path is dead, or auth is broken | P2 | §5, [06 §11](06-troubleshooting.md) |

### 3.5 Security

| Metric | Type | Labels (values) | Question it answers |
| ------ | ---- | --------------- | -------------------- |
| `url_rejected_total` | Counter | `reason` = `scheme_not_allowed`, `malformed`, `too_long`, `private_network`, `dns_resolution_failed`, `embedded_credentials`, `self_referencing` | **Are we under attack?** |
| `auth_failures_total` | Counter | `reason` = `missing`, `malformed`, `unknown`, `revoked`, `expired` | Credential stuffing, or a client with a stale key? |
| `rate_limit_hits_total` | Counter | `scope` = `write`, `read` (`redirect` is never emitted today) | Who is hitting a quota? |

`auth_failures_total` exists precisely because the API deliberately gives the
caller **no** information: every authentication failure returns an identical 401,
because differentiating them tells an attacker which guess was a real key. The
distinction is recorded here, where only defenders can see it.

`url_rejected_total{reason="private_network"}` is the SSRF probe signal. A spike
is someone testing whether the guard exists — not a usability problem, and it
should route to security rather than to the on-call engineer for latency.

| Alert | Expression sketch | Sev | Runbook |
| ----- | ----------------- | --- | ------- |
| `rate(url_rejected_total{reason="private_network"}[5m])` above baseline | SSRF probing | P2 — security | §12, [04 §4](04-security-guide.md) |
| `rate(auth_failures_total{reason="unknown"}[5m])` above baseline | key guessing | P2 — security | [04 §4.3](04-security-guide.md) |
| `rate(auth_failures_total{reason="revoked"}[5m]) > 0` for 10 m | a revoked key is still in active use somewhere | P3 | [04 §4.3](04-security-guide.md) |
| `rate_limit_hits_total` sustained on one scope | abuse, or a legitimate integration that outgrew its quota | P3 | §9 |
| `rate_limit_hits_total` drops to **zero** while `degraded_operations_total{operation="rate_limit"}` rises | limiting has failed **open** | P2 | §9 |

That last alert is the one people forget to write. A limiter that has stopped
counting looks identical to a quiet period on every dashboard.

### 3.6 Dependencies

| Metric | Type | Labels (values) | Question it answers |
| ------ | ---- | --------------- | -------------------- |
| `db_query_duration_seconds` | Histogram | `operation` — dotted logical names, e.g. `link.find_by_code`, `link.insert`, `link.soft_delete`, `link.list` | Which query is slow? |
| `db_pool_connections` | Gauge | `state` = `total`, `idle`, `waiting` | Is the pool the bottleneck? |

`operation` is a hand-written logical name passed to `db.query`, not the SQL
text — bounded cardinality by construction, and stable across query rewrites.

Buckets: `0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5`.

| Alert | Expression sketch | Sev | Runbook |
| ----- | ----------------- | --- | ------- |
| `db_pool_connections{state="waiting"} > 0` for 5 m | pool exhaustion; requests are queuing | P2 | §5 |
| `db_pool_connections{state="waiting"} > 0` for 15 m | | **P1** | §5 |
| `histogram_quantile(0.99, db_query_duration_seconds{operation="link.find_by_code"}) > 0.05` | the hot-path read has degraded | P2 | §11 |
| `nodejs_eventloop_lag_p99_seconds > 0.1` for 5 m | the event loop is saturating — the failure the breaker exists to prevent | **P1** | §4, §5 |

---

## 4. Example PromQL

```promql
# --- Redirect health -------------------------------------------------------

# Failure ratio. not_found and gone are correct outcomes, not failures.
sum(rate(redirect_total{result=~"unavailable|error"}[5m]))
  /
sum(rate(redirect_total[5m]))

# p99 latency against the NFR-1 budget of 25 ms.
histogram_quantile(
  0.99,
  sum by (le) (rate(redirect_duration_seconds_bucket[5m]))
)

# Fraction of redirects served inside the 25 ms budget -- the latency SLI.
sum(rate(redirect_duration_seconds_bucket{le="0.025"}[5m]))
  /
sum(rate(redirect_duration_seconds_count[5m]))

# --- Cache ------------------------------------------------------------------

# In-process hit ratio. Below ~0.5 with a small working set means
# LOCAL_CACHE_MAX_ENTRIES is too small.
sum(rate(cache_lookup_total{tier="local",result="hit"}[5m]))
  /
sum(rate(cache_lookup_total{tier="local"}[5m]))

# Redis miss share climbing toward 1 is the leading indicator of a cache
# problem, and appears well before any latency alert.
sum(rate(cache_lookup_total{tier="redis",result="miss"}[5m]))
  /
sum(rate(cache_lookup_total{tier="redis"}[5m]))

# --- Degradation ------------------------------------------------------------

# Any circuit open right now.
max by (circuit) (circuit_breaker_state) == 2

# Invalidations failing to reach Redis: a correctness problem, not a latency one.
rate(degraded_operations_total{operation="cache_invalidate"}[5m]) > 0

# --- Analytics --------------------------------------------------------------

# Sustained loss. `or vector(0)` keeps the alert evaluable before the counter
# has ever been incremented.
(sum(rate(analytics_events_dropped_total[15m])) or vector(0)) > 0

# Buffer pressure, per replica -- never sum this across pods.
max by (instance) (analytics_buffer_size)

# --- Keyspace ---------------------------------------------------------------

# Retries per creation. Expected ~2.84e-5; anything above 1e-4 is off-model.
sum(rate(code_generation_retries_total[1h]))
  /
sum(rate(links_created_total[1h]))

# --- Security ---------------------------------------------------------------

# SSRF probing.
sum(rate(url_rejected_total{reason="private_network"}[5m]))

# Rate limiting has silently failed open.
sum(rate(degraded_operations_total{operation="rate_limit"}[5m])) > 0
  and
sum(rate(rate_limit_hits_total[5m])) == 0
```

---

## 5. SLOs and error-budget burn

Targets are NFR-7, restated from
[`docs/01-requirements-analysis.md`](01-requirements-analysis.md). The asymmetry
is the point: the redirect tier gets a stricter target than the write tier
because a redirect sits inside a human's page load and a link creation does not.

| SLO                | Target  | Window  | Error budget       |
| ------------------ | ------- | ------- | ------------------ |
| Redirect availability | **99.95%** | 30 days | 0.05% ≈ **21.6 min** |
| Write availability    | **99.9%**  | 30 days | 0.1%  ≈ **43.2 min** |
| Redirect latency      | 99% of redirects < 25 ms | 30 days | 1% of requests |

### 5.1 SLI definitions

| SLI | Good events | Total events |
| --- | ----------- | ------------ |
| Redirect availability | `redirect_total{result=~"success\|not_found\|gone"}` | `redirect_total` |
| Redirect latency | `redirect_duration_seconds_bucket{le="0.025"}` | `redirect_duration_seconds_count` |
| Write availability | non-5xx responses on `/api/v1/*` | all responses on `/api/v1/*` |

`not_found` and `gone` count as **good**. A 404 for a mistyped code and a 410 for
a link the customer deliberately deleted are the service behaving correctly;
counting them as failures would make the SLO track user typing habits instead of
service health.

The write SLI is expressed against HTTP status because the write path has no
single outcome counter — `links_created_total` counts successes only. That is a
gap worth closing if the write SLO is ever formally reported.

### 5.2 Multi-window, multi-burn-rate alerting

Alert on how fast the budget is burning, not on instantaneous error rate. A 5%
error rate for thirty seconds is noise; 0.5% for six hours is an outage nobody
noticed. Two windows per rule — a long one for signal and a short one so the
alert resolves promptly once the burn stops.

| Burn rate | Long window | Short window | Budget consumed | Sev | Action |
| --------- | ----------- | ------------ | --------------- | --- | ------ |
| 14.4×     | 1 h         | 5 m          | 2% in 1 h       | **P1 page** | §5, §6 |
| 6×        | 6 h         | 30 m         | 5% in 6 h       | **P1 page** | §5, §11 |
| 3×        | 1 day       | 2 h          | 10% in 1 day    | P2 ticket | §11 |
| 1×        | 3 days      | 6 h          | 10% in 3 days   | P3 ticket | §11 |

```promql
# 14.4x burn of the 99.95% redirect availability budget -- page.
(
  sum(rate(redirect_total{result=~"unavailable|error"}[1h]))
    / sum(rate(redirect_total[1h]))              > (14.4 * 0.0005)
)
and
(
  sum(rate(redirect_total{result=~"unavailable|error"}[5m]))
    / sum(rate(redirect_total[5m]))              > (14.4 * 0.0005)
)
```

The same shape with `[6h]`/`[30m]` and `6 *`, and so on down the table.

### 5.3 What the budget is actually for

The budget is a decision tool, not a scoreboard.

| Budget state              | What it licenses                                                |
| ------------------------- | ---------------------------------------------------------------- |
| Healthy (> 50% remaining) | Ship. Take the risky migration. Roll faster.                     |
| Under 25%                 | Reliability work outranks features until it recovers             |
| Exhausted                 | Change-freeze except fixes; the tiers that failed get the effort |

Two honest caveats before anyone commits to these numbers externally:

- **The redirect SLO is measured, once, in one configuration.** 13,263 rps at
  p99 8.93 ms with 100% success over 132,668 requests — with Redis down, over
  loopback, against a 12-code working set that fit entirely in cache. Saturation
  behaviour and cache-miss behaviour at 100M links are **unverified**.
- **RPO 5 min / RTO 30 min is a configuration claim.** No restore drill has been
  run.

---

## 6. Alert routing summary

One table, so a reviewer can see the paging philosophy at a glance.

| Condition                                     | Page? | Why |
| --------------------------------------------- | ----- | --- |
| Redirect budget burning at 6× or 14.4×         | **Yes** | Tier 0 is the product |
| PostgreSQL down                                | **Yes** | Tier 0 and Tier 1 |
| Redis **and** PostgreSQL down                  | **Yes** | Total outage in progress (§6) |
| Event-loop lag p99 > 100 ms                    | **Yes** | Precedes total failure |
| `code_generation_exhausted_total` > 0          | **Yes** | Creations failing; broken RNG or saturated keyspace |
| Abuse/phishing report                          | **Yes** | PR-1 is existential |
| **Redis alone down**                           | **No**  | Designed, measured, still serving at 13k rps |
| Analytics dropping events                      | **No**  | Deliberate (ADR 0003); ticket it |
| Rate-limit store open                          | **No**  | Fails open by design; ticket, unless abuse is active |
| Circuit flapping                               | No      | Marginal dependency; investigate in hours |

The two "no" rows at the top of the second block are the ones that matter. This
service is *designed* to run degraded, and an alert policy that pages on every
degraded mode destroys the value of the design — people stop reading the pager,
and then the P1 arrives.

---

## 7. Gaps in this observability story

Declared rather than discovered.

| Gap | Consequence |
| --- | ----------- |
| `TRACING_ENABLED` and `OTEL_*` are parsed and never read | No distributed traces exist. Cross-service latency attribution is by log correlation on `x-request-id` only |
| No HTTP-level status counter | The write SLI has to be derived from an external source (ingress logs), not from this service's own metrics |
| No metric for redirect-path rate limiting | `RateLimiter.consumeRedirect` is never called, so `rate_limit_hits_total{scope="redirect"}` will always be absent |
| No alert rules are committed to this repository | The thresholds above are specified, not deployed. Wiring them is an open item in [`docs/10-production-readiness.md`](10-production-readiness.md) §6 |
| `country_code`, `browser_name`, `os_name` are always `NULL` | Analytics breakdowns on those dimensions are empty, not wrong |
