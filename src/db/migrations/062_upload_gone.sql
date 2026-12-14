-- A video that left its channel (made private, unlisted or deleted) after the
-- board saw it: off the board's pages (board = false) until it's public again.
-- gone_board keeps what board was, so it comes back exactly as it was.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS gone_at TIMESTAMPTZ;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS gone_board BOOLEAN;
