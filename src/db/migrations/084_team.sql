-- Team operating system (Sprint 02 §15, §17, §18, §19, §27): knowledge and
-- policies, goals, internal cases, and hiring. All new tables.
--
-- Cases record what happened and what was agreed. The board never issues a
-- strike, suspends anyone, ends a contract or changes pay by itself: an
-- outcome is something a person decided and typed in.

CREATE TABLE IF NOT EXISTS knowledge_articles (
  id           BIGSERIAL PRIMARY KEY,
  slug         TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL DEFAULT '',
  kind         TEXT NOT NULL DEFAULT 'guide' CHECK (kind IN ('guide', 'policy', 'template')),
  audience     TEXT NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'managers')),
  version      INTEGER NOT NULL DEFAULT 1,
  published    BOOLEAN NOT NULL DEFAULT false,
  updated_by   TEXT NOT NULL DEFAULT '',
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Every saved version is kept: policies change, and what applied when matters.
CREATE TABLE IF NOT EXISTS knowledge_versions (
  article_id   BIGINT NOT NULL REFERENCES knowledge_articles(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  saved_by     TEXT NOT NULL DEFAULT '',
  saved_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (article_id, version)
);
CREATE TABLE IF NOT EXISTS knowledge_acks (
  article_id   BIGINT NOT NULL REFERENCES knowledge_articles(id) ON DELETE CASCADE,
  account_id   BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  acked_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (article_id, account_id, version)
);

CREATE TABLE IF NOT EXISTS goals (
  id           BIGSERIAL PRIMARY KEY,
  title        TEXT NOT NULL,
  metric       TEXT NOT NULL CHECK (metric IN ('monthly_revenue', 'uploads_month', 'deliverables_on_time', 'shorts_ready', 'manual')),
  target       NUMERIC NOT NULL CHECK (target >= 0),
  manual_value NUMERIC,
  due_date     DATE,
  owner_label  TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'done', 'dropped')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS team_cases (
  id           BIGSERIAL PRIMARY KEY,
  person_id    BIGINT REFERENCES people(id) ON DELETE SET NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('quality', 'deadline', 'conduct', 'support', 'other')),
  summary      TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'withdrawn')),
  outcome      TEXT NOT NULL DEFAULT '',
  opened_by    TEXT NOT NULL DEFAULT '',
  opened_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_by  TEXT,
  resolved_at  TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS team_case_notes (
  id           BIGSERIAL PRIMARY KEY,
  case_id      BIGINT NOT NULL REFERENCES team_cases(id) ON DELETE CASCADE,
  note         TEXT NOT NULL,
  by_label     TEXT NOT NULL DEFAULT '',
  at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hiring_candidates (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT '',
  stage        TEXT NOT NULL DEFAULT 'applied' CHECK (stage IN ('applied', 'screening', 'trial', 'offer', 'hired', 'declined', 'withdrawn')),
  portfolio    TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  trial_deliverable_id BIGINT REFERENCES deliverables(id) ON DELETE SET NULL,
  updated_by   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
