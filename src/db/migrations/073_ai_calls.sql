-- One row per Claude call, for usage visibility: what it was for, the model,
-- tokens, and whether it worked. Never the prompt or the answer.
CREATE TABLE IF NOT EXISTS ai_calls (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  what        TEXT NOT NULL DEFAULT '',
  model       TEXT NOT NULL DEFAULT '',
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  ok          BOOLEAN NOT NULL,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS ai_calls_at ON ai_calls (at DESC);
