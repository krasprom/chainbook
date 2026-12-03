-- Accounting epoch on transfers: synthetic validator rows carry their epoch, Jito MEV claims the
-- tip-distribution epoch they pay for. Everything else stays NULL (the API derives the slot's epoch).
ALTER TABLE "transfers" ADD COLUMN IF NOT EXISTS "epoch" integer;
--> statement-breakpoint
UPDATE "transfers" SET "epoch" = split_part("signature", ':', 2)::int
 WHERE "source" = 'validator_epoch' AND "epoch" IS NULL AND "signature" ~ '^epoch:[0-9]+:';
