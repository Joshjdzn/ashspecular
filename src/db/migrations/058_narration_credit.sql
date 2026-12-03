-- How a narrator is credited in a video's pinned comment ("@handle", a name
-- or a link). Empty: their name from Finance's People.
ALTER TABLE narrator_profiles ADD COLUMN IF NOT EXISTS credit TEXT NOT NULL DEFAULT '';
