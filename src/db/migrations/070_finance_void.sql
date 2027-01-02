-- Finance entries are no longer destroyed when "deleted": the row, its splits
-- and (for an expense) its attachments' bytes are moved here first, in the
-- same transaction, so the original history survives and a void can be
-- restored with the same id. Live tables and every report keep working as
-- before (voided entries leave them, as deleted ones did).
CREATE TABLE IF NOT EXISTS fin_voided (
  id           BIGSERIAL PRIMARY KEY,
  entity       TEXT NOT NULL CHECK (entity IN ('expense', 'income', 'recurring', 'attachment')),
  entity_id    BIGINT NOT NULL,
  row_data     JSONB NOT NULL,
  children     JSONB NOT NULL DEFAULT '{}'::jsonb,
  voided_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_by    TEXT NOT NULL DEFAULT '',
  reason       TEXT,
  restored_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS fin_voided_entity ON fin_voided (entity, entity_id);

CREATE TABLE IF NOT EXISTS fin_voided_attachments (
  id           BIGSERIAL PRIMARY KEY,
  voided_id    BIGINT NOT NULL REFERENCES fin_voided(id) ON DELETE CASCADE,
  original_id  BIGINT NOT NULL,
  expense_id   BIGINT NOT NULL,
  filename     TEXT NOT NULL,
  mime         TEXT NOT NULL,
  size         INTEGER NOT NULL,
  data         BYTEA NOT NULL,
  created_at   TIMESTAMPTZ
);
