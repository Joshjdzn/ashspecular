-- Sprint 03 S03-F12: named growth scenarios (the simulation's inputs only).
-- Saving one never changes real records. Additive.
CREATE TABLE IF NOT EXISTS fin_scenarios (
  id         BIGSERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  inputs     JSONB NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ
);
