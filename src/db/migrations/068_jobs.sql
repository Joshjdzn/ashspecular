-- Background job coordination without a queue service: one row per job with
-- its lease (only the instance holding an unexpired lease runs it), pause
-- state and last outcome; one row per run, for the Automation Centre.
-- A crashed instance's lease simply expires and the next claim takes over,
-- marking the run it left as abandoned.
CREATE TABLE IF NOT EXISTS job_state (
  name                 TEXT PRIMARY KEY,
  paused               BOOLEAN NOT NULL DEFAULT false,
  paused_at            TIMESTAMPTZ,
  paused_by            TEXT,
  lease_owner          TEXT,
  lease_until          TIMESTAMPTZ,
  running_run_id       BIGINT,
  last_started_at      TIMESTAMPTZ,
  last_finished_at     TIMESTAMPTZ,
  last_ok_at           TIMESTAMPTZ,
  last_status          TEXT,
  last_error           TEXT,
  last_duration_ms     INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  alert_after_failures INTEGER NOT NULL DEFAULT 3,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS job_runs (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  trigger     TEXT NOT NULL CHECK (trigger IN ('schedule', 'boot', 'manual', 'dry-run')),
  instance    TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  status      TEXT NOT NULL CHECK (status IN ('running', 'ok', 'failed', 'timeout', 'abandoned', 'skipped')),
  summary     TEXT,
  error       TEXT,
  duration_ms INTEGER,
  actor       TEXT
);
CREATE INDEX IF NOT EXISTS job_runs_name ON job_runs (name, started_at DESC);
CREATE INDEX IF NOT EXISTS job_runs_status ON job_runs (status, started_at DESC);
