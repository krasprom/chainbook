-- Lift slot + original Helius type out of raw_data into dedicated columns
-- (audit 2026-06, Wave 4.6 / HIGH-7). The dashboard's per-bucket epoch range
-- (MIN/MAX slot) and the swap-reclassification demote target both read these
-- from the JSONB blob today, forcing a detoast on every read. Dedicated
-- columns avoid it; readers COALESCE to the JSONB for any un-backfilled row.
ALTER TABLE "transfers" ADD COLUMN IF NOT EXISTS "slot" numeric;
--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN IF NOT EXISTS "tx_type" text;
--> statement-breakpoint
-- One-shot backfill from the existing JSONB. Only touch rows where the source
-- field is present and the column not yet set, so re-running is cheap/idempotent.
UPDATE "transfers"
  SET "slot" = ("raw_data"->>'slot')::numeric
  WHERE "slot" IS NULL AND "raw_data" ? 'slot';
--> statement-breakpoint
UPDATE "transfers"
  SET "tx_type" = "raw_data"->>'type'
  WHERE "tx_type" IS NULL AND "raw_data" ? 'type';
