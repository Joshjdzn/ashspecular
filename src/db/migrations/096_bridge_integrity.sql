-- Sprint 03 S03-F15: bridge ledger integrity. Additive.
-- payload_sha: a fingerprint of each inbound message's payload, so a message
-- ID reused with a different payload is refused instead of taken as a retry.
-- retention: what happens to imported data when the connection is revoked or
-- a scope is removed ('archive' by default: kept, marked, no longer used).
ALTER TABLE eco_messages ADD COLUMN IF NOT EXISTS payload_sha TEXT;
ALTER TABLE eco_connections ADD COLUMN IF NOT EXISTS retention TEXT NOT NULL DEFAULT 'archive' CHECK (retention IN ('keep', 'archive', 'remove'));
CREATE INDEX IF NOT EXISTS eco_messages_recent ON eco_messages (connection_id, received_at) WHERE direction = 'in';
