-- Ecosystem Bridge synchronization safety (S02-F07..F09).
-- eco_records: one row per record a peer has told us about, with the
-- source's revision and a tombstone when deleted. An update applies only if
-- its revision is higher; a deleted record stays deleted against any older
-- message. eco_connections gains the approved peer origin (outbound calls go
-- nowhere else) and a throttled count of unauthenticated refusals (instead
-- of one audit row per bad request).
CREATE TABLE IF NOT EXISTS eco_records (
  connection_id BIGINT NOT NULL REFERENCES eco_connections(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  external_id   TEXT NOT NULL,
  revision      BIGINT NOT NULL,
  deleted       BOOLEAN NOT NULL DEFAULT false,
  message_id    TEXT NOT NULL,
  occurred_at   TIMESTAMPTZ,
  applied_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, kind, external_id)
);
ALTER TABLE eco_connections ADD COLUMN IF NOT EXISTS approved_origin TEXT;
ALTER TABLE eco_connections ADD COLUMN IF NOT EXISTS refused_count BIGINT NOT NULL DEFAULT 0;
ALTER TABLE eco_connections ADD COLUMN IF NOT EXISTS last_refused_at TIMESTAMPTZ;
ALTER TABLE eco_connections ADD COLUMN IF NOT EXISTS last_refused_reason TEXT;
ALTER TABLE eco_messages ADD COLUMN IF NOT EXISTS revision BIGINT;
ALTER TABLE eco_suggestions ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE availability_windows ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
