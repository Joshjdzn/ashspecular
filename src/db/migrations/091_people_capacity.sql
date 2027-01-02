-- Sprint 03 §14/§16: each person's own daily capacity (effort units; NULL
-- uses the studio's) and whether they're taking new work. Additive: existing
-- people keep the studio capacity and stay open to work.
ALTER TABLE people ADD COLUMN IF NOT EXISTS daily_capacity NUMERIC(4,1);
ALTER TABLE people ADD COLUMN IF NOT EXISTS accepting_work BOOLEAN NOT NULL DEFAULT true;
