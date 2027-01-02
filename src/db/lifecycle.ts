/**
 * Loading videos with their lifecycle facts, and setting tracked milestones
 * and script review stages (migration 071). Every change is audited.
 */
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";
import { scriptFor } from "../web/scriptindex.js";
import { lifecycle, MILESTONE_IDS, type LifecycleFacts, type MilestoneState, type MilestoneView } from "../web/lifecycle.js";

export interface LifecycleRecord {
  id: number;
  channel: string | null;
  category: string;
  title: string | null;
  code: string | null;
  air: string | null;
  voDue: Date | null;
  assignee: string | null;
  editor: string | null;
  narrator: string | null;
  paused: boolean;
  facts: LifecycleFacts;
  views: MilestoneView[];
}

export interface LifecycleFilter {
  from: string;
  to: string;
  channel?: string;
  category?: string;
  assignee?: string;
  /** Limit to these channels (a restricted account). */
  channels?: string[] | null;
  limit?: number;
}

export async function loadLifecycle(f: LifecycleFilter): Promise<LifecycleRecord[]> {
  const args: unknown[] = [f.from, f.to];
  const where = ["r.air_date BETWEEN $1::date AND $2::date", "r.status <> 'removed'", "r.kind = 'assignment'", "r.batch_no IS NULL"];
  if (f.channel) where.push(`r.channel = $${args.push(f.channel)}`);
  if (f.category) where.push(`r.category = $${args.push(f.category)}`);
  if (f.channels) where.push(`r.channel = ANY($${args.push(f.channels)})`);
  if (f.assignee) where.push(`(e.editor ILIKE $${args.push(`%${f.assignee.replace(/[%_\\]/g, "\\$&")}%`)} OR r.assignee ILIKE $${args.length} OR p.name ILIKE $${args.length})`);
  const { rows } = await pool.query(
    `SELECT r.id, r.channel, r.category, r.title, r.code, to_char(r.air_date, 'YYYY-MM-DD') AS air, r.vo_due, r.assignee, r.status, r.no_script_at IS NOT NULL AS no_script,
            r.uploaded_at IS NOT NULL AS uploaded, r.posted_video_id, r.paused_at IS NOT NULL AS paused,
            CASE WHEN a.record_id IS NOT NULL AND (a.narrator_id IS NOT NULL OR a.override = 'delegated') THEN 'narrator' ELSE 'owner' END AS vo_owner, a.state AS vo_state, p.name AS narrator, e.editor,
            EXISTS (SELECT 1 FROM publication_matches m WHERE m.record_id = r.id AND m.status = 'applied' AND m.confidence IN ('confirmed', 'manual')) AS verified,
            COALESCE((SELECT json_agg(json_build_object('kind', d.kind, 'state', d.state)) FROM deliverables d WHERE d.record_id = r.id), '[]') AS deliverables,
            COALESCE((SELECT json_agg(json_build_object('milestone', x.milestone, 'state', x.state, 'assignee', x.assignee, 'dueAt', x.due_at, 'doneAt', x.done_at)) FROM record_milestones x WHERE x.record_id = r.id), '[]') AS tracked
       FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id LEFT JOIN fin_people p ON p.id = a.narrator_id LEFT JOIN edit_assignments e ON e.record_id = r.id
      WHERE ${where.join(" AND ")} ORDER BY r.air_date, r.channel, r.id LIMIT ${Math.max(1, Math.min(2000, f.limit ?? 800))}`,
    args,
  );
  return rows.map((r) => {
    const facts: LifecycleFacts = {
      status: String(r.status), voOwner: r.vo_owner, voState: r.vo_state, hasScript: Boolean(scriptFor({ id: Number(r.id), code: r.code, title: r.title })), noScript: Boolean(r.no_script),
      editor: r.editor ?? null, uploaded: Boolean(r.uploaded), postedVideoId: r.posted_video_id ?? null, verified: Boolean(r.verified), deliverables: r.deliverables as Array<{ kind: string; state: string }>,
      tracked: (r.tracked as Array<{ milestone: string; state: Exclude<MilestoneState, "not-tracked">; assignee: string | null; dueAt: string | null; doneAt: string | null }>).map((t) => ({ ...t, dueAt: t.dueAt ? new Date(t.dueAt) : null, doneAt: t.doneAt ? new Date(t.doneAt) : null })),
    };
    return { id: Number(r.id), channel: r.channel, category: String(r.category), title: r.title, code: r.code, air: r.air, voDue: r.vo_due, assignee: r.assignee, editor: r.editor ?? null, narrator: r.narrator ?? null, paused: Boolean(r.paused), facts, views: lifecycle(facts) };
  });
}

export async function loadOne(id: number): Promise<LifecycleRecord | null> {
  const { rows } = await pool.query("SELECT to_char(air_date, 'YYYY-MM-DD') AS air FROM records WHERE id = $1", [id]);
  if (!rows[0]) return null;
  const day = rows[0].air ?? "1970-01-01";
  const list = await loadLifecycle({ from: day, to: day });
  return list.find((r) => r.id === id) ?? null;
}

const STATES = new Set(["pending", "active", "done", "blocked", "skipped"]);

/** Track (or update) one milestone. Returns false for an unknown milestone or state. */
export async function setMilestone(recordId: number, milestone: string, input: { state: string; assignee?: string | null; dueAt?: Date | null; note?: string }, by: string): Promise<boolean> {
  if (!MILESTONE_IDS.has(milestone) || !STATES.has(input.state)) return false;
  await inTransaction(async (c) => {
    const { rows: before } = await c.query("SELECT state, assignee, due_at FROM record_milestones WHERE record_id = $1 AND milestone = $2", [recordId, milestone]);
    await c.query(
      `INSERT INTO record_milestones (record_id, milestone, state, assignee, due_at, done_at, note, updated_by)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $3 = 'done' THEN now() END, $6, $7)
       ON CONFLICT (record_id, milestone) DO UPDATE SET state = $3, assignee = COALESCE($4, record_milestones.assignee), due_at = COALESCE($5, record_milestones.due_at),
         done_at = CASE WHEN $3 = 'done' THEN COALESCE(record_milestones.done_at, now()) ELSE NULL END, note = CASE WHEN $6 = '' THEN record_milestones.note ELSE $6 END, updated_at = now(), updated_by = $7`,
      [recordId, milestone, input.state, input.assignee?.slice(0, 80) || null, input.dueAt ?? null, (input.note ?? "").slice(0, 500), by.slice(0, 120)],
    );
    await audit({ action: "milestone.set", entityType: "record", entityId: recordId, before: before[0] ?? null, after: { milestone, state: input.state, assignee: input.assignee ?? null, dueAt: input.dueAt ?? null } }, c);
  });
  return true;
}

export async function scriptReview(recordId: number): Promise<Map<string, { state: string; note: string }>> {
  const { rows } = await pool.query("SELECT stage, state, note FROM script_review_stages WHERE record_id = $1", [recordId]);
  return new Map(rows.map((r) => [String(r.stage), { state: String(r.state), note: String(r.note) }]));
}

export async function setScriptReviewStage(recordId: number, stage: string, state: string, note: string, by: string): Promise<boolean> {
  if (!/^[A-I]$/.test(stage) || !["pending", "passed", "changes", "skipped"].includes(state)) return false;
  await inTransaction(async (c) => {
    await c.query(
      `INSERT INTO script_review_stages (record_id, stage, state, note, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (record_id, stage) DO UPDATE SET state = $3, note = CASE WHEN $4 = '' THEN script_review_stages.note ELSE $4 END, updated_at = now(), updated_by = $5`,
      [recordId, stage, state, note.slice(0, 500), by.slice(0, 120)],
    );
    await audit({ action: "script-review.set", entityType: "record", entityId: recordId, after: { stage, state } }, c);
  });
  return true;
}

