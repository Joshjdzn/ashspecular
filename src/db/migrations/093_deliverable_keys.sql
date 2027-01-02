-- Sprint 03 §9: deliverables made from a workflow template carry a stable
-- idempotency key (record:<id>:<kind>), so setting up a video's work twice,
-- or syncing existing records again, never makes duplicates. Additive:
-- existing deliverables have no key and are left alone.
ALTER TABLE deliverables ADD COLUMN IF NOT EXISTS idem_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS deliverables_idem_key ON deliverables (idem_key) WHERE idem_key IS NOT NULL;
