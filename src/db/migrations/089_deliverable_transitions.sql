-- Sprint 03 S03-F07/F08: every deliverable state change goes through one
-- service (db/deliverables.ts transition()), recorded here, and each row
-- carries a version so two people can't overwrite each other's change.
-- Additive: existing rows start at version 1 with no recorded transitions.
ALTER TABLE deliverables ADD COLUMN IF NOT EXISTS row_version INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS deliverable_transitions (
  id             BIGSERIAL PRIMARY KEY,
  deliverable_id BIGINT NOT NULL REFERENCES deliverables(id) ON DELETE RESTRICT,
  from_state     TEXT NOT NULL,
  to_state       TEXT NOT NULL,
  action         TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  by_label       TEXT NOT NULL DEFAULT '',
  at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deliverable_transitions_by_deliverable ON deliverable_transitions (deliverable_id, at);
