UPDATE "wallets" SET "label" = 'Wallet ' || SUBSTRING("address", 1, 4) WHERE "label" IS NULL OR "label" = '';--> statement-breakpoint
ALTER TABLE "wallets" ALTER COLUMN "label" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "wallets" ADD COLUMN "color" text DEFAULT 'slate' NOT NULL;
