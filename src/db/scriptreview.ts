/**
 * Script review facts (Sprint 03 §10): passes A–I per script deliverable and
 * the findings raised in them. Rules are in production/scriptreview.ts.
 * Starting a review is idempotent (one pass per code per deliverable).
 */
import { passWaitingOn, SCRIPT_PASSES, type Finding, type Pass, type PassState } from "../production/scriptreview.js";
import { audit } from "./audit.js";
import { inTransaction, pool, type Db } from "./pool.js";

export interface PassRow extends Pass { id: number; notes: string; completedBy: string | null; completedAt: Date | null; reviewerName: string | null; instructions: string }
export interface FindingRow extends Finding { version: number | null; body: string; createdBy: string; createdAt: Date; resolvedBy: string | null; resolution: string }

export async function passesOf(deliverableId: number, db: Db = pool): Promise<PassRow[]> {
  const { rows } = await db.query(
    `SELECT p.*, pe.display_name AS reviewer_name FROM review_passes p LEFT JOIN people pe ON pe.id = p.reviewer_person_id WHERE p.deliverable_id = $1 ORDER BY p.stage, p.code`, [deliverableId]);
  return rows.map((r) => ({
    id: Number(r.id), code: String(r.code), label: String(r.label), stage: Number(r.stage), state: r.state as PassState,
    reviewerPersonId: r.reviewer_person_id === null ? null : Number(r.reviewer_person_id), version: r.version === null ? null : Number(r.version),
    notes: String(r.notes), completedBy: r.completed_by, completedAt: r.completed_at, reviewerName: r.reviewer_name ?? null,
    instructions: SCRIPT_PASSES.find((d) => d.code === r.code)?.instructions ?? "",
  }));
}

export async function findingsOf(deliverableId: number, db: Db = pool): Promise<FindingRow[]> {
  const { rows } = await db.query("SELECT * FROM review_findings WHERE deliverable_id = $1 ORDER BY resolved_at IS NOT NULL, blocking DESC, created_at", [deliverableId]);
  return rows.map((r) => ({
    id: Number(r.id), passCode: String(r.pass_code), blocking: Boolean(r.blocking), resolved: r.resolved_at !== null, version: r.version === null ? null : Number(r.version),
    body: String(r.body), createdBy: String(r.created_by), createdAt: r.created_at, resolvedBy: r.resolved_by, resolution: String(r.resolution),
  }));
}

/** Set up the nine passes (again is harmless: existing passes are kept as they are). */
export async function startScriptReview(deliverableId: number, by: string): Promise<number> {
  return inTransaction(async (c) => {
    let added = 0;
    for (const p of SCRIPT_PASSES) {
      const r = await c.query("INSERT INTO review_passes (deliverable_id, code, label, stage) VALUES ($1, $2, $3, $4) ON CONFLICT (deliverable_id, code) DO NOTHING RETURNING id", [deliverableId, p.code, p.label, p.stage]);
      added += r.rows.length;
    }
    if (added) await audit({ action: "review.passes.started", entityType: "deliverable", entityId: deliverableId, after: { passes: added, by } }, c);
    return added;
  });
}

const latestVersion = async (c: Db, deliverableId: number) => {
  const { rows } = await c.query("SELECT max(version) AS v FROM deliverable_versions WHERE deliverable_id = $1", [deliverableId]);
  return rows[0]?.v === null || rows[0]?.v === undefined ? null : Number(rows[0].v);
};

/** A manager sets a pass's reviewer and stage, or skips/reopens it. */
export async function setPass(deliverableId: number, code: string, change: { reviewerPersonId?: number | null; stage?: number; state?: "open" | "skipped" }, by: string): Promise<string | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT id, state FROM review_passes WHERE deliverable_id = $1 AND code = $2 FOR UPDATE", [deliverableId, code]);
    if (!rows[0]) return "That pass isn't set up.";
    if (change.stage !== undefined && (!Number.isInteger(change.stage) || change.stage < 1 || change.stage > 9)) return "Stages are 1 to 9.";
    if (change.reviewerPersonId !== undefined) await c.query("UPDATE review_passes SET reviewer_person_id = $2 WHERE id = $1", [rows[0].id, change.reviewerPersonId]);
    if (change.stage !== undefined) await c.query("UPDATE review_passes SET stage = $2 WHERE id = $1", [rows[0].id, change.stage]);
    if (change.state) await c.query("UPDATE review_passes SET state = $2, completed_by = CASE WHEN $2 = 'open' THEN NULL ELSE $3 END, completed_at = CASE WHEN $2 = 'open' THEN NULL ELSE now() END WHERE id = $1", [rows[0].id, change.state, by]);
    await audit({ action: "review.pass.changed", entityType: "deliverable", entityId: deliverableId, after: { code, ...change, by } }, c);
    return null;
  });
}

/** A reviewer finishes a pass on the latest version. Earlier stages must be finished first. `asPerson`: a contractor may only finish their own pass. */
export async function completePass(deliverableId: number, code: string, notes: string, by: string, asPerson: number | null = null): Promise<string | null> {
  return inTransaction(async (c) => {
    await c.query("SELECT id FROM deliverables WHERE id = $1 FOR UPDATE", [deliverableId]);
    const passes = await passesOf(deliverableId, c);
    const me = passes.find((p) => p.code === code);
    if (!me) return "That pass isn't set up.";
    if (asPerson !== null && me.reviewerPersonId !== asPerson) return "This pass is someone else's.";
    if (me.state !== "open") return "This pass is already finished.";
    const waiting = passWaitingOn(passes, code);
    if (waiting.length) return `Pass ${code} waits for ${waiting.join(", ")} first.`;
    const version = await latestVersion(c, deliverableId);
    if (version === null) return "Nothing has been handed in to review.";
    await c.query("UPDATE review_passes SET state = 'done', version = $2, notes = $3, completed_by = $4, completed_at = now() WHERE id = $1", [me.id, version, notes.slice(0, 4000), by.slice(0, 120)]);
    await audit({ action: "review.pass.done", entityType: "deliverable", entityId: deliverableId, after: { code, version, by } }, c);
    return null;
  });
}

export async function addFinding(deliverableId: number, f: { passCode: string; body: string; blocking: boolean; by: string }): Promise<string | null> {
  if (!f.body.trim()) return "Say what the finding is.";
  if (!SCRIPT_PASSES.some((p) => p.code === f.passCode)) return "Choose which pass it's from.";
  return inTransaction(async (c) => {
    const version = await latestVersion(c, deliverableId);
    const { rows } = await c.query("INSERT INTO review_findings (deliverable_id, pass_code, version, body, blocking, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [deliverableId, f.passCode, version, f.body.slice(0, 4000), f.blocking, f.by.slice(0, 120)]);
    await audit({ action: "review.finding.added", entityType: "deliverable", entityId: deliverableId, after: { finding: Number(rows[0].id), pass: f.passCode, blocking: f.blocking } }, c);
    return null;
  });
}

export async function resolveFinding(deliverableId: number, findingId: number, resolution: string, by: string): Promise<string | null> {
  if (!resolution.trim()) return "Say how it was resolved.";
  return inTransaction(async (c) => {
    const r = await c.query("UPDATE review_findings SET resolved_at = now(), resolved_by = $3, resolution = $4 WHERE id = $1 AND deliverable_id = $2 AND resolved_at IS NULL RETURNING id", [findingId, deliverableId, by.slice(0, 120), resolution.slice(0, 2000)]);
    if (!r.rows[0]) return "That finding is already resolved.";
    await audit({ action: "review.finding.resolved", entityType: "deliverable", entityId: deliverableId, after: { finding: findingId } }, c);
    return null;
  });
}

/** Passes assigned to a person that they can work on, for their own page. */
export async function passesFor(personId: number): Promise<Array<{ deliverableId: number; code: string; label: string; title: string; channel: string; waiting: boolean }>> {
  const { rows } = await pool.query(
    `SELECT p.deliverable_id, p.code, p.label, p.stage, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title, d.channel,
            EXISTS (SELECT 1 FROM review_passes q WHERE q.deliverable_id = p.deliverable_id AND q.stage < p.stage AND q.state = 'open') AS waiting
       FROM review_passes p JOIN deliverables d ON d.id = p.deliverable_id LEFT JOIN records r ON r.id = d.record_id
      WHERE p.reviewer_person_id = $1 AND p.state = 'open' AND d.state IN ('open', 'submitted', 'changes') ORDER BY waiting, d.due_at NULLS LAST`, [personId]);
  return rows.map((r) => ({ deliverableId: Number(r.deliverable_id), code: String(r.code), label: String(r.label), title: String(r.title), channel: String(r.channel), waiting: Boolean(r.waiting) }));
}
