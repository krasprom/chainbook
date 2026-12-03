ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "is_blocked" boolean NOT NULL DEFAULT false;
ALTER TABLE "transfers" ADD COLUMN IF NOT EXISTS "is_blocked" boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS "idx_transfers_blocked" ON "transfers" ("is_blocked");
