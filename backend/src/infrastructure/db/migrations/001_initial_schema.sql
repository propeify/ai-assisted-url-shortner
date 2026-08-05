-- =============================================================================
-- 001_initial_schema
--
-- Targets PostgreSQL 14+. Deliberately avoids 15/16-only syntax so the schema
-- runs against the postgresql@14 that is commonly already installed locally,
-- not only against the pinned container image.
-- =============================================================================

-- gen_random_uuid() lives in pgcrypto on PG13 and earlier; it is built in from
-- PG14 onward. The extension is requested anyway so the schema stays portable.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Trigram index support for the link search filter.
CREATE EXTENSION IF NOT EXISTS pg_trgm;


-- -----------------------------------------------------------------------------
-- owners
--
-- The tenant boundary. Multi-tenancy is LOGICAL (row-level owner scoping), not
-- physical -- recorded as assumption A-11 with its reversal cost.
-- -----------------------------------------------------------------------------
CREATE TABLE owners (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email       TEXT        NOT NULL,
    name        TEXT        NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    disabled_at TIMESTAMPTZ,

    CONSTRAINT owners_email_format CHECK (email LIKE '%@%')
);

-- Case-insensitive uniqueness: Alice@example.com and alice@example.com are the
-- same person, and permitting both would create two tenants for one account.
CREATE UNIQUE INDEX owners_email_lower_key ON owners (lower(email));


-- -----------------------------------------------------------------------------
-- api_keys
--
-- Only a peppered HMAC of the key is stored. The plaintext exists exactly once,
-- in the response that creates it, and is unrecoverable thereafter.
-- -----------------------------------------------------------------------------
CREATE TABLE api_keys (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id     UUID        NOT NULL REFERENCES owners (id) ON DELETE CASCADE,
    name         TEXT        NOT NULL,

    -- HMAC-SHA256, hex encoded. See ApiKeyHasher for why a fast keyed hash is
    -- correct here and a slow KDF is not.
    key_hash     TEXT        NOT NULL,

    -- First few plaintext characters, so a user with several keys can tell
    -- which one to revoke. 48 bits of a 256-bit secret: useless for guessing.
    key_prefix   TEXT        NOT NULL,

    scopes       TEXT[]      NOT NULL DEFAULT ARRAY['links:write','links:read','analytics:read']::TEXT[],
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ,

    CONSTRAINT api_keys_scopes_not_empty CHECK (cardinality(scopes) > 0)
);

-- The authentication hot path is a lookup BY HASH. This index makes it O(1);
-- without it, every authenticated request is a sequential scan.
CREATE UNIQUE INDEX api_keys_key_hash_key ON api_keys (key_hash);
CREATE INDEX api_keys_owner_id_idx ON api_keys (owner_id);


-- -----------------------------------------------------------------------------
-- links
--
-- The system of record for the redirect. Immutable destination (A-6): there is
-- deliberately no UPDATE path for destination_url, because a mutable link is a
-- phishing primitive -- shorten something benign, get it trusted and shared,
-- then swap the target.
-- -----------------------------------------------------------------------------
CREATE TABLE links (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Stored case-sensitively to preserve the full 62-character keyspace.
    short_code      TEXT        NOT NULL,

    destination_url TEXT        NOT NULL,
    owner_id        UUID        NOT NULL REFERENCES owners (id) ON DELETE CASCADE,

    status          TEXT        NOT NULL DEFAULT 'active',
    redirect_status SMALLINT    NOT NULL DEFAULT 302,
    is_custom_alias BOOLEAN     NOT NULL DEFAULT FALSE,

    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at      TIMESTAMPTZ,
    deleted_at      TIMESTAMPTZ,

    metadata        JSONB       NOT NULL DEFAULT '{}'::JSONB,

    CONSTRAINT links_status_valid
        CHECK (status IN ('active', 'deleted', 'disabled')),
    CONSTRAINT links_redirect_status_valid
        CHECK (redirect_status IN (301, 302, 307, 308)),
    CONSTRAINT links_short_code_shape
        CHECK (short_code ~ '^[A-Za-z0-9_-]{1,64}$'),
    -- A deleted link must carry its deletion timestamp, and vice versa.
    -- Without this the soft-delete state can drift into incoherence.
    CONSTRAINT links_deleted_consistency
        CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);

-- THE arbiter of code uniqueness.
--
-- Case-INSENSITIVE while storage is case-sensitive. The asymmetry is
-- deliberate: it stops an attacker registering "PayPal" once "paypal" exists
-- and passing the result off as the legitimate link.
--
-- This constraint -- not any application-level existence check -- is what makes
-- concurrent creation correct. A check-then-insert has a TOCTOU window that two
-- simultaneous requests will eventually find.
CREATE UNIQUE INDEX links_short_code_lower_key ON links (lower(short_code));

-- Owner listing, newest first, keyset-paginated.
CREATE INDEX links_owner_created_idx ON links (owner_id, created_at DESC, id DESC);

-- Expiry sweep. Partial, so it indexes only the rows the sweep can act on
-- rather than the whole table.
CREATE INDEX links_expires_at_idx ON links (expires_at)
    WHERE expires_at IS NOT NULL AND status = 'active';

-- Search over destinations within a tenant.
CREATE INDEX links_destination_trgm_idx ON links USING GIN (destination_url gin_trgm_ops);


-- -----------------------------------------------------------------------------
-- click_events
--
-- The highest-volume table by orders of magnitude (~5B rows at the design
-- corpus). Range-partitioned by month so that retention pruning is a DROP
-- PARTITION -- a metadata operation -- rather than a mass DELETE that would
-- generate enormous WAL volume and leave the table bloated.
--
-- PRIVACY: there is no ip_address column, and its absence is load-bearing.
-- An IP is personal data under GDPR. Only a rotating keyed hash is stored.
-- -----------------------------------------------------------------------------
CREATE TABLE click_events (
    -- Supplied by the producer for at-least-once deduplication.
    event_id      UUID        NOT NULL,

    link_id       UUID        NOT NULL,
    short_code    TEXT        NOT NULL,
    occurred_at   TIMESTAMPTZ NOT NULL,

    -- Rotating keyed hash. Not reversible to an IP, not stable across windows.
    visitor_hash  TEXT        NOT NULL,

    country_code  CHAR(2),
    referrer_host TEXT,
    device_type   TEXT        NOT NULL DEFAULT 'unknown',
    browser_name  TEXT,
    os_name       TEXT,

    -- Flagged, never dropped: unfurlers (Slack, WhatsApp, Twitter) fetch every
    -- shared link, and counting those as human clicks makes analytics
    -- actively misleading. Retaining them keeps totals auditable.
    is_bot        BOOLEAN     NOT NULL DEFAULT FALSE,

    -- The partition key must participate in the primary key.
    PRIMARY KEY (occurred_at, event_id),

    CONSTRAINT click_events_device_type_valid
        CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'bot', 'unknown'))
) PARTITION BY RANGE (occurred_at);

-- No foreign key to links.
--
-- Deliberate. An FK would add a lookup to every insert on the highest-volume
-- write path in the system, and would block deletion of a link that has clicks.
-- Analytics rows are allowed to outlive their link; orphans are acceptable and
-- expected. Referential integrity is enforced by the application on the write
-- path, where it costs nothing extra.

CREATE INDEX click_events_link_time_idx ON click_events (link_id, occurred_at DESC);
CREATE INDEX click_events_dedup_idx ON click_events (event_id);

-- A default partition catches rows outside every declared range so an insert
-- can never fail because the monthly partition job has not run yet. Losing a
-- click statistic is acceptable; a partition miss that errors on the redirect
-- path is not.
CREATE TABLE click_events_default PARTITION OF click_events DEFAULT;


-- -----------------------------------------------------------------------------
-- click_rollups
--
-- Pre-aggregated time series. ALL analytics reads hit this table, never
-- click_events -- which is what keeps analytics queries inside the p99 < 500ms
-- budget as the raw table grows past a billion rows.
-- -----------------------------------------------------------------------------
CREATE TABLE click_rollups (
    link_id         UUID        NOT NULL REFERENCES links (id) ON DELETE CASCADE,
    bucket_start    TIMESTAMPTZ NOT NULL,
    granularity     TEXT        NOT NULL,

    total_clicks    BIGINT      NOT NULL DEFAULT 0,
    human_clicks    BIGINT      NOT NULL DEFAULT 0,

    -- Approximate: distinct visitor hashes within the bucket. Approximation is
    -- inherent, since the underlying hash rotates by design.
    unique_visitors BIGINT      NOT NULL DEFAULT 0,

    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

    PRIMARY KEY (link_id, granularity, bucket_start),

    CONSTRAINT click_rollups_granularity_valid CHECK (granularity IN ('hour', 'day')),
    CONSTRAINT click_rollups_counts_non_negative
        CHECK (total_clicks >= 0 AND human_clicks >= 0 AND unique_visitors >= 0),
    CONSTRAINT click_rollups_human_lte_total CHECK (human_clicks <= total_clicks)
);

CREATE INDEX click_rollups_bucket_idx ON click_rollups (granularity, bucket_start DESC);


-- -----------------------------------------------------------------------------
-- click_dimensions
--
-- Aggregated breakdowns (country / referrer / device). Separate from
-- click_rollups because dimensions are sparse and high-cardinality; folding
-- them into the time-series table would produce a wide, mostly-null row.
-- -----------------------------------------------------------------------------
CREATE TABLE click_dimensions (
    link_id     UUID   NOT NULL REFERENCES links (id) ON DELETE CASCADE,
    dimension   TEXT   NOT NULL,
    value       TEXT   NOT NULL,
    count       BIGINT NOT NULL DEFAULT 0,

    PRIMARY KEY (link_id, dimension, value),

    CONSTRAINT click_dimensions_valid
        CHECK (dimension IN ('country', 'referrer', 'device', 'browser', 'os')),
    CONSTRAINT click_dimensions_count_non_negative CHECK (count >= 0)
);

CREATE INDEX click_dimensions_lookup_idx ON click_dimensions (link_id, dimension, count DESC);


-- -----------------------------------------------------------------------------
-- audit_log
--
-- Append-only. No UPDATE or DELETE path exists in the application, and the
-- absence of an updated_at column is intentional: an audit record that can be
-- amended is not an audit record.
-- -----------------------------------------------------------------------------
CREATE TABLE audit_log (
    id          BIGSERIAL PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_id    UUID,
    actor_type  TEXT        NOT NULL DEFAULT 'api_key',
    action      TEXT        NOT NULL,
    resource    TEXT        NOT NULL,
    resource_id TEXT,

    -- Must never contain secrets or another tenant's data: this table is
    -- readable by operators and is exported to the log pipeline.
    details     JSONB       NOT NULL DEFAULT '{}'::JSONB,

    CONSTRAINT audit_log_actor_type_valid CHECK (actor_type IN ('api_key', 'system', 'admin'))
);

CREATE INDEX audit_log_occurred_idx ON audit_log (occurred_at DESC);
CREATE INDEX audit_log_actor_idx ON audit_log (actor_id, occurred_at DESC);
CREATE INDEX audit_log_resource_idx ON audit_log (resource, resource_id);


-- -----------------------------------------------------------------------------
-- idempotency_keys
--
-- Supports the Idempotency-Key header on link creation (assumption A-4). A
-- retried request returns the original response rather than minting a second
-- link -- which matters because network retries are indistinguishable from
-- deliberate duplicate creation.
-- -----------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
    key          TEXT        NOT NULL,
    owner_id     UUID        NOT NULL REFERENCES owners (id) ON DELETE CASCADE,

    -- Hash of the request body. A replayed key with a DIFFERENT body is a
    -- client bug and must be rejected, not silently served the old response.
    request_hash TEXT        NOT NULL,

    response     JSONB       NOT NULL,
    status_code  SMALLINT    NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at   TIMESTAMPTZ NOT NULL,

    PRIMARY KEY (owner_id, key)
);

CREATE INDEX idempotency_keys_expires_idx ON idempotency_keys (expires_at);
