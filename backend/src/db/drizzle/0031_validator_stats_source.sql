-- Epoch stats now come from SVT validators history first (vote fees from
-- epoch 323) and Trillium as fallback; record which one filled each row.
ALTER TABLE "validator_epoch_stats" ADD COLUMN IF NOT EXISTS "source" text NOT NULL DEFAULT 'trillium';
--> statement-breakpoint
ALTER TABLE "validator_epochs" DROP CONSTRAINT IF EXISTS "validator_epochs_source_check";
--> statement-breakpoint
ALTER TABLE "validator_epochs" ADD CONSTRAINT "validator_epochs_source_check" CHECK ("source" IN ('rpc', 'trillium', 'svt', 'mixed'));
