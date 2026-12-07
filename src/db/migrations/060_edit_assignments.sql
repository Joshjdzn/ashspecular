-- Who's editing each video, once its VO is in: the production queue's
-- "Assign video" step. One row a video; the editor's name as typed (editors
-- aren't on the board as people yet).
CREATE TABLE IF NOT EXISTS edit_assignments (
  record_id   BIGINT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  editor      TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only VOs finished from now on are asked for an editor: videos done before
-- this was tracked were handed to editors in Discord already.
INSERT INTO app_settings (key, value, secret) VALUES ('edit_tracking_since', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), false)
ON CONFLICT (key) DO NOTHING;
