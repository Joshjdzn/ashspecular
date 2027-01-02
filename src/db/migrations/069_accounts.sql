-- Individual identities. Additive: the shared password keeps working (it signs
-- in as the owner account, created on first use), so nobody is locked out.
--
-- people       a person the studio works with, with or without a login. Seeded
--              one-to-one from fin_people (narrators, contractors): never merged
--              by name. Free-text names elsewhere stay as they are; linking them
--              to a person is a reviewed step (person_aliases).
-- accounts     a login. Role is a preset of permissions; grants/denies adjust it;
--              channels (null = all) restrict production access.
-- sessions     one row per signed-in browser: only a hash of the cookie's token.
-- invitations  one-time links the owner creates and shares by hand (the board
--              sends no email). Accepting one leaves the account awaiting the
--              owner's activation.
-- password_resets  one-time links the owner creates for a person.
CREATE TABLE IF NOT EXISTS people (
  id            BIGSERIAL PRIMARY KEY,
  display_name  TEXT NOT NULL,
  roles         TEXT[] NOT NULL DEFAULT '{}',
  departments   TEXT[] NOT NULL DEFAULT '{}',
  channels      TEXT[] NOT NULL DEFAULT '{}',
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'archived')),
  fin_person_id BIGINT UNIQUE REFERENCES fin_people(id) ON DELETE SET NULL,
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO people (display_name, fin_person_id, roles, status)
SELECT p.name, p.id,
       CASE WHEN EXISTS (SELECT 1 FROM narrator_profiles n WHERE n.person_id = p.id) THEN ARRAY['narrator'] ELSE ARRAY[]::text[] END,
       'active'
  FROM fin_people p
 WHERE NOT EXISTS (SELECT 1 FROM people x WHERE x.fin_person_id = p.id);

-- A free-text name seen in the records (an editor, an assignee) and the person it
-- is, once someone has decided. Unlinked ones form the reconciliation queue.
CREATE TABLE IF NOT EXISTS person_aliases (
  id          BIGSERIAL PRIMARY KEY,
  alias       TEXT NOT NULL,
  source      TEXT NOT NULL,
  person_id   BIGINT REFERENCES people(id) ON DELETE SET NULL,
  decided_at  TIMESTAMPTZ,
  decided_by  TEXT,
  UNIQUE (alias, source)
);

CREATE TABLE IF NOT EXISTS accounts (
  id                  BIGSERIAL PRIMARY KEY,
  email               TEXT UNIQUE,
  display_name        TEXT NOT NULL,
  role                TEXT NOT NULL,
  grants              TEXT[] NOT NULL DEFAULT '{}',
  denies              TEXT[] NOT NULL DEFAULT '{}',
  channels            TEXT[],
  status              TEXT NOT NULL CHECK (status IN ('pending', 'active', 'suspended', 'deactivated')),
  is_owner            BOOLEAN NOT NULL DEFAULT false,
  person_id           BIGINT REFERENCES people(id) ON DELETE SET NULL,
  password_hash       TEXT,
  password_salt       TEXT,
  password_changed_at TIMESTAMPTZ,
  failed_logins       INTEGER NOT NULL DEFAULT 0,
  locked_until        TIMESTAMPTZ,
  last_login_at       TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by          BIGINT REFERENCES accounts(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_one_owner ON accounts (is_owner) WHERE is_owner;

CREATE TABLE IF NOT EXISTS sessions (
  id            BIGSERIAL PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  account_id    BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  ip            TEXT,
  user_agent    TEXT
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id, revoked_at);

CREATE TABLE IF NOT EXISTS invitations (
  id           BIGSERIAL PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  email        TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  role         TEXT NOT NULL,
  channels     TEXT[],
  person_id    BIGINT REFERENCES people(id) ON DELETE SET NULL,
  created_by   BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  accepted_at  TIMESTAMPTZ,
  account_id   BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  revoked_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS password_resets (
  id          BIGSERIAL PRIMARY KEY,
  token_hash  TEXT NOT NULL UNIQUE,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_by  BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
