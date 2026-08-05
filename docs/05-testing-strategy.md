# Testing Approach, Limitations and Trade-offs

Required by brief §5. States what is tested, what each tier *catches*, and —
more importantly — **what is not covered and why**.

---

## 1. The tiers

| Tier | Count | Requires | Runtime | Catches |
|---|---|---|---|---|
| Backend unit | **217** | nothing | ~0.4s | Logic, boundaries, security classification, degradation behaviour via injected fakes |
| Frontend unit | **5** | nothing | ~1s | Problem-document → user-message mapping |
| Integration | **~50** | PostgreSQL | ~3s | SQL that does not parse, constraints that do not fire, parameter type inference |
| E2E | **~31** | PostgreSQL | ~2s | Full HTTP lifecycle, security controls, RFC 9457 shape |
| Performance | 2 harnesses | running service | ~15s | Latency and throughput against NFR-1/NFR-5 |

**Total: 303 tests, 2 skipped.** All passing.

The split is by **what a test requires**, not by what it tests. Unit tests must
run with no Docker, no network, in under a second — because a fast loop that
depends on infrastructure is a loop developers stop running.

---

## 2. What each tier exists to catch

### Unit — the degradation model

The reliability tiers are unit-tested, which is only possible because
repositories are interfaces (`LinkRepository`) and the concrete PostgreSQL
implementation is injected at the composition root. A failing database is a
stub that throws, not a stopped container.

Without that inversion, every reliability test would need privileged Docker
access and none would run in CI.

Highest-value unit suites:

- `DestinationUrl.test.ts` — every case is a real attack (SSRF, stored XSS,
  credential confusion, IDN homographs). A failure here is a **vulnerability**,
  not a bug, so it deliberately over-tests boundaries.
- `CircuitBreaker.test.ts` — proves the breaker stops *calling* a dead
  dependency, and that half-open admits exactly one probe.
- `TieredLinkCache.test.ts` — proves a cache failure degrades to a miss and
  never surfaces as an error.

### Integration — what mocks structurally cannot catch

Real PostgreSQL, because the defects here are invisible to a mock:

- SQL that does not parse
- A unique constraint that does not fire under **concurrent** insert (the TOCTOU
  property the whole creation path depends on)
- Parameter type inference

That last one is not hypothetical. `touchLastUsed` used `$2 - interval '1 minute'`,
which PostgreSQL rejects because it cannot infer the parameter type. The call is
deliberately fire-and-forget, so **the failure was completely silent** —
`last_used_at` simply never updated. No mock would have caught it; no unit test
would have caught it; it was found by reading error logs after a live run.

### E2E — the contract

Boots the real Fastify app in-process via `app.inject()`. No network, but every
plugin, hook, schema and the error handler are exercised. Asserts that all
authentication failures return an **identical** 401 (no oracle) and that
cross-tenant access returns 404 rather than 403.

### Performance

Two harnesses, deliberately:

- `tests/performance/redirect-load.js` — k6, open model, ramping arrival rate to
  2,000 rps. The correct tool. **Not yet run** (k6 not installed).
- `scripts/measure-redirect-latency.mjs` — zero-dependency Node, closed model.
  Exists so the latency claim is not left entirely unmeasured.

---

## 3. Measured results

`scripts/measure-redirect-latency.mjs`, 50 concurrent, 10s, **Redis absent**:

| Metric | Target | Measured |
|---|---|---|
| Throughput | 2,000 rps | **13,263 rps** |
| p50 | < 5 ms | **3.38 ms** |
| p99 | < 25 ms | **8.93 ms** |
| p99.9 | < 60 ms | **18.97 ms** |
| Success | 99.95% | **100%** / 132,668 req |

Cache attribution: 156,474 local-LRU hits vs 231 misses. The in-process tier
carried the entire load with Redis down.

---

## 4. Limitations — what is NOT covered

Stated plainly, because an undeclared gap reads as an oversight.

| # | Gap | Consequence |
|---|---|---|
| 1 | **Redis never exercised** | Not installed locally. Tier-2 cache, distributed rate limiting, and breaker *recovery* are unverified against a real Redis. Fakes cover the logic; the wire protocol and failover are untested |
| 2 | **Saturation untested** | The Node harness is a **closed model** — it throttles itself when the server slows, so it *understates* degradation. Behaviour above ~13k rps is unknown |
| 3 | **Cache-miss load untested** | 12 codes fit entirely in cache. Hot-key eviction and miss-storm behaviour at 100M links is unmeasured |
| 4 | **No container ever built** | Docker Desktop is XProtect-blocked on this machine. Dockerfiles, compose app services, and the non-root assertion are unvalidated |
| 5 | **CI never executed** | Every pipeline gate — secret scan, SBOM, Trivy, migration reversibility in CI — is unproven |
| 6 | **No backup restore drill** | RPO 5min / RTO 30min is a configuration claim, not a tested one |
| 7 | **No mutation testing** | Coverage measures lines executed, not assertions that would fail if the code were wrong |
| 8 | **No accessibility tests** | The console has semantic HTML and ARIA labels, but no axe run |
| 9 | **No contract test against OpenAPI** | The spec and implementation could drift |
| 10 | **DNS-rebinding TOCTOU** | Untestable without a controlled authoritative nameserver. Documented as residual risk TR-5 |

---

## 5. Trade-offs taken

**Coverage thresholds set at 75%/70%, not 90%.** A high threshold invites tests
written to move the number. Entrypoints and `index.ts` are excluded because
unit-covering wiring code measures nothing.

**No mocking library.** Fakes are hand-written (`fakeRedis`, `fakeClock`). A
hand-written fake that implements the real interface breaks at *compile time*
when the interface changes; a mock silently keeps returning stale shapes.

**Tests assert behaviour, not implementation.** `TieredLinkCache` tests assert
"a Redis failure produces a miss", not "`redis.get` was called once" — so the
tiering can be restructured without rewriting the suite.

**Integration tests run serially** (`fileParallelism: false`). Slower, but they
share a database and parallel runs produce order-dependent failures — the worst
kind of CI flake, because it teaches people to re-run rather than investigate.

**Unit tests never touch the clock.** Every time-dependent test injects a fake
clock. A test that sleeps is a test that is slow *and* flaky.

---

## 6. Quality gates

CI runs the same Make targets a developer runs locally, so the two cannot drift.

| Gate | Setting | Status |
|---|---|---|
| Typecheck | strict + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` | **PASS** |
| Lint | type-aware, `--max-warnings=0` | **PASS** |
| Format | Prettier `--check` | **PASS** |
| Unit tests | must pass | **PASS — 222** |
| Integration/E2E | must pass | **PASS — 81** |
| Dependency audit | fails on `high` | **PASS — 0 vulnerabilities** |
| Secret scan | gitleaks, full history | **UNRUN** |
| Container scan | Trivy, fails on HIGH/CRITICAL | **UNRUN** |
| Non-root container | asserted in CI | **UNRUN** |

A warning that never fails anything is a suggestion, and suggestions get
ignored under deadline pressure. Every gate above fails the build.
