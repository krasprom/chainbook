-- Hot-path index tuning for the Transfers list (audit 2026-06, Wave 3).
-- The list always filters by user_id and sorts block_time DESC; a composite
-- index serves both without re-sorting the whole per-user ledger per page.
CREATE INDEX IF NOT EXISTS "idx_transfers_user_blocktime"
  ON "transfers" ("user_id", "block_time" DESC);
CREATE INDEX IF NOT EXISTS "idx_transfers_user_wallet_blocktime"
  ON "transfers" ("user_id", "wallet_id", "block_time" DESC);

-- Drop indexes now subsumed or low-value:
--  * idx_transfers_user        -> strict prefix of the new composite
--  * idx_transfers_block_time  -> every query is user-scoped; covered above
--  * idx_transfers_visible     -> boolean, ~no selectivity, only write cost
--  * idx_transfers_direction   -> two-valued enum, ~no selectivity
DROP INDEX IF EXISTS "idx_transfers_user";
DROP INDEX IF EXISTS "idx_transfers_block_time";
DROP INDEX IF EXISTS "idx_transfers_visible";
DROP INDEX IF EXISTS "idx_transfers_direction";
