-- =============================================================================
-- 002_code_pool
--
-- v1.1 short-code allocation. Codes are drawn from a pre-generated pool of
-- unissued codes and claimed atomically, instead of being generated randomly
-- and retried on conflict.
--
-- WHY THIS MIGRATION IS ADDITIVE AND NOTHING ELSE.
-- The `links` table is not touched -- no new column, no altered constraint, no
-- backfill. That is the property that makes the cutover reversible by flipping
-- a configuration flag rather than by running a second migration under
-- pressure: a code issued from the pool is stored in `links.short_code` exactly
-- like a v1.0 code, and the read path cannot tell the two apart. Rolling back
-- to CODE_STRATEGY=random leaves every pool-issued code resolving normally.
--
-- Deployable independently of the application change: with CODE_STRATEGY still
-- `random` (the default) this table is simply unused.
--
-- Targets PostgreSQL 14+, consistent with 001.
-- =============================================================================

CREATE TABLE code_pool (
    -- The code itself is the primary key. Uniqueness of the pool is therefore
    -- enforced by the database, for the same reason link uniqueness is
    -- (ADR-0010): a generator that repeats itself must be rejected by the
    -- storage layer, not trusted not to.
    code       TEXT PRIMARY KEY,

    -- NULL means unissued. Set exactly once, by the atomic claim.
    claimed_at TIMESTAMPTZ,

    CONSTRAINT code_pool_code_shape
        CHECK (code ~ '^[A-Za-z0-9_-]{1,64}$')
);

-- The claim query reads ONLY unclaimed rows, ordered by code.
--
-- Partial, so the index contains just the rows the claim can act on. As the
-- pool drains this index shrinks while the table grows, which keeps the claim
-- at constant cost instead of degrading in proportion to the number of codes
-- already issued -- the failure mode a full index on (code) would have.
CREATE INDEX code_pool_unclaimed_idx ON code_pool (code) WHERE claimed_at IS NULL;
