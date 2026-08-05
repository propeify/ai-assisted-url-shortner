-- Rollback for 001_initial_schema.
--
-- Every migration ships with a rollback. A migration that cannot be reversed
-- is a one-way door during an incident, and incidents are exactly when the
-- ability to reverse matters most.
--
-- Dropped in reverse dependency order. Extensions are deliberately NOT dropped:
-- they may be in use by another schema in the same database, and removing a
-- shared extension during a rollback would break unrelated systems.

DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS click_dimensions;
DROP TABLE IF EXISTS click_rollups;

-- Dropping the parent removes every attached partition, including the default.
DROP TABLE IF EXISTS click_events;

DROP TABLE IF EXISTS links;
DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS owners;
