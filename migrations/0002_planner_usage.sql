-- How much of planner_versions each account takes up, so that a push can be refused past the limit
-- without counting everything the account holds (worker/sync.ts). For each version of a record: its
-- body in bytes, and 512 for the rest of its row and its index entries. The marks of deleted records
-- are counted apart, by number: a deletion always goes in, and the Worker drops the oldest marks of
-- an account that has very many. Planner's records only: each Barefoot app
-- keeps its own count beside its own table. The triggers count, so it is right whatever stores or
-- deletes a version: a Worker from before this file does not know that there is a count.
--
-- A push that may not go in sets bytes to -1, which the CHECK refuses, so the whole push rolls back.
-- The Worker knows the refusal by the constraint's name. `previous` is what bytes was before the push.
CREATE TABLE planner_usage (
  user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  bytes INTEGER NOT NULL CONSTRAINT planner_storage_limit CHECK (bytes >= 0),
  previous INTEGER NOT NULL DEFAULT 0,
  marks INTEGER NOT NULL DEFAULT 0
);
-- Finds an account's oldest marks.
CREATE INDEX planner_versions_marks ON planner_versions (user_id, seq) WHERE deleted = 1;
-- Tells whether a record is deleted without reading all its versions.
CREATE INDEX planner_versions_gone ON planner_versions (user_id, kind, record_id) WHERE deleted = 1;
INSERT INTO planner_usage (user_id, bytes, marks)
  SELECT user_id, SUM(CASE deleted WHEN 0 THEN 512 + COALESCE(LENGTH(CAST(body AS BLOB)), 0) ELSE 0 END), SUM(deleted) FROM planner_versions GROUP BY user_id;
CREATE TRIGGER planner_usage_added AFTER INSERT ON planner_versions BEGIN
  INSERT INTO planner_usage (user_id, bytes, marks)
    VALUES (NEW.user_id, CASE NEW.deleted WHEN 0 THEN 512 + COALESCE(LENGTH(CAST(NEW.body AS BLOB)), 0) ELSE 0 END, NEW.deleted)
    ON CONFLICT (user_id) DO UPDATE SET bytes = bytes + excluded.bytes, marks = marks + excluded.marks;
END;
CREATE TRIGGER planner_usage_removed AFTER DELETE ON planner_versions BEGIN
  UPDATE planner_usage SET
    bytes = CASE OLD.deleted WHEN 0 THEN MAX(0, bytes - 512 - COALESCE(LENGTH(CAST(OLD.body AS BLOB)), 0)) ELSE bytes END,
    marks = MAX(0, marks - OLD.deleted)
  WHERE user_id = OLD.user_id;
END;
