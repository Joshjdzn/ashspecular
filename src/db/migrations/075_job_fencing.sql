-- Job ownership (S02-F04): each run holds the lease with its own token (its
-- run id), so a stale worker — one that timed out or lost its lease — can't
-- renew, release or write as if it still owned the job. The outbox makes an
-- external send at-most-once: a send is recorded (by a stable key) before it
-- happens, so a retry or a second worker sees it and doesn't send again.
ALTER TABLE job_state ADD COLUMN IF NOT EXISTS lease_token BIGINT;
CREATE TABLE IF NOT EXISTS job_outbox (
  id          BIGSERIAL PRIMARY KEY,
  job         TEXT NOT NULL,
  key         TEXT NOT NULL,
  run_id      BIGINT,
  status      TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  detail      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  UNIQUE (job, key)
);
