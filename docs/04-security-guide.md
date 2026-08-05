# 04 — Security guide

The brief never mentions security. A URL shortener that takes it as an
afterthought ships three serious vulnerabilities by default and a fourth that
cannot be designed away. This document states the threat model, maps OWASP
Top 10 (2021) to the controls that actually exist in this repository, and gives
the rotation and response procedures.

---

## 1. Threat model

### 1.1 What this system is, from an attacker's point of view

A shortener is an **authorised request-laundering service**: it accepts a URL
from an untrusted party and gets a trusted party to follow it later. Three
consequences follow, and they are the reason FR-18 to FR-22 exist.

| Threat                    | Mechanism                                                                                     | Control                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **SSRF** (highest severity) | Shorten `http://169.254.169.254/latest/meta-data/iam/…`; any server-side consumer that follows the link exfiltrates cloud instance credentials through our trusted-looking domain | `backend/src/domain/link/DestinationUrl.ts` — literal-IP check in `parse`, DNS resolution + address classification in `assertResolvesSafely` |
| **Stored XSS**            | `javascript:` or `data:` destination executes in the victim's origin on redirect                | scheme allowlist in `DestinationUrl.parse`; `ALLOWED_URL_SCHEMES` restricted to `http,https` by `crossValidate` in `config/env.ts` |
| **Corpus enumeration**    | Sequential codes let anyone walk every link every tenant created — password resets, invoices, private documents | opaque CSPRNG codes, [ADR 0004](adr/0004-opaque-random-short-codes.md) |
| **Open redirect**         | Inherent. The product *is* a redirector                                                        | Managed, not eliminated: ingress validation, audit log, per-key limits, takedown kill switch |

The fourth is worth stating plainly: the existential risk is **reputational**.
Sustained phishing abuse gets the domain blocklisted by browsers, and that kills
every link in the corpus simultaneously (PR-1).

### 1.2 Trust boundaries

| Boundary                      | Untrusted input                        | Enforcement point                                        |
| ----------------------------- | -------------------------------------- | -------------------------------------------------------- |
| Public → redirect (`GET /:code`) | the code, headers, IP                | route regex `^[A-Za-z0-9_-]{1,64}$` before any I/O; `ShortCode.isValidShape` |
| Client → write API             | JSON body, API key header              | Fastify schema, `AuthenticateApiKey`, `DestinationUrl`   |
| Service → DNS                  | attacker-controlled nameserver          | `assertResolvesSafely` with `SSRF_DNS_TIMEOUT_MS`, fail-closed |
| Service → Postgres/Redis       | none (parameterised, keyed)             | `db.query` parameter binding only                        |
| Operator → console             | API key in browser storage              | `frontend/src/lib/api.ts`; the console is a client of the same API |

### 1.3 Assets, ranked

1. `API_KEY_HASH_PEPPER` — compromise permits offline verification of guessed keys against a stolen `api_keys` table.
2. `VISITOR_HASH_SECRET` — compromise permits re-identification of visitor hashes within a rotation window.
3. `links` — loss is unrecoverable; every published short URL dies.
4. `api_keys` — hashes only; plaintext exists exactly once, in the creation response.
5. `click_events` — deliberately discardable ([ADR 0003](adr/0003-analytics-is-lossy-under-duress.md)).

### 1.4 Explicitly out of scope for v1

Declared so they read as decisions rather than gaps: no malware/phishing
reputation feed (FR-23, integration point designed, nothing wired); logical
multi-tenancy only (A-11); single region, no data-residency guarantee (A-12);
no human user accounts (FR-17); DNS-rebinding cannot be fully closed by a
service that never fetches the destination (TR-5, documented on
`assertResolvesSafely`).

---

## 2. OWASP Top 10 (2021) → controls in this codebase

| ID  | Category                     | Status | Control and file                                                                                                                                                                                       |
| --- | ---------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A01 | Broken Access Control        | Covered | Ownership is enforced **in the write statement**, not in a preceding SELECT: `UPDATE links … WHERE id = $1 AND owner_id = $2` (`infrastructure/db/PostgresLinkRepository.ts` `softDelete`; `PostgresApiKeyRepository.revoke`). Cross-tenant reads return **404, not 403** (`http/routes/links.ts`) so the API is not an existence oracle. Scopes checked separately from authentication (`AuthenticateApiKey.authorize`). |
| A02 | Cryptographic Failures       | Covered | API keys: 256-bit CSPRNG, peppered HMAC-SHA256, `timingSafeEqual` comparison ([ADR 0007](adr/0007-hmac-not-bcrypt-for-api-keys.md), `infrastructure/security/hashing.ts`). Visitor identity: rotating keyed hash, no raw IP ([ADR 0008](adr/0008-no-raw-ip-storage.md)). HSTS `max-age=31536000; includeSubDomains; preload` in production (`http/server.ts`). |
| A03 | Injection                    | Covered | Parameterised queries only — every call goes through `db.query(name, sql, params)`. No string interpolation of user data anywhere in `infrastructure/db/`. Short code validated by regex before any lookup. Scheme allowlist blocks `javascript:`/`data:` (the injection vector unique to this product class). |
| A04 | Insecure Design              | Covered | The design decisions *are* the control: immutable destinations ([ADR 0005](adr/0005-immutable-link-destinations.md)) remove the "shorten benign, share, swap to malicious" primitive; 302-not-301 ([ADR 0006](adr/0006-302-not-301-default.md)) keeps the takedown switch effective; the unique constraint as sole arbiter ([ADR 0010](adr/0010-postgres-unique-constraint-as-sole-arbiter.md)) removes a TOCTOU. |
| A05 | Security Misconfiguration    | Covered | Boot-time validation refuses to start on bad config (`config/env.ts`); secrets have **no working defaults** and the shipped `CHANGE_ME` placeholder is rejected explicitly; `SSRF_BLOCK_PRIVATE_NETWORKS=false` is refused when `NODE_ENV=production`; CORS is an explicit allowlist, never `origin: true`; helmet CSP `default-src 'none'`; container runs non-root, read-only rootfs, `no-new-privileges` (`docker-compose.yml`, `docker/backend.Dockerfile`), asserted in CI. |
| A06 | Vulnerable Components        | Covered | `npm audit --audit-level=high` is a **failing** gate; Trivy scans the image for CRITICAL/HIGH; SBOM generated per build; base images pinned to `node:22.8.0-alpine`, `postgres:16.4-alpine`, `redis:7.4-alpine`. `react-router-dom` was **removed** rather than suppressed after 14 advisories with no clean version ([ADR 0011](adr/0011-drop-react-router.md)); the workspace currently reports **0 vulnerabilities**. |
| A07 | Identification & Auth Failures | Covered | Missing, malformed, unknown, revoked and expired keys all return the **same** generic 401 — differentiating them tells an attacker which guess was a real key. The distinction is recorded in `auth_failures_total{reason}` where only defenders see it (`application/auth/AuthenticateApiKey.ts`). Cheap `looksLikeKey` shape check rejects junk before any hashing or I/O. |
| A08 | Software & Data Integrity    | Covered | Migrations are checksummed and immutable once applied (`infrastructure/db/migrate.ts` `verifyChecksums`); `npm ci` against the lockfile in build and image; `audit_log` is append-only with no UPDATE/DELETE path and deliberately no `updated_at` column. |
| A09 | Logging & Monitoring Failures | Covered | Structured pino logs with a request id echoed as `x-request-id`; `key_hash` is never selected from the database so it cannot reach a log line; 4xx logs at `warn`, 5xx at `error` (logging 404s at error level is how alerting becomes noise); security counters `url_rejected_total`, `auth_failures_total`, `rate_limit_hits_total`; audit records for `link.create` and `link.delete`. |
| A10 | SSRF                         | Covered, with a documented residual | `DestinationUrl.parse` rejects IP literals in private ranges; `assertResolvesSafely` resolves the hostname and rejects if **any** resolved address is private/loopback/link-local/CGNAT/multicast/IPv4-mapped-IPv6. Fails **closed** on resolution failure. Address classification is implemented in-repo rather than pulled from a package — a supply-chain compromise of a transitive `is-private-ip` would silently disable the highest-severity control. Residual: DNS rebinding (TR-5), documented on the method. |

### Controls that exist beyond the Top 10

| Control                        | Where                                                                 |
| ------------------------------ | --------------------------------------------------------------------- |
| Reserved-code denylist          | `RESERVED_CODES` + `ShortCode.parseAlias`; generated codes that collide with a reserved word are skipped |
| Self-reference loop guard       | `BLOCK_SELF_REFERENCING_URLS`, `DestinationUrl.parse`                  |
| Embedded-credential rejection   | `DestinationUrl.parse` — also prevents storing third-party secrets     |
| Punycode/IDN normalisation      | WHATWG `URL` construction before any allowlist comparison, so a homograph cannot bypass a string check |
| Case-insensitive alias uniqueness | `links_short_code_lower_key` — blocks `PayPal`/`paypal` squatting (A-7) |
| Body size limit                 | 64 KB (`http/server.ts`)                                               |
| `trustProxy` off by default     | Trusting `X-Forwarded-For` from the open internet lets any client spoof its source IP |
| `Referrer-Policy: no-referrer`  | On the redirect, so destinations do not learn the short URL path       |
| Metadata bounded                | max 20 properties × 512 chars, so `metadata` cannot be used as free storage |

### Known gaps (declared, not hidden)

| Gap                                                                 | Risk                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------- |
| `RateLimiter.consumeRedirect` is never called from the redirect route | No per-IP limit on the enumeration/scan path; the negative cache is the only mitigation in-process |
| `Idempotency-Key` is contract + schema only, no handler              | A retried create can mint a second link (A-4 unfulfilled)  |
| No reputation feed (FR-23)                                           | Malicious destinations are caught by report, not proactively |
| DNS rebinding (TR-5)                                                 | A name validated at creation can point inward later        |

---

## 3. Secret rotation

Three secrets, three different procedures. Getting the second one wrong locks
out every API key.

### 3.1 `POSTGRES_PASSWORD`

Standard credential rotation: `ALTER ROLE … PASSWORD`, update the secret store,
rolling restart. No data implications.

### 3.2 `API_KEY_HASH_PEPPER` — **destructive if done naively**

Every `api_keys.key_hash` is `HMAC(pepper, plaintext)`. Changing the pepper
invalidates every stored hash, and **the plaintext keys cannot be re-hashed
because they are not stored**. A single-step rotation revokes every key in the
system.

Rotate only when the pepper is believed compromised. Two viable procedures:

**A — dual-pepper (no customer impact, requires a code change).**

1. Add `API_KEY_HASH_PEPPER_PREVIOUS` and have `AuthenticateApiKey` try the
   current pepper first, then the previous one.
2. On a successful match against the previous pepper, transparently rewrite that
   row's `key_hash` with the new pepper.
3. Deploy, wait longer than the longest realistic key idle period, then check
   for rows still holding old-pepper hashes.
4. Remove the previous pepper and the fallback code path.

**B — forced reissue (no code change, customer impact).**

1. Announce a cutover window.
2. Change the pepper, deploy. Every existing key now fails authentication.
3. Reissue keys to every owner.

Whichever path is taken, the `key_prefix` column lets an owner identify which
key is which; it is 48 bits of a 256-bit secret and is useless for
reconstruction.

### 3.3 `VISITOR_HASH_SECRET` — **rotation is the privacy control**

Changing it means visitor hashes computed before and after do not correlate.
That is the feature ([ADR 0008](adr/0008-no-raw-ip-storage.md)), not damage.

- Routine rotation: change the value and restart. Unique-visitor counts spanning
  the change are inflated for one window.
- The automatic control is `VISITOR_HASH_ROTATION_HOURS` (default 24), which
  rotates the derived window key without touching the secret. Shortening it
  increases privacy and decreases unique-count accuracy; that is the entire
  trade and it should be a deliberate choice, not a default someone inherited.

### 3.4 Rotation hygiene

- Secrets live in the environment or a secret manager, never in the image, never
  in the repo. `gitleaks` scans **full history** in CI, because a secret removed
  in a later commit is still leaked.
- The boot validator rejects any secret shorter than 32 characters and any
  secret still holding its `CHANGE_ME` placeholder. A service that boots with a
  publicly known key is worse than one that refuses to boot.

---

## 4. Incident response

### 4.1 Classification

| Class                                        | Severity | First action                              |
| -------------------------------------------- | -------- | ----------------------------------------- |
| Malicious link reported / phishing            | High     | Take the link down — [runbook §10](03-operations-runbook.md) |
| API key leaked                                | High     | Revoke the key; audit its links           |
| Pepper or visitor secret suspected compromised | Critical | §3 rotation; treat stored hashes as exposed |
| SSRF probing (`url_rejected_total{reason="private_network"}` spike) | Medium | Confirm rejections, identify the key, consider revocation |
| Enumeration scan (404 flood)                  | Medium   | Confirm negative cache is absorbing it; add edge rate limiting (§2 known gaps) |
| Data exposure via logs                        | High     | Rotate anything logged; fix the log site   |

### 4.2 Procedure

1. **Contain.** Delete links (`DELETE /api/v1/links/{id}`) and/or revoke keys
   (`api_keys.revoked_at`). Effective windows: 5 s for cached redirects
   (`LOCAL_CACHE_TTL_MS`), 60 s for revoked keys
   (`API_KEY_CACHE_TTL_SECONDS`). Both are configuration, both are documented,
   both should be quoted in the incident notes rather than guessed at.
2. **Preserve.** `audit_log` is append-only; export the relevant range before
   any cleanup. Structured logs are keyed by `x-request-id`.
3. **Scope.** From `audit_log`, pivot `actor_id` → every `link.create` by that
   key. From `links`, pivot `owner_id` → the tenant's full set.
4. **Eradicate.** Rotate any exposed secret (§3). If the pepper is involved,
   assume every key is exposed and use procedure 3.2A or 3.2B.
5. **Recover.** Confirm `410` on removed links, confirm `401` on revoked keys,
   confirm redirect success rate is unchanged.
6. **Review.** If the incident revealed a control gap, it becomes an ADR or a
   requirement, not a to-do. If it revealed a documentation gap, it becomes a
   runbook entry.

### 4.3 What to tell a registrar or browser-safety vendor

They will ask for: the link, when it was created, by which principal, when it
was removed, and what prevents recurrence. All five come from `audit_log` plus
this document. That is the reason the audit table has no UPDATE path.
