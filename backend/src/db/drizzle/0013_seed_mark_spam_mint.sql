-- Seed the mark_spam_mint rule for every existing user. New users get it
-- via ensureDefaults() at signup, but existing accounts pre-#170 don't
-- have the row yet, so the RulesTab UI hides the (unknown) rule and the
-- user can't configure their token blocklist. Idempotent — won't touch
-- rows that already exist (e.g. re-running the migration locally).

INSERT INTO "rules" ("user_id", "rule_type", "config", "enabled")
SELECT u.id, 'mark_spam_mint', '{"mints":[],"symbols":[]}'::jsonb, TRUE
FROM "users" u
ON CONFLICT ("user_id", "rule_type") DO NOTHING;
