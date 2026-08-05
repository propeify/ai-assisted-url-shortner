# Architecture Overview

**System:** ai-assisted-url-shortener
**Status:** Baseline established Phase 1. Component detail lands Phases 2–14;
this document is updated as each phase makes a decision real.

This is the system-level overview. Deeper material lives in
[`docs/`](docs/): requirement decomposition in
[`01-requirements-analysis.md`](docs/01-requirements-analysis.md), and one
Architecture Decision Record per irreversible choice in [`docs/adr/`](docs/adr/).

---

## 1. The problem, stated precisely

Map opaque short codes to destination URLs, resolve them at low latency, and
report on the resolutions — while remaining available when its own dependencies
are not, and without becoming an attack tool.

The brief supplied five one-sentence requirements and no numbers. The
decomposition derived 33 functional requirements and a full non-functional
envelope; the asserted targets below are the ones the system is designed and
load-tested against.

| Dimension        | Target                                     |
| ---------------- | ------------------------------------------ |
| Redirect latency | p50 < 5 ms, p99 < 25 ms, p99.9 < 60 ms     |
| Create latency   | p99 < 250 ms                               |
| Peak throughput  | 2,000 redirect RPS / 20 create RPS         |
| Read:write ratio | ~200:1                                     |
| Corpus           | 100M links, ~5B click events over 3 years  |
| Availability     | 99.95% redirect / 99.9% write              |
| RPO / RTO        | 5 min / 30 min                             |

**The read:write ratio is the single most important fact in this document.**
Nearly every decision below follows from it.

---

## 2. The three load-bearing decisions

### 2.1 The redirect path is its own reliability tier

A redirect is a cache lookup that sits inside a human being's page load. A
link creation is a transactional write behind an API key. Treating them as one
service with one availability target would either over-engineer the write path
or under-serve the read path.

They are therefore separated by *tier*, not necessarily by process:

| Tier | Path             | Availability | Dependencies on the critical path |
| ---- | ---------------- | ------------ | --------------------------------- |
| 0    | `GET /{code}`    | 99.95%       | In-process LRU → Redis → Postgres |
| 1    | Write API        | 99.9%        | Postgres (synchronous)            |
| 2    | Analytics        | Best effort  | None — fully asynchronous         |

Tier 0 depends on nothing synchronously that it cannot survive losing. That is
the whole architecture in one sentence.

### 2.2 Degradation is graded and pre-decided

"Reliability features" was the largest ambiguity in the brief. It is
interpreted as **defined behaviour under partial failure** — decided at design
time, not improvised during an incident:

| Failure                      | Behaviour                                            | Redirects |
| ---------------------------- | ---------------------------------------------------- | --------- |
| Analytics consumer down      | Events queue; rollups lag                            | Unaffected |
| Analytics buffer full        | **Events dropped**, counter incremented, alert fires | Unaffected |
| Redis down                   | Breaker opens, fall through to Postgres              | Slower    |
| Postgres down, cache warm    | Served from Redis + LRU                              | **Working** |
| Postgres + Redis down        | LRU serves the hottest entries                       | Partial   |
| Everything down             | 503 + `Retry-After`, never a hang                    | Failed, fast |

Two properties matter more than the table itself: every degraded mode is
*observable* (each emits a metric and an alert), and none of them is silent.

### 2.3 Safety is a functional requirement

The brief never mentions security. A URL shortener that ignores it ships three
serious vulnerabilities by default:

- **SSRF.** Shorten `http://169.254.169.254/latest/meta-data/` and any
  server-side consumer that follows the link leaks cloud instance credentials.
  Mitigation: resolve the hostname at ingress and reject private, loopback,
  link-local and metadata address ranges — re-validating the *resolved* IP to
  close the DNS-rebinding TOCTOU window.
- **Stored XSS.** A `javascript:` or `data:` destination executes in the
  victim's origin on redirect. Mitigation: scheme allowlist of `http`/`https`.
- **Corpus enumeration.** Sequential codes let anyone walk every link every
  tenant has created. Mitigation: opaque, randomly generated codes over a
  3.5×10¹² keyspace. Opacity here is a *security control*, not aesthetics.

> **On keyspace sizing.** It is tempting to justify a 7-character code by
> occupancy — 100M links in 3.5×10¹² is 0.0028%, therefore "collisions are
> negligible." That reasoning does not hold. The birthday bound puts the
> collision threshold at ~1.88M links, so at the design corpus collisions are
> *certain*, not negligible. What is actually negligible is the chance that any
> **individual** generation attempt collides (2.84×10⁻⁵), and collisions are
> absorbed by a unique constraint plus bounded retry. The correctness of this
> design rests on the constraint, not on the keyspace.

A fourth is inherent and cannot be designed away: the service is, by
definition, an open redirect. It is managed operationally — ingress validation,
audit logging, per-key rate limits, and a takedown kill switch — because the
alternative is deleting the product. The existential risk is reputational:
sustained phishing abuse gets the domain blocklisted by browsers, which kills
*every link in the corpus at once*.

---

## 3. Technology selection

| Concern     | Choice                | Why this, over the obvious alternative                                                                                                                             |
| ----------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime     | Node.js 22 LTS        | The workload is I/O-bound (cache and DB lookups), which is exactly what an event loop is good at. CPU-bound work is absent from the hot path.                       |
| HTTP        | Fastify               | Roughly 2–3× Express throughput with lower per-request overhead, and schema-based validation/serialisation built in — directly serving the p99 < 25 ms budget.       |
| Language    | TypeScript (strict)   | The compiler is the cheapest quality gate available and makes AI-generated code reviewable: type errors surface machine-written mistakes before a human reads them. |
| Database    | PostgreSQL 16         | Needs transactional integrity, a unique constraint as the *sole* arbiter of code collisions, and partitioning for the events table. A KV store cannot do the first. |
| Cache       | Redis 7               | Shared cache and distributed rate-limit counters. Explicitly not a system of record — every value is reconstructible from Postgres.                                 |
| Frontend    | React 18 + Vite       | The admin console is a conventional CRUD/charts surface. Vite keeps the build fast; no SSR requirement exists to justify a heavier framework.                       |
| Contract    | OpenAPI 3.1           | The API contract is the source of truth, generating both docs and the Postman collection — so they cannot drift from the implementation.                            |
| Testing     | Vitest + Playwright + k6 | Vitest shares Vite's transform pipeline; k6 exists because the latency NFRs must be *measured*, not asserted.                                                    |

**Rejected:** a message broker (Kafka/RabbitMQ) for analytics. At 2,000 RPS an
in-process bounded buffer flushing to Postgres meets the requirement, and
drop-on-full is already the *desired* semantic. Adding a broker would introduce
an operational dependency to solve a problem the system does not have at this
scale. The buffer is behind an interface so a broker can be substituted if the
scale envelope changes — this is recorded as a known limitation, not an
oversight.

---

## 4. Component model

```
                            ┌──────────────┐
   Public internet ────────▶│ Load balancer│
                            └──────┬───────┘
                                   │
                ┌──────────────────┼──────────────────┐
                ▼                  ▼                  ▼
        ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
        │  Redirect    │   │   Write API  │   │  Admin API   │
        │  (Tier 0)    │   │   (Tier 1)   │   │   (Tier 1)   │
        └──────┬───────┘   └──────┬───────┘   └──────┬───────┘
               │                  │                  │
        ┌──────▼───────┐          │                  │
        │ In-process   │          │                  │
        │ LRU cache    │          │                  │
        └──────┬───────┘          │                  │
               │                  │                  │
        ┌──────▼──────────────────▼──────────────────▼───────┐
        │                     Redis                          │
        │        link cache · rate limits · API-key cache     │
        └──────┬─────────────────────────────────────────────┘
               │
        ┌──────▼─────────────────────────────────────────────┐
        │                  PostgreSQL                        │
        │   links · api_keys · click_events · rollups · audit │
        └──────▲─────────────────────────────────────────────┘
               │
        ┌──────┴───────┐        ┌──────────────────┐
        │   Worker     │◀───────│ Analytics buffer │
        │ rollups ·    │        │  (in-process,    │
        │ expiry sweep │        │   bounded)       │
        └──────────────┘        └──────────────────┘
```

Layering follows a ports-and-adapters split: HTTP handlers depend on services,
services depend on repository *interfaces*, and only the infrastructure layer
knows about Postgres or Redis. This is what makes the degradation tiers
testable — a failing cache is injected as a stub adapter rather than simulated
by unplugging a container.

---

## 5. Critical flows

### 5.1 Redirect (Tier 0, the hot path)

```
GET /{code}
  │
  ├─▶ validate code shape (regex, pre-lookup)   ── reject malformed without I/O
  ├─▶ in-process LRU                     hit ──▶ 302 ─┐
  ├─▶ Redis (breaker-wrapped)            hit ──▶ 302 ─┤
  ├─▶ Postgres (singleflight-coalesced)  hit ──▶ 302 ─┤
  │                                     miss ──▶ 404  │
  │                                  expired ──▶ 410  │
  └─────────────────────────────────────────────────► │
                                                      ▼
                              enqueue click event (non-blocking, may drop)
```

The event is enqueued **after** the response is committed. Nothing in the
analytics path can add latency to, or fail, a redirect.

Expired links return **410 Gone**, not 404 — semantically correct and
distinguishable by callers.

### 5.2 Create (Tier 1)

```
POST /api/v1/links
  ├─▶ authenticate API key (hashed lookup, short-TTL cached)
  ├─▶ rate limit per key
  ├─▶ validate URL: length, scheme allowlist, punycode-normalise,
  │                 reject embedded credentials, resolve DNS,
  │                 reject private/loopback/link-local/metadata IPs
  ├─▶ generate code  ─or─  validate custom alias against reserved list
  ├─▶ INSERT ... ON CONFLICT DO NOTHING     ── the unique constraint is the
  │      └─ conflict ▶ retry (bounded) ─────── sole arbiter; no check-then-write
  └─▶ 201 + cache write-through
```

Concurrency correctness rests on the database constraint, never on an
application-level existence check. A check-then-insert has a TOCTOU window that
two concurrent requests will eventually find.

### 5.3 Analytics

```
redirect ──▶ bounded in-process buffer ──▶ batch flush ──▶ click_events
                     │                                          │
              full ──┴──▶ DROP + increment counter + alert       │
                                                                 ▼
                                          worker rollup ──▶ aggregate tables
```

Queries read from the rollup tables, never from raw events — which is what
keeps analytics queries inside the p99 < 500 ms budget as the events table
grows past a billion rows.

---

## 6. Data model (shape only; full schema in Phase 4)

| Table               | Role                                   | Notes                                                              |
| ------------------- | -------------------------------------- | ------------------------------------------------------------------ |
| `links`             | Code → destination, owner, expiry       | Unique index on code; partial index on active links                |
| `api_keys`          | Hashed + peppered credentials           | Plaintext keys are never stored                                     |
| `click_events`      | Raw events                              | Time-partitioned; aged out per retention policy                     |
| `click_rollups`     | Pre-aggregated time series              | Serves all analytics reads                                          |
| `audit_log`         | Append-only record of create/delete/revoke | Immutable                                                        |

**Privacy is a schema constraint.** An IP address is personal data under GDPR,
so raw IPs are never persisted. Unique-visitor approximation uses a
rotating-salt hash, which by rotating stops being a persistent identifier.
Referrer query strings are stripped before storage because they routinely carry
session tokens.

---

## 7. Known limitations

Stated plainly, because an undeclared gap reads as an oversight while a
declared one reads as a decision.

1. **Single region.** No multi-region active-active. Region loss is total
   outage, bounded by RPO 5 min / RTO 30 min.
2. **Analytics is approximate.** Drop-on-full under duress, bot classification
   is heuristic, and unique visitors are an approximation by construction.
3. **No malware/phishing feed.** The integration point is designed; no external
   reputation service is wired in.
4. **Logical multi-tenancy only.** Isolation is row-level owner scoping, not
   physical separation.
5. **Link destinations are immutable in v1.** A mutable link is a phishing
   vector — shorten something benign, get it shared, then swap the destination.
6. **No custom domains.** TLS provisioning per tenant is disproportionate at
   this stage.

---

## 8. Decision log

Architecture Decision Records are recorded in [`docs/adr/`](docs/adr/), one per
irreversible choice, in the format: context → options considered → decision →
consequences. An ADR is written *before* the code that depends on it, and is
amended rather than deleted when a decision is later reversed.
