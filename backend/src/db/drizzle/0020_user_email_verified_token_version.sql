-- Account-takeover hardening + session invalidation (audit 2026-06, Wave 2).
-- email_verified: only verified OAuth/wallet logins prove the address;
-- auto-link-by-email merges only into a verified account.
-- token_version: bumped on credential changes to revoke old JWTs.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "email_verified" boolean DEFAULT false NOT NULL;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "token_version" integer DEFAULT 0 NOT NULL;

-- Backfill existing accounts: any user that already has a non-email identity
-- (google/github/wallet) proved an email/subject at some point, so treat them
-- as verified to avoid breaking established auto-links on next login.
UPDATE "users" u
SET "email_verified" = true
WHERE EXISTS (
  SELECT 1 FROM "auth_identities" ai
  WHERE ai."user_id" = u."id" AND ai."provider" IN ('google', 'github', 'wallet')
);
