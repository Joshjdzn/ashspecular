-- The release gate (Sprint 02). db_identity marks a database as protected
-- (production or a staging copy): once marked, no ordinary start migrates it,
-- whatever its environment label says. release_runs records each guarded
-- migration with the preservation manifest that authorised it.
CREATE TABLE IF NOT EXISTS db_identity (
  id         UUID PRIMARY KEY,
  role       TEXT NOT NULL CHECK (role IN ('production', 'staging', 'rehearsal', 'local')),
  marked_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  marked_by  TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS release_runs (
  id            BIGSERIAL PRIMARY KEY,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  manifest_sha  TEXT NOT NULL,
  target_commit TEXT,
  migrations    TEXT[] NOT NULL DEFAULT '{}',
  result        TEXT NOT NULL CHECK (result IN ('running', 'preserved', 'problems', 'failed')),
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb,
  operator      TEXT NOT NULL DEFAULT ''
);
