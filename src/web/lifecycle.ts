/**
 * The long-form lifecycle: every milestone a video goes through, with where
 * each one's state comes from. Pure — db/lifecycle.ts loads the facts.
 *
 * Provenance keeps history honest:
 *   tracked     set explicitly on the board as a milestone (record_milestones)
 *   known       the board already recorded it (a VO state, an editor
 *               assignment, an upload, a confirmed publication match)
 *   inferred    follows from a later known step (a published video had a
 *               script; an approved VO was recorded) — shown as inferred
 *   unknown     never tracked for this video: shown as "not tracked", never
 *               as done or overdue
 *
 * Milestones run in parallel where the studio allows it (a thumbnail doesn't
 * wait for the edit), and a video can be blocked by several at once.
 */
import { voStage, type VoStage } from "../narration/status.js";

export type MilestoneState = "pending" | "active" | "done" | "blocked" | "skipped" | "not-tracked";
export type Provenance = "tracked" | "known" | "inferred" | "unknown";

export interface MilestoneDef {
  id: string;
  label: string;
  group: "topic" | "script" | "voiceover" | "editing" | "thumbnail" | "qa" | "publishing";
  /** Milestones that must be done (or skipped) first. Thumbnail work only needs the topic. */
  after: string[];
}

export const MILESTONES: MilestoneDef[] = [
  { id: "topic_approved", label: "Topic approved", group: "topic", after: [] },
  { id: "script_assigned", label: "Script assigned", group: "script", after: ["topic_approved"] },
  { id: "script_writing", label: "Script writing", group: "script", after: ["script_assigned"] },
  { id: "script_submitted", label: "Script submitted", group: "script", after: ["script_writing"] },
  { id: "script_review", label: "Script review", group: "script", after: ["script_submitted"] },
  { id: "script_approved", label: "Script approved", group: "script", after: ["script_review"] },
  { id: "vo_assigned", label: "Voiceover assigned", group: "voiceover", after: ["script_approved"] },
  { id: "vo_recording", label: "Voiceover recording", group: "voiceover", after: ["vo_assigned"] },
  { id: "vo_submitted", label: "Voiceover submitted", group: "voiceover", after: ["vo_recording"] },
  { id: "vo_review", label: "Voiceover review", group: "voiceover", after: ["vo_submitted"] },
  { id: "vo_approved", label: "Voiceover approved", group: "voiceover", after: ["vo_review"] },
  { id: "edit_assigned", label: "Editing assigned", group: "editing", after: ["vo_submitted"] },
  { id: "edit_in_progress", label: "Editing in progress", group: "editing", after: ["edit_assigned"] },
  { id: "edit_initial_submitted", label: "Initial edit submitted", group: "editing", after: ["edit_in_progress"] },
  { id: "edit_review", label: "Edit review", group: "editing", after: ["edit_initial_submitted"] },
  { id: "edit_revisions", label: "Revisions requested", group: "editing", after: ["edit_review"] },
  { id: "edit_final_submitted", label: "Final edit submitted", group: "editing", after: ["edit_review"] },
  { id: "edit_final_approved", label: "Final edit approved", group: "editing", after: ["edit_final_submitted"] },
  { id: "thumb_assigned", label: "Thumbnail assigned", group: "thumbnail", after: ["topic_approved"] },
  { id: "thumb_delivered", label: "Thumbnail delivered", group: "thumbnail", after: ["thumb_assigned"] },
  { id: "thumb_approved", label: "Thumbnail approved", group: "thumbnail", after: ["thumb_delivered"] },
  { id: "qa", label: "Quality assurance", group: "qa", after: ["edit_final_approved", "thumb_approved"] },
  { id: "ready_to_upload", label: "Ready to upload", group: "publishing", after: ["qa"] },
  { id: "scheduled", label: "Scheduled", group: "publishing", after: ["ready_to_upload"] },
  { id: "published", label: "Published", group: "publishing", after: ["scheduled"] },
  { id: "publication_verified", label: "Publication verified", group: "publishing", after: ["published"] },
  { id: "completed", label: "Completed", group: "publishing", after: ["publication_verified"] },
];
export const MILESTONE_IDS = new Set(MILESTONES.map((m) => m.id));
const INFERABLE = new Set<MilestoneDef["group"]>(["topic", "script", "voiceover"]);

/** The studio's script review template. Any stage may be skipped for a video. */
export const SCRIPT_REVIEW_STAGES: Array<{ id: string; label: string }> = [
  { id: "A", label: "Crossover Explanation" }, { id: "B", label: "Personality & Power" }, { id: "C", label: "World Building" },
  { id: "D", label: "Lore Accuracy" }, { id: "E", label: "Uncertainty & Stakes" }, { id: "F", label: "Script Retention Optimization" },
  { id: "G", label: "Ending" }, { id: "H", label: "Consistency" }, { id: "I", label: "Final Review" },
];

export interface LifecycleFacts {
  status: string;
  voOwner: string | null;
  voState: string | null;
  hasScript: boolean;
  noScript: boolean;
  editor: string | null;
  uploaded: boolean;
  postedVideoId: string | null;
  verified: boolean;
  /** The video's deliverables (Sprint 03): their states count as known milestones. */
  deliverables?: Array<{ kind: string; state: string }>;
  tracked: Array<{ milestone: string; state: Exclude<MilestoneState, "not-tracked">; assignee: string | null; dueAt: Date | null; doneAt: Date | null }>;
}

export interface MilestoneView {
  def: MilestoneDef;
  state: MilestoneState;
  provenance: Provenance;
  assignee: string | null;
  dueAt: Date | null;
  /** Milestones before it that aren't done: what it waits on. */
  waitingOn: string[];
}

const VO_DONE: Record<VoStage, string[]> = {
  "owner-pending": [], "owner-recorded": ["vo_assigned", "vo_recording", "vo_submitted", "vo_review", "vo_approved"],
  unassigned: [], assigned: ["vo_assigned"], recording: ["vo_assigned"], submitted: ["vo_assigned", "vo_recording", "vo_submitted"],
  revisions: ["vo_assigned", "vo_recording", "vo_submitted"], approved: ["vo_assigned", "vo_recording", "vo_submitted", "vo_review", "vo_approved"],
};
const VO_ACTIVE: Partial<Record<VoStage, string>> = { assigned: "vo_recording", recording: "vo_recording", submitted: "vo_review", revisions: "vo_recording", "owner-pending": "vo_recording" };

export function lifecycle(f: LifecycleFacts): MilestoneView[] {
  const tracked = new Map(f.tracked.map((t) => [t.milestone, t]));
  const stage = voStage({ status: f.status, voOwner: f.voOwner, voState: f.voState });
  const known = new Map<string, MilestoneState>();
  for (const id of VO_DONE[stage]) known.set(id, "done");
  const voActive = VO_ACTIVE[stage];
  if (voActive && !known.has(voActive)) known.set(voActive, "active");
  if (stage === "revisions") known.set("vo_review", "done");
  if (f.editor) known.set("edit_assigned", "done");
  if (f.uploaded) known.set("published", "done");
  if (f.verified) known.set("publication_verified", "done");
  if (f.noScript) known.set("script_approved", "blocked");
  // Deliverables are recorded work: what they've reached is known, not inferred.
  const D: Record<string, { started: string[]; submitted: string[]; review: string; approved: string[] }> = {
    script: { started: ["script_assigned"], submitted: ["script_writing", "script_submitted"], review: "script_review", approved: ["script_review", "script_approved"] },
    voiceover: { started: ["vo_assigned"], submitted: ["vo_recording", "vo_submitted"], review: "vo_review", approved: ["vo_review", "vo_approved"] },
    first_cut: { started: ["edit_assigned"], submitted: ["edit_in_progress", "edit_initial_submitted"], review: "edit_review", approved: ["edit_review"] },
    revision: { started: ["edit_revisions"], submitted: ["edit_final_submitted"], review: "edit_final_approved", approved: ["edit_final_approved"] },
    thumbnail: { started: ["thumb_assigned"], submitted: ["thumb_delivered"], review: "thumb_approved", approved: ["thumb_approved"] },
    final: { started: [], submitted: [], review: "qa", approved: ["qa"] },
  };
  for (const d of f.deliverables ?? []) {
    const m = D[d.kind];
    if (!m || d.state === "cancelled") continue;
    const done = [...m.started, ...(d.state === "submitted" || d.state === "approved" || d.state === "changes" ? m.submitted : []), ...(d.state === "approved" ? m.approved : [])];
    for (const id of done) known.set(id, "done");
    if (d.state === "submitted" && known.get(m.review) !== "done") known.set(m.review, "active");
  }
  const views = MILESTONES.map((def): MilestoneView => {
    const t = tracked.get(def.id);
    if (t) return { def, state: t.state, provenance: "tracked", assignee: t.assignee, dueAt: t.dueAt, waitingOn: [] };
    const k = known.get(def.id);
    if (k) return { def, state: k, provenance: "known", assignee: def.id === "edit_assigned" ? f.editor : null, dueAt: null, waitingOn: [] };
    return { def, state: "not-tracked", provenance: "unknown", assignee: null, dueAt: null, waitingOn: [] };
  });
  // Inference: a later known or tracked step implies the earlier ones happened.
  const byId = new Map(views.map((v) => [v.def.id, v]));
  const implied = (id: string): boolean => {
    const v = byId.get(id)!;
    if (v.state === "done" || v.state === "skipped") return true;
    return false;
  };
  const markBefore = (id: string, seen = new Set<string>()) => {
    for (const p of byId.get(id)!.def.after) {
      if (seen.has(p)) continue;
      seen.add(p);
      const pv = byId.get(p)!;
      // Only the chain that certainly precedes (topic → script → voiceover) is inferred; thumbnails,
      // QA and scheduling were never recorded for older videos, so they stay "not tracked".
      if (pv.state === "not-tracked" && INFERABLE.has(pv.def.group)) Object.assign(pv, { state: "done", provenance: "inferred" });
      markBefore(p, seen);
    }
  };
  for (const v of views) if (implied(v.def.id) && v.provenance !== "inferred") markBefore(v.def.id);
  // A script on the board implies the script steps, as inference.
  if (f.hasScript) for (const id of ["topic_approved", "script_assigned", "script_writing", "script_submitted"]) {
    const v = byId.get(id)!;
    if (v.state === "not-tracked") Object.assign(v, { state: "done", provenance: "inferred" });
  }
  // What each open, tracked milestone still waits on.
  for (const v of views) {
    if (v.state === "done" || v.state === "skipped" || v.state === "not-tracked") continue;
    v.waitingOn = v.def.after.filter((p) => { const s = byId.get(p)!.state; return s !== "done" && s !== "skipped"; });
  }
  return views;
}

/** The column a video sits in on the production board, from its lifecycle. */
export type BoardColumn = "needs-script" | "script" | "voiceover" | "editing" | "finishing" | "ready" | "published";
export const BOARD_COLUMNS: Array<{ id: BoardColumn; label: string }> = [
  { id: "needs-script", label: "Needs a script" }, { id: "script", label: "Script" }, { id: "voiceover", label: "Voiceover" },
  { id: "editing", label: "Editing" }, { id: "finishing", label: "Thumbnail & QA" }, { id: "ready", label: "Ready / scheduled" }, { id: "published", label: "Published" },
];

export function columnOf(views: MilestoneView[], f: Pick<LifecycleFacts, "uploaded" | "hasScript" | "noScript">): BoardColumn {
  const s = (id: string) => views.find((v) => v.def.id === id)!.state;
  if (f.uploaded) return "published";
  if (s("ready_to_upload") === "done" || s("scheduled") === "done") return "ready";
  if (s("qa") === "active" || s("thumb_assigned") === "done" || s("edit_final_approved") === "done") return "finishing";
  if (s("edit_assigned") === "done") return "editing";
  const voDelivered = ["vo_submitted", "vo_approved"].some((id) => s(id) === "done");
  if (!voDelivered && (f.noScript || !f.hasScript)) return s("script_assigned") === "done" || s("script_writing") === "active" ? "script" : "needs-script";
  return "voiceover";
}

// ── The canonical lifecycle (Sprint 03 §9) ─────────────────────────────────

/**
 * The seventeen stages every long-form project goes through, each a group of
 * the detailed milestones above. A stage is done when all its milestones are
 * done or skipped, active when any has started, and "not tracked" when the
 * board never recorded any of it (older videos) — never invented.
 */
export const CANONICAL_STAGES: Array<{ id: string; label: string; milestones: string[] }> = [
  { id: "topic", label: "Topic selection", milestones: ["topic_approved"] },
  { id: "script_assignment", label: "Script assignment", milestones: ["script_assigned"] },
  { id: "script_development", label: "Script development", milestones: ["script_writing", "script_submitted"] },
  { id: "script_review", label: "Script review", milestones: ["script_review"] },
  { id: "script_approval", label: "Script approval", milestones: ["script_approved"] },
  { id: "vo_assignment", label: "Voiceover assignment", milestones: ["vo_assigned"] },
  { id: "vo_recording", label: "Voiceover recording", milestones: ["vo_recording", "vo_submitted"] },
  { id: "vo_review", label: "Voiceover review", milestones: ["vo_review", "vo_approved"] },
  { id: "editing", label: "Editing", milestones: ["edit_assigned", "edit_in_progress"] },
  { id: "first_cut", label: "First cut", milestones: ["edit_initial_submitted", "edit_review"] },
  { id: "revisions", label: "Revisions", milestones: ["edit_revisions", "edit_final_submitted", "edit_final_approved"] },
  { id: "thumbnail", label: "Thumbnail", milestones: ["thumb_assigned", "thumb_delivered", "thumb_approved"] },
  { id: "qa", label: "Final quality assurance", milestones: ["qa"] },
  { id: "upload_prep", label: "Upload preparation", milestones: ["ready_to_upload"] },
  { id: "scheduled", label: "Scheduled publication", milestones: ["scheduled"] },
  { id: "verified", label: "Verified publication", milestones: ["published", "publication_verified"] },
  { id: "analytics", label: "Post-publication analytics", milestones: ["completed"] },
];

export interface StageView { id: string; label: string; state: MilestoneState; provenance: Provenance; applies: boolean }

/** The seventeen stages for one video, from its milestones; stages its workflow doesn't use are marked as not applying. */
export function canonicalStages(views: MilestoneView[], template: WorkflowTemplate | null = null): StageView[] {
  const by = new Map(views.map((v) => [v.def.id, v]));
  return CANONICAL_STAGES.map((s) => {
    const ms = s.milestones.map((id) => by.get(id)).filter((v): v is MilestoneView => Boolean(v));
    const applies = !template || !template.skips.includes(s.id);
    const tracked = ms.filter((m) => m.state !== "not-tracked");
    const state: MilestoneState = !applies ? "skipped"
      : !tracked.length ? "not-tracked"
      : ms.every((m) => m.state === "done" || m.state === "skipped") ? "done"
      : ms.some((m) => m.state === "blocked") ? "blocked"
      : ms.some((m) => m.state === "active" || m.state === "done") ? "active" : "pending";
    const provenance: Provenance = tracked.some((m) => m.provenance === "tracked") ? "tracked" : tracked.some((m) => m.provenance === "known") ? "known" : tracked.length ? "inferred" : "unknown";
    return { id: s.id, label: s.label, state, provenance, applies };
  });
}

/**
 * Workflow templates by channel category (§9): which stages apply, and which
 * deliverables the board sets up when a video enters production. Voiceover and
 * editing already live in the narration and editing assignments for most
 * videos; the board only makes a deliverable for them when nothing else
 * records that work (see plannedDeliverables).
 */
export interface WorkflowTemplate { category: string; label: string; skips: string[]; deliverables: string[] }
export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  { category: "stories", label: "Stories (long-form, narrated)", skips: [], deliverables: ["script", "voiceover", "first_cut", "thumbnail", "final"] },
  { category: "movies", label: "Movies (long-form)", skips: [], deliverables: ["script", "voiceover", "first_cut", "thumbnail", "final"] },
  { category: "gaming", label: "Gaming (recorded play, no script or VO)", skips: ["script_assignment", "script_development", "script_review", "script_approval", "vo_assignment", "vo_recording", "vo_review"], deliverables: ["first_cut", "thumbnail", "final"] },
  { category: "reading", label: "Reading (Shorts: see Shorts batches)", skips: ["script_review", "script_approval", "vo_assignment", "vo_review", "revisions", "thumbnail"], deliverables: [] },
  { category: "bits", label: "Bits (Shorts: see Shorts batches)", skips: ["vo_assignment", "vo_review", "revisions", "thumbnail"], deliverables: [] },
];
export const templateFor = (category: string) => WORKFLOW_TEMPLATES.find((t) => t.category === category) ?? null;

/**
 * Which deliverables setting up a video would create, and why the others are
 * skipped: already a deliverable of that kind, or the work is already
 * recorded as a narration or editing assignment (one authority per piece of
 * work). Due dates are never invented: new deliverables start without one.
 */
export function plannedDeliverables(template: WorkflowTemplate | null, existing: { kinds: string[]; hasVoAssignment: boolean; ownerVo: boolean; hasEditor: boolean }): Array<{ kind: string; create: boolean; why: string }> {
  if (!template) return [];
  return template.deliverables.map((kind) => {
    if (existing.kinds.includes(kind)) return { kind, create: false, why: "already a deliverable" };
    if (kind === "voiceover" && existing.hasVoAssignment) return { kind, create: false, why: "tracked on the Narration page" };
    if (kind === "voiceover" && existing.ownerVo) return { kind, create: false, why: "your own VO (My Day)" };
    if (kind === "first_cut" && existing.hasEditor) return { kind, create: false, why: "tracked as the editing assignment" };
    return { kind, create: true, why: "will be set up" };
  });
}
