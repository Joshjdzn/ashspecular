-- Stable YouTube channel identity, so changing a board channel's link never
-- deletes its history (it used to DELETE every upload, and with them their
-- view history and compilation sources).
--
-- uploads.youtube_channel_id: the YouTube channel (UC…) each upload came
-- from. Filled here for existing uploads from the link they were read under
-- (until now a channel's uploads were always its current link's: the old
-- code deleted them whenever the link changed). Additive: no existing value
-- changes.
--
-- youtube_channel_identities: every YouTube channel a board channel has been
-- linked to, with when and its state — active (the current one), archived
-- (replaced by a genuinely different channel; its uploads are kept under an
-- archive label so they don't count as the new channel's), disconnected
-- (the link was cleared; history kept).
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS youtube_channel_id TEXT;
UPDATE uploads u SET youtube_channel_id = y.youtube_id
  FROM youtube_channels y
 WHERE u.channel = y.channel AND y.youtube_id IS NOT NULL AND u.youtube_channel_id IS NULL;
CREATE INDEX IF NOT EXISTS uploads_youtube_channel ON uploads (youtube_channel_id);

CREATE TABLE IF NOT EXISTS youtube_channel_identities (
  id             BIGSERIAL PRIMARY KEY,
  channel        TEXT NOT NULL,
  youtube_id     TEXT NOT NULL,
  title          TEXT,
  input          TEXT,
  status         TEXT NOT NULL CHECK (status IN ('active', 'archived', 'disconnected')),
  archive_label  TEXT,
  linked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at       TIMESTAMPTZ,
  note           TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS youtube_channel_identities_pair ON youtube_channel_identities (channel, youtube_id);
CREATE UNIQUE INDEX IF NOT EXISTS youtube_channel_identities_one_active ON youtube_channel_identities (channel) WHERE status = 'active';

INSERT INTO youtube_channel_identities (channel, youtube_id, title, input, status)
SELECT channel, youtube_id, title, input, 'active' FROM youtube_channels WHERE youtube_id IS NOT NULL
ON CONFLICT DO NOTHING;
