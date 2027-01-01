-- Production OS (Sprint 02 §11, §13, §14, §16): deliverables with submitted
-- versions and reviews, deadline extension requests, review/QA templates,
-- and Shorts batches that individual Shorts belong to. All new tables plus
-- one nullable column; nothing existing changes and no history is invented.

CREATE TABLE IF NOT EXISTS deliverables (
  id             BIGSERIAL PRIMARY KEY,
  record_id      BIGINT REFERENCES records(id) ON DELETE CASCADE,
  short_item_id  BIGINT REFERENCES short_items(id) ON DELETE CASCADE,
  channel        TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('script', 'voiceover', 'illustration', 'first_cut', 'revision', 'thumbnail', 'final', 'short', 'other')),
  title          TEXT NOT NULL DEFAULT '',
  person_id      BIGINT REFERENCES people(id) ON DELETE SET NULL,
  due_at         TIMESTAMPTZ,
  state          TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'submitted', 'changes', 'approved', 'cancelled')),
  rank           INTEGER NOT NULL DEFAULT 0,
  created_by     TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deliverables_open ON deliverables (state, due_at) WHERE state IN ('open', 'submitted', 'changes');
CREATE INDEX IF NOT EXISTS deliverables_person ON deliverables (person_id) WHERE person_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS deliverables_record ON deliverables (record_id) WHERE record_id IS NOT NULL;

-- Each submission is a new version; nothing submitted is overwritten.
CREATE TABLE IF NOT EXISTS deliverable_versions (
  id              BIGSERIAL PRIMARY KEY,
  deliverable_id  BIGINT NOT NULL REFERENCES deliverables(id) ON DELETE CASCADE,
  version         INTEGER NOT NULL,
  link            TEXT NOT NULL DEFAULT '',
  note            TEXT NOT NULL DEFAULT '',
  submitted_by    TEXT NOT NULL DEFAULT '',
  submitted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  review          TEXT NOT NULL DEFAULT 'pending' CHECK (review IN ('pending', 'approved', 'changes')),
  feedback        TEXT NOT NULL DEFAULT '',
  checklist       JSONB,
  reviewed_by     TEXT,
  reviewed_at     TIMESTAMPTZ,
  UNIQUE (deliverable_id, version)
);

CREATE TABLE IF NOT EXISTS deliverable_extensions (
  id              BIGSERIAL PRIMARY KEY,
  deliverable_id  BIGINT NOT NULL REFERENCES deliverables(id) ON DELETE CASCADE,
  requested_due   TIMESTAMPTZ NOT NULL,
  previous_due    TIMESTAMPTZ,
  reason          TEXT NOT NULL DEFAULT '',
  state           TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'declined')),
  requested_by    TEXT NOT NULL DEFAULT '',
  decided_by      TEXT,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS deliverable_extensions_one_pending ON deliverable_extensions (deliverable_id) WHERE state = 'pending';

-- Review and QA checklists. A reviewer ticks them on a version; a failed
-- required item means "changes", never an automatic consequence for anyone.
CREATE TABLE IF NOT EXISTS review_templates (
  id          BIGSERIAL PRIMARY KEY,
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  applies_to  TEXT NOT NULL,
  items       TEXT[] NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ
);
INSERT INTO review_templates (slug, name, applies_to, items) VALUES
  ('script-stories', 'Stories script review', 'script', ARRAY['Hook lands in the first lines', 'Story beats in order, no gaps', 'Facts and names checked', 'Length fits the channel', 'Title and thumbnail idea agree with the script']),
  ('bits-script', 'Bits script', 'short', ARRAY['About 110 words', '13–15 panels planned', 'Artwork is hand-made: no AI imagery', 'Punchline in the last panel']),
  ('reading-short', 'Reading Short', 'short', ARRAY['Source credited', 'Reading is clear at normal speed', 'Captions match the narration']),
  ('qa-final', 'Final QA', 'final', ARRAY['Audio levels even, no clipping', 'No typos on screen', 'Music and assets licensed', 'End screen and pinned comment ready', 'Title, description and tags set'])
ON CONFLICT (slug) DO NOTHING;

-- Shorts batches: a planned run of Shorts for a channel. Individual Shorts
-- (short_items) can belong to one; the old daily batch record stays as it was.
CREATE TABLE IF NOT EXISTS short_batches (
  id          BIGSERIAL PRIMARY KEY,
  channel     TEXT NOT NULL,
  format      TEXT NOT NULL CHECK (format IN ('reading', 'bits', 'gaming', 'other')),
  title       TEXT NOT NULL DEFAULT '',
  target      INTEGER NOT NULL DEFAULT 0 CHECK (target >= 0 AND target <= 500),
  due_date    DATE,
  state       TEXT NOT NULL DEFAULT 'planned' CHECK (state IN ('planned', 'active', 'done', 'cancelled')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE short_items ADD COLUMN IF NOT EXISTS batch_id BIGINT REFERENCES short_batches(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS short_items_batch ON short_items (batch_id) WHERE batch_id IS NOT NULL;
