-- What the backup tooling did (scripts/ops.ts), for Settings → Data & recovery:
-- when a backup was taken, its checksum and schema version, and — separately —
-- whether it was proven by restoring it into another database and comparing.
-- Never the backup's contents or where the file lives beyond its name.
CREATE TABLE IF NOT EXISTS backup_runs (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('backup', 'verify', 'rehearsal', 'restore', 'prune')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  ok            BOOLEAN NOT NULL DEFAULT false,
  label         TEXT NOT NULL DEFAULT '',
  file_name     TEXT,
  sha256        TEXT,
  bytes         BIGINT,
  encrypted     BOOLEAN NOT NULL DEFAULT false,
  key_id        TEXT,
  schema_last   TEXT,
  migrations    INTEGER,
  app_commit    TEXT,
  operator      TEXT NOT NULL DEFAULT '',
  detail        JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS backup_runs_kind ON backup_runs (kind, started_at DESC);
