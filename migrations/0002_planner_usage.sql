-- How much of planner_versions each account takes up, so that a push can be refused past the limit
-- without counting everything the account holds (worker/sync.ts). For each version: its body in bytes,
-- and 512 for the rest of its row and its index entries. Planner's records only: each Barefoot app
-- keeps its own count beside its own table. The triggers count, so it is right whatever stores or
-- deletes a version: a Worker from before this file does not know that there is a count.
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
CREATE TRIGGER planner_usage_added AFTER INSERT ON planner_versions BEGIN
  INSERT INTO planner_usage (user_id, bytes) VALUES (NEW.user_id, 512 + COALESCE(LENGTH(CAST(NEW.body AS BLOB)), 0))
    ON CONFLICT (user_id) DO UPDATE SET bytes = bytes + excluded.bytes;
END;
CREATE TRIGGER planner_usage_removed AFTER DELETE ON planner_versions BEGIN
  UPDATE planner_usage SET bytes = MAX(0, bytes - 512 - COALESCE(LENGTH(CAST(OLD.body AS BLOB)), 0)) WHERE user_id = OLD.user_id;
END;
