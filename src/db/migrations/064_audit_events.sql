-- The operational audit trail: one row per consequential change, by whom
-- (a person, an automation, an integration or the system), to what, with
-- redacted before/after values. Append-only: updates and deletes are refused
-- by a trigger, so history can be corrected only by adding a row that
-- reverses or corrects an earlier one.
CREATE TABLE IF NOT EXISTS audit_events (
  id             BIGSERIAL PRIMARY KEY,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_type     TEXT NOT NULL CHECK (actor_type IN ('human', 'automation', 'integration', 'system')),
  actor_id       BIGINT,
  actor_label    TEXT NOT NULL DEFAULT '',
  action         TEXT NOT NULL,
  entity_type    TEXT NOT NULL,
  entity_id      TEXT,
  before         JSONB,
  after          JSONB,
  correlation_id TEXT,
  source         TEXT NOT NULL DEFAULT '',
  reason         TEXT,
  result         TEXT NOT NULL DEFAULT 'ok' CHECK (result IN ('ok', 'failed', 'refused', 'dry-run')),
  related_id     BIGINT REFERENCES audit_events(id),
  reverses_id    BIGINT REFERENCES audit_events(id)
);
CREATE INDEX IF NOT EXISTS audit_events_at ON audit_events (at DESC);
CREATE INDEX IF NOT EXISTS audit_events_entity ON audit_events (entity_type, entity_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_events_actor ON audit_events (actor_type, actor_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_events_action ON audit_events (action, at DESC);

CREATE OR REPLACE FUNCTION audit_events_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_events_no_change ON audit_events;
CREATE TRIGGER audit_events_no_change BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION audit_events_append_only();
