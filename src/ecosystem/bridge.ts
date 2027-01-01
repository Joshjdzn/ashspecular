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
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { audit } from "../db/audit.js";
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
}

const toConn = (r: Record<string, unknown>): Connection => ({
  id: Number(r.id), peer: r.peer as Peer, label: String(r.label ?? ""), status: r.status as Connection["status"], scopes: (r.scopes as string[]) ?? [],
  baseUrl: (r.base_url as string) ?? null, keyId: (r.key_id as string) ?? null, credentialVersion: Number(r.credential_version), protocolVersion: String(r.protocol_version),
  lastSyncAt: (r.last_sync_at as Date) ?? null, lastError: (r.last_error as string) ?? null,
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
 * Handle one inbound message. Order: kill switch → connection state →
 * credentials → freshness → replay → envelope → scope → sensitive fields →
 * payload schema → duplicate → out-of-order → apply. Every outcome that gets
 * as far as a known connection is recorded (eco_messages) and audited.
 */
export async function handleInbound(peer: string, headers: Record<string, string | string[] | undefined>, rawBody: string, path: string, now = Date.now()): Promise<InboundResult> {
  if (!bridgeLive()) return reject(503, "the bridge is switched off");
  if (Buffer.byteLength(rawBody) > MAX_BODY) return reject(413, "too large");
  const conn = await getConnection(peer);
  if (!conn) return reject(404, "unknown peer");
  if (conn.status !== "active") return reject(403, `connection is ${conn.status}`);
  const h = (k: string) => { const v = headers[k]; return Array.isArray(v) ? v[0] ?? "" : v ?? ""; };
  const keyId = h("x-bridge-key"), ts = h("x-bridge-timestamp"), nonce = h("x-bridge-nonce"), sig = h("x-bridge-signature");
  if (!conn.keyId || !conn.secret || keyId !== conn.keyId) return record(conn, null, "rejected", "invalid or revoked credentials", 401);
  if (!/^\d{9,11}$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > CLOCK_SKEW_S) return record(conn, null, "rejected", "stale or missing timestamp", 401);
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(nonce)) return record(conn, null, "rejected", "missing nonce", 401);
  const expected = Buffer.from(sign(conn.secret, "POST", path, ts, nonce, rawBody));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return record(conn, null, "rejected", "bad signature", 401);
  await pool.query("DELETE FROM eco_nonces WHERE seen_at < now() - make_interval(mins => $1)", [NONCE_TTL_MIN]);
  const fresh = await pool.query("INSERT INTO eco_nonces (connection_id, nonce) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING nonce", [conn.id, nonce]);
  if (!fresh.rows.length) return record(conn, null, "rejected", "replayed request", 409);
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return record(conn, null, "rejected", "not JSON", 400);
  }
  const env = Envelope.safeParse(json);
  if (!env.success) return record(conn, null, "rejected", `invalid envelope: ${env.error.issues[0]?.message ?? "schema"}`, 400);
  const m = env.data;
  const spec = INBOUND[m.kind];
  if (!spec) return record(conn, m, "rejected", `unsupported kind ${m.kind}`, 422);
  if (!conn.scopes.includes(spec.scope)) return record(conn, m, "rejected", `scope ${spec.scope} not granted`, 403);
  const bad = forbiddenFields(m.payload);
  if (bad.length) return record(conn, m, "rejected", `private fields refused: ${bad.slice(0, 5).join(", ")}`, 422);
  const payload = spec.schema.safeParse(m.payload);
  if (!payload.success) return record(conn, m, "rejected", `invalid payload: ${payload.error.issues[0]?.path.join(".") ?? ""} ${payload.error.issues[0]?.message ?? ""}`, 422);
  const dup = await pool.query("SELECT 1 FROM eco_messages WHERE connection_id = $1 AND direction = 'in' AND message_id = $2 AND status = 'accepted'", [conn.id, m.messageId]);
  if (dup.rows.length) return { status: 200, body: { ok: true, duplicate: true } };
  const applied = await apply(conn, m.kind, payload.data, new Date(m.occurredAt));
  if (applied === "stale") return record(conn, m, "stale", "an update from later has already been applied", 200);
  await pool.query("UPDATE eco_connections SET last_sync_at = now(), last_error = NULL, cursor_in = $2 WHERE id = $1", [conn.id, m.messageId]);
  return record(conn, m, "accepted", null, 200);
}

async function record(conn: Connection, m: { messageId: string; kind: string; occurredAt: string } | null, status: "accepted" | "rejected" | "stale", reason: string | null, http: number): Promise<InboundResult> {
  const messageId = m?.messageId ?? `unauth-${randomBytes(6).toString("hex")}`;
  await pool.query(
    `INSERT INTO eco_messages (connection_id, direction, message_id, kind, status, reason, occurred_at) VALUES ($1, 'in', $2, $3, $4, $5, $6)
     ON CONFLICT (connection_id, direction, message_id) DO UPDATE SET status = EXCLUDED.status, reason = EXCLUDED.reason`,
    [conn.id, messageId, m?.kind ?? "unknown", status, reason, m?.occurredAt ?? null],
  ).catch((err) => console.error("[bridge] couldn't record a message:", err));
  if (status !== "accepted") await pool.query("UPDATE eco_connections SET last_error = $2 WHERE id = $1", [conn.id, reason]).catch(() => undefined);
  await audit({ action: `ecosystem.inbound.${status}`, entityType: "eco_connection", entityId: conn.peer, after: { kind: m?.kind ?? null, messageId: m?.messageId ?? null }, reason, result: status === "rejected" ? "refused" : "ok", actor: { type: "integration", id: null, label: conn.peer } });
  return { status: http, body: status === "accepted" ? { ok: true } : status === "stale" ? { ok: true, stale: true } : { ok: false, error: reason } };
}

/** Apply an accepted message. Availability becomes a window (no reasons); research becomes a suggestion for a person to accept. */
async function apply(conn: Connection, kind: string, data: unknown, occurredAt: Date): Promise<"applied" | "stale"> {
  if (kind === "availability.window") {
    const w = data as { externalId: string; kind: string; startsOn: string; endsOn: string; startTime?: string; endTime?: string; confidence: string; deleted?: boolean };
    const { rows } = await pool.query("SELECT created_at FROM availability_windows WHERE connection_id = $1 AND external_id = $2", [conn.id, w.externalId]);
    if (rows[0] && (rows[0].created_at as Date) > occurredAt) return "stale";
    if (w.deleted) {
      await pool.query("DELETE FROM availability_windows WHERE connection_id = $1 AND external_id = $2 AND source = 'ash-hq'", [conn.id, w.externalId]);
      return "applied";
    }
    await pool.query(
      `INSERT INTO availability_windows (person_id, kind, starts_on, ends_on, start_time, end_time, source, confidence, external_id, connection_id, created_at)
       VALUES (NULL, $1, $2, $3, $4, $5, 'ash-hq', $6, $7, $8, $9)
       ON CONFLICT (connection_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET kind = $1, starts_on = $2, ends_on = $3, start_time = $4, end_time = $5, confidence = $6, created_at = $9`,
      [w.kind, w.startsOn, w.endsOn, w.startTime ?? null, w.endTime ?? null, w.confidence, w.externalId, conn.id, occurredAt],
    );
    return "applied";
  }
  if (kind === "research.item") {
    const r = data as { externalId: string; kind: string; title: string; body: string; sourceUrl?: string };
    await pool.query(
      `INSERT INTO eco_suggestions (connection_id, external_id, kind, title, body, source_url) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (connection_id, external_id) DO UPDATE SET title = $4, body = $5, source_url = $6`,
      [conn.id, r.externalId, r.kind, r.title, r.body, r.sourceUrl ?? null],
    );
    return "applied";
  }
  return "applied";
}

/** What Specular HQ would share for an outbound scope: minimum fields, summaries, no unreleased titles. */
export async function buildExport(_peer: Peer, scope: string, conn: Connection | null, opts: { today: string }): Promise<{ ok: boolean; reason?: string; envelope?: Record<string, unknown> }> {
  if (!conn || conn.status !== "active") return { ok: false, reason: "connection not active" };
  if (!conn.scopes.includes(scope)) return { ok: false, reason: "scope not granted" };
  let payload: Record<string, unknown> = {};
  if (scope === "out:owner.deadlines") {
    const { rows } = await pool.query(
      `SELECT to_char(air_date, 'YYYY-MM-DD') AS day, channel, count(*)::int AS videos, bool_or(uploaded_at IS NULL AND air_date < $1::date) AS late
         FROM records WHERE air_date BETWEEN $1::date AND $1::date + 14 AND status IN ('open', 'done') AND kind = 'assignment'
        GROUP BY 1, 2 ORDER BY 1`,
      [opts.today],
    );
    payload = { days: rows.map((r) => ({ day: r.day, channel: r.channel, videos: r.videos, late: Boolean(r.late) })), titles: "withheld (unreleased)" };
  } else if (scope === "out:vo.workload") {
    const { rows } = await pool.query(`SELECT a.narrator_id AS person, count(*) FILTER (WHERE a.state IN ('assigned', 'recording', 'revisions'))::int AS open, count(*) FILTER (WHERE a.state = 'submitted')::int AS to_review FROM vo_assignments a WHERE a.narrator_id IS NOT NULL GROUP BY 1`);
    payload = { narrators: rows.map((r) => ({ ref: `person:${r.person}`, open: r.open, toReview: r.to_review })) };
  } else if (scope === "out:alerts") {
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM publication_matches WHERE status = 'review'");
    payload = { publicationReviews: rows[0]?.n ?? 0 };
  } else {
    payload = { note: "not yet produced: awaiting the common specification" };
  }
  return { ok: true, envelope: { protocol: PROTOCOL, messageId: `out-${randomBytes(8).toString("hex")}`, kind: scope.replace(/^out:/, ""), occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), payload } };
}

export async function recentMessages(limit = 30): Promise<Array<{ peer: string; direction: string; kind: string; status: string; reason: string | null; receivedAt: Date }>> {
  const { rows } = await pool.query("SELECT c.peer, m.direction, m.kind, m.status, m.reason, m.received_at FROM eco_messages m JOIN eco_connections c ON c.id = m.connection_id ORDER BY m.id DESC LIMIT $1", [limit]);
  return rows.map((r) => ({ peer: String(r.peer), direction: String(r.direction), kind: String(r.kind), status: String(r.status), reason: r.reason ?? null, receivedAt: r.received_at }));
}
