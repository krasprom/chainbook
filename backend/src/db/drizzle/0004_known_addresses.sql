CREATE TABLE "known_addresses" (
	"address" text NOT NULL,
	"blockchain" text DEFAULT 'solana' NOT NULL,
	"name" text NOT NULL,
	"category" text DEFAULT 'protocol' NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "known_addresses_pkey" PRIMARY KEY("address","blockchain")
);
--> statement-breakpoint
CREATE INDEX "idx_known_addresses_name" ON "known_addresses" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_known_addresses_category" ON "known_addresses" USING btree ("category");