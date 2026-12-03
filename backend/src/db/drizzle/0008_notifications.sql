CREATE TABLE IF NOT EXISTS "notifications" (
  "id" uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "title" text NOT NULL,
  "body" text,
  "transfer_id" uuid REFERENCES "transfers"("id") ON DELETE SET NULL,
  "status" text NOT NULL DEFAULT 'unread',
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "read_at" timestamptz
);
CREATE INDEX IF NOT EXISTS "idx_notifications_user_status"  ON "notifications" ("user_id", "status");
CREATE INDEX IF NOT EXISTS "idx_notifications_user_created" ON "notifications" ("user_id", "created_at" DESC);
