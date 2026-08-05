# 02 — Developer guide

Setup, the daily loop, project layout, and the two procedures that are easy to
get wrong (adding a migration, adding an endpoint).

Read [`architecture.md`](../architecture.md) first for *why*; this document is
*how*.

---

## 1. Prerequisites

| Tool           | Version | Check                                     |
| -------------- | ------- | ----------------------------------------- |
| Node.js        | 22.8.0  | pinned in `.nvmrc` — `nvm use`            |
| npm            | 10.x    | ships with Node 22                        |
| Docker Desktop | 24+     | runs PostgreSQL 16.4 and Redis 7.4        |
| GNU Make       | 3.81+   | preinstalled on macOS                     |

```bash
make doctor
```

`make doctor` probes each tool by executing it, not by checking `PATH`. A stale
Docker symlink left by an upgrade passes a `which` check and then fails at
`compose up`.

---

## 2. First run

```bash
nvm use
npm ci                      # workspace install (backend + frontend)
make env                    # copies .env.example -> .env, never overwrites
```

Set the three secrets in `.env` before starting anything. They ship as
`CHANGE_ME_…` placeholders and the boot-time validator **rejects the
placeholder value**, not merely a missing one (`backend/src/config/env.ts`,
`requiredSecret`).

```bash
openssl rand -hex 32        # -> API_KEY_HASH_PEPPER
openssl rand -hex 32        # -> VISITOR_HASH_SECRET
                            # -> POSTGRES_PASSWORD (any strong local value)
```

Then:

```bash
make up                                  # PostgreSQL + Redis, blocks until healthy
npm run migrate  --workspace=backend     # apply schema
npm run seed     --workspace=backend     # creates an owner + prints ONE API key
npm run dev      --workspace=backend     # API on :3000 (tsx watch)
npm run dev:worker --workspace=backend   # background jobs, separate terminal
npm run dev      --workspace=frontend    # console on :5173
```

The seeded API key is printed once and is unrecoverable. Re-run `seed` to mint
another.

Smoke test:

```bash
KEY=usk_…
curl -s -XPOST localhost:3000/api/v1/links \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com"}' | jq
curl -si localhost:3000/<shortCode> | head -3     # expect 302
```

---

## 3. Command reference

Datastore lifecycle is Make; everything else is npm. The split is worth knowing
because `make` does **not** currently wrap build/test/lint — CI calls the npm
scripts directly (`.github/workflows/ci.yml`).

| Task                    | Command                                          |
| ----------------------- | ------------------------------------------------ |
| Start/stop datastores   | `make up` / `make down` / `make clean` (destroys volumes) |
| Container status, logs  | `make ps`, `make logs`, `make logs-db`           |
| psql / redis-cli shell  | `make psql`, `make redis-cli`                    |
| **Everything at once**  | `npm run verify` (format → lint → typecheck → test) |
| Unit tests              | `npm test --workspace=backend`                   |
| Unit tests, watch       | `npm run test:watch --workspace=backend`         |
| Coverage                | `npm run test:coverage --workspace=backend`      |
| Integration tests       | `npm run test:integration --workspace=backend` (requires `make up`) |
| Typecheck               | `npm run typecheck`                              |
| Lint                    | `npm run lint` (`--max-warnings=0`)              |
| Build                   | `npm run build`                                  |
| Migrations              | `npm run migrate[:status|:down] --workspace=backend` |
| Load test (k6)          | `k6 run tests/performance/redirect-load.js`      |
| Latency probe (no k6)   | `node scripts/measure-redirect-latency.mjs --url http://localhost:3000 --codes <code>` |

`npm run verify` is what CI runs in effect. Run it before pushing.

---

## 4. Project layout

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
`infrastructure` implements ports declared in `domain`. A `import ... from 'pg'`
anywhere outside `infrastructure/` is a review blocker. This is what makes the
degradation tiers testable — a failing cache is injected as a stub, not
simulated by stopping a container.

**Tests live beside their subject** (`src/**/*.test.ts`). A unit test separated
from its code rots. The root `tests/` tree holds only cross-cutting suites
(performance today; integration and e2e are declared and currently empty — see
[`docs/05-testing-strategy.md`](05-testing-strategy.md)).

---

## 5. How to add a migration

Migrations are **immutable once applied**. The runner records a SHA-256 of each
file and refuses to proceed if an applied file has changed
(`backend/src/infrastructure/db/migrate.ts`, `verifyChecksums`). Editing
`001_initial_schema.sql` after it has run does not update your database — it
breaks every environment that already applied it.

1. Create **both** files. A migration without a rollback cannot be undone during
   an incident, and the runner errors if `.down.sql` is missing:

   ```
   backend/src/infrastructure/db/migrations/002_add_thing.sql
   backend/src/infrastructure/db/migrations/002_add_thing.down.sql
   ```

2. Write forward DDL that is **safe against the running previous version**.
   Rolling deploys mean old and new code run simultaneously:

   | Do                                                  | Do not                                    |
   | --------------------------------------------------- | ----------------------------------------- |
   | `ADD COLUMN … NULL` then backfill then constrain     | `ADD COLUMN … NOT NULL` with no default   |
   | `CREATE INDEX CONCURRENTLY` for large tables (own migration, outside a transaction) | `CREATE INDEX` on a 100M-row table during business hours |
   | Expand → migrate → contract across releases          | Rename or drop a column in one release    |

3. Verify the round trip locally, which is what CI asserts:

   ```bash
   npm run migrate       --workspace=backend
   npm run migrate:down  --workspace=backend
   npm run migrate       --workspace=backend
   npm run migrate:status --workspace=backend
   ```

   Up → down → up is verified in CI on real PostgreSQL and has been verified
   against PostgreSQL 14 locally. `001_initial_schema.sql` deliberately targets
   PG 14+ syntax so it runs on a stock local install as well as the pinned
   16.4 container.

4. Note the concurrency behaviour: the runner takes a session-level advisory
   lock (key `8675309`), so N replicas migrating at once serialise rather than
   racing into a half-applied schema.

---

## 6. How to add an endpoint

Worked example: `POST /api/v1/links/{id}/disable`.

1. **Contract first.** Add the path, request/response schemas and error
   responses to `openapi/openapi.yaml`. The contract is the source of truth for
   the Postman collection and the docs; changing code first guarantees drift.

2. **Domain.** If a new concept or invariant is involved, add it under
   `backend/src/domain/`. If a new failure mode exists, add an error class to
   `domain/shared/errors.ts` with its `code` and status — the central handler in
   `http/server.ts` turns `DomainError` into an RFC 9457 problem document
   automatically, so nothing else needs a try/catch.

3. **Port.** Add the method to the repository *interface*
   (`domain/link/LinkRepository.ts`), not to the Postgres class first.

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
   authenticates and authorises explicitly:

   ```ts
   const key = await authenticate(request);
   ctx.authenticate.authorize(key, 'links:write');
   await ctx.rateLimiter.consumeWrite(key.id);
   ```

   Return 404 (not 403) for another tenant's resource — a 403 confirms the id
   exists and is an enumeration oracle across tenants.

7. **Wire it** in `composition.ts` if it needs a new collaborator. Nothing else
   constructs concretes.

8. **Config.** Any new environment variable goes in `config/env.ts` **and**
   `.env.example` in the same commit, with the reasoning inline. Add a
   cross-field check in `crossValidate` if the value can be individually valid
   but collectively incoherent.

9. **Tests.** Unit test the service with stubs, including the failure branch.
   Add an integration test if the SQL is non-trivial — a mock cannot catch SQL
   that does not parse or a parameter type PostgreSQL cannot infer.

10. **Route ordering.** The catch-all redirect `/:code` is registered **last**
    in `http/server.ts`. Anything static must be registered before it and, if
    it lives at the root, added to `RESERVED_CODES`.

---

## 7. Coding standards

| Rule                                        | Enforced by                                             |
| ------------------------------------------- | ------------------------------------------------------- |
| TypeScript strict; no implicit `any`         | `tsc --noEmit`, CI `static-analysis`                    |
| Zero lint warnings                           | `eslint . --max-warnings=0`                             |
| Formatting                                   | `prettier --check` (CI fails on drift)                  |
| No `pg`/`ioredis` imports outside `infrastructure/` | review; the layering exists to be relied on      |
| Errors are `DomainError` subclasses          | central handler in `http/server.ts`                     |
| No secret in a log line                      | `logger.ts` redaction; `key_hash` is never selected     |
| New env var ⇒ `.env.example` in the same commit | review checklist in [`CONTRIBUTING.md`](../CONTRIBUTING.md) |
| Every migration ships a `.down.sql`          | `migrate.ts` errors without one; CI runs up→down→up     |

**Comments explain why, never what.** The codebase's comment style is
deliberate: `CircuitBreaker.ts` explains the pile-up it prevents,
`ShortCodeGenerator.ts` documents a corrected capacity analysis,
`RateLimiter.ts` states that fail-open is a decision. A comment restating the
line below it is noise; a comment recording a rejected alternative is the most
valuable line in the file.

**Fire-and-forget calls must not swallow evidence.** `touchLastUsed` and the
click recorder are intentionally unawaited. That is exactly how a real bug in
this codebase stayed silent (a missing `::timestamptz` cast meant the statement
never ran). If you write an unawaited call, make sure its failure is at least
logged or counted — see
[`docs/08-ai-usage-ledger.md`](08-ai-usage-ledger.md) case 7.

---

## 8. Debugging aids

| Want                             | Do                                                             |
| -------------------------------- | -------------------------------------------------------------- |
| Readable logs                    | `LOG_PRETTY=true`, `LOG_LEVEL=debug` (both refused in production) |
| See which cache tier served      | `GET /health` → `cache`, or `cache_lookup_total` on `/metrics`  |
| See circuit-breaker state        | `GET /health` → `circuits`                                      |
| Slow SQL                         | compose sets `log_min_duration_statement=200`; `make logs-db`   |
| Reproduce a degraded redirect    | stop Redis (`docker stop aus-redis`); redirects must keep working |
| Trace a request end to end       | `x-request-id` is echoed on every response and is in every log line |

---

## 9. Known gaps a new developer will hit

Declared here so they read as backlog rather than as surprises. See
[`docs/06-troubleshooting.md`](06-troubleshooting.md) for symptoms.

| Gap                                                                     | Evidence                                                      |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- |
| `Idempotency-Key` is in the OpenAPI contract, the CORS allowlist and the `idempotency_keys` table, but no handler reads it (A-4 unimplemented) | `grep -rn dempotenc backend/src` returns schema and CORS only |
| `RateLimiter.consumeRedirect` exists but is never called; the redirect path has no per-IP limit | `backend/src/http/routes/redirect.ts`                        |
| `TRACING_ENABLED`, `OTEL_*`, `WORKER_ENABLED` are parsed but never read  | `backend/src/config/env.ts` vs `grep`                          |
| `GEOIP_ENABLED` has no implementation; `country_code` is always `NULL`   | `ClickRecorder.toEvent`                                        |
| `browserName` / `osName` are always `NULL` despite `ua-parser-js` being a dependency | `ClickRecorder.toEvent`                             |
| `docker-compose.yml` `web` service references `docker/frontend.Dockerfile`, which does not exist | `docker/` contains only `backend.Dockerfile`  |
| `tests/integration/` and `tests/e2e/` are empty, so `npm run test:integration` matches no files | `backend/vitest.config.ts` project `integration` |
