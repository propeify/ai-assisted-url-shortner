# Three Execution Scenarios

Required by the brief §5. Each shows **decomposition → execution → validation**.

These are not retrospective narratives written to fit the code. Each records
what was actually decided, what the AI produced, what was rejected, and — in
two cases — what turned out to be **wrong** and how that was caught.

---

# Scenario 1 — Greenfield

## The redirect path and its cache tiers

### Requirement

Brief §2: *"a URL shortener service ... with core APIs, analytics, and
reliability features."* Fourteen words. No numbers, no failure semantics.

### Decomposition

The redirect is one line of pseudocode (`look up code, return 302`) and the
entire difficulty is in what happens when the lookup fails. Decomposed into
eight tasks with explicit dependencies:

| # | Task | Depends on | Why it is separate |
|---|---|---|---|
| 1 | Fix the NFR envelope | — | Unfalsifiable without numbers. Blocked everything. |
| 2 | `ShortCode` value object | 1 | Shape validation must precede any I/O |
| 3 | `LinkRepository` **port** | 2 | Interface first — this is what makes tier-testing possible |
| 4 | `LruCache` | 1 | Innermost tier; no dependencies |
| 5 | `CircuitBreaker` | — | Independent; testable with a fake clock |
| 6 | `Singleflight` | — | Independent |
| 7 | `TieredLinkCache` | 3,4,5 | Composes the tiers |
| 8 | `ResolveLinkService` | 3,6,7 | Orchestration only |

**Sequencing decision:** the repository *interface* (task 3) was written before
any PostgreSQL code. That ordering is the whole reason the degradation tiers
are unit-testable — a failing database is an injected stub, not a stopped
container. Had the concrete repository come first, every reliability test would
have needed Docker, and none would run in CI without privileged access.

### Execution

The interesting outputs were the ones rejected.

| AI produced | Verdict | Reason |
|---|---|---|
| `Map`-based cache with no TTL | **Rejected** | Unbounded — a memory leak that ends in an OOM kill, taking down the path it exists to protect |
| LRU via array `indexOf` reordering | **Rejected** | O(n) per access on the hot path. Replaced with `Map` delete/set, which is O(1) because Map preserves insertion order |
| Breaker opening on a *failure rate* | **Rejected** | Needs a rolling window and a minimum-sample rule to avoid tripping on the first request. Consecutive-failure counting is simpler and adequate |
| Half-open admitting all traffic | **Rejected — would have caused an outage** | Re-saturates a recovering dependency. Replaced with a single-probe guard (`probeInFlight`) |
| Cache `get` propagating Redis errors | **Rejected** | Inverts the entire design. A cache failure must degrade to a miss, never surface as an error |
| `1 - (1-1/N)^(n(n-1)/2)` for collisions | **Rejected** | Underflows to exactly 0 at realistic n. Replaced with the exponential form |
| Singleflight registering after `await` | **Rejected — race** | Leaves a window where a second caller slips in before registration. Must register synchronously |

**Accepted with modification:** the tiered-cache structure, plus negative
caching added after review — without it, an enumeration scan turns every 404
into a database query, which is the cheapest available DoS against this design.

### Validation

| Claim | How it was proven |
|---|---|
| Cache failure degrades, never errors | `TieredLinkCache.test.ts` — injected failing Redis; `get` resolves to a miss |
| Breaker stops calling a dead dependency | Spy asserts the dependency is **not invoked** once open |
| Half-open admits exactly one probe | Concurrent second caller receives `CircuitOpenError` |
| Stampede collapses to one query | 2,000 concurrent calls → `operation` invoked **once** |
| Latency meets NFR-1 | **Measured: 13,263 rps, p50 3.38 ms, p99 8.93 ms** |
| Redirect survives Redis loss | **Measured on a live server with Redis absent** — 156,474 local-LRU hits / 231 misses |

**What the greenfield scenario got wrong.** The Phase-1 capacity analysis
claimed 0.0028% keyspace occupancy made collisions "negligible" at 100M links.
That inference is false: by the birthday bound the threshold is ~1.88M links,
so at the design corpus collisions are **certain**. The design survives because
the unique constraint plus bounded retry absorbs them — per-attempt collision
probability 2.84×10⁻⁵ — not because the keyspace is large. Caught by writing a
test that asserted the *wrong* thing and failed. Corrected in code
(`ShortCodeGenerator`), `01-requirements-analysis.md`, and `architecture.md`.

---

# Scenario 2 — Brownfield

## Migrating short-code generation without downtime

### The honest framing

Greenfield and brownfield in one from-scratch submission are contradictory
unless sequenced. Resolution, decided in Phase 1 (assumption **A-8**): v1.0
ships a code-generation strategy that is **defensible at the time**, then v1.1
migrates off it under real backward-compatibility constraints. Without planting
that seam deliberately, the brownfield scenario would be theatre.

### Existing architecture (impact analysis)

v1.0 generates a random 7-character base62 code and retries on conflict.
Defensible: unpredictable (enumeration-resistant), uniform, no coordination
between replicas.

**The pressure that forces a change:** retry rate scales with occupancy. At
100M links it is 2.84×10⁻⁵ — invisible. At 1B links it is 2.84×10⁻⁴, and at
3B links (85% occupancy) generation becomes a retry loop that regularly
exhausts its budget and returns 500s. The design has a capacity cliff.

**v1.1 proposal:** codes remain opaque, but are drawn from a *pre-generated,
shuffled pool* of unissued codes at length 8, claimed atomically. Retry
disappears; capacity becomes a provisioning question rather than a probabilistic one.

### Blast radius

| Component | Impact |
|---|---|
| `ShortCodeGenerator` | Replaced |
| `CreateLinkService.insertWithGeneratedCode` | Rewritten — retry loop deleted |
| `links` table | New table `code_pool`; `links` **unchanged** |
| `ShortCode` value object | **Unchanged** — 8 chars already inside the 4–32 policy |
| `ResolveLinkService`, cache, redirect route | **Unchanged** — resolution never knew how codes were made |
| Existing 7-char codes | **Must keep resolving forever** |

The small blast radius is not luck. It is the payoff from generation being
isolated behind an interface in v1.0: the read path never had an opinion on
code provenance.

### Migration plan

1. **Additive schema.** `code_pool(code PK, claimed_at)` — new table, no change
   to `links`. Deployable independently; rollback is a `DROP TABLE`.
2. **Backfill.** Worker job populates the pool. Idempotent, resumable, bounded
   batches. Runs for days if needed — nothing depends on it yet.
3. **Dual-mode behind a flag.** `CODE_STRATEGY=random|pool`, defaulting to
   `random`. Pool path claims via `UPDATE ... WHERE code = (SELECT ... FOR
   UPDATE SKIP LOCKED LIMIT 1) RETURNING code` — the same principle as v1.0's
   correctness: *the database is the arbiter, not the application*.
4. **Canary.** Flip to `pool` on one replica. Watch `code_generation_retries`
   (must go to zero) and `links_created_total`.
5. **Ramp**, then remove the flag in v1.2.

**Rollback:** flip the flag. Codes already issued from the pool remain valid
because `links` never changed — the read path cannot tell the difference. This
is what makes the migration genuinely reversible rather than nominally so.

### Regression risks

| Risk | Mitigation |
|---|---|
| Pool exhaustion → hard failure | Alert at 20% remaining; the backfill job tops it up. Strictly better than v1.0, which failed silently-then-loudly at the cliff |
| Two replicas claim the same code | `FOR UPDATE SKIP LOCKED` + PK constraint. Concurrency test required |
| Pre-generated pool is guessable if ordering leaks | Pool is shuffled at generation; claim order must not be insertion order |
| Length change breaks a client regex | 8 chars is inside the documented 4–32 range; `ShortCode.parse` unchanged |
| Old 7-char codes stop resolving | **Contract test asserting v1.0 codes still resolve — the single most important test in the migration** |

### Validation

Backward compatibility is the acceptance criterion. `tests/e2e/lifecycle.test.ts`
already asserts create→resolve→delete→410 against codes of the *current*
format; the migration adds a fixture of known v1.0 codes that must resolve
identically after the flag flip.

---

# Scenario 3 — Ambiguous requirement

## "analytics"

### The requirement

One word, in a sentence listing three things (§2). It expanded to **ten**
functional requirements (FR-24…FR-33) and a subsystem.

### Ambiguity register

| # | Question | Options | Decision | Why |
|---|---|---|---|---|
| 1 | Real-time or batch? | live stream / near-real-time / daily | **Near-real-time, ≤60s** | Streaming means a broker and a socket layer for a dashboard nobody refreshes per-second |
| 2 | What is a "click"? | every request / humans only / both | **Both, separated** | Slack, WhatsApp and Twitter fetch *every* shared link. A single number is dominated by unfurlers and is actively misleading |
| 3 | Unique visitors? | none / cookie / IP / hashed | **Rotating keyed hash** | IP is personal data (GDPR). A fixed hash is a stable pseudonym — personal data by another name |
| 4 | Retention? | forever / bounded | **90d raw, rollups kept** | 5B rows at design scale; data minimisation |
| 5 | Consistency under load? | guaranteed / best-effort | **Lossy under duress** | The decisive one — see below |
| 6 | Geo resolution? | city / country / none | **Country, off by default** | Finer data raises the protection burden for no stated need |

### The decisive decision (#5)

```
Analytics write cannot keep up
        │
        ├─ Back-pressure the redirect?
        │     → slow DB becomes slow redirects, then failed redirects
        │     → violates NFR-7 (redirect 99.95% > write 99.9%)
        │     → REJECTED
        │
        ├─ Unbounded in-memory queue?
        │     → memory grows without limit → OOM kill
        │     → kills the redirect path it was protecting
        │     → REJECTED
        │
        ├─ Spill to disk / broker?
        │     → operational dependency to solve a problem we don't have at 2k RPS
        │     → DEFERRED (ADR-0009)
        │
        └─ Drop events, count every drop, alert
              → bounded memory, redirect unaffected, loss is visible
              → ACCEPTED
```

Encoded as **NFR-8**: *"a lost click statistic is acceptable, a failed redirect
is not."* Implemented in `ClickRecorder.record()`, which is synchronous and
non-throwing **by contract** — the redirect path calls it without awaiting, so
anything that could throw would become an unhandled rejection and kill the
process.

### Assumptions carried forward

Documented rather than silently resolved: A-3 (depth), FR-29 raw export **out**,
FR-30 streaming **out**, FR-23 malware feed **out — designed for, not wired**.
Geo is off by default, so `topCountries` is empty in the default configuration —
the API says so in a `_approximation` field rather than returning an empty array
that looks like "no traffic from anywhere."

### Validation

| Claim | Evidence |
|---|---|
| Redirect unaffected by analytics | Click recorded **after** response committed, not awaited |
| Drops are counted, never silent | `analytics_events_dropped_total{reason}` |
| Bot traffic separated | **Measured live** — curl UA → `is_bot=true`; Chrome UA → `is_bot=false` |
| No raw IP stored | **Measured** — `click_events` has no `ip_address` column |
| Rollups idempotent | `tests/integration/analytics.repository.test.ts` — re-running does not double-count |

**What the ambiguous scenario got wrong.** The first `AuthenticateApiKey`
implementation cached verified keys but never re-checked expiry on a cache hit,
so an expired key kept working for the full TTL. Fixed: usability is
re-evaluated on **every** request; only *revocation* is subject to cache delay,
and that window is documented as the TTL's actual meaning.

---

## Cross-cutting: what these scenarios show about AI-assisted execution

1. **AI produced working code that was architecturally wrong more than once.**
   The half-open breaker admitting all traffic would have caused an outage
   under exactly the conditions it existed to prevent. It passed a naive test.
   Catching it required knowing the failure mode, not reading the diff.
2. **Two defects were found only by running the system**, not by review or unit
   tests: the `last_used_at` type-inference failure (silent, because the call is
   deliberately fire-and-forget) and Fastify's ajv silently *stripping* unknown
   body properties instead of rejecting them.
3. **The most valuable AI output was in the tests**, which is where a
   capacity-analysis error and two live bugs surfaced.
4. **The engineer owns the reasoning.** AI generated most of the code here. It
   did not decide that analytics should be lossy, that the redirect is a
   separate availability tier, or that a URL shortener is an SSRF primitive —
   and those three decisions are the architecture.
