/**
 * Writing and reading the audit trail (migration 064). Call audit() inside
 * the same transaction as the change it records (pass the transaction's
 * client), so a change and its record are saved together or not at all.
 *
 * Values are redacted before they are stored: anything whose key looks like a
 * secret, credential or bank detail becomes "[redacted]", long text is cut,
 * and attachments' bytes are never stored. The audit trail is a record of
 * what changed, not a second copy of private documents.
 */
import { currentContext, type Actor } from "../context.js";
import { pool, type Db } from "./pool.js";

export interface AuditInput {
  action: string;
  entityType: string;
  entityId?: string | number | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  result?: "ok" | "failed" | "refused" | "dry-run";
  relatedId?: number | null;
  reversesId?: number | null;
  /** Overrides the acting context (e.g. a command naming its operator). */
  actor?: Actor;
  source?: string;
}

const SECRET_KEY = /(pass(word)?|secret|token|api[_-]?key|^key$|cookie|session|salt|hash|iban|swift|bic|routing|account[_-]?(number|no)|bank|card|cvv|ssn|tax[_-]?id|refresh|private|credential|seal|contact|phone|email)/i;
const MAX_TEXT = 500;

export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (depth > 5) return "[deep]";
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return `[${value.length} bytes]`;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… [${value.length} chars]` : value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) ? (v === null || v === undefined || v === "" ? v ?? null : "[redacted]") : redact(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

/** Record one event. Returns its id. */
export async function audit(input: AuditInput, db: Db = pool): Promise<number> {
  const ctx = currentContext();
  const actor = input.actor ?? ctx.actor;
  const { rows } = await db.query(
    `INSERT INTO audit_events (actor_type, actor_id, actor_label, action, entity_type, entity_id, before, after, correlation_id, source, reason, result, related_id, reverses_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [
      actor.type, actor.id, actor.label.slice(0, 120), input.action.slice(0, 80), input.entityType.slice(0, 60),
      input.entityId === null || input.entityId === undefined ? null : String(input.entityId).slice(0, 120),
      input.before === undefined ? null : JSON.stringify(redact(input.before)),
      input.after === undefined ? null : JSON.stringify(redact(input.after)),
      ctx.correlationId || null, (input.source ?? ctx.source).slice(0, 120), input.reason?.slice(0, 500) ?? null,
      input.result ?? "ok", input.relatedId ?? null, input.reversesId ?? null,
    ],
  );
  return Number(rows[0].id);
}

/** Audit without letting a failure to record break the caller (background work). Logged. */
export async function auditSafely(input: AuditInput, db: Db = pool): Promise<void> {
  await audit(input, db).catch((err) => console.error(`[audit] couldn't record ${input.action}:`, err));
}

export interface AuditRow {
  id: number;
  at: Date;
  actorType: string;
  actorId: number | null;
  actorLabel: string;
  action: string;
  entityType: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  correlationId: string | null;
  source: string;
  reason: string | null;
  result: string;
  reversesId: number | null;
  reversedBy: number | null;
}

export interface AuditFilter {
  q?: string;
  actorType?: string;
  entityType?: string;
  entityId?: string;
  action?: string;
  since?: string;
  until?: string;
  before?: number;
  limit?: number;
}

const ACTOR_TYPES = new Set(["human", "automation", "integration", "system"]);

/** Newest first, filtered, keyset-paged by id (`before`). Dates must already be checked with safeDate. */
export async function listAudit(f: AuditFilter = {}): Promise<AuditRow[]> {
  const where: string[] = [];
  const args: unknown[] = [];
  const p = (v: unknown) => (args.push(v), `$${args.length}`);
  if (f.actorType && ACTOR_TYPES.has(f.actorType)) where.push(`a.actor_type = ${p(f.actorType)}`);
  if (f.entityType) where.push(`a.entity_type = ${p(f.entityType.slice(0, 60))}`);
  if (f.entityId) where.push(`a.entity_id = ${p(f.entityId.slice(0, 120))}`);
  if (f.action) where.push(`a.action = ${p(f.action.slice(0, 80))}`);
  if (f.since) where.push(`a.at >= ${p(f.since)}::date`);
  if (f.until) where.push(`a.at < ${p(f.until)}::date + 1`);
  if (f.before) where.push(`a.id < ${p(f.before)}`);
  if (f.q) {
    const like = p(`%${f.q.slice(0, 80).replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    where.push(`(a.action ILIKE ${like} OR a.entity_type ILIKE ${like} OR a.actor_label ILIKE ${like} OR a.entity_id ILIKE ${like} OR a.reason ILIKE ${like})`);
  }
  const limit = Math.max(1, Math.min(200, f.limit ?? 50));
  const { rows } = await pool.query(
    `SELECT a.*, (SELECT r.id FROM audit_events r WHERE r.reverses_id = a.id AND r.result = 'ok' ORDER BY r.id LIMIT 1) AS reversed_by
       FROM audit_events a ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY a.id DESC LIMIT ${limit}`,
    args,
  );
  return rows.map((r) => ({
    id: Number(r.id), at: r.at as Date, actorType: String(r.actor_type), actorId: r.actor_id === null ? null : Number(r.actor_id), actorLabel: String(r.actor_label),
    action: String(r.action), entityType: String(r.entity_type), entityId: r.entity_id === null ? null : String(r.entity_id), before: r.before, after: r.after,
    correlationId: r.correlation_id ? String(r.correlation_id) : null, source: String(r.source), reason: r.reason ? String(r.reason) : null, result: String(r.result),
    reversesId: r.reverses_id === null ? null : Number(r.reverses_id), reversedBy: r.reversed_by === null ? null : Number(r.reversed_by),
  }));
}
