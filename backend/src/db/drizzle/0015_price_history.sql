-- Persistent shared price cache.
--
-- Keyed by (mint, bucket_ts) where bucket_ts is the 5-minute bucket start
-- in unix seconds (matches the bucketing in adapters/prices.ts). Shared
-- across users — the first sync that fetches SOL@bucket warms the cache
-- for every subsequent sync. At SaaS scale top-50 mints cover ~99% of
-- query volume so this single table eliminates the bulk of DefiLlama
-- hits without paying for Pro.
--
-- `source` records which provider gave us the value
-- ('defillama-historical' or 'defillama-current' today). Kept as plain
-- text for future fallback diagnostics — we don't constrain values.

CREATE TABLE IF NOT EXISTS "price_history" (
  "mint"        TEXT        NOT NULL,
  "bucket_ts"   INTEGER     NOT NULL,
  "price"       NUMERIC     NOT NULL,
  "source"      TEXT        NOT NULL,
  "fetched_at"  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "price_history_pkey" PRIMARY KEY ("mint", "bucket_ts")
);

CREATE INDEX IF NOT EXISTS "idx_price_history_fetched_at"
  ON "price_history" ("fetched_at");
