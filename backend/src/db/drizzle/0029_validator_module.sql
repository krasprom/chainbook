-- backend/src/db/drizzle/0029_validator_module.sql
-- Validator module (vote + identity accounts) + generic per-user entitlements.
-- Tables always exist; they stay empty unless the module is enabled.
CREATE TABLE IF NOT EXISTS "user_entitlements" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "feature" text NOT NULL,
  "source" text NOT NULL DEFAULT 'admin',
  "granted_at" timestamptz NOT NULL DEFAULT NOW(),
  "expires_at" timestamptz,
  CONSTRAINT "user_entitlements_pkey" PRIMARY KEY ("user_id", "feature"),
  CONSTRAINT "user_entitlements_source_check" CHECK ("source" IN ('admin', 'billing'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validators" (
  "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "vote_address" text NOT NULL,
  "identity_address" text NOT NULL,
  "label" text NOT NULL,
  "color" text NOT NULL DEFAULT 'slate',
  "first_epoch" integer,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "validators_user_vote_key" UNIQUE ("user_id", "vote_address")
);
--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'wallet';
--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN IF NOT EXISTS "validator_id" uuid REFERENCES "validators"("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "wallets" DROP CONSTRAINT IF EXISTS "wallets_kind_check";
--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_kind_check" CHECK (
  ("kind" = 'wallet' AND "validator_id" IS NULL)
  OR ("kind" IN ('validator_vote', 'validator_identity') AND "validator_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_wallets_validator" ON "wallets" ("validator_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validator_epochs" (
  "validator_id" uuid NOT NULL REFERENCES "validators"("id") ON DELETE CASCADE,
  "epoch" integer NOT NULL,
  "status" text NOT NULL,
  "source" text NOT NULL,
  "inflation_lamports" bigint,
  "mev_lamports" bigint,
  "block_reward_lamports" bigint,
  "vote_cost_lamports" bigint,
  "vote_residual_lamports" bigint,
  "identity_residual_lamports" bigint,
  "vote_balance_after" bigint,
  "vote_effective_slot" bigint,
  "identity_balance_start" bigint,
  "identity_balance_end" bigint,
  "processed_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "validator_epochs_pkey" PRIMARY KEY ("validator_id", "epoch"),
  CONSTRAINT "validator_epochs_status_check" CHECK ("status" IN ('done', 'partial', 'retry', 'error')),
  CONSTRAINT "validator_epochs_source_check" CHECK ("source" IN ('rpc', 'trillium', 'mixed'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "validator_epoch_stats" (
  "vote_address" text NOT NULL,
  "epoch" integer NOT NULL,
  "identity_address" text NOT NULL,
  "block_reward_lamports" bigint NOT NULL,
  "vote_cost_lamports" bigint,
  "mev_to_validator_lamports" bigint NOT NULL,
  "inflation_lamports" bigint NOT NULL,
  "fetched_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "validator_epoch_stats_pkey" PRIMARY KEY ("vote_address", "epoch")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_validator_epoch_stats_epoch" ON "validator_epoch_stats" ("epoch");
