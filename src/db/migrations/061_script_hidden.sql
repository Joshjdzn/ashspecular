-- Scripts removed from this board's Scripts tab (× on a row). The Scripts tab
-- reads Josh's board, which this one can't change: a removed script is hidden
-- here, and no longer counts as a video's delivered script, until restored.
CREATE TABLE IF NOT EXISTS script_hidden (
  script_id TEXT PRIMARY KEY,
  title     TEXT NOT NULL DEFAULT '',
  hidden_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
