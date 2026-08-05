# 05 — Testing strategy

What each tier catches, what it cannot, what is deliberately not covered, and
which gates block a merge.

**The governing rule** (Phase 17, §1.9 of the requirements analysis): *any
requirement without a passing test is reported as not delivered, regardless of
whether the code exists.* This document therefore states gaps as gaps.

---

## 1. Current state

| Tier                     | Count                    | Runs where                              | Status |
| ------------------------ | ------------------------ | --------------------------------------- | ------ |
| Backend unit             | **217 passing**, 7 files | anywhere, ~0.6 s, no Docker             | Green  |
| Frontend unit            | **5 passing**, 1 file    | jsdom                                   | Green  |
| Static analysis          | `tsc` clean, `eslint --max-warnings=0` clean | CI + local          | Green  |
| Supply chain             | `npm audit` **0 vulnerabilities** across the workspace | CI          | Green  |
| Migration reversibility  | up → down → up verified on real PostgreSQL 14, and asserted in CI | CI  | Green  |
| Manual end-to-end        | create → 302 → delete → 410; SSRF, XSS, auth and reserved-alias controls confirmed against a running server | by hand | Done, not automated |
| Load / latency           | degraded path measured (§4)  | by hand                             | Partial |
| Integration (`*.integration.test.ts`) | **none written**  | CI job exists and expects them          | Gap    |
| Automated e2e            | **none written**         | `tests/e2e/` empty                       | Gap    |

---

## 2. The pyramid used here

The split is by **what a test requires**, not by what it tests. That is the
distinction that keeps the fast loop fast.

```
        ╱ manual e2e ╲          verified by hand; not yet automated
      ╱   load (k6)    ╲        NFR-1/NFR-5 — measurement, not assertion
    ╱   integration     ╲       real Postgres + Redis; SQL that must actually parse
  ╱      unit (217)      ╲      no I/O; every branch of every decision
```

### 2.1 Unit — `backend/src/**/*.test.ts`

No I/O, no Docker, no network. Runs in milliseconds and gates every commit.
Configured as the `unit` project in `backend/vitest.config.ts`.

| Suite                          | What it exists to catch                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------- |
| `domain/link/DestinationUrl.test.ts` | Every branch of the SSRF and scheme controls: IPv4 private ranges, CGNAT, link-local incl. `169.254.169.254`, IPv6 ULA/link-local/multicast, IPv4-mapped IPv6, punycode normalisation, embedded credentials, `javascript:`/`data:` schemes, fail-closed DNS |
| `infrastructure/security/hashing.test.ts` | Pepper enforcement, constant-time verify, prefix truncation, visitor-hash rotation boundaries, per-link scoping |
| `infrastructure/security/ShortCodeGenerator.test.ts` | Alphabet/length validation, uniformity, and the corrected capacity arithmetic ([ADR 0004](adr/0004-opaque-random-short-codes.md)) |
| `infrastructure/cache/TieredLinkCache.test.ts` | Tier walk and back-fill, negative caching, corrupt-entry eviction, and that **a cache failure degrades to a miss rather than an error** |
| `infrastructure/resilience/CircuitBreaker.test.ts` | Threshold opening, single-probe half-open, re-open on probe failure, lazy state reporting |
| `config/env.test.ts`           | Placeholder rejection, coercion of `""`/`"false"`, every cross-field rule                 |
| `http/problem.test.ts`         | Error taxonomy → RFC 9457 status and `code` mapping                                       |

**Why this tier is unusually load-bearing here.** The reliability model is
tested by *injection*, not by chaos: a repository stub that throws proves the
redirect still serves from cache. That only works because of the composition
root (`backend/src/composition.ts`) and the dependency rule. Without them the
only way to test degradation would be stopping containers — slow, flaky, and
impossible in CI without privileged access.

**What it cannot catch:** anything involving a real database. That is not a
theoretical limit — see §3.

### 2.2 Integration — real PostgreSQL and Redis

Declared as the `integration` vitest project, wired in CI with
`postgres:16.4-alpine` and `redis:7.4-alpine` service containers, and
**currently has no test files**. `tests/integration/` is empty and no
`*.integration.test.ts` exists, so the CI step runs against an empty set.

This is the largest gap in the strategy, and it is the gap that matters most,
because this tier catches exactly one class of defect: **SQL that a mock cannot
disagree with.** The `last_used_at` bug in this codebase is the proof —
PostgreSQL could not infer a parameter type inside
`$2 - interval '1 minute'`, the statement was rejected every time, the call was
fire-and-forget so nothing surfaced, and the column silently stayed `NULL`. No
unit test with a mocked pool could have caught it. See
[`docs/08-ai-usage-ledger.md`](08-ai-usage-ledger.md) case 7.

The tests this tier should hold, in priority order:

1. `touchLastUsed` actually updates the column (regression for the above).
2. `insertIfCodeAvailable` returns `null` on a genuine unique violation, and two
   concurrent inserts of the same alias produce exactly one winner.
3. Keyset pagination is stable across an insert mid-listing, and the cursor
   round-trips.
4. `softDelete` and `revoke` refuse to cross tenants.
5. `expireBatch` respects `LIMIT`/`SKIP LOCKED`.
6. Rollup idempotency across overlapping windows.
7. Redis tier behaviour with a real Redis: TTL clamping, negative entries,
   invalidation.

### 2.3 End-to-end

Verified **by hand against a running server**, not yet automated. Confirmed:

- create → `302` → delete → `410`
- SSRF rejection, `javascript:` rejection, auth failures, reserved-alias rejection

`tests/e2e/` exists and is empty. Until these are scripted, the claim is
"verified once", not "verified continuously" — which is a materially weaker
statement and is recorded as such.

### 2.4 Performance

Two harnesses, deliberately:

| Harness                              | Model  | Purpose                                                             |
| ------------------------------------ | ------ | ------------------------------------------------------------------- |
| `tests/performance/redirect-load.js` | k6, open (ramping arrival rate) | The NFR-5 profile to 2,000 RPS. An open model keeps offering load when the server slows, which is how real traffic behaves. |
| `scripts/measure-redirect-latency.mjs` | Node, closed (fixed in-flight) | Zero-install. Adequate for latency at a given concurrency; **understates degradation at saturation** because it throttles itself. Stated in the script's own header. |

Both require seeded codes. A load test against 404s measures the negative-cache
path and reports impressively wrong numbers.

---

## 3. What is NOT covered, and why

| Area                                   | Status              | Reason / consequence                                                                 |
| -------------------------------------- | ------------------- | ------------------------------------------------------------------------------------- |
| Integration tests                       | Not written         | The tier most likely to catch the next `last_used_at`. Highest-priority gap.          |
| Automated e2e                           | Not written         | Manual verification exists; regressions will not be caught automatically.             |
| Full k6 run at 2,000 RPS                | Not yet measured    | The degraded-path measurement (§4) is real; the saturation profile is not yet run.    |
| Chaos / fault injection as a suite      | Not written         | Degradation is covered by unit-level injection, which proves the code path but not container-level failure modes. |
| Contract tests against `openapi.yaml`   | Not written         | Contract drift is possible — and has occurred: `Idempotency-Key` is in the contract with no implementation. |
| Idempotency behaviour                   | Untestable          | Not implemented (A-4).                                                                |
| GeoIP / country breakdown               | Not covered         | Not implemented; `country_code` is always `NULL`.                                     |
| Browser/OS breakdown                    | Not covered         | `browserName`/`osName` are always `NULL` despite `ua-parser-js` being a dependency.   |
| Frontend component tests beyond the API client | Thin (5 tests) | The console is an operations surface; the API is the assessed contract.               |
| Multi-region / failover                 | Out of scope        | Single region by decision (A-12).                                                      |
| DNS rebinding                           | Not testable here   | Cannot be closed by a service that never fetches destinations (TR-5).                 |

---

## 4. Measured results

Only measurements actually taken are recorded. Everything else says "not yet
measured".

| Measurement                                        | Result                                                                            |
| -------------------------------------------------- | --------------------------------------------------------------------------------- |
| Redirect latency, **degraded path** (no Redis, in-process LRU serving), 50 concurrent, 10 s | 13,263 rps · p50 3.38 ms · p95 6.07 ms · p99 8.93 ms · p99.9 18.97 ms · **100% success over 132,668 requests** |
| Backend unit suite                                  | 217 passing                                                                       |
| Frontend unit suite                                 | 5 passing                                                                         |
| Typecheck / lint                                    | clean; `--max-warnings=0`                                                         |
| Dependency audit                                    | 0 vulnerabilities, workspace-wide                                                 |
| Migration reversibility                             | up → down → up on real PostgreSQL 14                                              |
| Redirect NFR-1 targets                              | p50 < 5 ms, p99 < 25 ms, p99.9 < 60 ms — **met on the degraded path**             |
| Full-path (Redis warm) latency at 2,000 RPS         | **not yet measured**                                                              |
| Create latency p99 (NFR-2, includes DNS)            | **not yet measured**                                                              |
| Analytics query latency p99 (NFR-3)                 | **not yet measured**                                                              |

The degraded-path result is the more interesting of the two possible runs: it
measures the fallback the reliability thesis depends on. A warm-cache number
would be faster and would prove less.

---

## 5. Quality gates

Every gate **fails the build**. A gate that only warns is a suggestion, and
suggestions get ignored under deadline pressure.

| Gate                          | Command / job                                          | Blocks merge |
| ----------------------------- | ------------------------------------------------------- | ------------ |
| Formatting                     | `npm run format:check`                                  | Yes          |
| Lint                           | `npm run lint` (`--max-warnings=0`)                     | Yes          |
| Typecheck                      | `npm run typecheck`                                     | Yes          |
| Unit tests + coverage          | `npm run test:coverage --workspace=backend`             | Yes          |
| Coverage thresholds            | lines 75 / functions 75 / branches 70 / statements 75 (`backend/vitest.config.ts`) | Yes |
| Migrations apply and reverse   | `migrate` → `migrate:down` → `migrate`                  | Yes          |
| Integration tests              | `npm run test:integration --workspace=backend`          | Yes (currently vacuous — no files) |
| Dependency audit               | `npm audit --audit-level=high`                          | Yes          |
| Secret scan (full history)     | `gitleaks`                                              | Yes          |
| Image vulnerability scan       | Trivy, CRITICAL/HIGH, `ignore-unfixed`                  | Yes          |
| Container is non-root          | explicit `id -u` assertion in CI                        | Yes          |
| SBOM produced                  | CycloneDX artifact                                      | Yes          |
| Aggregate                      | `ci-passed` — the single required status check          | Yes          |

Coverage thresholds are a **gate, not a target**: set high enough to fail on a
genuine regression, low enough not to invite tests written purely to move the
number. They are raised deliberately as the suite matures, and the integration
gap in §2.2 must close before raising them again — otherwise the number goes up
while the risk stays where it is.
