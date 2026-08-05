# 02 — Developer guide

Setup, the daily loop, project layout, and the four procedures that are easy to
get wrong: adding a migration, adding an endpoint, adding a config variable, and
running the right test tier.

Read [`architecture.md`](../architecture.md) first for *why*; this document is
*how*.

---

## 1. Prerequisites

| Tool           | Version | Check                                     |
| -------------- | ------- | ----------------------------------------- |
| Node.js        | 22.x    | pinned in `.nvmrc` — `nvm use`            |
| npm            | 10.x    | ships with Node 22                        |
| Docker Desktop | 24+     | runs PostgreSQL 16.4 and Redis 7.4        |
| GNU Make       | 3.81+   | preinstalled on macOS                     |

```bash
make doctor
```

`make doctor` probes each tool by **executing** it, not by checking `PATH`. A
stale Docker symlink left by an upgrade passes a `which` check and then fails at
`compose up`. The Makefile's `DOCKER` discovery block does the same thing: it
runs each candidate binary and takes the first that produces a version string.

> Docker Desktop 4.34.0 is blocked by macOS XProtect and will fail with a
> codesign SIGKILL even though the binary is on `PATH`. See
> [`docs/06-troubleshooting.md`](06-troubleshooting.md) §7.

---

## 2. First run

```bash
nvm use
npm ci                      # workspace install (backend + frontend)
make env                    # copies .env.example -> .env, never overwrites
```

Set the three secrets in `.env` before starting anything. They ship as
`CHANGE_ME_…` placeholders and the boot-time validator **rejects the placeholder
value**, not merely a missing one (`backend/src/config/env.ts`, the
`requiredSecret` helper). A service that boots with a publicly committed key is
worse than one that refuses to boot.

```bash
openssl rand -hex 32        # -> API_KEY_HASH_PEPPER
openssl rand -hex 32        # -> VISITOR_HASH_SECRET
                            # -> POSTGRES_PASSWORD (any strong local value)
```

`POSTGRES_PASSWORD` and `DATABASE_URL` both carry the password. Change both, or
compose provisions one password and the app connects with another.

Then:

```bash
make up                                  # PostgreSQL + Redis, blocks until healthy
make migrate                             # apply schema
make seed                                # creates an owner + prints ONE API key
make dev                                 # API on :3000 (tsx watch)
npm run dev:worker --workspace=backend   # background jobs, separate terminal
make dev-web                             # console on :5173
```

The seeded API key is printed once and is unrecoverable — only its HMAC is
stored (`infrastructure/security/hashing.ts`). Re-run `make seed` to mint
another.

Smoke test:

```bash
KEY=usk_…
curl -s -XPOST localhost:3000/api/v1/links \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.org"}' | jq
curl -si localhost:3000/<shortCode> | head -3     # expect 302
```

Use a **real, resolvable** hostname. The SSRF guard fails closed, so an invented
domain returns `422 UNSAFE_URL` with `reason: dns_resolution_failed` — that is
the control working, not a broken environment
([§6.4](#64-the-ssrf-guard-will-reject-your-test-domain)).

---

## 3. Makefile targets

The Makefile is the documented entry point, and CI invokes the same targets so
local and pipeline behaviour cannot drift. `make` with no arguments prints the
list; the table below is the same list with the reasoning.

| Target                            | Does                                                              |
| --------------------------------- | ----------------------------------------------------------------- |
| `make help`                       | Target list (the default goal)                                    |
| `make doctor`                     | Executes each tool to prove the toolchain works                   |
| `make env`                        | `.env.example` → `.env`; never overwrites an existing `.env`      |
| `make install`                    | `npm ci` across the workspace                                     |
| **Datastores**                    |                                                                   |
| `make up`                         | Start PostgreSQL + Redis, block until both report healthy         |
| `make up-full`                    | Whole stack including api/worker/web containers                   |
| `make down` / `make restart`      | Stop (volumes preserved) / stop-then-start                        |
| `make ps` / `make logs`           | Container status / tail all logs                                  |
| `make logs-db` / `make logs-redis`| Per-service logs                                                  |
| `make psql` / `make redis-cli`    | Shell into the datastore                                          |
| `make clean`                      | Stop **and destroy volumes** — prompts for `yes`                  |
| `make nuke`                       | `clean` plus `node_modules`, `dist`, `coverage`                   |
| **Application**                   |                                                                   |
| `make dev` / `make dev-web`       | API watch mode / admin console watch mode                         |
| `make build`                      | `tsc -p tsconfig.build.json` + `vite build`                       |
| `make migrate` / `make seed`      | Apply schema / create an owner and print one API key              |
| **Quality gates**                 |                                                                   |
| `make verify`                     | format → lint → typecheck → unit tests, in CI's order             |
| `make lint` / `make typecheck`    | Individually                                                      |
| `make format`                     | Apply Prettier (`format:check` is what fails CI)                  |
| `make test` / `make test-unit`    | Unit tests, all workspaces / backend only                         |
| `make test-integration`           | Integration + e2e — **requires `make up`**                        |
| `make loadtest`                   | `make loadtest CODES=abc1234,xyz9876`                             |

Three operations have no Make target and are npm-only:
`npm run dev:worker --workspace=backend`,
`npm run migrate:down --workspace=backend`, and
`npm run migrate:status --workspace=backend`.

`make verify` is what CI runs in effect. Run it before pushing. Note that it
does **not** include the integration tier, because that tier needs Docker; run
`make test-integration` separately.

---

## 4. Project layout, and why it is shaped this way

```
backend/src/
├── domain/              Pure business types. No I/O, no framework imports.
│   ├── link/            Link, ShortCode, DestinationUrl (the SSRF boundary)
│   ├── analytics/       ClickEvent + AnalyticsRepository port
│   ├── apikey/          ApiKey + scopes
│   └── shared/errors.ts The error taxonomy → HTTP status mapping
├── application/         Use cases. Depend on domain + ports, never on pg/ioredis.
│   ├── links/           CreateLinkService, ResolveLinkService
│   ├── auth/            AuthenticateApiKey
│   └── analytics/       ClickRecorder (the bounded buffer)
├── infrastructure/      The only layer that knows about Postgres, Redis, DNS.
│   ├── db/              pool, repositories, migrate.ts, migrations/
│   ├── cache/           LruCache, TieredLinkCache
│   ├── resilience/      CircuitBreaker, singleflight
│   ├── security/        hashing.ts, ShortCodeGenerator
│   ├── ratelimit/       RateLimiter + stores
│   └── observability/   logger, metrics
├── http/                Fastify wiring, routes, RFC 9457 problem documents
├── config/env.ts        Typed config — the enforcement point for .env.example
├── composition.ts       Composition root: the ONLY place concretes are chosen
├── index.ts             API entrypoint + graceful shutdown
└── worker.ts            Background jobs entrypoint
```

**The dependency rule.** Arrows point inward: `http → application → domain`, and
`infrastructure` implements ports declared in `domain`. An
`import … from 'pg'` anywhere outside `infrastructure/` is a review blocker.

**Why this matters here specifically, and not as architecture theatre.** The
product's central claim is that a redirect keeps working when Redis, then
PostgreSQL, then both are unavailable. That claim has to be *tested*, and there
are only two ways to test it:

| Approach                              | Cost                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------ |
| Stop containers, observe the service  | Slow, flaky, needs privileged Docker, cannot run in a normal CI runner    |
| Inject a repository stub that throws  | Milliseconds, deterministic, runs anywhere                                |

The second is only available because `LinkRepository`
(`backend/src/domain/link/LinkRepository.ts`) is an **interface** and
`PostgresLinkRepository` is chosen in `composition.ts` and nowhere else. That
single inversion is what converts the degradation model from a paragraph in a
design doc into 218 assertions that run in under a second. `TieredLinkCache`,
`CircuitBreaker`, and `ClickRecorder` are all unit-tested the same way. See
[`docs/05-testing-strategy.md`](05-testing-strategy.md) §2.

**Tests live beside their subject** (`backend/src/**/*.test.ts`). A unit test
separated from its code rots. The root `tests/` tree holds only suites that span
services and have no single owning module.

---

## 5. How to add a migration

Migrations are **immutable once applied**. The runner records a SHA-256 of each
file and refuses to proceed if an applied file has changed
(`backend/src/infrastructure/db/migrate.ts`, `verifyChecksums`). Editing
`001_initial_schema.sql` after it has run does not update your database — it
breaks every environment that already applied it.

1. Create **both** files. A migration without a rollback cannot be undone during
   an incident, and `migrate down` errors if `.down.sql` is missing:

   ```
   backend/src/infrastructure/db/migrations/002_add_thing.sql
   backend/src/infrastructure/db/migrations/002_add_thing.down.sql
   ```

   The filename must start with a numeric version (`002_`) or `loadMigrationFiles`
   throws.

2. Write forward DDL that is **safe against the running previous version**.
   Rolling deploys mean old and new code run simultaneously:

   | Do                                                  | Do not                                    |
   | --------------------------------------------------- | ----------------------------------------- |
   | `ADD COLUMN … NULL` then backfill then constrain     | `ADD COLUMN … NOT NULL` with no default   |
   | `CREATE INDEX CONCURRENTLY` for large tables (own migration, outside a transaction) | `CREATE INDEX` on a 100M-row table during business hours |
   | Expand → migrate → contract across releases          | Rename or drop a column in one release    |

3. Verify the round trip locally. This is what CI asserts:

   ```bash
   npm run migrate        --workspace=backend
   npm run migrate:down   --workspace=backend
   npm run migrate        --workspace=backend
   npm run migrate:status --workspace=backend
   ```

   Up → down → up is verified in CI (`.github/workflows/ci.yml`, the
   *Verify migrations are reversible* step) and has been verified by hand
   against **PostgreSQL 14**. `001_initial_schema.sql` deliberately targets
   PG 14+ syntax so it runs on a stock local install as well as the pinned 16.4
   container.

4. Note the concurrency behaviour: `up` and `down` both take the session-level
   advisory lock `8675309`, so N replicas migrating at once serialise rather than
   racing into a half-applied schema. Each migration runs in its own
   transaction, so a failure leaves no partial DDL. Recovery from a stuck lock is
   [runbook §10](03-operations-runbook.md).

---

## 6. How to add an endpoint

Worked example: `POST /api/v1/links/{id}/disable`.

1. **Contract first.** Add the path, request/response schemas and error
   responses to `openapi/openapi.yaml`. The contract is the source of truth for
   the Postman collection and the docs; changing code first guarantees drift.

2. **Domain.** If a new concept or invariant is involved, add it under
   `backend/src/domain/`. If a new failure mode exists, add an error class to
   `domain/shared/errors.ts` with its `code` and `category` — the mapper in
   `http/problem.ts` turns a category into a status
   (`validation` → 422, `not_found` → 404, `gone` → 410, `conflict` → 409,
   `rate_limited` → 429, `unavailable` → 503, `internal` → 500) and the central
   handler in `http/server.ts` renders the problem document. Nothing else needs
   a try/catch.

3. **Port.** Add the method to the repository *interface*
   (`domain/link/LinkRepository.ts`), not to the Postgres class first. If you
   cannot express the operation on the interface, the use case is reaching into
   infrastructure and the design is wrong.

4. **Application service.** Put the use case in `application/`. It takes its
   collaborators through the constructor. Ordering rules that already apply
   elsewhere apply here: cheap synchronous validation before any I/O, network
   I/O last (see `CreateLinkService` — DNS runs after the free checks so the
   endpoint cannot be used as a DNS amplifier).

5. **Adapter.** Implement in `infrastructure/db/PostgresLinkRepository.ts`.
   Parameterised queries only. Scope every write by `owner_id` **in the
   statement**, not in a preceding `SELECT` (see
   [ADR 0010](adr/0010-postgres-unique-constraint-as-sole-arbiter.md)).

6. **Route.** Register in `http/routes/links.ts`. Every Tier 1 route
   authenticates, authorises and rate-limits explicitly:

   ```ts
   const key = await authenticate(request);
   ctx.authenticate.authorize(key, 'links:write');
   await ctx.rateLimiter.consumeWrite(key.id);
   ```

   Return 404 (not 403) for another tenant's resource — a 403 confirms the id
   exists and is an enumeration oracle across tenants.

7. **Wire it** in `composition.ts` if it needs a new collaborator. Nothing else
   constructs concretes.

8. **Config.** Any new environment variable follows §7 below.

9. **Tests.** Unit test the service with stubs, including the failure branch.
   Add an integration test if the SQL is non-trivial — a mock cannot catch SQL
   that does not parse or a parameter type PostgreSQL cannot infer. That is not
   hypothetical; see [`docs/08-ai-usage-ledger.md`](08-ai-usage-ledger.md) D-1.

10. **Route ordering.** The catch-all redirect `/:code` is registered **last** in
    `http/server.ts`. Anything static must be registered before it and, if it
    lives at the root, added to `RESERVED_CODES`.

### 6.4 The SSRF guard will reject your test domain

`DestinationUrl.assertResolvesSafely` fails **closed**: a hostname that does not
resolve raises `UnsafeUrlError('dns_resolution_failed')` → HTTP 422. An invented
domain in a manual test therefore looks like a broken endpoint. Use
`https://example.org` or another real name. Unit tests inject a fake
`DnsResolver` and never touch DNS at all.

---

## 7. How to add a config variable

The rule is one line long and CI enforces it: **a variable added to the code is
added to `.env.example` in the same commit.**

1. Add the field to the Zod schema in `backend/src/config/env.ts`, with an
   explicit default if it is not a secret. Use the existing coercions
   (`boolFromString`, `intFromString`, `csvList`) — `Number('')` is `0` and
   `Boolean('false')` is `true`, so naive coercion silently accepts garbage.
2. Secrets use `requiredSecret`. That helper rejects a value shorter than 32
   characters **and** a value still holding its `CHANGE_ME_…` placeholder.
3. Add it to `.env.example` in the matching section, with the *reasoning* inline
   — not a restatement of the name. `.env.example` is the configuration
   contract, and every existing entry explains why its default is what it is.
4. If the value can be individually valid but collectively incoherent, add a
   check to `crossValidate`. Existing examples: `PG_POOL_MIN > PG_POOL_MAX`,
   `ANALYTICS_FLUSH_BATCH_SIZE > ANALYTICS_BUFFER_MAX_EVENTS` (a batch larger
   than the buffer can never fill), `SSRF_BLOCK_PRIVATE_NETWORKS=false` under
   `NODE_ENV=production`, and any scheme outside `http`/`https` in
   `ALLOWED_URL_SCHEMES`.
5. `crossValidate` reports **every** problem, not the first. Discovering
   misconfiguration one variable per restart is a miserable operational
   experience and the collected report exists to avoid it.
6. If the variable is read by the frontend it needs a `VITE_` prefix — which
   means it is **inlined into the client bundle and is public**. Never put a
   secret behind `VITE_`.

---

## 8. Coding standards, as actually enforced

Nothing below is a convention someone might remember. Each row fails a command.

| Rule                                                        | Enforced by                                                       |
| ----------------------------------------------------------- | ----------------------------------------------------------------- |
| `strict`, plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`, `useUnknownInCatchVariables` | `npm run typecheck` (`tsc --noEmit`), CI `static-analysis` |
| `module`/`moduleResolution` = `NodeNext` — relative imports carry an explicit `.js` | same. Under `bundler` resolution `tsc` accepts extensionless imports that Node then rejects at runtime with `ERR_MODULE_NOT_FOUND`, after deploy |
| Zero lint warnings                                           | `eslint . --max-warnings=0` — type-aware (`recommendedTypeChecked`) |
| `no-floating-promises`, `no-misused-promises`, `await-thenable`, `require-await` | same. These need type information, which is why the slower type-aware config is worth its cost |
| No `console.*` except `console.error`                        | `no-console` rule; entrypoints and CLI scripts are the declared exceptions |
| `no-eval`, `no-implied-eval`, `no-new-func`                  | ESLint, error level                                                |
| Formatting                                                   | `prettier --check` in CI (`npm run format:check`)                  |
| No `pg`/`ioredis` import outside `infrastructure/`            | review; the layering exists to be relied on                        |
| Errors are `DomainError` subclasses                          | central handler in `http/server.ts` + `http/problem.ts`            |
| No secret in a log line                                      | `key_hash` is never selected from the database, so it cannot reach one |
| New env var ⇒ `.env.example` in the same commit               | §7 above; PR checklist in [`CONTRIBUTING.md`](../CONTRIBUTING.md)  |
| Every migration ships a `.down.sql`                          | `migrate.ts` errors without one; CI runs up→down→up                |
| Coverage ≥ 75% lines/functions/statements, 70% branches       | `vitest --coverage` thresholds (`backend/vitest.config.ts`)        |

`noUncheckedIndexedAccess` is the highest-value flag in the list. It forces the
`undefined` branch to be handled on every array and record lookup, which is the
most common source of runtime `TypeError`s in machine-generated code — exactly
the defect class this project is trying to catch before review.

**Comments explain why, never what.** `CircuitBreaker.ts` explains the pile-up
it prevents; `ShortCodeGenerator.ts` documents a *corrected* capacity analysis;
`RateLimiter.ts` states that fail-open is a decision. A comment restating the
line below it is noise; a comment recording a rejected alternative is the most
valuable line in the file.

**Fire-and-forget calls must not swallow evidence.** `touchLastUsed` and the
click recorder are intentionally unawaited. That is exactly how a real bug here
stayed silent (a missing `::timestamptz` cast meant the statement never ran). If
you write an unawaited call, make sure its failure is at least logged or
counted.

---

## 9. Running each test tier

| Tier            | Command                                            | Needs        | Runtime | Count |
| --------------- | -------------------------------------------------- | ------------ | ------- | ----- |
| Backend unit    | `make test-unit` / `npm test --workspace=backend`   | nothing      | ~0.4 s  | 218   |
| Frontend unit   | `npm test --workspace=frontend`                     | nothing      | ~1 s    | 5     |
| Integration + e2e | `make test-integration`                           | `make up`    | ~6 s    | 110 (2 skipped) |
| Coverage        | `npm run test:coverage --workspace=backend`         | nothing      | ~2 s    | —     |
| Watch           | `npm run test:watch --workspace=backend`            | nothing      | —       | —     |
| Load, k6        | `k6 run tests/performance/redirect-load.js`         | running API  | ~15 s   | —     |
| Load, no k6     | `make loadtest CODES=<code>`                        | running API  | ~10 s   | —     |

**333 tests total, 2 skipped, all passing.**

The split is by **what a test requires**, not by what it tests
(`backend/vitest.config.ts` defines exactly two projects, `unit` and
`integration`). A fast loop that depends on Docker is a loop developers stop
running, so the unit project must work with no network and no containers.

Two details that will otherwise cost you an afternoon:

- The `integration` project's `include` reaches **out of the backend workspace**
  into `../tests/integration/**` and `../tests/e2e/**`. The e2e suite boots the
  real Fastify app in-process via `app.inject()` against the same PostgreSQL,
  so it shares the prerequisite rather than earning a project of its own.
- `tests/package.json` exists solely to declare `"type": "module"`. Without it,
  `NodeNext` resolution treats everything under `tests/` as CommonJS and the
  suite fails to load. It is not a workspace and has no dependencies.

`tests/support/globalSetup.ts` creates **one throwaway schema per run**,
migrates it with the real runner, and drops it in teardown even after a failing
run. Set `TEST_DATABASE_URL` to point the suite somewhere other than the compose
database. `fileParallelism: false` is deliberate — the files share a database,
and parallel runs produce order-dependent flakes, which are the worst kind
because they teach people to re-run instead of investigate.

---

## 10. Debugging aids

| Want                             | Do                                                              |
| -------------------------------- | --------------------------------------------------------------- |
| Readable logs                    | `LOG_PRETTY=true`, `LOG_LEVEL=debug` (both refused in production) |
| See which cache tier served      | `GET /health` → `cache`, or `cache_lookup_total` on `/metrics`   |
| See circuit-breaker state        | `GET /health` → `circuits` (state, consecutive failures, rejections) |
| Slow SQL                         | compose sets `log_min_duration_statement=200`; `make logs-db`    |
| Reproduce a degraded redirect    | stop Redis (`docker stop aus-redis`); redirects must keep working |
| Trace a request end to end       | `x-request-id` is echoed on every response and is in every log line |

---

## 11. Known gaps a new developer will hit

Declared here so they read as backlog rather than as surprises. Symptoms are in
[`docs/06-troubleshooting.md`](06-troubleshooting.md).

| Gap                                                                     | Evidence                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| `Idempotency-Key` is in the OpenAPI contract, the CORS allowlist and the `idempotency_keys` table, but no handler reads it (A-4 unimplemented) | `grep -rn dempotenc backend/src` returns schema and CORS only |
| `RateLimiter.consumeRedirect` exists but is never called; the redirect path has no per-IP limit | `backend/src/http/routes/redirect.ts` |
| `TRACING_ENABLED`, `OTEL_*`, `WORKER_ENABLED` are parsed but never read  | `backend/src/config/env.ts` vs `grep`                          |
| `GEOIP_ENABLED` has no implementation; `country_code` is always `NULL`   | `ClickRecorder.toEvent`                                        |
| `browserName` / `osName` are always `NULL` — the fields exist on `ClickEvent` and in the schema but are never populated | `ClickRecorder.toEvent`                  |
| CI has never executed and no container has ever been built              | [`docs/10-production-readiness.md`](10-production-readiness.md) §5 |
| Redis has never been exercised against real Redis — only fakes           | same, blocker 3                                                |
