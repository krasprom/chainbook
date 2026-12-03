-- Persistent negative-cache for (mint, bucket) pairs that ALL price providers
-- (DefiLlama + CoinGecko) returned no data for — genuine no-data, never a
-- rate-limit. Lets a repeat "Pull all" skip re-hitting the providers for
-- permanently-dead mem/airdrop mints. TTL'd on fetched_at (a mint later indexed
-- is retried once the row ages out). Global, kept separate from price_history so
-- it never touches the real-price PK/upsert path. (PRICE-001)
CREATE TABLE IF NOT EXISTS "price_misses" (
  "mint" text NOT NULL,
  "bucket_ts" integer NOT NULL,
  "fetched_at" timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT "price_misses_pkey" PRIMARY KEY ("mint", "bucket_ts")
);
CREATE INDEX IF NOT EXISTS "idx_price_misses_fetched_at"
  ON "price_misses" ("fetched_at");
