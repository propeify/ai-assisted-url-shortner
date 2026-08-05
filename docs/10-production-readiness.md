# Production Readiness Review

**Date:** 2026-08-04 · **Version:** 0.1.0 · **Verdict:** Ready for staging, **not** for production

Every claim below is either **MEASURED** (observed on a running system in this
session) or **UNVERIFIED** (implemented but not exercised). Nothing is marked
verified on the strength of code review alone.

---

## 1. Quality gates

| Gate | Result | Evidence |
|---|---|---|
| TypeScript strict (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) | **PASS** | `npm run typecheck` clean, both workspaces |
| ESLint type-aware, `--max-warnings=0` | **PASS** | `npm run lint` clean |
| Prettier | **PASS** | `npm run format:check` clean |
| Backend unit tests | **PASS — 217** | `vitest run --project unit` |
| Frontend unit tests | **PASS — 5** | `vitest run` |
| Dependency audit | **PASS — 0 vulnerabilities** | `npm audit`, whole workspace |
| Production build | **PASS** | `tsc -p tsconfig.build.json`, `vite build` |
| Compiled artifact runs | **PASS** | `node dist/index.js` served live traffic |

---

## 2. Requirements traceability

| Req | Implementation | Status |
|---|---|---|
| FR-1 create | `application/links/CreateLinkService.ts` | **MEASURED** — 201 + correct body |
| FR-2 redirect | `application/links/ResolveLinkService.ts` | **MEASURED** — 302 with `Location` |
| FR-3 analytics | `application/analytics/ClickRecorder.ts` | **MEASURED** — rows written, bot flag correct |
| FR-4 degradation | `infrastructure/cache/TieredLinkCache.ts`, `resilience/CircuitBreaker.ts` | **MEASURED** — served 13k rps with Redis down |
| FR-6 custom alias | `domain/link/ShortCode.ts` | **MEASURED** — 201, and 409 on case-variant squat |
| FR-7 expiry | `domain/link/Link.ts` | UNVERIFIED end-to-end (unit-tested) |
| FR-8 delete | `PostgresLinkRepository.softDelete` | **MEASURED** — 204 then 410 |
| FR-9 list | keyset pagination | UNVERIFIED at scale |
| FR-14 auth | `application/auth/AuthenticateApiKey.ts` | **MEASURED** — identical 401 on all failure modes |
| FR-18 scheme allowlist | `domain/link/DestinationUrl.ts` | **MEASURED** — `javascript:`/`data:`/`file:` → 422 |
| FR-19 SSRF guard | same | **MEASURED** — metadata/loopback/RFC1918 → 422 |
| FR-20 reserved codes | `ShortCode.parseAlias` | **MEASURED** — 409 |
| FR-21 loop detection | `DestinationUrl.parse` | **MEASURED** — 422 |
| FR-31 no raw IP | `security/hashing.ts` + schema | **MEASURED** — no `ip_address` column exists |
| NFR-1 latency | tiered cache | **MEASURED** — see §3 |
| NFR-7 availability | health/readiness split | **MEASURED** — `ready`=200 while `health`=degraded |
| NFR-11 zero-downtime | `index.ts` graceful shutdown | **MEASURED** — clean SIGTERM drain |
| NFR-5 throughput 2k rps | — | **MEASURED — exceeded**, see §3 |
| NFR-10 RPO/RTO | Terraform RDS backups | **UNVERIFIED** — never restored |

---

## 3. Performance — measured

Harness: `scripts/measure-redirect-latency.mjs`, 50 concurrent, 10s, after warmup.
**Redis was absent**, so this is the *degraded* path.

| Metric | Target (NFR) | Measured | |
|---|---|---|---|
| Throughput | 2,000 rps | **13,263 rps** | 6.6× target |
| p50 | < 5 ms server-side | **3.38 ms** client-side | PASS |
| p95 | — | **6.07 ms** | |
| p99 | < 25 ms server-side | **8.93 ms** client-side | PASS |
| p99.9 | < 60 ms | **18.97 ms** | PASS |
| Success | 99.95% | **100%** (132,668 req) | PASS |

Cache attribution during the run: **156,474 local-LRU hits / 231 misses (99.85%)**,
Redis down throughout. The Tier-1 in-process cache carried the entire load —
this is the degradation design working, not an artefact.

**Caveats, stated plainly:**
- Client-side timings on loopback. Server-side figures will be lower; network
  RTT in a real deployment will be higher.
- Closed-model harness — it throttles itself under stress and therefore
  **understates** behaviour at saturation. `tests/performance/redirect-load.js`
  (k6, open model, ramping arrival rate) is written for the real test but k6 is
  not installed here, so **saturation behaviour is UNVERIFIED**.
- 12 distinct codes, so the working set fits entirely in cache. **Cache-miss
  and hot-key-eviction behaviour at 100M links is UNVERIFIED.**

---

## 4. Security

| Control | Status |
|---|---|
| SSRF ingress guard | **MEASURED** — all vectors 422 |
| Scheme allowlist (stored XSS) | **MEASURED** |
| Embedded credentials rejected | **MEASURED** |
| Auth failures give no oracle | **MEASURED** — identical 401 |
| Cross-tenant IDOR returns 404 not 403 | Implemented, **UNVERIFIED** end-to-end |
| API keys stored hashed + peppered | Implemented; unit-tested |
| Constant-time hash comparison | Unit-tested |
| No raw IP persisted | **MEASURED** — schema inspection |
| Security headers (CSP/HSTS/Referrer-Policy) | **MEASURED** on live responses |
| Rate limiting | Implemented, **UNVERIFIED** (needs Redis) |
| Secret scanning, SBOM, image scan | In CI, **UNVERIFIED** (never executed) |
| Container runs non-root | Asserted in CI, **UNVERIFIED** (Docker unavailable) |

**Residual risks accepted:** DNS-rebinding TOCTOU on the SSRF guard (TR-5,
documented in `DestinationUrl.assertResolvesSafely`); open-redirect is inherent
to the product and managed operationally; local-cache invalidation lag up to
5s across replicas.

---

## 5. Blockers for production

| # | Blocker | Why it matters |
|---|---|---|
| 1 | **CI has never run** | Every pipeline gate is unproven. GitHub Actions untested. |
| 2 | **No container ever built** | Docker Desktop 4.34.0 is blocked by macOS XProtect. Dockerfiles, compose app services, and the non-root assertion are all unvalidated. |
| 3 | **Redis never exercised** | Tier-2 cache, distributed rate limiting, and circuit-breaker *recovery* are untested against a real Redis. |
| 4 | **k8s/Terraform never applied** | `terraform plan` and `helm install` have not been run. |
| 5 | **No backup restore drill** | RPO 5min / RTO 30min is a configuration claim, not a tested one. |
| 6 | **Saturation untested** | Behaviour above ~13k rps and under cache-miss load is unknown. |
| 7 | **Single region** | Region loss is total outage. Accepted for v1, documented. |

---

## 6. Go-live checklist

- [ ] Docker Desktop upgraded; `make up-full` brings the whole stack healthy
- [ ] CI green on a real pull request
- [ ] Integration + e2e suites passing against Postgres **and** Redis
- [ ] k6 run at 2,000 rps sustained with a realistic (cache-missing) key distribution
- [ ] `terraform plan` reviewed; `helm install --dry-run` clean
- [ ] Secrets generated per environment and stored in a secret manager — never in `.env`
- [ ] Backup restore drill completed and timed against RPO/RTO
- [ ] Alert rules wired to the runbook entries in `docs/03-operations-runbook.md`
- [ ] Abuse/takedown process agreed with an on-call owner
- [ ] `TRUST_PROXY=true` **only** behind a controlled load balancer
- [ ] `SSRF_BLOCK_PRIVATE_NETWORKS=true` confirmed in production (the config validator enforces this)

---

## 7. Verdict

The **application** is production-quality: it compiles under strict settings,
passes 222 tests, has zero dependency advisories, enforces its security
controls in practice, and sustained 6.6× its throughput target while a
dependency was down.

The **deployment path** is not proven. Nothing has been containerised, no
pipeline has executed, and no infrastructure has been applied. Those are
blockers 1–4 and they are the gap between "works on a laptop" and "runs in
production."

**Recommendation:** promote to staging behind the blockers above; do not
promote to production until items 1–5 are closed.
