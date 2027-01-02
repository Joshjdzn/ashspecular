-- Sprint 03: format checks recorded with each handed-in version (Bits: spoken
-- words, panels, AI imagery). Additive; existing versions have none.
ALTER TABLE deliverable_versions ADD COLUMN IF NOT EXISTS checks JSONB;
