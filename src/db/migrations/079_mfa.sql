-- Strong authentication (S02-F10 and §6): TOTP multi-factor sign-in with
-- one-time recovery codes. The secret is sealed like other credentials
-- (crypto.ts); recovery codes are stored only as hashes. mfa_last_step makes
-- each code single-use. Sessions remember whether MFA was used.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS mfa_secret_sealed TEXT;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS mfa_pending_sealed TEXT;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMPTZ;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS mfa BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS account_recovery_codes (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at     TIMESTAMPTZ,
  UNIQUE (account_id, code_hash)
);
-- Temporary access: a grant that ends by itself.
CREATE TABLE IF NOT EXISTS access_grants (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  permission  TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  reason      TEXT NOT NULL DEFAULT '',
  created_by  TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS access_grants_live ON access_grants (account_id) WHERE revoked_at IS NULL;
