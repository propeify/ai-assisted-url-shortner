# Phase 1 — Requirement Analysis

**Project:** URL Shortener Service (AI Engineering Assessment)
**Status:** Approved — decisions A-1, stack, IaC scope, location locked 2026-08-04
**Owner:** Engineer (human) — AI assisted within tasks

---

## 1.0 Framing: what is actually being graded

The literal ask is "a URL shortener." That is a decoy in terms of difficulty — URL
shorteners are a solved, well-understood problem, and no evaluator is impressed by
base62 encoding.

Reading §1, §4.4 ("Critical Differentiator"), §6 and §7 of the brief together, the
deliverable is **an auditable engineering process, evidenced by a URL shortener**.
Two products must ship:

|          | Product A — The System            | Product B — The Evidence                                            |
| -------- | --------------------------------- | ------------------------------------------------------------------- |
| Artifact | Runnable URL shortener service    | Decomposition, AI traceability ledger, ADRs, risk register, matrices |
| Graded by| §6 criteria 2, 3, 4, 7            | §6 criteria 1, 5, 6, 8                                              |
| Weight   | ~50%                              | ~50%                                                                |

**Consequence for architecture:** the system must be *just* complex enough to generate
genuine engineering judgment calls (cache invalidation, hot-key contention, async
analytics, key-collision strategy, PII handling) but not so complex that the process
evidence gets starved. Scope is explicitly sized to protect Product B. A gold-plated
system with a thin ledger fails this assessment; the reverse does not.

**Consequence for Phase 9 (brownfield):** the assignment demands greenfield *and*
brownfield in the same submission. These are contradictory unless sequenced.
Resolution: **v1.0 is built greenfield, tagged, and then deliberately treated as legacy
for the brownfield scenario** — a real migration against our own shipped code with real
backward-compatibility constraints. This is the only honest way to demonstrate
brownfield in a from-scratch assignment. It forces v1.0 to contain a deliberate,
*defensible-at-the-time* design decision that v1.1 must migrate away from without
downtime. See A-8.

---

## 1.1 Functional Requirements — Explicit

Traceable to brief §2 ("core APIs, analytics, and reliability features").

| ID   | Requirement                                | Source        | Priority |
| ---- | ------------------------------------------ | ------------- | -------- |
| FR-1 | Create a short URL from a long URL         | §2 core APIs  | MUST     |
| FR-2 | Resolve a short code and redirect the client | §2 core APIs | MUST     |
| FR-3 | Record and expose click analytics          | §2 analytics  | MUST     |
| FR-4 | Degrade safely under failure/load          | §2 reliability| MUST     |
| FR-5 | Expose API/schema definitions              | §5 deliverables | MUST   |

Four of these five are one sentence each. That is the actual signal: **the requirement
is deliberately underspecified**, and §4.1 ("identify ambiguity, normalize into a clear
engineering problem") tests whether we notice. Phase 10 is therefore not an
afterthought — it is a primary scored deliverable.

---

## 1.2 Functional Requirements — Derived (Hidden)

Not stated in the brief. Each is defensible as necessarily-implied; each is a candidate
for scope-cutting **with rationale** rather than silent omission.

### Link lifecycle

| ID    | Requirement                        | Justification                                            | v1        |
| ----- | ---------------------------------- | -------------------------------------------------------- | --------- |
| FR-6  | Custom alias (vanity code)         | Universal expectation; drives uniqueness-conflict design | IN        |
| FR-7  | Expiry (TTL / absolute expires_at) | Implied by "reliability"; unbounded links are a liability| IN        |
| FR-8  | Delete / deactivate link           | Abuse response requires a kill switch — non-negotiable   | IN        |
| FR-9  | List/paginate links per owner      | Required for any usable API                              | IN        |
| FR-10 | Update destination of existing code| Ambiguous — breaks link immutability guarantees          | DEFER A-6 |
| FR-11 | Bulk create                        | Not implied; adds batch-error-semantics complexity       | OUT       |
| FR-12 | Custom domains                     | High infra cost (TLS provisioning, cert mgmt)            | OUT       |
| FR-13 | QR code generation                 | Common but purely additive; no design signal             | OUT       |

### Identity & tenancy

| ID    | Requirement                            | Justification                                    | v1  |
| ----- | -------------------------------------- | ------------------------------------------------ | --- |
| FR-14 | API-key authentication for write ops   | Anonymous writes = open spam relay. Mandatory.   | IN  |
| FR-15 | Ownership model (link belongs to principal) | Prerequisite for FR-8/FR-9 authorization    | IN  |
| FR-16 | Redirect path is **unauthenticated**   | Hard constraint — short links are public by definition | IN |
| FR-17 | Human user accounts + sessions         | Not required by an API-first service             | OUT |

### Safety

*This cluster is the strongest differentiator and is entirely absent from the brief.*

| ID    | Requirement                                              | Justification                                                                 | v1      |
| ----- | -------------------------------------------------------- | ----------------------------------------------------------------------------- | ------- |
| FR-18 | URL scheme allowlist (http/https only)                    | Blocks `javascript:`, `data:`, `file:` → stored XSS via redirect              | IN      |
| FR-19 | SSRF guard — reject RFC1918/loopback/link-local/metadata  | A shortener is a general-purpose SSRF primitive if unguarded; `169.254.169.254` is the classic pivot | IN |
| FR-20 | Reserved-code denylist (`api`, `health`, `admin`, `docs`) | Namespace collision with own routes                                           | IN      |
| FR-21 | Redirect-chain / self-reference loop detection            | Shortener pointing at itself = infinite loop                                  | IN      |
| FR-22 | Abuse reporting + takedown path                           | Ops necessity; every real shortener needs it                                   | Minimal |
| FR-23 | Malware/phishing feed (e.g. Safe Browsing)                | External dependency, cost, API keys                                            | OUT — designed for, not wired |

### Analytics

*FR-3 is one word in the brief and expands to a subsystem.*

| ID    | Requirement                                   | v1  |
| ----- | --------------------------------------------- | --- |
| FR-24 | Total click count per link                    | IN  |
| FR-25 | Time-series clicks (bucketed)                 | IN  |
| FR-26 | Dimensional breakdown: referrer, country, device/UA class | IN |
| FR-27 | Unique-visitor approximation                  | IN — privacy-preserving, see FR-31 |
| FR-28 | Bot/crawler exclusion                         | IN — flag-not-drop |
| FR-29 | Raw event export                              | OUT |
| FR-30 | Real-time streaming dashboard                 | OUT — near-real-time only |

### Privacy / compliance

*Entirely absent from the brief; unavoidable in reality.*

| ID    | Requirement                                                                                          | Justification                                     |
| ----- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| FR-31 | IP addresses are PII under GDPR — **never store raw**; store salted rolling-window hash + country only | Legal requirement. Directly constrains FR-27.     |
| FR-32 | Analytics retention limit (raw events aged out; aggregates retained)                                  | Storage cost + data minimisation principle        |
| FR-33 | Referrer query-string stripping                                                                       | Referrers routinely leak tokens/PII               |

---

## 1.3 Non-Functional Requirements

The brief specifies **zero** numbers. Designing without a target is unfalsifiable, so
the envelope below is asserted (assumption A-1, confirmed by the engineer) and every
line is validated in Phase 12 with k6.

| ID     | NFR                    | Target (asserted)                                     | Rationale                                                              |
| ------ | ---------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------- |
| NFR-1  | Redirect latency       | p50 < 5ms, p99 < 25ms, p99.9 < 60ms (server-side)     | Sits in a human's page-load path; it is a cache lookup, not a query    |
| NFR-2  | Create latency         | p99 < 250ms                                           | Includes DNS resolution for SSRF check — network-bound                 |
| NFR-3  | Analytics query latency| p99 < 500ms                                           | Dashboard-interactive                                                  |
| NFR-4  | Read:write ratio       | ~200:1                                                | **The single most important architectural fact**; drives read-optimised design |
| NFR-5  | Peak throughput        | 2,000 redirect RPS, 20 create RPS                     | Sized to be provable locally with k6                                   |
| NFR-6  | Corpus size            | 100M links / 3yr; ~5B click events                    | Drives key-space sizing and partitioning                               |
| NFR-7  | Availability           | 99.95% redirect (≈4.4h/yr), 99.9% write               | Redirect tier > write tier; the asymmetric SLO is the key insight      |
| NFR-8  | Durability             | Zero acknowledged-link loss. Click events: at-least-once, **lossy-under-duress acceptable** | Deliberate asymmetry — analytics is not billing data |
| NFR-9  | Consistency            | Link create: read-your-writes. Analytics: eventual, ≤60s lag |                                                                 |
| NFR-10 | RPO / RTO              | RPO 5 min, RTO 30 min                                 |                                                                        |
| NFR-11 | Deploy                 | Zero-downtime rolling; no redirect 5xx during deploy  |                                                                        |
| NFR-12 | Key space              | ≥ 62^7 (3.5×10¹²) — 100M links = 0.0028% occupancy    | Keeps the **per-attempt** collision rate negligible — see correction below |

> **Correction (Phase 2, 2026-08-04).** An earlier draft of this row claimed
> 0.003% occupancy "keeps collision probability negligible." That inference is
> wrong. By the birthday bound, collisions become more likely than not at
> ~√N ≈ **1.88M links**, not 100M. At the design corpus the probability that at
> least one collision has occurred is indistinguishable from **1** — collisions
> will occur thousands of times.
>
> The design is still correct, but for a different reason. The figure that
> governs the creation path is the probability that a *single* generation
> attempt hits a taken code, which equals the occupancy ratio: **2.84×10⁻⁵**,
> i.e. ~0.000028 expected retries per creation, with a 5-attempt budget failing
> at probability 1.8×10⁻²³.
>
> What makes this safe is the **database unique constraint plus bounded retry**
> (TR-4), not the keyspace being collision-free — which it is not. Verified in
> `backend/src/infrastructure/security/ShortCodeGenerator.test.ts`.

**NFR-7 + NFR-8 together are the core reliability thesis:** the redirect path must
survive the failure of the analytics pipeline, the write path, and even the primary
database (cache-serving). Reliability here means *tiered degradation*, not uniform
uptime.

---

## 1.4 Edge Cases

Each becomes a named test case in Phase 14.

### Shortening

- Long URL exceeds max length (cap 2,048 chars) → 422
- URL already shortened by same owner → return existing code vs mint new? → **A-4**
- Unicode/IDN hostnames (`münchen.de`) → punycode normalisation *before* validation, else allowlist bypass
- URL with embedded credentials (`https://user:pass@host`) → reject
- Already-shortened URL (shortener-of-shortener) → chain depth guard
- Custom alias collides with existing → 409, no partial write
- Custom alias collides with reserved word → 422
- Custom alias differing only by case/homoglyph → normalisation policy (**A-7**)
- Generated code collides (rare) → bounded retry, then fail loud (never silently overwrite)
- Concurrent create of identical custom alias → **DB unique constraint is the arbiter**, not app-level check-then-write (TOCTOU)

### Redirect

- Code not found → 404 (must not leak existence via timing)
- Code expired → **410 Gone**, not 404 — semantically correct and distinguishable
- Code deleted → 410
- Code exists but destination fails safety re-check → 403 + alert
- Cache hit but link deleted 1s ago → invalidation lag window (bounded, documented)
- Cache down entirely → fall through to DB, shed load, still serve
- DB down, cache warm → **continue serving redirects** (the reliability money-shot)
- DB down, cache miss → 503 with `Retry-After`, never a hang
- `HEAD` request → identical behaviour to `GET`, no double-count
- Hot key (viral link) → single row/key becomes a hotspot → in-process LRU in front of Redis
- Browser caches the redirect → **301 permanently poisons the link and destroys analytics** → status-code choice is load-bearing (**A-5**)

### Analytics

- Click burst 100× baseline → queue absorbs, never backpressures the redirect
- Event queue full → **drop events, serve the redirect** (NFR-8 asymmetry made explicit)
- Duplicate delivery (at-least-once) → idempotency key on event
- Clock skew between producers → server-authoritative timestamps
- Analytics for a deleted link → retain aggregates, 404 the link, define orphaned-data ownership
- Bot traffic (Slack/WhatsApp/Twitter unfurlers hit *every* shared link) → without filtering, counts are garbage; an unfurler hit is not a human click
- Prefetch / link-scanner double counting
- Timezone in bucketing → store UTC, present in caller tz

### Cross-cutting

- Rate limit exhausted → 429 + `Retry-After` + `RateLimit-*` headers
- Malformed/absent API key → 401 vs 403 disambiguation
- Request with no `User-Agent` → must not NPE the analytics path
- Extremely long referrer header → truncate, not reject

---

## 1.5 Failure Scenarios & Blast Radius

| Failure                          | Blast radius            | Designed response                                   | Degraded?        |
| -------------------------------- | ----------------------- | --------------------------------------------------- | ---------------- |
| Redis down                       | All redirects           | Fall through to Postgres + in-process LRU; latency ↑| Yes, serving     |
| Postgres primary down            | Writes + cache-miss reads | Reads from replica; writes 503                    | Partial          |
| Postgres + Redis down            | Total                   | In-process LRU serves hottest N                     | Severe, partial  |
| Analytics consumer down          | Analytics only          | Events queue; redirects unaffected                  | Analytics stale  |
| Queue full / down                | Analytics only          | **Drop events**, log counter, redirect unaffected   | Analytics lossy  |
| Cache poisoned with stale destination | Correctness        | Write-through invalidation + TTL bound              | Bounded window   |
| Hot-key thundering herd on miss  | Latency spike           | Request coalescing (singleflight)                   | No               |
| Malicious URL shortened          | Reputation/legal        | Ingress validation + kill switch + audit            | No               |
| API key leaked                   | Tenant abuse            | Per-key rate limit, revocation, audit trail         | No               |
| Deploy of bad build              | Total                   | Health-gated rolling deploy + rollback              | No               |
| Region loss                      | Total                   | **Out of scope v1 — documented**, single-region     | Total            |

Multi-region active-active is explicitly out of scope and recorded in Phase 18
limitations rather than silently ignored. An undeclared gap reads as an oversight; a
declared one reads as a decision.

---

## 1.6 Security Requirements (feeds Phase 11)

- **OWASP A01 Broken Access Control** — link ownership enforced server-side on every mutation; no IDOR on `/api/v1/links/{code}`
- **OWASP A03 Injection** — parameterised queries only; short code validated `^[A-Za-z0-9_-]{4,32}$` before any lookup
- **OWASP A10 SSRF** — FR-19; the single highest-severity risk in this system class
- **Open redirect** — inherent to the product; mitigated by ingress allowlist + takedown, not by blocking (blocking would delete the product)
- **Stored XSS via `javascript:`/`data:` URI** — FR-18
- **Enumeration** — sequential codes let anyone walk the entire corpus and read others' links. Non-sequential/opaque codes are a **security** requirement, not an aesthetic one (**A-8**)
- **Rate limiting** — per-API-key (write), per-IP (redirect), distributed token bucket
- **Secrets** — env/secret-manager, never in image or repo; secret-scanning in CI
- **Transport** — TLS-only, HSTS, `Referrer-Policy`, `X-Content-Type-Options`, restrictive CSP on any HTML surface
- **Audit log** — immutable, append-only for create/delete/key-rotation
- **Supply chain** — SBOM, dependency-audit gate, pinned base images, non-root container

---

## 1.7 Ambiguity Register

Per brief §4.1 and Phase 10. Each has an assumption we proceed on and a documented
reversal cost.

| ID   | Ambiguity                                     | Assumption taken                                                                                       | Reversal cost |
| ---- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------- |
| A-1  | No scale/latency numbers                      | §1.3 envelope — **confirmed by engineer**                                                              | Low           |
| A-2  | "Reliability features" undefined — largest ambiguity | Tiered degradation, cache-survives-DB, rate limiting, health-gated deploy, circuit breaking, graceful shutdown, idempotency | High — it *is* the architecture |
| A-3  | "Analytics" depth undefined                   | Near-real-time (≤60s) aggregates + dimensional breakdown; no raw export                                | Medium        |
| A-4  | Is create idempotent per (owner, long_url)?   | Explicit `Idempotency-Key` header; same URL otherwise mints a new code (differing campaigns need differing codes) | Medium |
| A-5  | Redirect status code                          | **302** default, per-link override to 301 — 301 is browser-cached forever, silently killing analytics and takedown | Low, user-visible |
| A-6  | Are links mutable?                            | **Immutable destination** in v1 (FR-10 deferred) — an editable link is a phishing vector: shorten benign, share, swap to malicious | Medium |
| A-7  | Alias case sensitivity                        | Case-**sensitive** storage, case-**insensitive** uniqueness (prevents `Paypal`/`PayPal` squatting)     | Medium        |
| A-8  | Code generation strategy                      | **The deliberate v1.0 → v1.1 brownfield seam** (see §1.0)                                              | —             |
| A-9  | UI required?                                  | API-first; thin ops console only if Product B is complete                                              | Low           |
| A-10 | Auth model                                    | API keys, no human accounts                                                                            | Medium        |
| A-11 | Multi-tenancy isolation                       | Logical (row-level owner scoping), not physical                                                        | High          |
| A-12 | Data residency                                | Single region, no residency guarantees                                                                 | High          |

---

## 1.8 Risk Register

### Technical

| ID   | Risk                                                     | P | I | Mitigation                                                          |
| ---- | -------------------------------------------------------- | - | - | ------------------------------------------------------------------- |
| TR-1 | Cache/DB inconsistency serves stale destination after delete | M | H | Write-through invalidation + short TTL + bounded documented window |
| TR-2 | Hot-key thundering herd                                  | M | M | Singleflight + in-process LRU                                       |
| TR-3 | Analytics backpressure stalls redirect                   | L | H | Fire-and-forget with bounded buffer; **drop-on-full is a design decision, not a bug** |
| TR-4 | Key collision under concurrency                          | L | H | DB unique constraint as sole arbiter + bounded retry                |
| TR-5 | SSRF via DNS rebinding (validate-then-fetch TOCTOU)      | M | H | Resolve-and-pin, re-validate resolved IP                            |
| TR-6 | Click events unbounded table growth                      | H | M | Partitioning + retention + rollup                                   |

### Product / Operational

| ID   | Risk                                                                                          | P | I        | Mitigation                                     |
| ---- | --------------------------------------------------------------------------------------------- | - | -------- | ---------------------------------------------- |
| PR-1 | Service used for phishing → domain blocklisted by browsers → **every link in the corpus dies** | M | Critical | Ingress validation, takedown, audit, rate limits |
| PR-2 | Link rot damages trust                                                                        | M | M        | Immutability + expiry transparency             |
| OR-1 | No runbook → slow incident response                                                           | M | M        | Phase 16 runbook + alert-to-runbook links      |
| OR-2 | Analytics silently wrong (bot traffic) → decisions made on bad data                           | H | M        | Bot classification; surface `human`/`total` separately |

### Assessment-delivery (meta, but real)

| ID   | Risk                                                                                     | Mitigation                                                              |
| ---- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| AR-1 | Over-building the system, starving the AI-traceability ledger (§4.4, "Critical Differentiator") | Scope caps in §1.2; ledger written **during**, not after, implementation |
| AR-2 | AI-usage log reads as retrofitted fiction                                                | Capture prompts/rejections in real time, including failures             |
| AR-3 | Brownfield scenario looks synthetic                                                      | A-8 seam planted in v1.0 as a genuinely defensible-at-the-time decision |

---

## 1.9 Requirements Traceability Matrix (skeleton)

Forward-declared; IDs bind as Phases 2–6 land.

| Req       | Design (P2/P4)      | Implementation (P6)                   | Test (P14)               | Validation (P17) |
| --------- | ------------------- | ------------------------------------- | ------------------------ | ---------------- |
| FR-1      | `LinkService.create`| `POST /api/v1/links`                  | unit + contract + e2e    | RTM-01           |
| FR-2      | `RedirectService.resolve` | `GET /{code}`                   | unit + e2e + load        | RTM-02           |
| FR-3      | Analytics pipeline  | event → consumer → rollup             | integration + e2e        | RTM-03           |
| FR-4      | Degradation tiers   | circuit breaker, LRU, drop-on-full    | **chaos/fault-injection**| RTM-04           |
| FR-18/19  | `UrlSafetyValidator`| ingress guard                         | **security suite**       | RTM-05           |
| FR-31     | PII hashing         | rolling-salt visitor hash             | unit + privacy review    | RTM-06           |
| NFR-1     | cache tiering       | Redis + in-process LRU                | **k6 load test**         | RTM-07           |
| NFR-7     | tiered SLO          | health checks, graceful shutdown      | chaos                    | RTM-08           |

**Coverage rule enforced at Phase 17:** any requirement without a passing test is
reported as *not delivered*, regardless of whether the code exists.

---

## 1.10 Locked decisions

| Decision   | Value                                                        | Date       |
| ---------- | ------------------------------------------------------------ | ---------- |
| Location   | `/Users/aqsa/Documents/Personal/Projects/url-shortener`      | 2026-08-04 |
| Stack      | TypeScript + Fastify + PostgreSQL + Redis                    | 2026-08-04 |
| IaC scope  | Docker Compose + Kubernetes manifests/Helm + GitHub Actions  | 2026-08-04 |
| Scale (A-1)| 2,000 redirect RPS / 100M links                              | 2026-08-04 |

---

## Phase 1 verdict

The brief is small; the problem is not. Three decisions determine whether this
submission is strong:

1. **Sizing scope to protect the process evidence** (§1.0, AR-1) — the assignment rewards defensible reasoning over feature count.
2. **Treating "reliability" (A-2) as tiered degradation** — the redirect path surviving the failure of everything behind it is the thesis.
3. **Planting the brownfield seam deliberately** (A-8) — otherwise the brownfield scenario is theatre.
