CREATE TABLE "auth_identities" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "auth_identities_provider_subject_key" UNIQUE("provider","subject"),
	CONSTRAINT "auth_identities_provider_check" CHECK ("auth_identities"."provider" IN ('email', 'google', 'wallet'))
);
--> statement-breakpoint
CREATE TABLE "categories" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"tree_id" uuid NOT NULL,
	"parent_id" uuid,
	"name" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "category_assignments" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"transfer_id" uuid NOT NULL,
	"category_id" uuid NOT NULL,
	CONSTRAINT "category_assignments_transfer_category_key" UNIQUE("transfer_id","category_id")
);
--> statement-breakpoint
CREATE TABLE "category_trees" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"tree_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "category_trees_tree_type_check" CHECK ("category_trees"."tree_type" IN ('balance_sheet', 'custom'))
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"address" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"note" text,
	"is_me" boolean DEFAULT false NOT NULL,
	"is_suspicious" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "contacts_user_address_key" UNIQUE("user_id","address")
);
--> statement-breakpoint
CREATE TABLE "rules" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"rule_type" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "rules_user_rule_type_key" UNIQUE("user_id","rule_type")
);
--> statement-breakpoint
CREATE TABLE "sync_status" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"wallet_id" uuid NOT NULL,
	"status" text DEFAULT 'synced' NOT NULL,
	"last_signature" text,
	"last_synced_at" timestamp with time zone,
	"error_message" text,
	"updated_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "sync_status_user_wallet_key" UNIQUE("user_id","wallet_id"),
	CONSTRAINT "sync_status_status_check" CHECK ("sync_status"."status" IN ('synced', 'syncing', 'error'))
);
--> statement-breakpoint
CREATE TABLE "token_metadata" (
	"mint" text NOT NULL,
	"blockchain" text DEFAULT 'solana' NOT NULL,
	"symbol" text,
	"decimals" integer,
	"fetched_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "token_metadata_pkey" PRIMARY KEY("mint","blockchain")
);
--> statement-breakpoint
CREATE TABLE "transfers" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"wallet_id" uuid NOT NULL,
	"signature" text NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"direction" text NOT NULL,
	"from_address" text NOT NULL,
	"to_address" text NOT NULL,
	"mint" text NOT NULL,
	"symbol" text,
	"amount" numeric NOT NULL,
	"amount_raw" text NOT NULL,
	"decimals" integer DEFAULT 0 NOT NULL,
	"type" text DEFAULT 'TRANSFER' NOT NULL,
	"price_usd" numeric,
	"visible" boolean DEFAULT true NOT NULL,
	"is_manual" boolean DEFAULT false NOT NULL,
	"blockchain" text DEFAULT 'solana' NOT NULL,
	"source" text DEFAULT 'helius' NOT NULL,
	"raw_data" jsonb,
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "transfers_dedup_key" UNIQUE("signature","wallet_id","mint","direction","from_address","to_address"),
	CONSTRAINT "transfers_direction_check" CHECK ("transfers"."direction" IN ('in', 'out'))
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text,
	"name" text DEFAULT '' NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"country" text,
	"timezone" text,
	"time_format" text,
	"avatar_url" text,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "wallets" (
	"id" uuid PRIMARY KEY DEFAULT uuid_generate_v4() NOT NULL,
	"user_id" uuid NOT NULL,
	"address" text NOT NULL,
	"label" text,
	"blockchain" text DEFAULT 'solana' NOT NULL,
	"last_synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT NOW() NOT NULL,
	CONSTRAINT "wallets_user_address_blockchain_key" UNIQUE("user_id","address","blockchain")
);
--> statement-breakpoint
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_tree_id_category_trees_id_fk" FOREIGN KEY ("tree_id") REFERENCES "public"."category_trees"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_parent_id_categories_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_assignments" ADD CONSTRAINT "category_assignments_transfer_id_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_assignments" ADD CONSTRAINT "category_assignments_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "category_trees" ADD CONSTRAINT "category_trees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rules" ADD CONSTRAINT "rules_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_status" ADD CONSTRAINT "sync_status_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sync_status" ADD CONSTRAINT "sync_status_wallet_id_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_wallet_id_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."wallets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wallets" ADD CONSTRAINT "wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_auth_identities_user" ON "auth_identities" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_categories_tree" ON "categories" USING btree ("tree_id");--> statement-breakpoint
CREATE INDEX "idx_categories_parent" ON "categories" USING btree ("parent_id");--> statement-breakpoint
CREATE INDEX "idx_cat_assign_transfer" ON "category_assignments" USING btree ("transfer_id");--> statement-breakpoint
CREATE INDEX "idx_cat_assign_category" ON "category_assignments" USING btree ("category_id");--> statement-breakpoint
CREATE INDEX "idx_category_trees_user" ON "category_trees" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_contacts_user" ON "contacts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_rules_user" ON "rules" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_transfers_user" ON "transfers" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_transfers_wallet" ON "transfers" USING btree ("wallet_id");--> statement-breakpoint
CREATE INDEX "idx_transfers_block_time" ON "transfers" USING btree ("block_time" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_transfers_mint" ON "transfers" USING btree ("mint");--> statement-breakpoint
CREATE INDEX "idx_transfers_type" ON "transfers" USING btree ("type");--> statement-breakpoint
CREATE INDEX "idx_transfers_visible" ON "transfers" USING btree ("visible");--> statement-breakpoint
CREATE INDEX "idx_transfers_direction" ON "transfers" USING btree ("direction");--> statement-breakpoint
CREATE INDEX "idx_transfers_from" ON "transfers" USING btree ("from_address");--> statement-breakpoint
CREATE INDEX "idx_transfers_to" ON "transfers" USING btree ("to_address");--> statement-breakpoint
CREATE INDEX "idx_wallets_user" ON "wallets" USING btree ("user_id");