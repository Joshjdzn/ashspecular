-- Voice Intelligence: spoken business updates, meeting recaps and daily
-- recaps, transcribed on the device, analysed by Claude into proposals the
-- author reviews. A recording belongs to whoever made it. The transcript
-- and any kept audio are stored here (audio sealed with the data key), so
-- they're in every backup and deleted with the recording. A proposal is only
-- a suggestion until someone with the right permission approves it.
CREATE TABLE IF NOT EXISTS voice_recordings (
  id                BIGSERIAL PRIMARY KEY,
  account_id        BIGINT REFERENCES accounts (id) ON DELETE SET NULL,
  author            TEXT NOT NULL,
  mode              TEXT NOT NULL DEFAULT 'update' CHECK (mode IN ('update', 'meeting', 'recap')),
  context_path      TEXT,
  context_kind      TEXT CHECK (context_kind IN ('video', 'channel', 'person', 'area')),
  context_ref       TEXT,
  context_label     TEXT,
  duration_ms       INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  transcript        TEXT NOT NULL DEFAULT '',
  transcript_source TEXT NOT NULL DEFAULT 'device' CHECK (transcript_source IN ('device', 'typed', 'imported', 'edited')),
  others_consented  BOOLEAN NOT NULL DEFAULT false,
  status            TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'analysing', 'analysed', 'failed')),
  summary           TEXT NOT NULL DEFAULT '',
  analysis          JSONB NOT NULL DEFAULT '{}'::jsonb,
  analysis_error    TEXT,
  analysed_at       TIMESTAMPTZ,
  audio_sealed      TEXT,
  audio_type        TEXT,
  audio_bytes       INTEGER,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_recordings_account ON voice_recordings (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_recordings_created ON voice_recordings (created_at DESC);

CREATE TABLE IF NOT EXISTS voice_proposals (
  id            BIGSERIAL PRIMARY KEY,
  recording_id  BIGINT NOT NULL REFERENCES voice_recordings (id) ON DELETE CASCADE,
  position      INTEGER NOT NULL DEFAULT 0,
  kind          TEXT NOT NULL,
  certainty     TEXT NOT NULL CHECK (certainty IN ('observation', 'idea', 'decision', 'instruction')),
  department    TEXT NOT NULL DEFAULT 'operations',
  risk          TEXT NOT NULL CHECK (risk IN ('low', 'normal', 'restricted')),
  title         TEXT NOT NULL,
  detail        TEXT NOT NULL DEFAULT '',
  people        TEXT[] NOT NULL DEFAULT '{}',
  channel       TEXT,
  record_id     BIGINT REFERENCES records (id) ON DELETE SET NULL,
  duplicate_of  TEXT,
  due           DATE,
  ambiguity     TEXT,
  status        TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'dismissed', 'undone')),
  outcome       TEXT,
  target_kind   TEXT,
  target_id     TEXT,
  undo          JSONB,
  decided_by    TEXT,
  decided_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_proposals_recording ON voice_proposals (recording_id, position);
CREATE INDEX IF NOT EXISTS voice_proposals_status ON voice_proposals (status, created_at DESC);
