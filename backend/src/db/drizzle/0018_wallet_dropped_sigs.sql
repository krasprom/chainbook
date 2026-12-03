-- Negative cache for ATA-discovery: signatures we already fetched +
-- normalised, but that produced zero legs for this wallet. Without this
-- table, every sync re-encounters those sigs (they're absent from
-- `transfers`, so they look "new" to `discoverNewAtaSigs`), re-fetches
-- enhanced detail from Helius, and burns credits for nothing.
--
-- Typical sigs landing here: program-owned interactions where the
-- wallet's ATA is referenced but no balance changes for the wallet
-- itself; aggregator legs routed through someone else's vault that
-- happens to share an ATA address; etc.
--
-- Cleared on full re-sync (along with `transfers`) so the rebuild path
-- can re-decide. Cascades on wallet/user delete.

CREATE TABLE IF NOT EXISTS "wallet_dropped_sigs" (
  "user_id"    UUID        NOT NULL REFERENCES "users"("id")   ON DELETE CASCADE,
  "wallet_id"  UUID        NOT NULL REFERENCES "wallets"("id") ON DELETE CASCADE,
  "signature"  TEXT        NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "wallet_dropped_sigs_pkey" PRIMARY KEY ("wallet_id", "signature")
);

CREATE INDEX IF NOT EXISTS "idx_wallet_dropped_sigs_user"
  ON "wallet_dropped_sigs" ("user_id");
