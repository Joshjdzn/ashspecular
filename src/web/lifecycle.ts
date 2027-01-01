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
