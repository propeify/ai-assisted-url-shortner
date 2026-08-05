-- Rollback for 002_code_pool.
--
-- Drops only what 002 created. `links` was never modified by the forward
-- migration, so there is nothing to restore: every code already issued from
-- the pool stays in `links` and keeps resolving after this runs.
--
-- The application must be on CODE_STRATEGY=random before this is applied,
-- otherwise the claim query has no table to read. The flag flip is the
-- rollback; this script is only the schema cleanup that follows it.

DROP TABLE IF EXISTS code_pool;
