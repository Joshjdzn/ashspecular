-- Publication reconciliation history: every decision that a scheduled video
-- went up as a particular YouTube upload (or that it's unclear), with its
-- confidence and evidence. 'applied' matches changed the record (and keep
-- what it was before, so Undo restores it exactly); 'review' ones wait for
-- the owner and change nothing; 'rejected' ones are remembered so the same
-- pair isn't asked about again. Nothing existing is changed by this file.
CREATE TABLE IF NOT EXISTS publication_matches (
  id          BIGSERIAL PRIMARY KEY,
  record_id   BIGINT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  video_id    TEXT,
  channel     TEXT,
  confidence  TEXT NOT NULL CHECK (confidence IN ('confirmed', 'probable', 'ambiguous', 'unmatched', 'manual')),
  status      TEXT NOT NULL CHECK (status IN ('applied', 'review', 'rejected', 'undone', 'superseded')),
  source      TEXT NOT NULL CHECK (source IN ('daily-check', 'posted-after-all', 'manual', 'reupload', 'gone', 'legacy')),
  score       REAL,
  day_gap     INTEGER,
  evidence    JSONB NOT NULL DEFAULT '{}'::jsonb,
  previous    JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at  TIMESTAMPTZ,
  decided_by  TEXT
);
CREATE INDEX IF NOT EXISTS publication_matches_record ON publication_matches (record_id, created_at DESC);
CREATE INDEX IF NOT EXISTS publication_matches_status ON publication_matches (status, created_at DESC);
-- One open question per video and upload; one remembered "no" per pair.
CREATE UNIQUE INDEX IF NOT EXISTS publication_matches_one_review ON publication_matches (record_id, coalesce(video_id, '')) WHERE status = 'review';
CREATE UNIQUE INDEX IF NOT EXISTS publication_matches_one_reject ON publication_matches (record_id, coalesce(video_id, '')) WHERE status = 'rejected';
