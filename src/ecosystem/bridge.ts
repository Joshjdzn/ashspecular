/**
 * The Ecosystem Bridge's server side: connection management, signed
 * server-to-server authentication, inbound message handling and outbound
 * exports. FOUNDATION ONLY: no live peer exists yet, every connection starts
 * disabled, and nothing is sent or accepted unless the owner has enabled the
 * connection AND ECOSYSTEM_BRIDGE_LIVE=on. No database access crosses
 * applications; only these signed HTTP messages would.
 *
 * Authentication (provisional): each connection has a key id and a 32-byte
 * secret, shown to the owner once and stored sealed (crypto.ts). A request
 * carries X-Bridge-Key, X-Bridge-Timestamp (unix seconds, ±5 minutes),
 * X-Bridge-Nonce (single use, remembered 10 minutes) and X-Bridge-Signature =
 * hex HMAC-SHA256(secret, method \n path \n timestamp \n nonce \n sha256(body)).
 */
import type pg from "pg";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { audit } from "../db/audit.js";
import { voOwnerSql } from "../db/records.js";
import { openValue, sealValue } from "../db/crypto.js";
import { inTransaction, pool } from "../db/pool.js";
import { Envelope, INBOUND, PROTOCOL, SCOPES, forbiddenFields, type Peer } from "./contracts.js";

export const bridgeLive = (env: NodeJS.ProcessEnv = process.env) => env.ECOSYSTEM_BRIDGE_LIVE?.trim().toLowerCase() === "on";
export const CLOCK_SKEW_S = 300;
export const NONCE_TTL_MIN = 10;
export const MAX_BODY = 64 * 1024;

export interface Connection {
  id: number;
  peer: Peer;
  label: string;
  status: "disabled" | "active" | "paused" | "revoked";
  scopes: string[];
  baseUrl: string | null;
  keyId: string | null;
  credentialVersion: number;
  protocolVersion: string;
  lastSyncAt: Date | null;
  lastError: string | null;
  retention: "keep" | "archive" | "remove";
}

const toConn = (r: Record<string, unknown>): Connection => ({
  id: Number(r.id), peer: r.peer as Peer, label: String(r.label ?? ""), status: r.status as Connection["status"], scopes: (r.scopes as string[]) ?? [],
  baseUrl: (r.base_url as string) ?? null, keyId: (r.key_id as string) ?? null, credentialVersion: Number(r.credential_version), protocolVersion: String(r.protocol_version),
  lastSyncAt: (r.last_sync_at as Date) ?? null, lastError: (r.last_error as string) ?? null, retention: ((r.retention as string) ?? "archive") as Connection["retention"],
});

/** Every known peer, with its connection (created disabled on first view). */
export async function listConnections(): Promise<Connection[]> {
  await pool.query("INSERT INTO eco_connections (peer, label) VALUES ('ash-hq', 'Ash HQ'), ('entertainment-os', 'Entertainment OS') ON CONFLICT (peer) DO NOTHING");
  const { rows } = await pool.query("SELECT * FROM eco_connections ORDER BY id");
  return rows.map(toConn);
}

export async function getConnection(peer: string): Promise<(Connection & { secret: string | null }) | null> {
  const { rows } = await pool.query("SELECT * FROM eco_connections WHERE peer = $1", [peer]);
  if (!rows[0]) return null;
  return { ...toConn(rows[0]), secret: rows[0].secret_sealed ? openValue(String(rows[0].secret_sealed)) : null };
}

/** Outbound addresses must be public https hosts: never localhost, private or link-local networks (no SSRF into the platform). */
export function outboundUrlProblem(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "not a web address";
  }
  if (u.protocol !== "https:") return "must use https";
  if (u.username || u.password) return "must not contain credentials";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return "must be a public host";
  if (isIP(host)) {
    if (/^(10\.|127\.|169\.254\.|192\.168\.|0\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return "must be a public host";
    if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80")) return "must be a public host";
  }
  return null;
}

/** New credentials for a connection: returns the secret ONCE; only a sealed copy is kept. The previous one stops working. */
export async function rotateCredential(peer: Peer, by: string): Promise<{ keyId: string; secret: string }> {
  const keyId = `spec_${peer.replace(/-/g, "")}_${randomBytes(6).toString("hex")}`;
  const secret = randomBytes(32).toString("base64url");
  await inTransaction(async (c) => {
    await c.query("UPDATE eco_connections SET key_id = $2, secret_sealed = $3, credential_version = credential_version + 1, updated_at = now() WHERE peer = $1", [peer, keyId, sealValue(secret)]);
    await audit({ action: "ecosystem.credential.rotated", entityType: "eco_connection", entityId: peer, after: { keyId, by } }, c);
  });
  return { keyId, secret };
}

export async function setConnection(peer: Peer, change: { status?: Connection["status"]; scopes?: string[]; baseUrl?: string | null }, by: string): Promise<string | null> {
  const allowed = new Set<string>(SCOPES[peer].map((s) => s.id));
  if (change.scopes && change.scopes.some((s) => !allowed.has(s))) return "unknown scope";
  if (change.baseUrl) { const p = outboundUrlProblem(change.baseUrl); if (p) return `address ${p}`; }
  await inTransaction(async (c) => {
    const { rows } = await c.query("SELECT status, scopes, base_url FROM eco_connections WHERE peer = $1 FOR UPDATE", [peer]);
    const before = rows[0];
    // S03-F15: revoking, or taking away an inbound scope, applies the connection's retention policy to what it imported.
    const lost = new Set<string>(change.status === "revoked" ? ((before?.scopes as string[]) ?? []) : ((before?.scopes as string[]) ?? []).filter((s) => change.scopes && !change.scopes.includes(s)));
    if (before && lost.size) await retain(c, peer, lost, by);
    await c.query(
      `UPDATE eco_connections SET status = COALESCE($2, status), scopes = COALESCE($3, scopes), base_url = CASE WHEN $5 THEN $4 ELSE base_url END,
              secret_sealed = CASE WHEN $2 = 'revoked' THEN NULL ELSE secret_sealed END, key_id = CASE WHEN $2 = 'revoked' THEN NULL ELSE key_id END, updated_at = now() WHERE peer = $1`,
      [peer, change.status ?? null, change.scopes ?? null, change.baseUrl ?? null, change.baseUrl !== undefined],
    );
    await audit({ action: "ecosystem.connection.changed", entityType: "eco_connection", entityId: peer, before, after: { ...change, by } }, c);
  });
  return null;
}

export function sign(secret: string, method: string, path: string, timestamp: string, nonce: string, body: string): string {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", secret).update(`${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${digest}`).digest("hex");
}

export type InboundResult = { status: number; body: Record<string, unknown> };

const reject = (status: number, error: string): InboundResult => ({ status, body: { ok: false, error } });

/**
 * Unauthenticated refusals are counted, not audited one by one (S02-F09):
 * an in-memory window per peer and a single throttled counter row. A flood of
 * bad requests can't grow the audit trail or the message log.
 */
const refusals = new Map<string, { windowStart: number; n: number }>();
const REFUSAL_WINDOW_MS = 60_000;
export const MAX_REFUSALS_PER_MINUTE = 30;
/** Accepted messages per connection per minute (authenticated senders). */
export const MAX_MESSAGES_PER_MINUTE = 120;
const accepted = new Map<string, { windowStart: number; n: number }>();
function bump(map: Map<string, { windowStart: number; n: number }>, key: string, now: number): number {
  const w = map.get(key);
  if (!w || now - w.windowStart > REFUSAL_WINDOW_MS) { map.set(key, { windowStart: now, n: 1 }); return 1; }
  w.n += 1;
  return w.n;
}
async function countRefusal(peer: string, reason: string, now: number): Promise<void> {
  const n = bump(refusals, peer, now);
  // The first refusal in a window is written; the rest of the window only counts in memory, flushed on the next write.
  if (n === 1 || n % MAX_REFUSALS_PER_MINUTE === 0) {
    await pool.query("UPDATE eco_connections SET refused_count = refused_count + $2, last_refused_at = now(), last_refused_reason = $3 WHERE peer = $1", [peer, n === 1 ? 1 : MAX_REFUSALS_PER_MINUTE, reason.slice(0, 120)])
      .catch((err) => console.error("[bridge] couldn't count a refusal:", err));
  }
}
/** Tests only: forget the rate windows. */
export const resetRateWindows = () => { refusals.clear(); accepted.clear(); };

/**
 * Handle one inbound message.
 *
 * Before any database write, cheaply and without recording each attempt:
 * kill switch → size → peer → throttle → credentials → freshness → signature.
 * Then ONE transaction (S02-F07): the connection row is locked (a revoke in
 * flight waits, and a revoked connection is seen as such) → key still current
 * → nonce (replay) → envelope → scope → private fields → schema → duplicate
 * message → record revision (stale and tombstones, S02-F08) → apply → ledger
 * → cursor → outcome. Either all of it happens or none of it.
 */
export async function handleInbound(peer: string, headers: Record<string, string | string[] | undefined>, rawBody: string, path: string, now = Date.now()): Promise<InboundResult> {
  if (!bridgeLive()) return reject(503, "the bridge is switched off");
  if (Buffer.byteLength(rawBody) > MAX_BODY) return reject(413, "too large");
  if ((refusals.get(peer)?.n ?? 0) >= MAX_REFUSALS_PER_MINUTE && now - (refusals.get(peer)?.windowStart ?? 0) <= REFUSAL_WINDOW_MS) return reject(429, "too many refused requests; slow down");
  const conn = await getConnection(peer);
  if (!conn) return reject(404, "unknown peer");
  const refuse = async (status: number, reason: string) => { await countRefusal(peer, reason, now); return reject(status, reason); };
  if (conn.status !== "active") return refuse(403, `connection is ${conn.status}`);
  const h = (k: string) => { const v = headers[k]; return Array.isArray(v) ? v[0] ?? "" : v ?? ""; };
  const keyId = h("x-bridge-key"), ts = h("x-bridge-timestamp"), nonce = h("x-bridge-nonce"), sig = h("x-bridge-signature");
  if (!conn.keyId || !conn.secret || keyId !== conn.keyId) return refuse(401, "invalid or revoked credentials");
  if (!/^\d{9,11}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > CLOCK_SKEW_S) return refuse(401, "stale or missing timestamp");
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(nonce)) return refuse(401, "missing nonce");
  const expected = Buffer.from(sign(conn.secret, "POST", path, ts, nonce, rawBody));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return refuse(401, "bad signature");
  // Authenticated from here: a per-connection rate limit, then the transaction.
  if (bump(accepted, peer, now) > MAX_MESSAGES_PER_MINUTE) return reject(429, "rate limit: too many messages this minute");

  try {
    return await inTransaction(async (c) => {
      const locked = await c.query("SELECT id, status, key_id, scopes FROM eco_connections WHERE id = $1 FOR UPDATE", [conn.id]);
      const live = locked.rows[0];
      // Revoked, paused or re-keyed while this request was in flight: refused, nothing written.
      if (!live || live.status !== "active" || live.key_id !== keyId) return reject(403, "the connection changed while this message was in flight");
      const scopes = (live.scopes as string[]) ?? [];
      // S03-F15: the rate limit counts in the database, so several board processes share it.
      const recent = await c.query("SELECT count(*)::int AS n FROM eco_messages WHERE connection_id = $1 AND direction = 'in' AND received_at > now() - interval '1 minute'", [conn.id]);
      if (Number(recent.rows[0].n) >= MAX_MESSAGES_PER_MINUTE) return reject(429, "rate limit: too many messages this minute");
      await c.query("DELETE FROM eco_nonces WHERE seen_at < now() - make_interval(mins => $1)", [NONCE_TTL_MIN]);
      const fresh = await c.query("INSERT INTO eco_nonces (connection_id, nonce) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING nonce", [conn.id, nonce]);
      if (!fresh.rows.length) return outcome(c, conn, null, "rejected", "replayed request", 409);
      let json: unknown;
      try {
        json = JSON.parse(rawBody);
      } catch {
        return outcome(c, conn, null, "rejected", "not JSON", 400);
      }
      const env = Envelope.safeParse(json);
      if (!env.success) return outcome(c, conn, null, "rejected", `invalid envelope: ${env.error.issues[0]?.path.join(".") ?? ""} ${env.error.issues[0]?.message ?? "schema"}`.trim(), 400);
      const m = env.data;
      // S03-F15: a message ID already accepted is either the same message again (harmless) or a conflict (refused, never overwriting).
      const sha = createHash("sha256").update(JSON.stringify({ kind: m.kind, revision: m.revision, payload: m.payload })).digest("hex");
      const earlier = await c.query("SELECT status, payload_sha FROM eco_messages WHERE connection_id = $1 AND direction = 'in' AND message_id = $2", [conn.id, m.messageId]);
      if (earlier.rows[0]?.status === "accepted") {
        if (earlier.rows[0].payload_sha && earlier.rows[0].payload_sha !== sha) {
          await audit({ action: "ecosystem.inbound.conflict", entityType: "eco_connection", entityId: conn.peer, after: { messageId: m.messageId }, reason: "message ID reused with a different payload", result: "refused", actor: { type: "integration", id: null, label: conn.peer } }, c);
          return reject(409, "this message ID was already used for a different message");
        }
        return { status: 200, body: { ok: true, duplicate: true } };
      }
      const spec = INBOUND[m.kind];
      if (!spec) return outcome(c, conn, m, "rejected", `unsupported kind ${m.kind}`, 422);
      if (!scopes.includes(spec.scope)) return outcome(c, conn, m, "rejected", `scope ${spec.scope} not granted`, 403);
      const bad = forbiddenFields(m.payload);
      if (bad.length) return outcome(c, conn, m, "rejected", `private fields refused: ${bad.slice(0, 5).join(", ")}`, 422);
      const payload = spec.schema.safeParse(m.payload);
      if (!payload.success) return outcome(c, conn, m, "rejected", `invalid payload: ${payload.error.issues[0]?.path.join(".") ?? ""} ${payload.error.issues[0]?.message ?? ""}`, 422);
      const data = payload.data as { externalId: string; deleted?: true };
      // The record's version: only a higher revision applies; a tombstone stays dead against older ones.
      const seen = await c.query("SELECT revision, deleted FROM eco_records WHERE connection_id = $1 AND kind = $2 AND external_id = $3 FOR UPDATE", [conn.id, m.kind, data.externalId]);
      const prior = seen.rows[0] as { revision: string; deleted: boolean } | undefined;
      if (prior && Number(prior.revision) >= m.revision) {
        return outcome(c, conn, m, "stale", Number(prior.revision) === m.revision ? "this revision was already applied" : `revision ${m.revision} is older than ${prior.revision}${prior.deleted ? " (deleted)" : ""}`, 200);
      }
      await apply(c, conn, m.kind, data);
      await c.query(
        `INSERT INTO eco_records (connection_id, kind, external_id, revision, deleted, message_id, occurred_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (connection_id, kind, external_id) DO UPDATE SET revision = $4, deleted = $5, message_id = $6, occurred_at = $7, applied_at = now()`,
        [conn.id, m.kind, data.externalId, m.revision, Boolean(data.deleted), m.messageId, m.occurredAt],
      );
      await c.query("UPDATE eco_connections SET last_sync_at = now(), last_error = NULL, cursor_in = $2 WHERE id = $1", [conn.id, m.messageId]);
      return outcome(c, conn, m, "accepted", null, 200, sha);
    });
  } catch (err) {
    console.error("[bridge] inbound message failed:", err);
    return reject(500, "couldn't process the message; nothing was applied");
  }
}

/** Record an authenticated message's outcome (in the caller's transaction) and audit it. */
async function outcome(c: Pick<pg.PoolClient, "query">, conn: Connection, m: { messageId: string; kind: string; occurredAt: string; revision?: number } | null, status: "accepted" | "rejected" | "stale", reason: string | null, http: number, sha: string | null = null): Promise<InboundResult> {
  const messageId = m?.messageId ?? `unparsed-${randomBytes(6).toString("hex")}`;
  // An accepted outcome is never overwritten by a later request with the same ID (S03-F15).
  await c.query(
    `INSERT INTO eco_messages (connection_id, direction, message_id, kind, status, reason, occurred_at, revision, payload_sha) VALUES ($1, 'in', $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (connection_id, direction, message_id) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason, payload_sha = EXCLUDED.payload_sha
       WHERE eco_messages.status <> 'accepted'`,
    [conn.id, messageId, m?.kind ?? "unknown", status, reason, m?.occurredAt ?? null, m?.revision ?? null, sha],
  );
  if (status === "rejected") await c.query("UPDATE eco_connections SET last_error = $2 WHERE id = $1", [conn.id, reason]);
  await audit({ action: `ecosystem.inbound.${status}`, entityType: "eco_connection", entityId: conn.peer, after: { kind: m?.kind ?? null, messageId: m?.messageId ?? null, revision: m?.revision ?? null }, reason, result: status === "rejected" ? "refused" : "ok", actor: { type: "integration", id: null, label: conn.peer } }, c);
  return { status: http, body: status === "accepted" ? { ok: true } : status === "stale" ? { ok: true, stale: true } : { ok: false, error: reason } };
}

/** Apply an accepted message. Availability becomes a window (dates only); research a suggestion for a person to keep. A deletion removes the imported copy only. */
async function apply(c: Pick<pg.PoolClient, "query">, conn: Connection, kind: string, data: { externalId: string; deleted?: true }): Promise<void> {
  if (kind === "availability.window") {
    if (data.deleted) {
      await c.query("DELETE FROM availability_windows WHERE connection_id = $1 AND external_id = $2 AND source = 'ash-hq'", [conn.id, data.externalId]);
      return;
    }
    const w = data as unknown as { externalId: string; kind: string; startsOn: string; endsOn: string; startTime?: string; endTime?: string; confidence: string };
    await c.query(
      `INSERT INTO availability_windows (person_id, kind, starts_on, ends_on, start_time, end_time, source, confidence, external_id, connection_id)
       VALUES (NULL, $1, $2, $3, $4, $5, 'ash-hq', $6, $7, $8)
       ON CONFLICT (connection_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET kind = $1, starts_on = $2, ends_on = $3, start_time = $4, end_time = $5, confidence = $6, archived_at = NULL`,
      [w.kind, w.startsOn, w.endsOn, w.startTime ?? null, w.endTime ?? null, w.confidence, w.externalId, conn.id],
    );
    return;
  }
  if (kind === "research.item") {
    if (data.deleted) {
      // A suggestion someone already kept stays (it's ours now); an undecided one goes.
      await c.query("DELETE FROM eco_suggestions WHERE connection_id = $1 AND external_id = $2 AND status = 'new'", [conn.id, data.externalId]);
      return;
    }
    const r = data as unknown as { externalId: string; kind: string; title: string; body: string; sourceUrl?: string };
    await c.query(
      `INSERT INTO eco_suggestions (connection_id, external_id, kind, title, body, source_url) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (connection_id, external_id) DO UPDATE SET title = $4, body = $5, source_url = $6, kind = $3`,
      [conn.id, r.externalId, r.kind, r.title, r.body, r.sourceUrl ?? null],
    );
  }
}

/**
 * What happens to imported records on disconnect (S02-F08), chosen by the
 * owner: keep them (marked, no longer updated), archive them (kept, not used
 * by recommendations), or remove them. Idempotent; native records are never
 * touched — only rows this connection imported.
 */
export async function cleanupImported(peer: Peer, mode: "keep" | "archive" | "remove", by: string): Promise<{ windows: number; suggestions: number }> {
  return inTransaction(async (c) => retainIn(c, peer, mode, new Set(["in:availability", "in:research"]), by));
}

/** Apply the connection's own retention policy to the data imported under `scopes` (in the caller's transaction). */
async function retain(c: Pick<pg.PoolClient, "query">, peer: string, scopes: Set<string>, by: string): Promise<void> {
  const { rows } = await c.query("SELECT retention FROM eco_connections WHERE peer = $1", [peer]);
  await retainIn(c, peer, (rows[0]?.retention ?? "archive") as "keep" | "archive" | "remove", scopes, by);
}

async function retainIn(c: Pick<pg.PoolClient, "query">, peer: string, mode: "keep" | "archive" | "remove", scopes: Set<string>, by: string): Promise<{ windows: number; suggestions: number }> {
  const { rows } = await c.query("SELECT id FROM eco_connections WHERE peer = $1 FOR UPDATE", [peer]);
  const id = rows[0]?.id;
  if (!id || mode === "keep") return { windows: 0, suggestions: 0 };
  const none = { rowCount: 0 };
  const w = !scopes.has("in:availability") ? none : mode === "archive"
    ? await c.query("UPDATE availability_windows SET archived_at = COALESCE(archived_at, now()) WHERE connection_id = $1 AND source = 'ash-hq' AND archived_at IS NULL", [id])
    : await c.query("DELETE FROM availability_windows WHERE connection_id = $1 AND source = 'ash-hq'", [id]);
  const s = !scopes.has("in:research") ? none : mode === "archive"
    ? await c.query("UPDATE eco_suggestions SET archived_at = COALESCE(archived_at, now()) WHERE connection_id = $1 AND status = 'new' AND archived_at IS NULL", [id])
    : await c.query("DELETE FROM eco_suggestions WHERE connection_id = $1 AND status = 'new'", [id]);
  await audit({ action: `ecosystem.imported.${mode}`, entityType: "eco_connection", entityId: peer, after: { windows: w.rowCount ?? 0, suggestions: s.rowCount ?? 0, scopes: [...scopes], by } }, c);
  return { windows: w.rowCount ?? 0, suggestions: s.rowCount ?? 0 };
}

/** The connection's retention policy for imported data (owner setting). */
export async function setRetention(peer: Peer, mode: "keep" | "archive" | "remove", by: string): Promise<void> {
  await inTransaction(async (c) => {
    await c.query("UPDATE eco_connections SET retention = $2, updated_at = now() WHERE peer = $1", [peer, mode]);
    await audit({ action: "ecosystem.retention.set", entityType: "eco_connection", entityId: peer, after: { mode, by } }, c);
  });
}

/** What Specular HQ would share for an outbound scope: minimum fields, summaries, no unreleased titles. */
export async function buildExport(_peer: Peer, scope: string, conn: Connection | null, opts: { today: string }): Promise<{ ok: boolean; reason?: string; envelope?: Record<string, unknown> }> {
  if (!conn || conn.status !== "active") return { ok: false, reason: "connection not active" };
  if (!conn.scopes.includes(scope)) return { ok: false, reason: "scope not granted" };
  let payload: Record<string, unknown> = {};
  if (scope === "out:owner.deadlines") {
    // S03 §38: only the owner's own commitments (the VOs they record themselves), by their due day — not every upload in the studio.
    const { rows } = await pool.query(
      `SELECT to_char((r.vo_due AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') AS day, r.channel, count(*)::int AS videos, bool_or(r.vo_due < now()) AS late
         FROM records r WHERE r.status = 'open' AND r.kind = 'assignment' AND r.batch_no IS NULL AND r.paused_at IS NULL AND r.vo_due IS NOT NULL
          AND ${voOwnerSql("r")} IS DISTINCT FROM 'narrator' AND (r.vo_due AT TIME ZONE 'America/New_York')::date BETWEEN $1::date AND $1::date + 14
        GROUP BY 1, 2 ORDER BY 1`,
      [opts.today],
    );
    payload = { days: rows.map((r) => ({ day: r.day, channel: r.channel, voiceovers: r.videos, late: Boolean(r.late) })), what: "the owner's own voiceovers due", titles: "withheld (unreleased)" };
  } else if (scope === "out:vo.workload") {
    const { rows } = await pool.query(`SELECT a.narrator_id AS person, count(*) FILTER (WHERE a.state IN ('assigned', 'recording', 'revisions'))::int AS open, count(*) FILTER (WHERE a.state = 'submitted')::int AS to_review FROM vo_assignments a WHERE a.narrator_id IS NOT NULL GROUP BY 1`);
    payload = { narrators: rows.map((r) => ({ ref: `person:${r.person}`, open: r.open, toReview: r.to_review })) };
  } else if (scope === "out:voice.summaries") {
    // Only what the owner approved, from the owner's own recordings, in kinds that carry no people, money or private matters.
    const { rows } = await pool.query(
      `SELECT p.kind, p.title, p.decided_at FROM voice_proposals p JOIN voice_recordings r ON r.id = p.recording_id
        LEFT JOIN accounts a ON a.id = r.account_id
        WHERE (r.account_id IS NULL OR a.is_owner) AND p.status = 'approved' AND p.kind IN ('decision', 'business_update', 'channel_strategy') AND cardinality(p.people) = 0 AND p.decided_at > now() - interval '14 days'
        ORDER BY p.decided_at DESC LIMIT 30`).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    payload = { items: rows.map((r) => ({ kind: r.kind, title: String(r.title).slice(0, 160), approvedAt: (r.decided_at as Date).toISOString() })) };
  } else if (scope === "out:backup.health") {
    // Indicators only: when the last backup, off-site copy and restore test happened and whether they passed. No records, no files.
    const { backupHealth } = await import("../ops/protection.js");
    payload = await backupHealth();
  } else if (scope === "out:alerts") {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM publication_matches WHERE status = 'review'");
    payload = { publicationReviews: rows[0]?.n ?? 0 };
  } else if (scope === "out:finance.summary") {
    // Monthly totals only (the last six months, in cents): no line items, payees, invoices or bank details.
    const { rows } = await pool.query(
      `SELECT m, COALESCE(i.cents, 0)::bigint AS revenue, COALESCE(e.cents, 0)::bigint AS costs
         FROM generate_series(date_trunc('month', $1::date) - interval '5 months', date_trunc('month', $1::date), interval '1 month') m
         LEFT JOIN (SELECT date_trunc('month', period_start) AS mm, sum(amount_cents) AS cents FROM fin_income GROUP BY 1) i ON i.mm = m
         LEFT JOIN (SELECT date_trunc('month', date) AS mm, sum(amount_cents) AS cents FROM fin_expenses GROUP BY 1) e ON e.mm = m
        ORDER BY m`, [opts.today]);
    payload = { currency: "USD", months: rows.map((r) => ({ month: (r.m as Date).toISOString().slice(0, 7), revenueCents: Number(r.revenue), costsCents: Number(r.costs), profitCents: Number(r.revenue) - Number(r.costs) })), note: "recorded totals; a month with nothing recorded shows 0" };
  } else if (scope === "out:owner.commitments") {
    // Counts only: the owner's own voiceovers due in the next 14 days, late ones, and open tasks.
    const vo = await pool.query(
      `SELECT count(*)::int AS due, count(*) FILTER (WHERE r.vo_due < now())::int AS late FROM records r
        WHERE r.status = 'open' AND r.kind = 'assignment' AND r.batch_no IS NULL AND r.paused_at IS NULL AND r.vo_due IS NOT NULL
          AND ${voOwnerSql("r")} IS DISTINCT FROM 'narrator' AND r.vo_due < now() + interval '14 days'`);
    const tasks = await pool.query("SELECT count(*)::int AS open, count(*) FILTER (WHERE due < now())::int AS overdue FROM tasks WHERE status = 'open'").catch(() => ({ rows: [{ open: 0, overdue: 0 }] }));
    payload = { voiceoversDue14d: vo.rows[0]?.due ?? 0, voiceoversLate: vo.rows[0]?.late ?? 0, openTasks: tasks.rows[0]?.open ?? 0, overdueTasks: tasks.rows[0]?.overdue ?? 0 };
  } else if (scope === "out:milestones") {
    // Uploads published per channel in the last 30 days and goals reached: public or already-shared facts only.
    const ups = await pool.query("SELECT channel, count(*)::int AS n FROM uploads WHERE published_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 30");
    const goals = await pool.query("SELECT title FROM goals WHERE status = 'done' ORDER BY COALESCE(due_date, created_at::date) DESC LIMIT 10").catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    payload = { uploads30d: ups.rows.map((r) => ({ channel: r.channel, uploads: r.n })), goalsReached: goals.rows.map((r) => ({ title: String(r.title).slice(0, 120) })) };
  } else if (scope === "out:vacation.coverage") {
    // The studio's upcoming days off (dates only) and whether production is covered before each: no reasons, no people.
    const { rows } = await pool.query("SELECT to_char(day, 'YYYY-MM-DD') AS day FROM days_off WHERE day BETWEEN $1::date AND $1::date + 60 ORDER BY day", [opts.today]);
    payload = { daysOff: rows.map((r) => r.day), note: "work due on a day off is moved to the working days before it by the board" };
  } else if (scope === "out:coverage") {
    // What Specular has already published: public YouTube titles and dates only.
    const { rows } = await pool.query("SELECT channel, title, published_at FROM uploads WHERE published_at > now() - interval '180 days' ORDER BY published_at DESC LIMIT 300");
    payload = { published: rows.map((r) => ({ channel: r.channel, title: String(r.title).slice(0, 200), publishedAt: (r.published_at as Date).toISOString() })) };
  } else {
    return { ok: false, reason: "unknown scope" };
  }
  return { ok: true, envelope: { protocol: PROTOCOL, messageId: `out-${randomBytes(8).toString("hex")}`, kind: scope.replace(/^out:/, ""), occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), payload } };
}

export async function recentMessages(limit = 30): Promise<Array<{ peer: string; direction: string; kind: string; status: string; reason: string | null; receivedAt: Date }>> {
  const { rows } = await pool.query("SELECT c.peer, m.direction, m.kind, m.status, m.reason, m.received_at FROM eco_messages m JOIN eco_connections c ON c.id = m.connection_id ORDER BY m.id DESC LIMIT $1", [limit]);
  return rows.map((r) => ({ peer: String(r.peer), direction: String(r.direction), kind: String(r.kind), status: String(r.status), reason: r.reason ?? null, receivedAt: r.received_at }));
}
