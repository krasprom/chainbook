-- Drop the in-app notification feed. The frontend bell + store were removed
-- long ago; the table was still written to on every sync (one INSERT per fresh
-- non-spam transfer) with no reader. This kills the dead write path. Web Push,
-- if ever revisited, starts from a clean `push_subscriptions` table (see TODO.md)
-- rather than this polling-feed shape.
DROP TABLE IF EXISTS "notifications";
