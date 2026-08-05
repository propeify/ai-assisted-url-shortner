# 06 — Troubleshooting

Developer-facing and symptom-indexed. If you are holding a pager rather than an
editor, you want [`docs/03-operations-runbook.md`](03-operations-runbook.md)
instead.

Everything below was hit during this build. Where a symptom looks like a bug but
is a control working correctly, that is stated first, because the wasted hour is
always spent "fixing" the control.

---

## Index

| Symptom                                                      | §  |
| ------------------------------------------------------------ | -- |
| `422 UNSAFE_URL` / `dns_resolution_failed` on a test URL      | 1  |
| Process exits at boot with a bulleted config report           | 2  |
| Integration or e2e tests will not load — `require is not defined`, `Cannot use import statement` | 3 |
| `npm run test:integration` matches no files / cannot connect  | 4  |
| `ERR_MODULE_NOT_FOUND` after a build that typechecked cleanly | 5  |
| Redirect returns 404 for a code that exists                   | 6  |
| Docker CLI present but every command fails                    | 7  |
| `make up` hangs at "Waiting for containers to report healthy" | 8  |
| Migration refuses to run — "modified after it was applied"    | 9  |
| Lint fails with zero visible problems                         | 10 |
| Seeded API key returns 401                                    | 11 |
| Analytics rows never appear                                   | 12 |
| `/health` says `degraded` in local development                | 13 |
| Frontend cannot reach the API (CORS)                          | 14 |
| A metric is missing from `/metrics`                           | 15 |

---

## 1. `422 UNSAFE_URL` with `reason: dns_resolution_failed`

**This is the SSRF guard working. Not a bug.**

```json
{ "type": "…/unsafe-url", "status": 422,
  "detail": "Could not resolve host \"test.invalid\"",
  "reason": "dns_resolution_failed" }
```

`DestinationUrl.assertResolvesSafely` fails **closed**: an unresolvable hostname
is either a typo or a deliberate attempt to defeat the check by making resolution
unreliable, and neither is worth accepting
(`backend/src/domain/link/DestinationUrl.ts`).

The trap is that made-up domains are the natural thing to type in a manual test.
`https://my-test-site.example`, `https://foo.test`, `https://whatever.local` all
fail — correctly.

| Do                              | Do not                                                   |
| ------------------------------- | -------------------------------------------------------- |
| Use `https://example.org` or another genuinely resolvable name | Invent a domain                          |
| In unit tests, inject a fake `DnsResolver` — the port exists precisely so tests never touch DNS | Set `SSRF_BLOCK_PRIVATE_NETWORKS=false` |

Never disable the guard to make a test pass. `crossValidate` refuses to boot with
`SSRF_BLOCK_PRIVATE_NETWORKS=false` under `NODE_ENV=production`, and disabling it
anywhere else turns the service into a general-purpose SSRF primitive.

Related rejections from the same code path, all 422:

| `reason`                | Cause                                                  |
| ----------------------- | ------------------------------------------------------ |
| `scheme_not_allowed`    | `javascript:`, `data:`, `file:` — stored-XSS vectors    |
| `private_network`       | Literal or resolved RFC1918 / loopback / `169.254.169.254` / CGNAT / ULA |
| `embedded_credentials`  | `https://user:pass@host`                                |
| `self_referencing`      | Destination host equals `SHORTENER_BASE_URL`'s host      |
| `too_long`              | Over `URL_MAX_LENGTH` (2,048)                           |

---

## 2. The process exits at boot with a bulleted list

```
Failed to start: invalid configuration

  - API_KEY_HASH_PEPPER: still holds its .env.example placeholder -- generate a
    real value with `openssl rand -hex 32`
  - VISITOR_HASH_SECRET: must be at least 32 characters

See .env.example for the full configuration contract.
```

**Working as designed.** `backend/src/config/env.ts` validates the whole
environment before any port is bound or pool is opened, and refuses to start on a
missing, malformed, or **placeholder** value. The placeholder check is separate
from the length check on purpose: `CHANGE_ME_generate_with_openssl_rand_hex_32`
is a perfectly valid 43-character string, so a length-only check would accept a
key that is published in a committed file.

```bash
openssl rand -hex 32        # API_KEY_HASH_PEPPER
openssl rand -hex 32        # VISITOR_HASH_SECRET
```

Notes:

- **Every** problem is reported, not the first. Discovering misconfiguration one
  variable per restart is the experience this design exists to avoid.
- `crossValidate` failures look identical but describe relationships, not single
  values: `PG_POOL_MIN > PG_POOL_MAX`,
  `ANALYTICS_FLUSH_BATCH_SIZE > ANALYTICS_BUFFER_MAX_EVENTS`, `LOG_PRETTY=true`
  under production, a non-`http`/`https` entry in `ALLOWED_URL_SCHEMES`.
- `POSTGRES_PASSWORD` and `DATABASE_URL` both carry the password. Changing one
  and not the other gives a successful boot and a failing connection.

---

## 3. Tests under `tests/` will not load

Symptoms vary by which half of the mismatch you hit: `require is not defined in
ES module scope`, `Cannot use import statement outside a module`, or
`ERR_UNKNOWN_FILE_EXTENSION`.

**Cause.** `tests/` sits outside both npm workspaces, so it does not inherit
`backend/package.json`'s `"type": "module"`. Under `NodeNext` resolution the
nearest `package.json` decides module format, and with none present Node falls
back to CommonJS — while the files are written as ESM and are typechecked by the
backend's `tsconfig.json`, which includes `../tests/**/*.ts`.

**Fix.** `tests/package.json` exists solely to declare the format:

```json
{ "name": "@aus/tests", "private": true, "type": "module" }
```

Do not delete it because it looks empty, and do not add it to the `workspaces`
array — it has no dependencies of its own and installing it as a workspace
changes hoisting for no benefit.

---

## 4. Integration tests match no files, or cannot connect

Two different failures with a similar shape.

**"No test files found."** `npm test` runs the `unit` project only. The
integration and e2e suites are a separate Vitest project:

```bash
make up                 # PostgreSQL must be running first
make test-integration   # == vitest run --project integration
```

The `integration` project's `include` deliberately reaches out of the backend
workspace into `../tests/integration/**` and `../tests/e2e/**`
(`backend/vitest.config.ts`). Running Vitest from the repository root instead of
the backend workspace will not pick it up.

**"Could not create the test schema …"** `tests/support/globalSetup.ts` creates a
throwaway schema per run and migrates it with the real runner. The message names
the database with the password redacted. Either start the datastores
(`make up`) or point the suite elsewhere with `TEST_DATABASE_URL`.

Also worth knowing:

- `fileParallelism: false` — integration files share a database and run serially.
  Slow is deliberate; order-dependent flakes are worse.
- The schema is dropped in teardown even after a failing run, so a red suite does
  not leave debris that makes the next run fail for an unrelated reason.

---

## 5. `ERR_MODULE_NOT_FOUND` at runtime after a clean typecheck

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '…/CircuitBreaker'
```

A relative import is missing its `.js` extension. `tsc` emits it verbatim and
Node's ESM loader rejects it — a failure that appears only *after* build, never
during typecheck, if resolution is misconfigured.

`backend/tsconfig.json` sets `moduleResolution: "NodeNext"` specifically to make
the compiler enforce what the runtime requires, so this should surface as a
typecheck error rather than a runtime one. If you are seeing it at runtime,
something has bypassed the project config — a stray `tsconfig`, an editor using a
different one, or a file outside `include`.

Write `import { CircuitBreaker } from './CircuitBreaker.js';` — pointing at the
**emitted** `.js`, even though the source is `.ts`. There are also no `paths`
aliases in this project for the same reason: `tsc` does not rewrite them on emit,
so they would need a second runtime resolver.

---

## 6. A redirect 404s for a code that exists

Check in this order; the first three are far more common than a real cache bug.

| Check                       | How                                                                 |
| --------------------------- | ------------------------------------------------------------------- |
| Route shape                 | `/:code` is bounded by `^[A-Za-z0-9_-]{1,64}$` at the schema level. A code with any other character never reaches the service |
| Reserved word               | `RESERVED_CODES` contains `api`, `health`, `metrics`, `docs`, … A static route registered before `/:code` also shadows it |
| Route ordering              | `/:code` is registered **last** in `http/server.ts`. Anything added at the root after it is unreachable |
| Negative cache              | A 404 is cached for `CACHE_NEGATIVE_TTL_SECONDS` (30 s). Request a code, then create it, and it stays 404 for up to 30 s. This is the enumeration defence, working |
| Case                        | Storage is case-sensitive; uniqueness and the cache key are case-**insensitive** (`links_short_code_lower_key`, `TieredLinkCache.key` lower-cases) |

**410, not 404** means the code was valid and is now expired, deleted, or
disabled — a different `LinkGoneReason`, deliberately distinguishable by callers.

---

## 7. Docker is on `PATH` but nothing works

**Docker Desktop 4.34.0 is blocked by macOS XProtect.** The binary exists, is
executable, and is SIGKILLed by the OS on a codesign check. Symptoms: `make
doctor` prints `BROKEN - on PATH but will not execute`, or commands die silently
with no output and a non-zero status.

**Fix: upgrade Docker Desktop.** There is no workaround at the CLI level; the
kill happens before the process runs.

This is why `make doctor` and the Makefile's `DOCKER` discovery block *execute*
each candidate binary rather than trusting `command -v`. Presence on disk is not
evidence the CLI works, and detection that trusts `PATH` reports a healthy
toolchain and then fails confusingly at `compose up`.

A second, unrelated cause with the same shape: Docker Desktop does not always
symlink its CLI onto `PATH`. The Makefile falls back to
`/Applications/Docker.app/Contents/Resources/bin/docker`; add it yourself if you
need the CLI outside Make:

```bash
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
```

Everything containerised in this repository is **unbuilt and unvalidated** as a
consequence — see
[`docs/10-production-readiness.md`](10-production-readiness.md) blocker 2.

---

## 8. `make up` hangs, then times out

`wait-healthy` polls `compose ps` for 60 iterations at 2 s and then dumps
container status. Usual causes:

| Cause                                  | Signal                                                         |
| -------------------------------------- | -------------------------------------------------------------- |
| Port 5432 or 6379 already bound         | A local PostgreSQL/Redis install, or a previous stack still up  |
| Stale volume with a different password  | Postgres logs `password authentication failed`. The volume keeps the password from **first** initialisation, so changing `.env` later does nothing. `make clean` and start over |
| Image pull still in progress            | `make logs` shows pull activity                                 |
| Docker daemon not running               | `require-docker` should have caught it; if not, see §7          |

`make clean` destroys the volume and prompts for `yes` first. It is the right
answer for a corrupted local database and the wrong answer for anything you care
about.

---

## 9. "Migration integrity check failed … modified after it was applied"

```
001_initial_schema.sql was modified after it was applied on 2026-08-04T…
  Applied migrations are immutable. Add a NEW migration instead.
```

`migrate.ts` records a SHA-256 of every applied file and refuses to proceed when
one changes. This is the check that prevents "works in staging, broken in
production" schema drift, and it is doing its job.

| Situation                                          | Fix                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| You edited an applied migration during development  | `make clean` → `make up` → `make migrate`. Local data is disposable      |
| You edited an applied migration and cannot reset    | Revert the edit exactly, then write `002_…` with the change             |
| A checkout changed line endings                     | Should not happen — the checksum normalises `\r\n` before hashing        |

Never `DELETE FROM schema_migrations` to unstick it. That is precisely the
divergence the checksum exists to catch.

`npm run migrate:status --workspace=backend` lists applied, pending, and any file
flagged `MODIFIED SINCE APPLIED`.

---

## 10. `npm run lint` fails but shows nothing obvious

Three usual causes:

1. **`--max-warnings=0`.** Warnings fail the build. `no-unnecessary-condition`,
   `no-explicit-any` and the `no-unsafe-*` family are warn-level and will stop
   CI. That is intentional: a warning that never fails anything is a suggestion,
   and suggestions get ignored under deadline pressure.
2. **A file outside the typed program.** Type-aware linting needs the file to be
   part of a tsconfig project. `eslint.config.js` and `vitest.config.ts` are
   explicitly opted out via `disableTypeChecked`; a new config file at the root
   may need the same treatment.
3. **`no-floating-promises`.** The most common real hit. If the call is
   deliberately fire-and-forget, mark it `void something()` **and make sure its
   failure is logged or counted** — an unawaited call that swallows its error is
   how the `last_used_at` bug stayed invisible for a whole phase
   ([`docs/08-ai-usage-ledger.md`](08-ai-usage-ledger.md) D-1).

`npm run lint:fix` handles the mechanical ones, including
`consistent-type-imports`.

---

## 11. The seeded API key returns 401

Every authentication failure returns an **identical** 401 by design — missing,
malformed, unknown, revoked and expired are indistinguishable to the caller,
because telling an attacker which guess was a real key is an oracle.

Diagnose from the server side instead: `auth_failures_total{reason}` on
`/metrics` carries the distinction where only defenders see it.

| Likely cause                                                     | Check                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------ |
| `API_KEY_HASH_PEPPER` changed since the key was seeded            | Every stored hash is `HMAC(pepper, plaintext)`. Changing the pepper invalidates **every** key. Re-seed, or restore the old pepper |
| Key was truncated on copy                                         | `looksLikeKey` requires the `usk_` prefix plus > 16 characters |
| Wrong header                                                      | `API_KEY_HEADER` is `X-API-Key`                               |
| Seeding hit a different database than the app                     | Compare `DATABASE_URL` in both shells                        |

The plaintext key is printed **once** and is not recoverable. `make seed` again.

---

## 12. Analytics rows never appear in `click_events`

Work down the pipeline; only the last step is a real defect.

| Step                | Check                                                                    |
| ------------------- | ------------------------------------------------------------------------ |
| Recording enabled   | `ANALYTICS_ENABLED=true`                                                  |
| Buffered            | `/health` → `analyticsBuffered`, or `analytics_buffer_size` on `/metrics` |
| Flushing            | `analytics_flush_total{result="success"}` increasing                      |
| Flush failing       | `analytics_flush_total{result="failure"}` and `analytics_events_dropped_total{reason="flush_failed"}`. The batch is discarded, never retried — an unbounded retry queue is a memory leak that ends in an OOM kill |
| Dropped on the way in | `analytics_events_dropped_total{reason="buffer_full"}` — [runbook §7](03-operations-runbook.md) |

Timing: a flush happens every `ANALYTICS_FLUSH_INTERVAL_MS` (1,000 ms) or
whenever the buffer reaches `ANALYTICS_FLUSH_BATCH_SIZE` (500). In a local test
with a handful of clicks you are waiting on the timer.

**Columns that are always `NULL` and are not bugs:** `country_code`
(`GEOIP_ENABLED=false`, no lookup implemented), `browser_name` and `os_name`
(never populated despite `ua-parser-js` being a dependency). Declared in
[`docs/02-developer-guide.md` §11](02-developer-guide.md).

A `HEAD` request records a click. That is intentional — unfurlers and scanners
use `HEAD`, and they are flagged as bots downstream rather than silently
discarded, which keeps totals auditable.

---

## 13. `/health` reports `degraded` locally

`status: "degraded"` with HTTP **200** means PostgreSQL is up and Redis is not.
Redirects still work, from the in-process LRU and PostgreSQL. `/ready` still
returns 200, because Redis is deliberately excluded from readiness: removing
replicas from the load balancer over a Redis outage makes things strictly worse.

Locally this usually means Redis is simply not running (`make up`), or
`REDIS_URL` points somewhere else. It is also the correct way to reproduce the
degraded path on purpose:

```bash
docker stop aus-redis     # redirects must keep working
```

`status: "unhealthy"` with HTTP **503** is different — that is PostgreSQL down,
[runbook §5](03-operations-runbook.md).

---

## 14. The console cannot reach the API

CORS is an explicit allowlist, never `origin: true`, because API keys are in
play. `CORS_ALLOWED_ORIGINS` defaults to `http://localhost:5173` — the Vite dev
server. If Vite picked a different port because 5173 was taken, the browser
blocks the request and the network tab shows the preflight failing rather than
the request itself.

Add the actual origin to `CORS_ALLOWED_ORIGINS` and restart the API. Note that
`crossValidate` rejects `*` under `NODE_ENV=production`.

Separately: `VITE_API_BASE_URL` is inlined into the client bundle at build time.
Changing it requires a rebuild, not a restart — and nothing secret may ever sit
behind a `VITE_` prefix, because the prefix means *published to every visitor*.

---

## 15. A metric is missing from `/metrics`

| Cause                                     | Check                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------- |
| Metrics disabled                          | `METRICS_ENABLED=true`; the route is only registered when it is        |
| Counter has never been incremented         | prom-client does not emit a labelled counter series until its first `inc()`. A zero rate and a missing series look the same in a graph — use `or vector(0)` in the query |
| Gauge looks stale                          | Gauges are refreshed at scrape time by `ctx.refreshGauges()`, not continuously |
| You are looking for a per-link metric      | There is none, deliberately. No metric is labelled with a short code, link id, API key, or URL — at 100M links that is 100M time series. Per-link numbers live in the analytics tables ([`docs/07-monitoring-guide.md`](07-monitoring-guide.md) §2) |
| You are looking for a trace                | `TRACING_ENABLED` and `OTEL_*` are parsed and never read. There are no traces |
