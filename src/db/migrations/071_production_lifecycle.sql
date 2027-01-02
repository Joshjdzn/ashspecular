-- Production milestones beyond "given to an editor". Only explicitly tracked
-- steps are stored here; everything the board already knew (scripts, VO
-- states, editor assignments, uploads, publication matches) is read from where
-- it lives and shown as known history or inference — never copied in as if it
-- had been tracked, and no row is created for old videos, so nothing old
-- suddenly shows as overdue.
CREATE TABLE IF NOT EXISTS record_milestones (
  record_id   BIGINT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  milestone   TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('pending', 'active', 'done', 'blocked', 'skipped')),
  assignee    TEXT,
  person_id   BIGINT REFERENCES people(id) ON DELETE SET NULL,
  due_at      TIMESTAMPTZ,
  done_at     TIMESTAMPTZ,
  note        TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (record_id, milestone)
);
CREATE INDEX IF NOT EXISTS record_milestones_open ON record_milestones (milestone, state) WHERE state IN ('pending', 'active', 'blocked');

-- The studio's script review stages (A–I), per video; any stage can be skipped.
CREATE TABLE IF NOT EXISTS script_review_stages (
  record_id   BIGINT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL CHECK (stage IN ('A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I')),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'passed', 'changes', 'skipped')),
  note        TEXT NOT NULL DEFAULT '',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (record_id, stage)
);
