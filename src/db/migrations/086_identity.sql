-- Sprint 03 identity (§7). Additive.
-- How each sign-in began: 'shared' (the studio password), 'password',
-- 'mfa'; sessions from before this migration are 'unknown' (they may have
-- come from the shared password). reauth_at: the last time the person proved
-- who they are, for sensitive actions.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE sessions ALTER COLUMN origin SET DEFAULT 'password';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS reauth_at TIMESTAMPTZ;
-- Custom roles: a named set of permissions applied to accounts as grants
-- (the existing permission model), kept in step when the role changes.
CREATE TABLE IF NOT EXISTS custom_roles (
  id          BIGSERIAL PRIMARY KEY,
  label       TEXT NOT NULL UNIQUE,
  permissions TEXT[] NOT NULL DEFAULT '{}',
  created_by  TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ
);
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS custom_role_id BIGINT REFERENCES custom_roles(id) ON DELETE SET NULL;
-- Permission reviews: when someone last confirmed this account's access is right.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
