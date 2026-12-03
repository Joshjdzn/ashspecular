-- Voiceover delegation: who records each Stories video's VO — Ash, or a
-- narrator — and where a narrator's VO is on its way to done.
--
-- Nothing here changes a video. With no rows in these tables every VO is
-- Ash's, exactly as before; the Narration page's set-up adds the rows.

-- Each Stories channel's narration. No row: Personal (Ash records it), as
-- before. Delegated with a primary narrator is "assigned", without one
-- "unassigned" — worked out, never stored, so the two can't disagree. Keyed
-- by the channel's name like channel_pauses, so a rename moves it
-- (NAME_COLUMNS in db/channelsettings.ts).
CREATE TABLE IF NOT EXISTS channel_narration (
  channel      TEXT PRIMARY KEY,
  mode         TEXT NOT NULL DEFAULT 'personal' CHECK (mode IN ('personal', 'delegated')),
  primary_id   BIGINT REFERENCES fin_people(id) ON DELETE SET NULL,
  backup_id    BIGINT REFERENCES fin_people(id) ON DELETE SET NULL,
  -- When the primary narrator was confirmed and activated for the channel.
  activated_at TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A narrator is a person on Finance's People list (name, notes, active, pay)
-- with what narration needs on top.
CREATE TABLE IF NOT EXISTS narrator_profiles (
  person_id       BIGINT PRIMARY KEY REFERENCES fin_people(id) ON DELETE CASCADE,
  stage           TEXT NOT NULL DEFAULT 'candidate'
                    CHECK (stage IN ('candidate', 'trial', 'trial_submitted', 'trial_review', 'approved', 'active', 'on_hold', 'inactive')),
  contact         TEXT NOT NULL DEFAULT '',
  turnaround_days INTEGER CHECK (turnaround_days BETWEEN 0 AND 60),
  availability    TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One Stories video's VO, once anything about who records it has been
-- decided: an override, a narrator, a step along the way. The video's own
-- record keeps its deadlines and status; this never duplicates them.
CREATE TABLE IF NOT EXISTS vo_assignments (
  record_id          BIGINT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  -- This video against its channel's setting: 'personal' Ash records it, 'delegated' a narrator does.
  override           TEXT CHECK (override IN ('personal', 'delegated')),
  narrator_id        BIGINT REFERENCES fin_people(id) ON DELETE SET NULL,
  state              TEXT NOT NULL DEFAULT 'unassigned'
                       CHECK (state IN ('unassigned', 'assigned', 'recording', 'submitted', 'revisions', 'approved')),
  -- A paid trial: approving it never makes the narrator a channel's own.
  trial              BOOLEAN NOT NULL DEFAULT false,
  -- The script approved for recording (received isn't the same as ready).
  script_ok_at       TIMESTAMPTZ,
  assigned_at        TIMESTAMPTZ,
  submitted_at       TIMESTAMPTZ,
  approved_at        TIMESTAMPTZ,
  submission_url     TEXT,
  -- What this VO pays, fixed when it was assigned: a later rate change leaves it alone.
  compensation_cents BIGINT CHECK (compensation_cents >= 0),
  revision_notes     TEXT NOT NULL DEFAULT '',
  notes              TEXT NOT NULL DEFAULT '',
  -- The optional practice clip before a full trial recording.
  practice_state     TEXT CHECK (practice_state IN ('requested', 'submitted', 'changes', 'approved')),
  practice_url       TEXT,
  practice_notes     TEXT NOT NULL DEFAULT '',
  -- The one expense its approval logged: never a second.
  expense_id         BIGINT REFERENCES fin_expenses(id) ON DELETE SET NULL,
  -- The audience comment confirmed posted and pinned.
  comment_pinned_at  TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS vo_assignments_expense ON vo_assignments (expense_id) WHERE expense_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS vo_assignments_narrator ON vo_assignments (narrator_id, state);

-- Everything that happened to a video's VO, oldest first, kept for good:
-- the assignment history, and what the narrator numbers are counted from.
CREATE TABLE IF NOT EXISTS vo_events (
  id          BIGSERIAL PRIMARY KEY,
  record_id   BIGINT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind        TEXT NOT NULL,
  from_state  TEXT,
  to_state    TEXT,
  narrator_id BIGINT REFERENCES fin_people(id) ON DELETE SET NULL,
  note        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS vo_events_record ON vo_events (record_id, at);

-- Whose VO a video is: 'ash', 'narrator', or null when it isn't a Stories
-- video's VO at all (Movies, Gaming, the daily batches, revisions). In order:
--   the video's own override;
--   a narrator on it — a VO once given to someone stays theirs in the history;
--   done or removed already — Ash's, so nothing finished is reattributed;
--   its channel's setting (no row: Personal).
-- web/narration.ts holds the same rule for the set-up preview; a test checks
-- the two agree.
CREATE OR REPLACE FUNCTION vo_owner(rid BIGINT, cat TEXT, ch TEXT, st TEXT, k TEXT, batch INTEGER) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN cat IS DISTINCT FROM 'stories' OR batch IS NOT NULL OR k = 'review' THEN NULL
    ELSE COALESCE(
      (SELECT CASE WHEN a.override = 'personal' THEN 'ash'
                   WHEN a.override = 'delegated' OR a.narrator_id IS NOT NULL THEN 'narrator' END
         FROM vo_assignments a WHERE a.record_id = rid),
      CASE WHEN st <> 'open' THEN 'ash' END,
      (SELECT CASE WHEN n.mode = 'delegated' THEN 'narrator' END FROM channel_narration n WHERE n.channel = ch),
      'ash')
  END
$$;

-- Where a video's VO is along the way, when it has a row.
CREATE OR REPLACE FUNCTION vo_state(rid BIGINT) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT state FROM vo_assignments WHERE record_id = rid
$$;

-- Who has a video's VO, by name, when a narrator does.
CREATE OR REPLACE FUNCTION vo_narrator(rid BIGINT) RETURNS TEXT
LANGUAGE sql STABLE AS $$
  SELECT p.name FROM vo_assignments a JOIN fin_people p ON p.id = a.narrator_id WHERE a.record_id = rid
$$;
