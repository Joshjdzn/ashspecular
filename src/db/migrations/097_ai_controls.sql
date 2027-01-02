-- Sprint 03 S03-F14: atomic AI usage counting. One row per key per day
-- (an account's assistant use, or 'global'); a request reserves its place
-- with a single conditional upsert, so concurrent requests can't pass the cap.
CREATE TABLE IF NOT EXISTS ai_usage_day (
  key   TEXT NOT NULL,
  day   DATE NOT NULL,
  used  INTEGER NOT NULL DEFAULT 0 CHECK (used >= 0),
  PRIMARY KEY (key, day)
);
