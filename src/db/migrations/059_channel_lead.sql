-- A channel's prep days, set in Settings → Channels: how long it takes to
-- assign one of its videos and get the script ready, before the VO work
-- starts. The production queue works each empty upload back by this, the VO
-- buffer and a narrator's turnaround. Null keeps the default (LEAD_BOUNDS).
ALTER TABLE channel_settings ADD COLUMN IF NOT EXISTS lead_days INTEGER;
