-- Planner's synced record versions, in the database the three Barefoot apps share.
-- Applied by the owner with: npx wrangler d1 migrations apply barefoot-choptima --remote
-- A released migration is never edited. A later change adds the next numbered file.
-- Times are milliseconds since the Unix epoch.
--
-- Barefoot Choptima's repository owns users, identities, sessions, and oauth_transactions, and its
-- migrations must have been applied first. Nothing here creates or alters one of them.

-- Every version of a synced record that a device has pushed. The server keeps versions and decides
-- nothing about them: which version wins is the merge rules' job, on the device. seq is the pull cursor.
CREATE TABLE planner_versions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  device_id TEXT NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  body TEXT,
  received_at INTEGER NOT NULL,
  UNIQUE (user_id, kind, record_id, hlc, device_id)
);
CREATE INDEX planner_versions_user_seq ON planner_versions (user_id, seq);
