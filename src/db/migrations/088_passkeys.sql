-- Sprint 03 §7: passkeys (WebAuthn). Additive. A passkey signs a person in
-- with their device's lock (face, fingerprint or PIN), which counts as
-- two-step. Challenges are single-use and expire after five minutes.
CREATE TABLE IF NOT EXISTS account_passkeys (
  id            BIGSERIAL PRIMARY KEY,
  account_id    BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key    BYTEA NOT NULL,
  counter       BIGINT NOT NULL DEFAULT 0,
  transports    TEXT[] NOT NULL DEFAULT '{}',
  label         TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS account_passkeys_account ON account_passkeys (account_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS webauthn_challenges (
  token_hash  TEXT PRIMARY KEY,
  account_id  BIGINT REFERENCES accounts(id) ON DELETE CASCADE,
  purpose     TEXT NOT NULL CHECK (purpose IN ('register', 'signin')),
  challenge   TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL
);
