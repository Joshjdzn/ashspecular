-- Data protection and business continuity (Sprint 03): a catalog of every
-- backup the board knows about (local file, its checks, its off-site copy,
-- and when retention moved it aside), and a journal of what the protection
-- jobs did (backups, checks, external copies, restore tests, pruning, deploy
-- checks, guarded migrations, alerts; vault_at: a copy is also kept in the
-- separate specular_backup_vault database on the same server, which outlives
-- a redeploy without a volume). Names, checksums and outcomes only:
-- never a backup's contents, a credential or a storage key's secret.
-- Additive; backup_runs stays as the toolkit's own journal.
CREATE TABLE IF NOT EXISTS backup_catalog (
  id             BIGSERIAL PRIMARY KEY,
  file           TEXT NOT NULL UNIQUE,
  meta_file      TEXT NOT NULL,
  inventory_file TEXT NOT NULL,
  tier           TEXT NOT NULL CHECK (tier IN ('daily', 'weekly', 'monthly', 'pre-migration', 'pre-deploy', 'manual')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  bytes          BIGINT NOT NULL DEFAULT 0,
  sha256         TEXT NOT NULL,
  encrypted      BOOLEAN NOT NULL DEFAULT false,
  key_id         TEXT,
  schema_last    TEXT,
  migrations     INTEGER,
  app_commit     TEXT,
  tables         INTEGER,
  row_count      BIGINT,
  pinned         BOOLEAN NOT NULL DEFAULT false,
  pin_reason     TEXT NOT NULL DEFAULT '',
  checked_at     TIMESTAMPTZ,
  check_ok       BOOLEAN,
  rehearsed_at   TIMESTAMPTZ,
  rehearsal_ok   BOOLEAN,
  external_key   TEXT,
  external_at    TIMESTAMPTZ,
  external_bytes BIGINT,
  external_error TEXT,
  external_removed_at TIMESTAMPTZ,
  vault_at       TIMESTAMPTZ,
  removed_at     TIMESTAMPTZ,
  removed_reason TEXT
);
CREATE INDEX IF NOT EXISTS backup_catalog_created ON backup_catalog (created_at DESC);

CREATE TABLE IF NOT EXISTS protection_events (
  id         BIGSERIAL PRIMARY KEY,
  at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind       TEXT NOT NULL CHECK (kind IN ('backup', 'check', 'external', 'restore_test', 'prune', 'deploy_check', 'migration', 'recovery', 'alert', 'config', 'vault')),
  ok         BOOLEAN NOT NULL,
  summary    TEXT NOT NULL DEFAULT '',
  catalog_id BIGINT REFERENCES backup_catalog (id) ON DELETE SET NULL,
  app_commit TEXT,
  actor      TEXT NOT NULL DEFAULT 'system',
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS protection_events_kind ON protection_events (kind, at DESC);
