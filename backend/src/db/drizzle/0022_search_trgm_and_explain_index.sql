-- Search + budget-gate index tuning (audit 2026-06, Wave 3 + LOW-2).
--
-- 1. pg_trgm GIN indexes for the Transfers `search` filter. It runs
--    ILIKE '%term%' across four columns; a leading wildcard can't use a
--    b-tree, so each search was a full per-user scan. Trigram GIN indexes
--    make the substring match index-assisted.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX IF NOT EXISTS "idx_transfers_signature_trgm"
  ON "transfers" USING gin ("signature" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_transfers_from_address_trgm"
  ON "transfers" USING gin ("from_address" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_transfers_to_address_trgm"
  ON "transfers" USING gin ("to_address" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "idx_transfers_note_trgm"
  ON "transfers" USING gin ("note" gin_trgm_ops);

-- 2. The global daily-budget gate in tx-narrator sums token columns
--    WHERE created_at >= today with NO user_id, so the user-leading
--    idx_tx_explanations_user_created can't serve it. A created_at-leading
--    index keeps that scan cheap as the table grows.
CREATE INDEX IF NOT EXISTS "idx_tx_explanations_created"
  ON "tx_explanations" ("created_at");
