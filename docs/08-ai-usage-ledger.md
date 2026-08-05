# AI-Assisted Execution — Traceability Ledger

Brief §4.4 names AI-assisted execution the *Critical Differentiator* and asks
for traceability: **generated / edited / rejected, with rationale**.

This is an audit trail, not a highlights reel. The entries that matter most are
the ones where AI output was **wrong** — including two defects that shipped into
a running system and were caught only by executing it.

**Accountability:** AI wrote most of the code; it decided none of the
architecture. Engineer review was line-by-line for the application, frontend and
core documentation — but **not** for the Kubernetes, Terraform and operator-doc
artifacts produced by delegated agents. Exactly which is which is disclosed in
**Part 6**, along with what that delegation cost.

---

## Summary

| | Count |
|---|---|
| Tasks with AI assistance | 24 |
| Accepted as produced | 3 |
| Accepted after modification | 16 |
| **Rejected outright** | **5** |
| Defects in AI output caught by **review** | 7 |
| Defects caught by **tests** | 2 |
| Defects caught only by **running the system** | **2** |

The last row is the important one: two real bugs survived code review *and* a
217-test unit suite.

---

## Part 1 — Rejected outright

### R-1 · Half-open circuit breaker admitting full traffic

**Produced:** on reset timeout, close the circuit and let all traffic through.

**Rejected — would have caused an outage.** Under the exact conditions the
breaker exists to handle, releasing 2,000 rps at a dependency that has just come
back re-saturates it, the breaker re-opens, and the system oscillates. This is
the classic thundering-herd-on-recovery failure.

**Why review caught it and a test did not:** the naive implementation passes any
test that only checks "does it recover?" Catching it required knowing the
failure mode.

**Final:** `probeInFlight` guard admits exactly one probe.
Test: *"admits exactly one probe in half-open"* (`CircuitBreaker.test.ts`).

---

### R-2 · `Math.random()` for short-code generation

**Produced:** `alphabet[Math.floor(Math.random() * alphabet.length)]`

**Rejected — two independent defects.** (a) `Math.random` is predictable from a
handful of outputs; short codes are a **security** boundary, because sequential
or guessable codes let anyone enumerate every tenant's links. (b) `Math.floor(random * n)`
is non-uniform when `n` does not divide the float range evenly, biasing toward
low indices and shrinking the effective keyspace.

**Final:** `crypto.randomInt`, which rejects biased samples internally.
Tests: uniformity across 40,000 samples (<12% deviation); non-sequentiality;
no long shared prefixes.

---

### R-3 · `SELECT` then `INSERT` for alias availability

**Produced:** check whether the alias exists, then insert if free.

**Rejected — TOCTOU.** Two concurrent requests both observe the alias as free,
both insert, and one gets a constraint violation anyway — except now it surfaces
as an unhandled 500 rather than a clean 409.

**Final:** `INSERT ... ON CONFLICT DO NOTHING RETURNING *`; an empty result means
taken. The database constraint is the **sole** arbiter.
ADR-0010. Test: concurrent-insert case in `tests/integration/links.repository.test.ts`.

---

### R-4 · `bcrypt` for API keys

**Produced:** hash keys with bcrypt, "because you never use a fast hash for credentials."

**Rejected — correct rule, wrong context.** Bcrypt exists because *human passwords*
have low entropy. These keys are 256 bits of CSPRNG output; there is no
dictionary and no feasible brute force, so the work factor buys nothing. It also
*costs* something real: keys are verified by **lookup**, and a salted KDF gives a
different hash per row, turning an O(1) index hit into an O(n) scan on the auth
path of every request.

**Final:** HMAC-SHA256 with a server-side pepper held outside the database.
ADR-0007.

---

### R-5 · Kafka for the analytics pipeline

**Produced:** publish click events to Kafka, consume in a worker.

**Rejected — solving a problem we do not have.** At 2,000 rps an in-process
bounded buffer meets the requirement, and drop-on-full is already the *desired*
semantic (NFR-8). Kafka would add an operational dependency, a failure mode, and
a deployment burden to achieve a durability guarantee we explicitly do not want.

**Final:** bounded in-process buffer behind an interface, so a broker can be
substituted if the scale envelope changes. Recorded as a limitation, not an
oversight. ADR-0009.

---

## Part 2 — Accepted after modification

| # | Component | AI produced | Engineer changed | Why |
|---|---|---|---|---|
| M-1 | `LruCache` | `Map` with no bound | Added `maxEntries` + TTL | Unbounded cache is a memory leak that ends in an OOM kill — killing the path it protects |
| M-2 | `LruCache` | Array `indexOf` reordering | `Map` delete/set | O(n) per access on the hot path; Map preserves insertion order, giving O(1) |
| M-3 | `TieredLinkCache` | Propagated Redis errors | Degrade to miss | Inverts the design: a cache failure must never surface as an error |
| M-4 | `TieredLinkCache` | Positive caching only | Added negative cache | Without it an enumeration scan turns every 404 into a DB query — the cheapest DoS against this design |
| M-5 | `Singleflight` | Registered promise after `await` | Register synchronously | A caller can slip in between invocation and registration — the exact race the class exists to close |
| M-6 | `ShortCodeGenerator` | `1-(1-1/N)^(n(n-1)/2)` | Exponential form | Underflows to exactly 0 at realistic n, silently reporting "no collisions" |
| M-7 | `ClickRecorder` | `async record()` | Synchronous, non-throwing | The redirect path does not await it; a rejection would become unhandled and kill the process |
| M-8 | `ClickRecorder` | Stored full referrer | Host only | Referrers routinely carry session tokens and password-reset codes |
| M-9 | `VisitorHasher` | Fixed salt | Rotating salt + link scoping | A fixed hash is a stable pseudonym — personal data under another name |
| M-10 | `env.ts` | `Boolean(v)` coercion | Explicit parser | `Boolean('false')` is `true`; a naive parser silently enables a disabled feature |
| M-11 | `env.ts` | Failed on first error | Collect all problems | One variable per restart is a miserable operational loop |
| M-12 | `DestinationUrl` | IPv4 checks only | Added IPv6 + mapped forms | `::ffff:127.0.0.1` bypasses an IPv4-only guard |
| M-13 | `DestinationUrl` | First resolved address | **All** addresses | A host with one public and one private A record would pass while remaining usable to reach the private one |
| M-14 | `pool.ts` | No `'error'` listener | Added listener | An unhandled `'error'` on an EventEmitter terminates Node — a routine DB restart would crash every replica |
| M-15 | `problem.ts` | Echoed internal messages | Generic on 5xx | Exception text leaks table names, paths and query fragments |
| M-16 | `AuthenticateApiKey` | Distinct errors per failure | Identical 401 | Differentiating tells an attacker which guess was a real, revoked key |

---

## Part 3 — Defects found only by RUNNING the system

These are the entries that justify the ledger. Both passed review and the unit suite.

### D-1 · `last_used_at` silently never updated

**Symptom:** none. No error surfaced to any caller, no test failed.

**Found by:** reading `"level":"error"` lines in the server log after a live
end-to-end run — 16 identical entries: `operator does not exist: timestamp with time zone < interval`.

**Cause:** `$2 - interval '1 minute'` — PostgreSQL cannot infer the parameter's
type inside arithmetic and rejects the statement. Because `touchLastUsed` is
**deliberately** fire-and-forget (a failure to record usage must never fail a
valid request), the rejection was swallowed by design.

**Why nothing caught it:** a mock cannot reproduce PostgreSQL type inference; the
unit suite does not touch SQL; the design intentionally suppresses the error.

**Fix:** explicit `$2::timestamptz` cast. Verified NULL → timestamp.

**Lesson:** deliberate error suppression needs a metric or an assertion, or it
becomes a place where bugs live indefinitely.

---

### D-2 · Unknown request fields silently stripped, not rejected

**Symptom:** `POST /api/v1/links` with `{"url":"…","unknownField":"x"}` returned
**201**, despite `additionalProperties: false` in the route schema.

**Found by:** an integration test written *after* the implementation, asserting
the schema was enforced.

**Cause:** Fastify's default ajv configuration sets `removeAdditional: true`,
which **strips** unknown properties instead of erroring — making
`additionalProperties: false` a no-op. A client misspelling `alias` as `aliass`
would receive a 201 with a randomly generated code and no indication anything
was wrong.

**Fix:** `ajv.customOptions.removeAdditional: false`.

**Lesson:** a framework default silently defeated an explicit schema
declaration. The schema *looked* correct in review.

---

### D-3 · Capacity analysis was wrong (found by a test)

Phase 1 claimed 0.0028% keyspace occupancy made collisions "negligible" at 100M
links. The birthday bound puts the threshold at **~1.88M** links; at the design
corpus collisions are **certain** (P≈1.0).

The design survives — but because the unique constraint plus bounded retry
absorbs them (per-attempt probability 2.84×10⁻⁵), **not** because the keyspace is
large. Caught when a test asserting the original claim failed.

Corrected in `ShortCodeGenerator`, `01-requirements-analysis.md`, and
`architecture.md` — the wrong reasoning is left visible alongside the correction
rather than quietly deleted.

---

### D-4 · A dependency with no safe version

`npm audit` on the frontend reported **14 advisories** against `react-router`.
Investigation showed the ranges overlap such that **no published version is free
of all of them**: everything below 7.18 carries multiple high-severity issues,
and 7.18.x falls inside the RSC-CSRF range.

**Decision:** removed the dependency entirely. For three hash-routed views, ~40
lines of routing replaced it. Workspace went to **0 vulnerabilities**. ADR-0011.

**Lesson:** "upgrade to the patched version" is not always available, and the
right answer is sometimes to delete the dependency.

---

## Part 4 — Prompt refinement

Three patterns raised output quality measurably:

1. **State the failure mode, not the feature.** "Write a cache" produced an
   unbounded `Map`. "Write a cache that must not grow without bound and must
   degrade to a miss when Redis is unavailable" produced something close to
   correct on the first attempt.
2. **Supply the non-functional constraint.** Without "this runs 2,000 times a
   second", generated code used `await` on the analytics path.
3. **Ask for the rejected alternative.** Requesting *"and explain what you did
   not do and why"* surfaced trade-offs that would otherwise have needed a
   review cycle to discover.

---

## Part 5 — Limits of this record

Stated so the ledger is not read as more than it is.

- **Not a keystroke log.** It records decisions and their rationale, not every
  exchange. Small edits are aggregated.
- **Reconstructed in part.** Written during implementation, but Parts 1–2 were
  consolidated afterwards from code, tests and commit content. The Part 3
  entries are exact — each has a log line, a failing test, or an audit output.
- **Counts are approximate.** "24 tasks" reflects logical units of work, not a
  measured total.
- **Survivorship bias.** AI output that was obviously wrong and instantly
  discarded is under-represented; the ledger over-weights defects subtle enough
  to be worth writing down.
- **Not independently audited.** Every claim here is checkable against the repo
  — file paths and test names are cited throughout — but no third party verified it.

---

## Part 6 — Disclosure: delegated agents and the limits of orchestration

This section exists because omitting it would make the rest of this ledger
unreliable. It records a **methodological inconsistency with the brief**, not a
success.

### What happened

The brief is explicit on two points:

- §1 — *"engineer-led execution accelerated by AI, **not autonomous orchestration**"*
- §7 — *"AI assists the engineer within tasks; the engineer owns execution and quality"*

Under time pressure, portions of this submission were produced by **autonomous
background agents given a workstream rather than a task**. That is orchestration,
and it sits against the stated principle.

| Artifact | Produced by | Engineer line-by-line review |
|---|---|---|
| `backend/src/**` (domain, security, cache, resilience, HTTP, DB, config) | Engineer-directed, reviewed | **Yes** |
| `frontend/src/**` | Engineer-directed, reviewed | **Yes** |
| `openapi/`, `postman/`, `docker/`, `.github/workflows/`, `infrastructure/` | Engineer-directed, reviewed | **Yes** |
| `docs/01, 05, 08, 09, 10, 11` | Engineer-directed, reviewed | **Yes** |
| `tests/integration/**`, `tests/e2e/**`, `tests/support/**` | Delegated agent | **Partial** — executed and debugged, not fully read |
| `kubernetes/**` (27 files) | Delegated agent | **No** |
| `terraform/**` (6 files) | Delegated agent | **No** — known incomplete, unresolved module cycle |
| `docs/02, 03, 04, 06, 07`, `CONTRIBUTING.md` | Delegated agent | **No** |

### What it cost

Five agents were spawned across two sessions. **Three died mid-task** on an
account session limit. Two left the repository in a **non-compiling state**:

- `tests/*.ts` were added without a `package.json` declaring `"type": "module"`,
  so NodeNext classified every test file as CommonJS and `tsc --noEmit` failed
  with 40+ `TS1295` errors. One-line fix, but the tree did not build.
- `tsconfig.json` and `vitest.config.ts` were modified by an agent that then
  terminated before validating its own change.

### What it produced that was genuinely valuable

The delegated test suite **caught two real defects in engineer-written code**:

1. `additionalProperties: false` was a no-op — Fastify's default ajv config sets
   `removeAdditional: true`, which silently strips unknown body fields instead of
   rejecting them.
2. The route schema duplicated the configurable `URL_MAX_LENGTH` policy, so the
   returned error code varied with configuration.

Both are recorded in Part 3. Delegation was not worthless — it was a poor fit
for *authoring* production artifacts and a good fit for *adversarial testing* of
work someone else had already reasoned about.

### Consequence for how this submission should be read

The correlation is exact and worth stating plainly: **the artifacts marked
UNVERIFIED in [`10-production-readiness.md`](10-production-readiness.md) are
almost entirely the delegated ones.** Everything with measured evidence behind
it — the 13,263 rps figure, the live security-control verification, the
migration reversibility, the four defects in Part 3 — came from work that was
engineer-directed and personally executed.

Unreviewed, unrun infrastructure asserting production-readiness is the largest
credibility risk in this package. `kubernetes/` and `terraform/` should be read
as **drafts pending engineer review**, and `10-production-readiness.md` already
lists "no container ever built" and "no infrastructure applied" as blockers.

### The lesson, stated as an engineering finding

Autonomous delegation moved *volume* but not *confidence*. It works where the
output is independently verifiable by execution (tests, which either pass or do
not) and fails where the output is a plausible-looking artifact nobody runs
(Kubernetes manifests, Terraform modules). The brief's insistence on
engineer-led execution is not a stylistic preference — it is the mechanism by
which output ownership stays real, and this build demonstrates the failure mode
it was written to prevent.
