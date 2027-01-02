-- The unified inbox (Sprint 02 §9, §32): items are worked out live from the
-- board's facts; only each person's "done" or "snoozed until" is stored, per
-- account and stable item key. Nothing existing changes.
CREATE TABLE IF NOT EXISTS inbox_state (
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  item_key    TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('done', 'snoozed')),
  until       TIMESTAMPTZ,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, item_key)
);
