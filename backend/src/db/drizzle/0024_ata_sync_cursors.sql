-- Per-ATA high-water mark for incremental ATA discovery (audit 2026-06, 4.3 /
-- HIGH-9). Stores the newest signature seen at the last COMPLETE walk of each
-- ATA so the next sync passes it as `until` to getSignaturesForAddress and
-- only pulls newer sigs, instead of re-paginating the full history every time.
CREATE TABLE IF NOT EXISTS "ata_sync_cursors" (
  "wallet_id" uuid NOT NULL REFERENCES "wallets"("id") ON DELETE CASCADE,
  "ata" text NOT NULL,
  "last_signature" text NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "ata_sync_cursors_pkey" PRIMARY KEY ("wallet_id", "ata")
);
