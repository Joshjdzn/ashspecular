-- Sprint 03 §10: Specular's script review, pass by pass (A–I). Each pass has
-- a reviewer and a stage (passes in the same stage run side by side; a later
-- stage waits for the earlier ones). Findings can block approval until
-- resolved. The script's text can be kept with a version for word counts and
-- comparison. Additive: nothing existing changes.
CREATE TABLE IF NOT EXISTS review_passes (
  id                 BIGSERIAL PRIMARY KEY,
  deliverable_id     BIGINT NOT NULL REFERENCES deliverables(id) ON DELETE RESTRICT,
  code               TEXT NOT NULL,
  label              TEXT NOT NULL,
  stage              INTEGER NOT NULL DEFAULT 1,
  reviewer_person_id BIGINT REFERENCES people(id) ON DELETE SET NULL,
  state              TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'skipped')),
  version            INTEGER,
  notes              TEXT NOT NULL DEFAULT '',
  completed_by       TEXT,
  completed_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (deliverable_id, code)
);
CREATE TABLE IF NOT EXISTS review_findings (
  id             BIGSERIAL PRIMARY KEY,
  deliverable_id BIGINT NOT NULL REFERENCES deliverables(id) ON DELETE RESTRICT,
  pass_code      TEXT NOT NULL,
  version        INTEGER,
  body           TEXT NOT NULL,
  blocking       BOOLEAN NOT NULL DEFAULT false,
  created_by     TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at    TIMESTAMPTZ,
  resolved_by    TEXT,
  resolution     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS review_findings_open ON review_findings (deliverable_id) WHERE resolved_at IS NULL;
ALTER TABLE deliverable_versions ADD COLUMN IF NOT EXISTS body TEXT;
