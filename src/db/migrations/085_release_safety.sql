-- Sprint 03 release safety (S03-F02). Every Discord message the bot has
-- handled, so messages posted while it was stopped or the board was frozen
-- can be caught up exactly once, and never re-read into records edited since.
CREATE TABLE IF NOT EXISTS intake_seen (
  message_id  TEXT PRIMARY KEY,
  channel_id  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('record', 'task', 'ignored')),
  outcome     TEXT NOT NULL DEFAULT '',
  seen_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS intake_seen_channel ON intake_seen (channel_id, message_id);
