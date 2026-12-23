-- How much of planner_versions each account takes up, so that a push can be refused past the limit
-- without counting everything the account holds (worker/sync.ts). For each version: its body in bytes,
-- and 512 for the rest of its row and its index entries. Planner's records only: each Barefoot app
-- keeps its own count beside its own table.
--
-- A push that may not go in sets bytes to -1, which the CHECK refuses, so the whole push rolls back.
-- The Worker knows the refusal by the constraint's name. `previous` is what bytes was before the push.
CREATE TABLE planner_usage (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  bytes INTEGER NOT NULL CONSTRAINT planner_storage_limit CHECK (bytes >= 0),
  previous INTEGER NOT NULL DEFAULT 0
);
INSERT INTO planner_usage (user_id, bytes)
  SELECT user_id, SUM(512 + COALESCE(LENGTH(CAST(body AS BLOB)), 0)) FROM planner_versions GROUP BY user_id;
