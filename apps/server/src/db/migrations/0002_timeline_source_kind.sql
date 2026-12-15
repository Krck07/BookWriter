-- Allow AI world-assist proposals to be recorded with their true provenance on timeline events
-- (previously they were coerced to 'manual' because the CHECK constraint lacked 'ai_world_assist').
CREATE TABLE timeline_events_new (
  branch_id TEXT NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  chapter_id TEXT NULL,
  position INTEGER NOT NULL CHECK (position >= 0),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  participants_json TEXT NOT NULL DEFAULT '[]',
  details_json TEXT NOT NULL DEFAULT '{}',
  deleted_pos INTEGER NULL CHECK (deleted_pos IS NULL OR deleted_pos >= position),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('ai_chapter_change','ai_world_assist','manual','fork_baseline','world_commit')),
  change_id TEXT NULL REFERENCES changes(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (branch_id, id)
);

INSERT INTO timeline_events_new (branch_id, id, chapter_id, position, title, summary, participants_json, details_json, deleted_pos, source_kind, change_id, created_at, updated_at)
  SELECT branch_id, id, chapter_id, position, title, summary, participants_json, details_json, deleted_pos, source_kind, change_id, created_at, updated_at FROM timeline_events;

DROP TABLE timeline_events;

ALTER TABLE timeline_events_new RENAME TO timeline_events;

CREATE INDEX idx_timeline_events_position ON timeline_events(branch_id, position);
CREATE INDEX idx_timeline_events_chapter ON timeline_events(branch_id, chapter_id);
