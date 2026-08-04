# ai-assisted-url-shortener

A production-grade URL shortener — core APIs, click analytics, and tiered
reliability — built as the deliverable for an **AI-Assisted Software
Engineering** assessment.

> The shortener is the vehicle. The assessed artifact is the *engineering
> process*: requirement decomposition, traceable AI usage with recorded
> rejections, quality gates, and validated production readiness. Both are
> delivered here; see [`docs/`](docs/).

**Status:** Phase 1 of 17 complete — project structure.
Nothing is runnable yet beyond the datastores. See [Build status](#build-status).

---

## Contents

- [Why this design](#why-this-design)
- [Repository layout](#repository-layout)
- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Build status](#build-status)
- [Documentation](#documentation)
- [License](#license)

---

## Why this design

Three decisions shape everything else. Each is argued in full in
[`architecture.md`](architecture.md).

**1. The redirect path is a separate reliability tier from everything else.**
Reads outnumber writes roughly 200:1, and a redirect sits directly in a human's
page load. It is served from cache and is designed to keep working when the
analytics pipeline, the write path, and even PostgreSQL are unavailable.
"Reliability" here means *graded degradation*, not uniform uptime.

**2. Analytics is explicitly lossy under duress.** Click events are buffered and
flushed asynchronously; when the buffer fills, events are **dropped rather than
back-pressured onto the redirect**. A lost click statistic is acceptable, a
failed redirect is not. Drops are counted and alerted on — never silent.

**3. A URL shortener is a security primitive, and the brief never says so.**
Unguarded, it is a general-purpose SSRF tool (shorten
`http://169.254.169.254/…` and any server-side consumer leaks cloud
credentials), a stored-XSS vector (`javascript:` destinations), and — with
sequential codes — a way to enumerate every link every tenant has ever created.
Ingress validation, an opaque keyspace, and a takedown path are load-bearing
requirements, not hardening extras.

---

## Repository layout

```
ai-assisted-url-shortener/
├── backend/           Fastify + TypeScript API and worker (Phase 2)
├── frontend/          React + Vite admin console (Phase 3)
├── docker/            Dockerfiles and container-local config
├── kubernetes/        Raw manifests and Helm chart (Phase 15)
├── terraform/         Cloud infrastructure modules (Phase 15)
├── infrastructure/    Environment composition + shared IaC modules
├── .github/workflows/ CI/CD pipelines (Phase 6)
├── openapi/           OpenAPI 3.1 contract — the API source of truth
├── postman/           Generated request collection
├── scripts/           Operational and developer tooling
├── tests/             Cross-cutting suites (see note below)
│   ├── unit/
│   ├── integration/
│   ├── e2e/
│   └── performance/
├── docs/              Architecture, ADRs, scenarios, AI-usage ledger
├── docker-compose.yml Local datastores
├── Makefile           Single entry point for every dev + CI operation
└── .env.example       The configuration contract
```

### A note on `tests/` and the IaC directories

The requested structure has two deliberate overlaps, resolved as follows so
that no file has an ambiguous home:

| Directory         | Holds                                                              |
| ----------------- | ------------------------------------------------------------------ |
| `docker/`         | Dockerfiles, entrypoints, container-local config                    |
| `kubernetes/`     | Manifests and the Helm chart — the runtime topology                 |
| `terraform/`      | Cloud resources — network, managed Postgres/Redis, DNS              |
| `infrastructure/` | Per-environment composition (dev/staging/prod) and shared modules   |

For tests: **unit tests live beside the code they cover** in
`backend/src/**/*.test.ts`, because a unit test separated from its subject
rots. The root `tests/` tree holds only suites that span services and have no
single owning module — integration, end-to-end, k6 performance, and the
fault-injection suite that validates the degradation tiers.

---

## Prerequisites

| Tool           | Version    | Notes                                    |
| -------------- | ---------- | ---------------------------------------- |
| Node.js        | 22.x       | Pinned in `.nvmrc` (`nvm use`)           |
| npm            | 10.x       | Ships with Node 22                       |
| Docker Desktop | 24+        | Runs PostgreSQL 16 and Redis 7           |
| GNU Make       | 3.81+      | Preinstalled on macOS                    |

Verify everything at once:

```bash
make doctor
```

`make doctor` probes each tool by executing it, not by checking that it exists
on `PATH` — a stale Docker symlink left by an upgrade will pass a `which` check
and then fail at `compose up`.

---

## Quick start

```bash
git clone <repository-url>
cd ai-assisted-url-shortener

make doctor        # confirm the toolchain
make env           # create .env from .env.example
```

Then set the three secrets in `.env` before starting anything:

```bash
openssl rand -hex 32   # -> API_KEY_HASH_PEPPER
openssl rand -hex 32   # -> VISITOR_HASH_SECRET
                       # -> POSTGRES_PASSWORD (any strong local value)
```

These ship as deliberately invalid placeholders so a forgotten value fails
loudly at boot instead of silently running with a known-weak key.

```bash
make up            # start PostgreSQL + Redis, block until healthy
make ps            # container health
make psql          # psql shell
make down          # stop, keeping data
make clean         # stop AND destroy volumes (prompts for confirmation)
```

Run `make` with no arguments for the full target list.

---

## Configuration

[`.env.example`](.env.example) is the **complete** configuration contract: every
variable the system reads is declared there, with the reasoning for its default
inline. It is committed; `.env` is not.

From Phase 2 onward a typed schema validates the environment at boot and the
process **refuses to start** on a missing or malformed value. There is no
silent fallback for anything security-relevant — a service that boots with a
default signing secret is worse than one that will not boot at all.

Adding a variable to the code requires adding it to `.env.example` in the same
commit; CI enforces this.

---

## Build status

The project is built in 17 sequenced phases. Each phase leaves the tree in a
working state.

| # | Phase                  | Status |
|---|------------------------|--------|
| 1 | Project structure      | Done   |
| 2 | Backend initialisation | Next   |
| 3 | Frontend initialisation | Pending |
| 4 | Database               | Pending |
| 5 | Docker                 | Pending |
| 6 | CI/CD                  | Pending |
| 7 | Authentication         | Pending |
| 8 | URL shortener APIs     | Pending |
| 9 | Analytics              | Pending |
| 10 | Admin dashboard       | Pending |
| 11 | Background jobs        | Pending |
| 12 | Caching                | Pending |
| 13 | Observability          | Pending |
| 14 | Security               | Pending |
| 15 | Testing                | Pending |
| 16 | Documentation          | Pending |
| 17 | Production readiness   | Pending |

### What works today

`make doctor`, `make env`, and — once Docker Desktop is running — `make up`
bringing PostgreSQL and Redis to a healthy state. There is no application code
yet; that begins in Phase 2.

---

## Documentation

| Document | Purpose |
| -------- | ------- |
| [`architecture.md`](architecture.md) | System architecture, component model, degradation tiers, technology rationale |
| [`docs/01-requirements-analysis.md`](docs/01-requirements-analysis.md) | Requirement decomposition, 33 derived requirements, ambiguity register, risk register |
| [`docs/adr/`](docs/adr/) | Architecture Decision Records — one per irreversible choice |

---

## License

[MIT](LICENSE)
