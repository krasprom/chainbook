-- Opt-in client-side label encryption (E2EE). The flag tells the server to
-- treat wallets.label / contacts.label as opaque ciphertext; the table holds
-- the per-user wrapped DEK + KDF material. The DEK itself never reaches the
-- server (it's wrapped under the user's passphrase and recovery code).
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "labels_encrypted" boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "user_label_encryption" (
  "user_id"              uuid PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "dek_wrapped_pass"     text NOT NULL,
  "dek_wrapped_recovery" text NOT NULL,
  "kdf_salt_pass"        text NOT NULL,
  "kdf_salt_recovery"    text NOT NULL,
  "kdf_params"           jsonb NOT NULL,
  "verifier"             text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "updated_at" timestamptz NOT NULL DEFAULT NOW()
);
