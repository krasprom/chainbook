-- Per-user activity log surfaced in Settings → Activity Log (TASK.md #3).
-- Client-facing, sanitized sync/prices/DeFi events for self-service support
-- tickets. Rows are written only from the sync orchestrator via clientLog();
-- retention is time-based (APP_LOGS_RETENTION_DAYS, default 30) and swept
-- lazily on write. Read path is strictly per-user.
CREATE TABLE IF NOT EXISTS "app_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "wallet_id" uuid REFERENCES "wallets"("id") ON DELETE SET NULL,
  "level" text NOT NULL,
  "event_kind" text NOT NULL,
  "message" text NOT NULL,
  "context" jsonb,
  "created_at" timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS "app_logs_user_created_idx"
  ON "app_logs" ("user_id", "created_at" DESC);
