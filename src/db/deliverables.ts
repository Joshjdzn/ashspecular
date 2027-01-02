/**
 * Deliverables, their versions, reviews and extension requests; review
 * templates; Shorts batches. Rules are in production/deliverables.ts.
 * Every list takes a channel scope, so a limited manager only loads their own.
 */
import type { ChannelScope } from "../auth/scope.js";
import { scopeClause } from "../auth/scope.js";
import { transitionProblem, type DeliverableKind, type DeliverableState, type TransitionAction, type TransitionContext } from "../production/deliverables.js";
import { canonicalItems, capacityOf, OWNER_ID, type SItem, type SPerson } from "../production/schedule.js";
import { loadPeople, loadWork, ownerDaysOff } from "./people.js";
import { shiftDate } from "../parse/derive.js";
import { approvalBlockers, overridable } from "../production/scriptreview.js";
import { plannedDeliverables, templateFor } from "../web/lifecycle.js";
import { audit } from "./audit.js";
import { findingsOf, passesOf } from "./scriptreview.js";
import { inTransaction, pool, type Db } from "./pool.js";

export interface Deliverable {
  id: number; recordId: number | null; shortItemId: number | null; channel: string; kind: DeliverableKind; title: string;
  personId: number | null; personName: string | null; dueAt: Date | null; state: DeliverableState; rank: number;
  versions: number; pendingExtension: boolean; createdAt: Date; updatedAt: Date; recordTitle: string | null; airDate: string | null;
  /** Bumped on every change (S03-F08): a form carries it, and a stale one is refused instead of overwriting. */
  rowVersion: number;
}
export interface Version { id: number; version: number; link: string; note: string; checks: unknown; body: string | null; submittedBy: string; submittedAt: Date; review: "pending" | "approved" | "changes"; feedback: string; checklist: unknown; reviewedBy: string | null; reviewedAt: Date | null }
export interface Extension { id: number; requestedDue: Date; previousDue: Date | null; reason: string; state: "pending" | "approved" | "declined"; requestedBy: string; decidedBy: string | null; createdAt: Date }

const SELECT = `SELECT d.*, pe.display_name AS person_name, r.title AS record_title, to_char(r.air_date, 'YYYY-MM-DD') AS air,
    (SELECT count(*)::int FROM deliverable_versions v WHERE v.deliverable_id = d.id) AS versions,
    EXISTS (SELECT 1 FROM deliverable_extensions x WHERE x.deliverable_id = d.id AND x.state = 'pending') AS pending_ext
  FROM deliverables d LEFT JOIN people pe ON pe.id = d.person_id LEFT JOIN records r ON r.id = d.record_id`;

const toDeliverable = (r: Record<string, unknown>): Deliverable => ({
  id: Number(r.id), recordId: r.record_id === null ? null : Number(r.record_id), shortItemId: r.short_item_id === null ? null : Number(r.short_item_id),
  channel: String(r.channel), kind: r.kind as DeliverableKind, title: String(r.title ?? ""), personId: r.person_id === null ? null : Number(r.person_id),
  personName: (r.person_name as string) ?? null, dueAt: (r.due_at as Date) ?? null, state: r.state as DeliverableState, rank: Number(r.rank ?? 0),
  versions: Number(r.versions ?? 0), pendingExtension: Boolean(r.pending_ext), createdAt: r.created_at as Date, updatedAt: r.updated_at as Date,
  recordTitle: (r.record_title as string) ?? null, airDate: (r.air as string) ?? null, rowVersion: Number(r.row_version ?? 1),
});

export interface DeliverableFilter { channel?: string; kind?: string; personId?: number; includeDone?: boolean; recordId?: number }

export async function listDeliverables(scope: ChannelScope, f: DeliverableFilter = {}, limit = 400): Promise<Deliverable[]> {
  const params: unknown[] = [];
  let where = "WHERE true";
  if (!f.includeDone) where += " AND (d.state IN ('open', 'submitted', 'changes') OR d.updated_at > now() - interval '14 days')";
  if (f.channel) { params.push(f.channel); where += ` AND d.channel = $${params.length}`; }
  if (f.kind) { params.push(f.kind); where += ` AND d.kind = $${params.length}`; }
  if (f.personId) { params.push(f.personId); where += ` AND d.person_id = $${params.length}`; }
  if (f.recordId) { params.push(f.recordId); where += ` AND d.record_id = $${params.length}`; }
  where += scopeClause(scope, "d.channel", params);
  params.push(limit);
  const { rows } = await pool.query(`${SELECT} ${where} ORDER BY d.rank, d.due_at NULLS LAST, d.id LIMIT $${params.length}`, params);
  return rows.map(toDeliverable);
}

export async function getDeliverable(id: number): Promise<Deliverable | null> {
  const { rows } = await pool.query(`${SELECT} WHERE d.id = $1`, [id]);
  return rows[0] ? toDeliverable(rows[0]) : null;
}

export async function deliverableDetail(id: number): Promise<{ versions: Version[]; extensions: Extension[] }> {
  const [v, x] = await Promise.all([
    pool.query("SELECT * FROM deliverable_versions WHERE deliverable_id = $1 ORDER BY version DESC", [id]),
    pool.query("SELECT * FROM deliverable_extensions WHERE deliverable_id = $1 ORDER BY created_at DESC", [id]),
  ]);
  return {
    versions: v.rows.map((r) => ({ id: Number(r.id), version: Number(r.version), link: String(r.link), note: String(r.note), checks: r.checks ?? null, body: r.body ?? null, submittedBy: String(r.submitted_by), submittedAt: r.submitted_at, review: r.review, feedback: String(r.feedback), checklist: r.checklist, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at })),
    extensions: x.rows.map((r) => ({ id: Number(r.id), requestedDue: r.requested_due, previousDue: r.previous_due, reason: String(r.reason), state: r.state, requestedBy: String(r.requested_by), decidedBy: r.decided_by, createdAt: r.created_at })),
  };
}

export async function createDeliverable(d: { recordId: number | null; shortItemId?: number | null; channel: string; kind: DeliverableKind; title: string; personId: number | null; dueAt: Date | null; by: string }): Promise<number> {
  return inTransaction(async (c) => {
    const { rows } = await c.query(
      "INSERT INTO deliverables (record_id, short_item_id, channel, kind, title, person_id, due_at, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
      [d.recordId, d.shortItemId ?? null, d.channel, d.kind, d.title, d.personId, d.dueAt, d.by],
    );
    const id = Number(rows[0].id);
    await audit({ action: "deliverable.created", entityType: "deliverable", entityId: id, after: { kind: d.kind, channel: d.channel, personId: d.personId, dueAt: d.dueAt } }, c);
    return id;
  });
}

/** What a stale form gets (S03-F08). */
export const STALE = "Someone else changed this while you had it open. Here it is as it is now; check it and try again.";

/**
 * The one place a deliverable's state changes (S03-F07). Locks the row, checks
 * the rule (production/deliverables.ts transitionProblem), refuses a stale
 * expected version, writes the state, bumps the version, and records the
 * transition and an audit event — all in the caller's transaction.
 */
export async function transition(c: Db, id: number, to: DeliverableState, action: TransitionAction, ctx: TransitionContext & { by: string; expectedVersion?: number | null }): Promise<{ ok: true; from: DeliverableState } | { ok: false; reason: string; stale?: boolean }> {
  const { rows } = await c.query("SELECT state, row_version FROM deliverables WHERE id = $1 FOR UPDATE", [id]);
  if (!rows[0]) return { ok: false, reason: "Not found." };
  const from = rows[0].state as DeliverableState;
  if (ctx.expectedVersion != null && Number(rows[0].row_version) !== ctx.expectedVersion) return { ok: false, reason: STALE, stale: true };
  const problem = transitionProblem(from, to, action, ctx);
  if (problem) return { ok: false, reason: problem };
  await c.query("UPDATE deliverables SET state = $2, row_version = row_version + 1, updated_at = now() WHERE id = $1", [id, to]);
  const reason = (action === "review" ? ctx.feedback : ctx.reason)?.slice(0, 2000) ?? "";
  await c.query("INSERT INTO deliverable_transitions (deliverable_id, from_state, to_state, action, reason, by_label) VALUES ($1, $2, $3, $4, $5, $6)", [id, from, to, action, reason, ctx.by.slice(0, 120)]);
  return { ok: true, from };
}

/** Bump the version for a change that isn't a state change (assignee, deadline), refusing a stale one. */
async function touch(c: Db, id: number, expectedVersion: number | null | undefined): Promise<"ok" | "missing" | "stale"> {
  const { rows } = await c.query("SELECT row_version FROM deliverables WHERE id = $1 FOR UPDATE", [id]);
  if (!rows[0]) return "missing";
  if (expectedVersion != null && Number(rows[0].row_version) !== expectedVersion) return "stale";
  await c.query("UPDATE deliverables SET row_version = row_version + 1, updated_at = now() WHERE id = $1", [id]);
  return "ok";
}

/** The person hands in a version. Only from To do or Changes asked; the deliverable goes to review. */
export async function submitVersion(id: number, v: { link: string; note: string; by: string; checks?: unknown; body?: string }): Promise<{ ok: true; version: number } | { ok: false; reason: string }> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT state FROM deliverables WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return { ok: false, reason: "Not found." };
    if (rows[0].state === "submitted") return { ok: false, reason: "It's already waiting for review." };
    const moved = await transition(c, id, "submitted", "submit", { actor: "assignee", canApprove: false, hasNewVersion: true, by: v.by });
    if (!moved.ok) return { ok: false, reason: "This can't take a new version now." };
    const n = await c.query("SELECT COALESCE(max(version), 0) + 1 AS n FROM deliverable_versions WHERE deliverable_id = $1", [id]);
    const version = Number(n.rows[0].n);
    await c.query("INSERT INTO deliverable_versions (deliverable_id, version, link, note, submitted_by, checks, body) VALUES ($1, $2, $3, $4, $5, $6, $7)", [id, version, v.link, v.note, v.by, v.checks === undefined ? null : JSON.stringify(v.checks), v.body?.trim() ? v.body.slice(0, 100_000) : null]);
    await audit({ action: "deliverable.submitted", entityType: "deliverable", entityId: id, after: { version } }, c);
    return { ok: true, version };
  });
}

/**
 * A reviewer approves the latest version or asks for changes (with feedback and the checklist they ticked).
 * Approval checks (S03-F07): the version they looked at (`intendedVersion`) is still the latest; and when
 * the script has review passes, every pass is done or skipped and no blocking finding is open — unless a
 * manager overrides with a reason, which is recorded.
 */
export async function reviewVersion(id: number, r: { decision: "approved" | "changes"; feedback: string; checklist: unknown; by: string; canApprove?: boolean; expectedVersion?: number | null; intendedVersion?: number | null; override?: string }): Promise<string | null> {
  return inTransaction(async (c) => {
    await c.query("SELECT id FROM deliverables WHERE id = $1 FOR UPDATE", [id]);
    const v = await c.query("SELECT id, version FROM deliverable_versions WHERE deliverable_id = $1 ORDER BY version DESC LIMIT 1", [id]);
    const latest = v.rows[0] ? Number(v.rows[0].version) : null;
    if (r.intendedVersion != null && latest !== null && r.intendedVersion !== latest) return `You were looking at version ${r.intendedVersion}, but version ${latest} has been handed in since. Review the new one.`;
    let override = "";
    if (r.decision === "approved") {
      const [passes, findings] = await Promise.all([passesOf(id, c), findingsOf(id, c)]);
      if (passes.length) {
        const blockers = approvalBlockers({ passes, findings, intendedVersion: r.intendedVersion ?? null, latestVersion: latest });
        if (blockers.length) {
          if (!r.override?.trim() || !overridable(blockers)) return `Not yet: ${blockers.join(" ")}${overridable(blockers) ? " A manager can approve anyway with a reason." : ""}`;
          override = r.override.trim().slice(0, 500);
          await audit({ action: "deliverable.approval_override", entityType: "deliverable", entityId: id, after: { blockers }, reason: override }, c);
        }
      }
    }
    const moved = await transition(c, id, r.decision, "review", { actor: "manager", canApprove: r.canApprove ?? true, feedback: override ? `${r.feedback}${r.feedback ? "\n\n" : ""}Approved over: ${override}` : r.feedback, by: r.by, expectedVersion: r.expectedVersion });
    if (!moved.ok) return moved.reason === "That move isn't possible from here." ? "There's no version waiting for review." : moved.reason;
    if (!v.rows[0]) throw new Error("a submitted deliverable has no version");
    await c.query("UPDATE deliverable_versions SET review = $2, feedback = $3, checklist = $4, reviewed_by = $5, reviewed_at = now() WHERE id = $1", [v.rows[0].id, r.decision, r.feedback, r.checklist === null ? null : JSON.stringify(r.checklist), r.by]);
    await audit({ action: `deliverable.${r.decision === "approved" ? "approved" : "changes_requested"}`, entityType: "deliverable", entityId: id, after: { version: latest, override: override || undefined } }, c);
    return null;
  });
}

/**
 * A manager moves a card on the board (drag and drop or the Move menu). The
 * board can cancel, reopen, or approve what's waiting for review (recorded on
 * the version like any approval); everything else has its own form.
 */
export async function moveDeliverable(id: number, to: DeliverableState, action: TransitionAction, opts: { by: string; canApprove: boolean; reason?: string; expectedVersion?: number | null }): Promise<{ ok: true; from: DeliverableState } | { ok: false; reason: string; stale?: boolean }> {
  return inTransaction(async (c) => {
    if (action === "review" && (await c.query("SELECT 1 FROM review_passes WHERE deliverable_id = $1 LIMIT 1", [id])).rows.length) return { ok: false, reason: "This script has review passes: approve it from its review page." };
    const moved = await transition(c, id, to, action, { actor: "manager", canApprove: opts.canApprove, reason: opts.reason, feedback: action === "review" ? "Approved from the board." : undefined, by: opts.by, expectedVersion: opts.expectedVersion });
    if (!moved.ok) return moved;
    if (action === "review") await c.query("UPDATE deliverable_versions SET review = 'approved', feedback = 'Approved from the board.', reviewed_by = $2, reviewed_at = now() WHERE id = (SELECT id FROM deliverable_versions WHERE deliverable_id = $1 ORDER BY version DESC LIMIT 1)", [id, opts.by]);
    await audit({ action: "deliverable.moved", entityType: "deliverable", entityId: id, before: { state: moved.from }, after: { state: to, action, by: opts.by }, reason: opts.reason || undefined }, c);
    return moved;
  });
}

/** Every recorded state change of a deliverable, oldest first. */
export async function transitionsOf(id: number): Promise<Array<{ from: string; to: string; action: string; reason: string; by: string; at: Date }>> {
  const { rows } = await pool.query("SELECT from_state, to_state, action, reason, by_label, at FROM deliverable_transitions WHERE deliverable_id = $1 ORDER BY at, id", [id]);
  return rows.map((r) => ({ from: String(r.from_state), to: String(r.to_state), action: String(r.action), reason: String(r.reason), by: String(r.by_label), at: r.at }));
}

export async function requestExtension(id: number, e: { requestedDue: Date; reason: string; by: string }): Promise<string | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT due_at, state FROM deliverables WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return "Not found.";
    if (rows[0].state === "approved" || rows[0].state === "cancelled") return "This is finished.";
    const pending = await c.query("SELECT 1 FROM deliverable_extensions WHERE deliverable_id = $1 AND state = 'pending'", [id]);
    if (pending.rows.length) return "You've already asked; the manager will answer.";
    if (rows[0].due_at && e.requestedDue <= rows[0].due_at) return "Pick a date after the current deadline.";
    await c.query("INSERT INTO deliverable_extensions (deliverable_id, requested_due, previous_due, reason, requested_by) VALUES ($1, $2, $3, $4, $5)", [id, e.requestedDue, rows[0].due_at, e.reason, e.by]);
    await audit({ action: "deliverable.extension_requested", entityType: "deliverable", entityId: id, after: { requestedDue: e.requestedDue } }, c);
    return null;
  });
}

export async function decideExtension(extId: number, approve: boolean, by: string): Promise<{ deliverableId: number } | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT deliverable_id, requested_due FROM deliverable_extensions WHERE id = $1 AND state = 'pending' FOR UPDATE", [extId]);
    if (!rows[0]) return null;
    const did = Number(rows[0].deliverable_id);
    await c.query("UPDATE deliverable_extensions SET state = $2, decided_by = $3, decided_at = now() WHERE id = $1", [extId, approve ? "approved" : "declined", by]);
    if (approve) await c.query("UPDATE deliverables SET due_at = $2, row_version = row_version + 1, updated_at = now() WHERE id = $1", [did, rows[0].requested_due]);
    await audit({ action: approve ? "deliverable.extension_approved" : "deliverable.extension_declined", entityType: "deliverable", entityId: did }, c);
    return { deliverableId: did };
  });
}

export async function pendingExtensions(scope: ChannelScope): Promise<Array<{ id: number; deliverableId: number; title: string; channel: string; person: string | null; requestedDue: Date; previousDue: Date | null; reason: string }>> {
  const params: unknown[] = [];
  const { rows } = await pool.query(
    `SELECT x.id, x.deliverable_id, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title, d.channel, pe.display_name AS person, x.requested_due, x.previous_due, x.reason
       FROM deliverable_extensions x JOIN deliverables d ON d.id = x.deliverable_id LEFT JOIN records r ON r.id = d.record_id LEFT JOIN people pe ON pe.id = d.person_id
      WHERE x.state = 'pending'${scopeClause(scope, "d.channel", params)} ORDER BY x.created_at`, params);
  return rows.map((r) => ({ id: Number(r.id), deliverableId: Number(r.deliverable_id), title: String(r.title), channel: String(r.channel), person: r.person, requestedDue: r.requested_due, previousDue: r.previous_due, reason: String(r.reason) }));
}

// ── review templates ──────────────────────────────────────────────────────

export interface ReviewTemplate { id: number; slug: string; name: string; appliesTo: string; items: string[] }
export async function listTemplates(): Promise<ReviewTemplate[]> {
  const { rows } = await pool.query("SELECT id, slug, name, applies_to, items FROM review_templates WHERE archived_at IS NULL ORDER BY name");
  return rows.map((r) => ({ id: Number(r.id), slug: String(r.slug), name: String(r.name), appliesTo: String(r.applies_to), items: r.items as string[] }));
}

// ── Shorts batches ─────────────────────────────────────────────────────────

export interface ShortBatch { id: number; channel: string; format: string; title: string; target: number; dueDate: string | null; state: string; states: string[] }
export async function listBatches(scope: ChannelScope): Promise<ShortBatch[]> {
  const params: unknown[] = [];
  const { rows } = await pool.query(
    `SELECT b.id, b.channel, b.format, b.title, b.target, to_char(b.due_date, 'YYYY-MM-DD') AS due, b.state,
            COALESCE((SELECT array_agg(s.state) FROM short_items s WHERE s.batch_id = b.id), '{}') AS states
       FROM short_batches b WHERE (b.state IN ('planned', 'active') OR b.updated_at > now() - interval '30 days')${scopeClause(scope, "b.channel", params)}
      ORDER BY b.due_date NULLS LAST, b.id`, params);
  return rows.map((r) => ({ id: Number(r.id), channel: String(r.channel), format: String(r.format), title: String(r.title), target: Number(r.target), dueDate: r.due, state: String(r.state), states: r.states as string[] }));
}

export async function createBatch(b: { channel: string; format: string; title: string; target: number; dueDate: string | null }): Promise<number> {
  const { rows } = await pool.query("INSERT INTO short_batches (channel, format, title, target, due_date) VALUES ($1, $2, $3, $4, $5) RETURNING id", [b.channel, b.format, b.title, b.target, b.dueDate]);
  const id = Number(rows[0].id);
  await audit({ action: "shorts.batch.created", entityType: "short_batch", entityId: id, after: b });
  return id;
}

/** Put a Short in a batch (same channel only), or take it out (batch null). */
export async function setShortBatch(shortId: number, batchId: number | null): Promise<string | null> {
  if (batchId !== null) {
    const { rows } = await pool.query("SELECT (SELECT channel FROM short_items WHERE id = $1) = (SELECT channel FROM short_batches WHERE id = $2) AS same", [shortId, batchId]);
    if (!rows[0]?.same) return "A Short can only join a batch for its own channel.";
  }
  const r = await pool.query("UPDATE short_items SET batch_id = $2, updated_at = now() WHERE id = $1 RETURNING id", [shortId, batchId]);
  if (!r.rows.length) return "Not found.";
  await audit({ action: "shorts.batch.assigned", entityType: "short", entityId: shortId, after: { batchId } });
  return null;
}

export async function setBatchState(id: number, state: string): Promise<boolean> {
  const r = await pool.query("UPDATE short_batches SET state = $2, updated_at = now() WHERE id = $1 RETURNING id", [id, state]);
  if (r.rows.length) await audit({ action: "shorts.batch.state", entityType: "short_batch", entityId: id, after: { state } });
  return r.rows.length > 0;
}

/** Give a deliverable to a person (or nobody). The scheduling page's recommendations post here through the route. A stale expected version is refused. */
export async function assignDeliverable(id: number, personId: number | null, by: string, expectedVersion?: number | null): Promise<"ok" | "missing" | "stale"> {
  return inTransaction(async (c) => {
    const r = await touch(c, id, expectedVersion);
    if (r !== "ok") return r;
    const before = (await c.query("SELECT person_id FROM deliverables WHERE id = $1", [id])).rows[0];
    await c.query("UPDATE deliverables SET person_id = $2 WHERE id = $1", [id, personId]);
    await audit({ action: "deliverable.assigned", entityType: "deliverable", entityId: id, before: { personId: before.person_id === null ? null : Number(before.person_id) }, after: { personId, by } }, c);
    return "ok";
  });
}

/** The facts the scheduling service needs, in its own shapes. */
export async function scheduleFacts(scope: ChannelScope, today: string): Promise<{
  people: SPerson[];
  windows: Array<{ personId: number; startsOn: string; endsOn: string; kind: string; confidence: string }>;
  items: SItem[];
}> {
  const params: unknown[] = [today];
  const people = await teamDirectory(scope);
  const ids = people.map((p) => p.id);
  const [w, d, other, legacy, dir] = await Promise.all([
    // Only these people's windows, and never archived ones (S03-F06).
    pool.query("SELECT person_id, to_char(starts_on, 'YYYY-MM-DD') AS s, to_char(ends_on, 'YYYY-MM-DD') AS e, kind, confidence FROM availability_windows WHERE person_id = ANY($2::bigint[]) AND archived_at IS NULL AND ends_on >= $1::date - 7", [today, ids]),
    pool.query(`SELECT d.id, d.person_id, d.kind, d.channel, d.record_id, to_char(d.due_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS due, d.state, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title
                  FROM deliverables d LEFT JOIN records r ON r.id = d.record_id
                 WHERE d.state IN ('open', 'changes', 'submitted') AND (d.due_at IS NULL OR d.due_at >= $1::date - 14)${scopeClause(scope, "d.channel", params)}`, params),
    // A limited manager still needs to know their people are busy elsewhere: counted per day, with no titles or channels.
    scope.kind === "all" ? Promise.resolve({ rows: [] as Array<Record<string, unknown>> }) : pool.query(
      `SELECT person_id, to_char(due_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS due, count(*)::int AS n FROM deliverables
        WHERE state IN ('open', 'changes', 'submitted') AND person_id = ANY($2::bigint[]) AND due_at >= $1::date - 14 AND NOT (channel = ANY($3::text[]))
        GROUP BY 1, 2`, [today, ids, [...scope.channels]]),
    // The older VO and editing assignments and the owner's VOs (S03-F09): the same work, whatever form it was recorded in.
    loadWork(today),
    loadPeople().then((p) => p.directory),
  ]);
  // The owner's days off are their time away.
  const ownerOff = scope.kind === "all" ? [...(await ownerDaysOff(shiftDate(today, -7)))].map((day) => ({ personId: OWNER_ID, startsOn: day, endsOn: day, kind: "time_off", confidence: "confirmed" })) : [];
  const keyToPerson = new Map(dir.flatMap((p) => p.keys.map((k) => [k, p.id] as const)));
  const inScope = (channel: string | null) => scope.kind === "all" || (channel !== null && scope.channels.has(channel));
  let opaque = 0;
  const elsewhere: SItem[] = other.rows.flatMap((r) => Array.from({ length: Number(r.n) }, () => ({ id: -(++opaque), personId: Number(r.person_id), kind: "other", channel: "", due: String(r.due), state: "open", title: "Work for another department", source: "elsewhere" as const })));
  // Legacy work outside a limited manager's channels shows only as opaque load for their own people.
  const legacyIn = legacy.filter((x) => inScope(x.channel) && (x.who !== "owner" || scope.kind === "all"));
  for (const x of legacy) {
    if (inScope(x.channel)) continue;
    const pid = keyToPerson.get(x.who);
    if (pid !== undefined && ids.includes(pid)) elsewhere.push({ id: -(++opaque), personId: pid, kind: "other", channel: "", due: x.due, state: "open", title: "Work for another department", source: "elsewhere" });
  }
  const items = canonicalItems(
    d.rows.map((r) => ({ id: Number(r.id), personId: r.person_id === null ? null : Number(r.person_id), kind: String(r.kind), channel: String(r.channel), due: r.due ?? null, state: String(r.state), title: String(r.title), recordId: r.record_id === null ? null : Number(r.record_id) })),
    legacyIn,
    (who) => keyToPerson.get(who) ?? null,
  );
  const withOwner = scope.kind === "all" && items.some((i) => i.personId === OWNER_ID) ? [{ id: OWNER_ID, label: "You (owner)", roles: [], channels: [] }, ...people] : people;
  return {
    people: withOwner,
    windows: [...w.rows.map((r) => ({ personId: Number(r.person_id), startsOn: String(r.s), endsOn: String(r.e), kind: String(r.kind), confidence: String(r.confidence) })), ...ownerOff],
    items: [...items, ...elsewhere],
  };
}

export async function dailyCapacity(): Promise<number> {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key = 'schedule.daily_capacity'");
  return capacityOf(rows[0]?.value);
}
export async function setDailyCapacity(n: number): Promise<void> {
  await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('schedule.daily_capacity', $1, false) ON CONFLICT (key) DO UPDATE SET value = $1", [String(capacityOf(n))]);
  await audit({ action: "schedule.capacity.set", entityType: "setting", entityId: "schedule.daily_capacity", after: { value: capacityOf(n) } });
}

/**
 * The people a manager may see (S03-F06): everyone for an unrestricted
 * account; otherwise only people who work on the manager's channels (their
 * people.channels) or have deliverables there. Never the whole directory.
 */
export async function teamDirectory(scope: ChannelScope): Promise<Array<{ id: number; label: string; roles: string[]; channels: string[]; capacity: number | null; accepting: boolean }>> {
  const shape = (r: Record<string, unknown>, channels: string[]) => ({ id: Number(r.id), label: String(r.display_name), roles: (r.roles as string[]) ?? [], channels, capacity: r.daily_capacity === null ? null : Number(r.daily_capacity), accepting: r.accepting_work !== false });
  if (scope.kind === "all") {
    const { rows } = await pool.query("SELECT id, display_name, roles, channels, daily_capacity, accepting_work FROM people WHERE status = 'active' ORDER BY display_name");
    return rows.map((r) => shape(r, (r.channels as string[]) ?? []));
  }
  const ch = [...scope.channels];
  const { rows } = await pool.query(
    `SELECT id, display_name, roles, channels, daily_capacity, accepting_work FROM people p WHERE status = 'active'
        AND (p.channels && $1::text[] OR EXISTS (SELECT 1 FROM deliverables d WHERE d.person_id = p.id AND d.channel = ANY($1::text[])))
      ORDER BY display_name`, [ch]);
  // Only the channels they share with this manager: the rest of someone's work isn't this manager's business.
  return rows.map((r) => shape(r, ((r.channels as string[]) ?? []).filter((c) => scope.channels.has(c))));
}

/** A person's own capacity (effort units a day; null = the studio's) and whether they take new work. */
export async function setPersonCapacity(id: number, capacity: number | null, accepting: boolean, by: string): Promise<boolean> {
  return inTransaction(async (c) => {
    const before = (await c.query("SELECT daily_capacity, accepting_work FROM people WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!before) return false;
    await c.query("UPDATE people SET daily_capacity = $2, accepting_work = $3, updated_at = now() WHERE id = $1", [id, capacity, accepting]);
    await audit({ action: "people.capacity.set", entityType: "person", entityId: id, before: { capacity: before.daily_capacity === null ? null : Number(before.daily_capacity), accepting: before.accepting_work }, after: { capacity, accepting, by } }, c);
    return true;
  });
}

/**
 * Set up a video's deliverables from its workflow template (S03 §9). Each gets
 * the key record:<id>:<kind>, so doing it again — or syncing existing records
 * — never duplicates. Work already recorded as a deliverable, a narration
 * assignment, the owner's VO or an editing assignment is left where it is.
 * No due dates are invented.
 */
export async function generateDeliverables(recordId: number, by: string): Promise<{ created: string[]; skipped: Array<{ kind: string; why: string }> } | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query(
      `SELECT r.id, r.channel, r.category, a.record_id IS NOT NULL AND (a.narrator_id IS NOT NULL OR a.override = 'delegated') AS vo_assignment,
              a.record_id IS NULL OR (a.narrator_id IS NULL AND a.override IS DISTINCT FROM 'delegated') AS owner_vo, e.editor IS NOT NULL AS has_editor,
              COALESCE((SELECT array_agg(d.kind) FROM deliverables d WHERE d.record_id = r.id AND d.state <> 'cancelled'), '{}') AS kinds
         FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id LEFT JOIN edit_assignments e ON e.record_id = r.id WHERE r.id = $1 FOR UPDATE OF r`, [recordId]);
    const r = rows[0];
    if (!r || !r.channel) return null;
    const plan = plannedDeliverables(templateFor(String(r.category)), { kinds: r.kinds as string[], hasVoAssignment: Boolean(r.vo_assignment), ownerVo: Boolean(r.owner_vo) && String(r.category) === "stories", hasEditor: Boolean(r.has_editor) });
    const created: string[] = [];
    for (const p of plan.filter((x) => x.create)) {
      const ins = await c.query("INSERT INTO deliverables (record_id, channel, kind, created_by, idem_key) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idem_key) WHERE idem_key IS NOT NULL DO NOTHING RETURNING id", [recordId, r.channel, p.kind, by.slice(0, 120), `record:${recordId}:${p.kind}`]);
      if (ins.rows[0]) created.push(p.kind);
    }
    if (created.length) await audit({ action: "deliverables.generated", entityType: "record", entityId: recordId, after: { created, template: r.category, by } }, c);
    return { created, skipped: plan.filter((x) => !x.create).map((x) => ({ kind: x.kind, why: x.why })) };
  });
}
