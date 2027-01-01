/**
 * The one definition of where a video's voiceover stands (F13). Every page
 * and rule asks here instead of spelling its own "VO is in".
 *
 * Stages keep the distinctions that matter:
 *   owner-pending   you record it, not yet done
 *   owner-recorded  you recorded it (records.status = 'done'): the efficient
 *                   owner workflow, no review step
 *   unassigned / assigned / recording   a narrator's, not delivered
 *   submitted       delivered, not yet approved — NOT an approved deliverable
 *   revisions       sent back to the narrator
 *   approved        approved deliverable
 *
 * Two questions, answered separately:
 *   voApproved(stage)                    an approved deliverable (owner-recorded or approved)
 *   readyForEditing(stage, gate)         may go to an editor. The gate is a channel
 *                                        policy: "submitted" (the current rule: an
 *                                        editor may start on a submitted VO) or
 *                                        "approved" (only once approved).
 */
import type { VoState } from "./rules.js";

export type VoStage = "owner-pending" | "owner-recorded" | "unassigned" | "assigned" | "recording" | "submitted" | "revisions" | "approved";
export type EditGate = "submitted" | "approved";

/** The studio's current rule for editor assignment (kept as it was). */
export const DEFAULT_EDIT_GATE: EditGate = "submitted";

export interface VoFacts {
  status: string;
  voOwner?: string | null;
  voState?: VoState | string | null;
}

export function voStage(r: VoFacts): VoStage {
  if (r.voOwner === "narrator") {
    const s: VoStage = ["unassigned", "assigned", "recording", "submitted", "revisions", "approved"].includes(String(r.voState)) ? (r.voState as VoStage) : "unassigned";
    // Cleared by hand before it was delivered through the board: counted as approved, as the board always has.
    if (r.status === "done" && (s === "unassigned" || s === "assigned" || s === "recording")) return "approved";
    return s;
  }
  if (r.status === "done") return "owner-recorded";
  // A narrator's state recorded without the owner flag (older rows): trust the state.
  if (r.voState === "approved") return "approved";
  if (r.voState === "submitted") return "submitted";
  return "owner-pending";
}

export const VO_STAGE_LABEL: Record<VoStage, string> = {
  "owner-pending": "VO to record",
  "owner-recorded": "VO recorded",
  unassigned: "Needs a narrator",
  assigned: "Narrator assigned",
  recording: "Narrator recording",
  submitted: "VO submitted — awaiting approval",
  revisions: "VO revisions requested",
  approved: "VO approved",
};

export const voApproved = (s: VoStage) => s === "owner-recorded" || s === "approved";
export const voDelivered = (s: VoStage) => voApproved(s) || s === "submitted";
export const readyForEditing = (s: VoStage, gate: EditGate = DEFAULT_EDIT_GATE) => (gate === "approved" ? voApproved(s) : voDelivered(s));

/** The same rule in SQL, for queries (alias = the records table's alias). */
export function readyForEditingSql(alias: string, gate: EditGate = DEFAULT_EDIT_GATE): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error("bad alias");
  const states = gate === "approved" ? "('approved')" : "('submitted', 'approved')";
  return `(${alias}.status = 'done' OR vo_state(${alias}.id) IN ${states})`;
}
