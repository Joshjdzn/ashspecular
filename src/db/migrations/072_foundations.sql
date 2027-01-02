-- Foundations: availability, production policies, individual Shorts, and the
-- Ecosystem Bridge. All new tables; nothing existing changes.

-- When someone can't work (or works). Only the scheduling facts: no reasons.
-- person_id NULL means the owner. source says where it came from; confidence
-- whether it's confirmed.
CREATE TABLE IF NOT EXISTS availability_windows (
  id            BIGSERIAL PRIMARY KEY,
  person_id     BIGINT REFERENCES people(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('time_off', 'unavailable', 'working_hours')),
  starts_on     DATE NOT NULL,
  ends_on       DATE NOT NULL,
  start_time    TIME,
  end_time      TIME,
  weekdays      SMALLINT[],
  source        TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ash-hq', 'import')),
  confidence    TEXT NOT NULL DEFAULT 'confirmed' CHECK (confidence IN ('confirmed', 'tentative')),
  external_id   TEXT,
  connection_id BIGINT,
  note          TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS availability_windows_span ON availability_windows (starts_on, ends_on);
CREATE UNIQUE INDEX IF NOT EXISTS availability_windows_external ON availability_windows (connection_id, external_id) WHERE external_id IS NOT NULL;

-- Production policies, most specific scope wins, each with the day it takes
-- effect (and optionally ends). Past deadlines are never recomputed from a
-- later policy: policies apply to what's scheduled on or after their date.
CREATE TABLE IF NOT EXISTS production_policies (
  id             BIGSERIAL PRIMARY KEY,
  scope          TEXT NOT NULL CHECK (scope IN ('studio', 'category', 'channel', 'person')),
  scope_key      TEXT NOT NULL DEFAULT '',
  key            TEXT NOT NULL,
  value          JSONB NOT NULL,
  effective_from DATE NOT NULL,
  effective_to   DATE,
  note           TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS production_policies_lookup ON production_policies (key, scope, scope_key, effective_from DESC);

-- Individual Shorts inside a day's batch (the batch record stays the parent
-- and its aggregate counts stay as they are; no individual rows are invented
-- for history).
CREATE TABLE IF NOT EXISTS short_items (
  id             BIGSERIAL PRIMARY KEY,
  batch_record_id BIGINT REFERENCES records(id) ON DELETE SET NULL,
  channel        TEXT NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  state          TEXT NOT NULL CHECK (state IN ('idea', 'script', 'asset', 'illustration', 'editing', 'qa', 'ready', 'assigned', 'posted', 'unsuitable')),
  slot_date      DATE,
  video_id       TEXT,
  note           TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS short_items_channel ON short_items (channel, state);
CREATE UNIQUE INDEX IF NOT EXISTS short_items_video ON short_items (video_id) WHERE video_id IS NOT NULL;

-- Ecosystem Bridge: connections to Ash HQ and Entertainment OS. Every
-- connection starts disabled; live traffic also needs ECOSYSTEM_BRIDGE_LIVE=on.
-- Credentials are stored sealed (crypto.ts); the owner sees the secret once.
CREATE TABLE IF NOT EXISTS eco_connections (
  id                 BIGSERIAL PRIMARY KEY,
  peer               TEXT NOT NULL CHECK (peer IN ('ash-hq', 'entertainment-os')),
  label              TEXT NOT NULL DEFAULT '',
  status             TEXT NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled', 'active', 'paused', 'revoked')),
  scopes             TEXT[] NOT NULL DEFAULT '{}',
  base_url           TEXT,
  key_id             TEXT,
  secret_sealed      TEXT,
  credential_version INTEGER NOT NULL DEFAULT 0,
  protocol_version   TEXT NOT NULL DEFAULT 'provisional-0',
  cursor_out         TEXT,
  cursor_in          TEXT,
  last_sync_at       TIMESTAMPTZ,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (peer)
);
CREATE TABLE IF NOT EXISTS eco_messages (
  id             BIGSERIAL PRIMARY KEY,
  connection_id  BIGINT NOT NULL REFERENCES eco_connections(id) ON DELETE CASCADE,
  direction      TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  message_id     TEXT NOT NULL,
  kind           TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('accepted', 'rejected', 'duplicate', 'sent', 'failed', 'stale')),
  reason         TEXT,
  occurred_at    TIMESTAMPTZ,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  summary        JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (connection_id, direction, message_id)
);
CREATE TABLE IF NOT EXISTS eco_nonces (
  connection_id  BIGINT NOT NULL REFERENCES eco_connections(id) ON DELETE CASCADE,
  nonce          TEXT NOT NULL,
  seen_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, nonce)
);
-- Research suggestions from Entertainment OS, waiting for a person to accept.
CREATE TABLE IF NOT EXISTS eco_suggestions (
  id             BIGSERIAL PRIMARY KEY,
  connection_id  BIGINT REFERENCES eco_connections(id) ON DELETE SET NULL,
  external_id    TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('franchise', 'release', 'topic', 'observation')),
  title          TEXT NOT NULL,
  body           TEXT NOT NULL DEFAULT '',
  source_url     TEXT,
  status         TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'accepted', 'dismissed')),
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at     TIMESTAMPTZ,
  UNIQUE (connection_id, external_id)
);
