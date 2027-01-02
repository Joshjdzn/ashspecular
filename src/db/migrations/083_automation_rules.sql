-- Automation rules (Sprint 02 §29): "when this is true for this long, tell
-- these people". A rule starts off and in dry run; the only action is an
-- in-app notice in the Inbox, never a message outside the board, a payment,
-- or a change to anyone's work or standing. Each rule fires once per event
-- (UNIQUE rule_id, event_key), so re-runs and restarts don't repeat it.
CREATE TABLE IF NOT EXISTS automation_rules (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  trigger     TEXT NOT NULL CHECK (trigger IN ('deliverable_overdue', 'review_waiting', 'extension_waiting', 'invoice_waiting', 'shorts_reserve_low')),
  threshold   INTEGER NOT NULL DEFAULT 24 CHECK (threshold >= 0 AND threshold <= 10000),
  notify      TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT false,
  dry_run     BOOLEAN NOT NULL DEFAULT true,
  created_by  TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS automation_rule_runs (
  id          BIGSERIAL PRIMARY KEY,
  rule_id     BIGINT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  event_key   TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('dry_run', 'notified')),
  title       TEXT NOT NULL,
  href        TEXT NOT NULL DEFAULT '',
  channel     TEXT,
  fired_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (rule_id, event_key)
);
CREATE INDEX IF NOT EXISTS automation_rule_runs_recent ON automation_rule_runs (fired_at DESC);
