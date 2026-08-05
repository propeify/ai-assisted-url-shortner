# Contributing

How to get a change into this repository. Setup and the daily loop are in
[`docs/02-developer-guide.md`](docs/02-developer-guide.md); this document is the
process around the code.

Two rules carry most of the weight, so they are stated first:

1. **Every quality gate fails the build.** There are no advisory warnings here. A
   warning that never fails anything is a suggestion, and suggestions get ignored
   under deadline pressure.
2. **The ADR is written before the code that depends on it.** Rationale
   retrofitted after the fact is rationalisation, and it reads as such.

---

## 1. Before you start

| Change                                                     | Do first                                          |
| ---------------------------------------------------------- | ------------------------------------------------- |
| Anything with an irreversible consequence (§4)              | Write the ADR                                     |
| A new endpoint or a contract change                         | Edit `openapi/openapi.yaml` — the contract is the source of truth |
| A schema change                                             | Read [`docs/02-developer-guide.md` §5](docs/02-developer-guide.md); migrations are immutable once applied |
| A new environment variable                                  | It goes in `config/env.ts` **and** `.env.example` in the same commit |
| Anything touching `DestinationUrl`, `hashing.ts`, `AuthenticateApiKey`, or `ShortCodeGenerator` | Read [`docs/04-security-guide.md`](docs/04-security-guide.md). A failure in these files is a vulnerability, not a bug |

---

## 2. Branches and commits

### Branches

```
<type>/<short-kebab-description>
```

| Type       | For                                              |
| ---------- | ------------------------------------------------ |
| `feat/`    | New behaviour                                    |
| `fix/`     | A defect in existing behaviour                   |
| `docs/`    | Documentation only                               |
| `refactor/`| No behaviour change                              |
| `test/`    | Tests only                                       |
| `chore/`   | Tooling, dependencies, CI                        |
| `sec/`     | A security fix — see §6 before opening it publicly |

Branch from `main`. Keep branches short-lived; a long-lived branch against a
codebase with a strict compiler produces a merge that is mostly conflict
resolution.

### Commits

Conventional Commits, because the prefix is what makes `git log` readable at a
glance and lets a release note be generated rather than written.

```
<type>(<scope>): <imperative summary, <= 72 chars>

<body: why, not what. What is in the diff.>

<footer: Refs FR-19, ADR 0007, or a closing keyword>
```

Types match the branch table above. Scope is the area touched: `links`, `cache`,
`auth`, `analytics`, `db`, `http`, `config`, `ci`, `docs`.

```
feat(links): reject destinations resolving to CGNAT ranges

100.64.0.0/10 is routable inside many hosting providers, so a
destination there is reachable from our egress even though it is
not RFC 1918. The classifier treated it as public.

Refs FR-19, TR-5
```

Rules:

- **Imperative mood**, present tense. "add", not "added" or "adds".
- **One logical change per commit.** A commit that renames files *and* changes
  behaviour cannot be reviewed or reverted.
- **Never commit a secret.** `gitleaks` scans full history in CI, because a
  secret removed in a later commit is still leaked — rotate it, do not just
  delete it.
- **Never amend or force-push a branch someone is reviewing.**

---

## 3. Quality gates

Run this before every push:

```bash
make verify        # format:check -> lint -> typecheck -> unit tests
```

CI invokes the same commands, so local and pipeline results cannot drift. Every
row below **fails the build**:

| Gate                | Command                                    | Setting                                                                 |
| ------------------- | ------------------------------------------ | ----------------------------------------------------------------------- |
| Format              | `npm run format:check`                     | Prettier, no drift permitted                                            |
| Lint                | `npm run lint`                             | Type-aware ESLint, `--max-warnings=0`                                   |
| Typecheck           | `npm run typecheck`                        | `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` + five more |
| Unit tests          | `make test`                                | Must pass; coverage thresholds 75% lines/functions/statements, 70% branches |
| Integration + e2e   | `make test-integration`                    | Requires `make up`. **Not** part of `make verify` |
| Migration round trip| up → down → up                             | Asserted in CI against real PostgreSQL                                   |
| Dependency audit    | `npm audit --audit-level=high`             | Fails on `high`                                                          |
| Secret scan         | gitleaks                                   | Full history                                                             |
| Container scan      | Trivy                                      | Fails on HIGH/CRITICAL                                                   |
| Non-root container  | asserted in CI                             | The image must not run as root                                           |

Current state: **333 tests passing** (218 backend unit, 5 frontend, 110
integration/e2e, 2 skipped), typecheck and lint clean, Prettier clean, `npm
audit` reports 0 vulnerabilities. The last four rows have **never executed** —
CI has not run and no container has been built. See
[`docs/10-production-readiness.md`](docs/10-production-readiness.md).

### Do not weaken a gate to make a change land

If a lint rule, a type error, or a security check is in the way, the change is
usually wrong. Adding `// eslint-disable-next-line`, `as any`, `@ts-expect-error`
or an `npm audit` exception requires a comment on the same line explaining why,
and a reviewer will ask.

The one exception is the SSRF guard, and it is not an exception at all: if a test
fails with `422 dns_resolution_failed`, use a resolvable hostname. Do not set
`SSRF_BLOCK_PRIVATE_NETWORKS=false`
([`docs/06-troubleshooting.md` §1](docs/06-troubleshooting.md)).

---

## 4. Architecture Decision Records

An ADR is required when reversing the decision would require **any** of:

- a data migration,
- a breaking API change,
- a change to the security or privacy posture.

Everything else is a code comment. Without that scope rule the directory fills
with records about variable naming and the real decisions become unfindable.

### Process

1. **Write the ADR first**, or alongside the code — never afterwards as
   documentation cleanup. If you cannot state the options you rejected, you have
   not finished designing.
2. Copy the structure from an existing record: **Context / Options considered /
   Decision / Consequences / Status**. The "options considered" section is the
   valuable one; a record with a single option is a press release.
3. Number sequentially: `docs/adr/NNNN-kebab-title.md`. Numbers are permanent.
4. Cite the file paths the decision governs. A moved file then surfaces a stale
   record.
5. Add the row to [`docs/adr/README.md`](docs/adr/README.md).
6. Reference the ADR from the code it governs, and from the commit footer.

**ADRs are append-only.** A reversed decision keeps its number, has its status
changed to `Superseded by NNNN`, and the superseding record links back. Deleting
an ADR destroys the audit trail that is the entire point of having one.

The recorded rejections matter as much as the acceptances — see
[`docs/08-ai-usage-ledger.md`](docs/08-ai-usage-ledger.md), which is the same
discipline applied to machine-generated code.

---

## 5. Pull requests

### What a PR should be

One reviewable change. If the description needs the word "also", it is probably
two PRs.

### Description

State the **why**. The diff already shows the what.

```markdown
## What
One paragraph.

## Why
The problem, and why this approach over the alternative you rejected.

## Risk
What breaks if this is wrong, and what the rollback is.

## Verification
Commands run, and what you observed. Not "tests pass" — which tests, and
what they now assert that they did not before.
```

### Checklist

Copy this into the PR:

```markdown
- [ ] `make verify` passes locally
- [ ] `make test-integration` passes (if SQL, schema, or HTTP behaviour changed)
- [ ] New env var added to BOTH `config/env.ts` and `.env.example`, with inline reasoning
- [ ] Contract updated in `openapi/openapi.yaml` (if the API surface changed)
- [ ] Migration ships a `.down.sql`, and up -> down -> up was verified locally
- [ ] Migration is safe against the currently deployed version (expand/contract)
- [ ] ADR written or amended (if the change is irreversible per §4)
- [ ] Tests cover the failure branch, not only the happy path
- [ ] Runbook updated if this adds a new failure mode or metric
- [ ] No secret, credential, or customer URL in the diff, the tests, or the logs
- [ ] Layering respected: no `pg`/`ioredis` import outside `infrastructure/`
```

### Review expectations

| Reviewer looks for                                                       | Because                                                        |
| ------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Does the failure path have a test?                                        | The happy path is the easy half and rarely the one that breaks  |
| Is an unawaited promise's failure logged or counted?                      | A silent fire-and-forget hid a real bug in this codebase for a full phase ([ledger D-1](docs/08-ai-usage-ledger.md)) |
| Is ownership enforced **in the SQL statement**, not a preceding `SELECT`?  | A check-then-write has a TOCTOU window ([ADR 0010](docs/adr/0010-postgres-unique-constraint-as-sole-arbiter.md)) |
| Does a cross-tenant miss return 404 rather than 403?                      | 403 confirms the id exists and is an enumeration oracle         |
| Do comments explain **why**, not what?                                    | A comment restating the line below it is noise                  |
| Is anything on the redirect path now synchronous or fallible?             | Tier 0 must survive every dependency it has                     |
| Are new metric labels low-cardinality?                                     | A per-link label is 100M time series ([monitoring §2](docs/07-monitoring-guide.md)) |

Approval means "I would be comfortable being paged for this." Merge with a
squash so `main` stays one commit per logical change.

---

## 6. Reporting a security issue

**Do not open a public issue, a public PR, or a branch whose name describes the
vulnerability.**

Email **infra@propeify.com** with:

- what the issue is and where in the code (file and line if you have it),
- how to reproduce it, including the exact request,
- what an attacker gains,
- whether you believe it is already being exploited.

Expect an acknowledgement within two working days. Fixes ship on a private branch
and the disclosure follows the release, not the other way around.

### Especially interested in

| Area                     | Why it is the highest severity here                                    |
| ------------------------ | ---------------------------------------------------------------------- |
| **SSRF bypass**          | Any input that reaches a private or link-local address through `DestinationUrl`. A shortener is an SSRF primitive by nature; this is the top-severity class |
| **Stored XSS**           | Any scheme that survives `parse` and executes on redirect               |
| **Cross-tenant access**  | Any path that returns, mutates, or confirms another owner's data        |
| **Enumeration oracle**   | Any response that distinguishes "exists" from "does not exist" where it should not — including timing |
| **Key or hash exposure** | Anything that surfaces `key_hash`, the pepper, or a plaintext key in a response, a log line, or an error |

Already known and documented — please do not report these as findings, though a
*bypass* of the stated mitigation is very welcome:

- DNS-rebinding TOCTOU on the SSRF guard (TR-5): this service never fetches
  destinations, so it cannot pin the resolved IP at connection time.
- Open redirect: inherent to the product, managed operationally.
- Local-cache invalidation lag of up to 5 s after a delete.
- Rate limiting fails **open** when Redis is unavailable, and the redirect path
  is not rate-limited in-process at all.

All four are argued in [`docs/04-security-guide.md` §2a](docs/04-security-guide.md).

---

## 7. Documentation is part of the change

| You changed                        | Update                                                      |
| ---------------------------------- | ----------------------------------------------------------- |
| A failure mode or a metric          | [`docs/03-operations-runbook.md`](docs/03-operations-runbook.md) and [`docs/07-monitoring-guide.md`](docs/07-monitoring-guide.md) |
| A security control                  | [`docs/04-security-guide.md`](docs/04-security-guide.md)     |
| A config variable                   | `.env.example` — in the same commit                          |
| An irreversible design choice       | An ADR, before the code                                      |
| Something that will confuse the next developer | [`docs/06-troubleshooting.md`](docs/06-troubleshooting.md) |
| A test tier or a gate               | [`docs/05-testing-strategy.md`](docs/05-testing-strategy.md) and §3 above |

A limitation stated plainly reads as a decision. The same limitation discovered
by a reader reads as an oversight. When in doubt, write it down.
