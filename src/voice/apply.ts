/**
 * What approving a voice proposal does, and who may do it. Nothing here
 * assigns anyone, moves a deadline or schedule, touches money, sends a
 * message or disciplines anyone: those kinds become a task for the approver
 * to act on, with a link to the record, or a draft. Every approval is
 * audited; tasks and notes can be undone while they're unchanged.
 */
import type { Permission, Principal } from "../auth/permissions.js";
import { channelScope, seesChannel } from "../auth/scope.js";
import { audit } from "../db/audit.js";
import { pool, inTransaction } from "../db/pool.js";
import { addTask, getTask, deleteTask } from "../db/tasks.js";
import { saveArticle } from "../db/team.js";
import { decideProposal, type StoredProposal } from "../db/voice.js";
import type { TaskCategory } from "../tasks/parse.js";
import { KIND } from "./analysis.js";

/** The permission approving each kind needs, beyond using voice at all. */
export const APPROVAL_PERMISSION: Record<string, Permission | null> = {
  task: "tasks.use", follow_up: "tasks.use", research_request: "tasks.use", qc_issue: "tasks.use", recruitment: "tasks.use",
  production_note: "production.edit",
  assignment: "production.assign", deadline_change: "production.schedule", schedule_change: "production.schedule",
  financial_review: "finance.view", employee_feedback: "people.manage",
  sop_change: "policies.manage", policy_draft: "policies.manage",
  meeting_note: null, channel_strategy: null, business_update: null, decision: null, idea: null,
};

const CATEGORY: Record<string, TaskCategory> = {
  finance: "payment", invoices: "payment", payments: "payment", employees: "team", managers: "team", writers: "team", voice: "team", editors: "team",
  illustrators: "team", thumbnails: "team", recruitment: "team", training: "team", reviews: "team", channels: "channel", analytics: "channel", uploads: "channel",
  strategy: "business", opportunities: "business", decisions: "business", policies: "business", sops: "business", problems: "priority",
};

/** Why this person can't approve this proposal, or null. */
export function approvalRefusal(p: Principal, prop: Pick<StoredProposal, "kind" | "channel" | "status">): string | null {
  if (prop.status !== "proposed") return "It's already been decided.";
  const need = APPROVAL_PERMISSION[prop.kind];
  if (need === undefined) return "This kind of proposal can't be approved here.";
  if (need && !p.permissions.has(need)) return `Approving this needs ${need}, which you don't have.`;
  if (prop.channel && !seesChannel(channelScope(p), prop.channel)) return "It concerns a channel you can't see.";
  return null;
}

const provenance = (prop: StoredProposal) => `From a voice ${prop.certainty} (recording #${prop.recordingId}): /voice/${prop.recordingId}`;

/** Approve one proposal (the caller checked it belongs to a recording this person may open). */
export async function approve(p: Principal, prop: StoredProposal): Promise<{ ok: boolean; message: string }> {
  const refused = approvalRefusal(p, prop);
  if (refused) return { ok: false, message: refused };
  const by = p.label;
  const kind = KIND.get(prop.kind)!;
  const body = [prop.detail, prop.ambiguity ? `Unclear: ${prop.ambiguity}` : "", provenance(prop)].filter(Boolean).join("\n\n");

  // A note on the video it's about.
  if (prop.kind === "production_note" && prop.recordId) {
    const r = await inTransaction(async (c) => {
      const cur = (await c.query("SELECT note, channel FROM records WHERE id = $1 FOR UPDATE", [prop.recordId])).rows[0];
      if (!cur) return null;
      if (cur.channel && !seesChannel(channelScope(p), String(cur.channel))) return "scope";
      const line = `[${new Date().toISOString().slice(0, 10)} voice] ${prop.title}${prop.detail ? ` — ${prop.detail}` : ""}`;
      const next = cur.note ? `${cur.note}\n${line}` : line;
      await c.query("UPDATE records SET note = $2 WHERE id = $1", [prop.recordId, next]);
      await audit({ action: "voice.note.added", entityType: "record", entityId: prop.recordId, before: { note: cur.note ?? null }, after: { note: next }, source: `voice:${prop.recordingId}` }, c);
      return { before: (cur.note as string | null) ?? null, after: next };
    });
    if (r === "scope") return { ok: false, message: "That video is on a channel you can't see." };
    if (r === null) return { ok: false, message: "That video no longer exists." };
    await decideProposal(prop.id, { status: "approved", by, outcome: "added to the video's notes", targetKind: "record", targetId: String(prop.recordId), undo: { kind: "note", before: r.before, after: r.after } });
    return { ok: true, message: "Added to the video's notes." };
  }

  // Drafts for policies and procedures: never published by an approval.
  if (prop.kind === "sop_change" || prop.kind === "policy_draft") {
    const id = await saveArticle({ id: null, title: prop.title.slice(0, 120), body, kind: prop.kind === "policy_draft" ? "policy" : "guide", audience: "managers", published: false, by });
    await audit({ action: "voice.draft.created", entityType: "knowledge_article", entityId: id, after: { title: prop.title }, source: `voice:${prop.recordingId}` });
    await decideProposal(prop.id, { status: "approved", by, outcome: "saved as an unpublished draft", targetKind: "knowledge", targetId: String(id) });
    return { ok: true, message: "Saved as an unpublished draft in Team → Knowledge. Nothing was published." };
  }

  // Notes, decisions, ideas, strategy and project updates: kept in the voice log and the recap.
  if (APPROVAL_PERMISSION[prop.kind] === null) {
    await audit({ action: "voice.filed", entityType: "voice_proposal", entityId: prop.id, after: { kind: prop.kind, title: prop.title }, source: `voice:${prop.recordingId}` });
    await decideProposal(prop.id, { status: "approved", by, outcome: `filed as a ${kind.label.toLowerCase()}` });
    return { ok: true, message: `Filed as a ${kind.label.toLowerCase()}.` };
  }

  // Everything else is a task. Restricted kinds are a task to review and act on: nothing is changed for you.
  const restricted = kind.risk === "restricted";
  const link = prop.recordId ? `/r/${prop.recordId}` : null;
  const title = restricted ? `Review: ${prop.title}` : prop.title;
  const taskId = await addTask({
    title: title.slice(0, 200), body: restricted ? `${body}\n\nNothing was changed automatically: decide and make the change yourself${link ? ` on ${link}` : ""}.` : body,
    category: CATEGORY[prop.department] ?? (prop.department === "production" || prop.recordId ? "production" : "general"),
    priority: prop.certainty === "instruction" && prop.due ? "high" : "normal", person: prop.people[0] ?? null, due: prop.due,
    sourceUrl: link, captureUrl: null, sourceMessageId: `voice:${prop.id}`, author: by,
  });
  await audit({ action: "voice.task.created", entityType: "task", entityId: taskId, after: { title, kind: prop.kind }, source: `voice:${prop.recordingId}` });
  await decideProposal(prop.id, { status: "approved", by, outcome: restricted ? "a task to review (nothing changed automatically)" : "a new task", targetKind: "task", targetId: String(taskId), undo: { kind: "task", id: taskId } });
  return { ok: true, message: restricted ? "Added a task for you to review. Nothing was assigned or changed." : "Added as a task." };
}

/** Undo an approval while what it made is unchanged. */
export async function undo(p: Principal, prop: StoredProposal): Promise<{ ok: boolean; message: string }> {
  if (prop.status !== "approved" || !prop.undo) return { ok: false, message: "There's nothing to undo." };
  const u = prop.undo as { kind: string; id?: number; before?: string | null; after?: string };
  if (u.kind === "task" && u.id) {
    const t = await getTask(u.id);
    if (!t) { await decideProposal(prop.id, { status: "undone", by: p.label, outcome: "the task was already gone" }); return { ok: true, message: "The task was already gone." }; }
    if (t.status !== "open") return { ok: false, message: "The task has been done already, so it stays." };
    await deleteTask(u.id);
    await audit({ action: "voice.task.undone", entityType: "task", entityId: u.id, before: { title: t.title } });
    await decideProposal(prop.id, { status: "undone", by: p.label, outcome: "task removed" });
    return { ok: true, message: "Undone: the task is removed." };
  }
  if (u.kind === "note" && prop.recordId) {
    const cur = (await pool.query("SELECT note FROM records WHERE id = $1", [prop.recordId])).rows[0];
    if (!cur || cur.note !== u.after) return { ok: false, message: "The video's notes changed since, so this can't be undone automatically." };
    await pool.query("UPDATE records SET note = $2 WHERE id = $1", [prop.recordId, u.before ?? null]);
    await audit({ action: "voice.note.undone", entityType: "record", entityId: prop.recordId, before: { note: u.after }, after: { note: u.before ?? null } });
    await decideProposal(prop.id, { status: "undone", by: p.label, outcome: "note removed" });
    return { ok: true, message: "Undone: the note is removed." };
  }
  return { ok: false, message: "This one can't be undone here." };
}
