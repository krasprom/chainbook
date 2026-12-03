-- AI-generated, plain-English explanations of a transaction's intent.
--
-- Cached per (user_id, signature) — the signature itself is immutable, but
-- we key on user too so the explanation can fold in user-specific context
-- (own wallet labels, address-book labels, notes) without leaking across
-- accounts in shared deployments.
--
-- `content` is markdown ready for render. `model` records the Anthropic
-- model id used so a future re-run knows whether to invalidate. Token
-- counters are stored for cost dashboards / abuse monitoring (free-tier
-- caps in routes/explain.ts read recent usage out of this table).

CREATE TABLE IF NOT EXISTS "tx_explanations" (
  "user_id"        UUID        NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "signature"      TEXT        NOT NULL,
  "content"        TEXT        NOT NULL,
  "model"          TEXT        NOT NULL,
  "input_tokens"   INTEGER     NOT NULL DEFAULT 0,
  "output_tokens"  INTEGER     NOT NULL DEFAULT 0,
  "created_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "tx_explanations_pkey" PRIMARY KEY ("user_id", "signature")
);

CREATE INDEX IF NOT EXISTS "idx_tx_explanations_user_created"
  ON "tx_explanations" ("user_id", "created_at" DESC);
