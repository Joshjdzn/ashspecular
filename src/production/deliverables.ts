/**
 * Deliverables: the rules (Sprint 02 §11, §13, §14, §16). Pure functions, no
 * database: which state changes are allowed and by whom, the Bits format
 * check, and how a timeline (Gantt) lays deliverables out by day.
 *
 * A deliverable is one piece of work owed by one person: a script, a VO, a
 * first cut, a thumbnail, a Short. Each submission is a version; a reviewer
 * approves it or asks for changes with feedback. Nothing here issues a strike,
 * a penalty or a pay change: lateness is reported, people decide.
 */

export const DELIVERABLE_KINDS = ["script", "voiceover", "illustration", "first_cut", "revision", "thumbnail", "final", "short", "other"] as const;
export type DeliverableKind = (typeof DELIVERABLE_KINDS)[number];
export const KIND_LABEL: Record<DeliverableKind, string> = {
  script: "Script", voiceover: "Voiceover", illustration: "Illustration", first_cut: "First cut", revision: "Revision",
  thumbnail: "Thumbnail", final: "Final", short: "Short", other: "Other",
};

export const DELIVERABLE_STATES = ["open", "submitted", "changes", "approved", "cancelled"] as const;
export type DeliverableState = (typeof DELIVERABLE_STATES)[number];
export const STATE_LABEL: Record<DeliverableState, string> = {
  open: "To do", submitted: "Waiting for review", changes: "Changes asked", approved: "Approved", cancelled: "Cancelled",
};

export type Actor = "manager" | "assignee";

/**
 * Whether `actor` may move a deliverable from `from` to `to`.
 * - The person doing the work submits (open/changes → submitted) — only by handing in a version.
 * - A manager reviews (submitted → approved/changes), can reopen, cancel, or move cards on the board.
 * - Approved is final for the assignee; a manager can reopen it (→ open) with a reason in the audit.
 */
export function canMove(from: DeliverableState, to: DeliverableState, actor: Actor): boolean {
  if (from === to) return false;
  if (actor === "assignee") return to === "submitted" && (from === "open" || from === "changes");
  if (from === "cancelled") return to === "open";
  return true;
}

/** Board moves (drag and drop, or the Move menu): what a manager may pick. Approving from the board needs a version. */
export function boardMoveProblem(from: DeliverableState, to: DeliverableState, versions: number): string | null {
  if (!canMove(from, to, "manager")) return "That move isn't possible.";
  if ((to === "approved" || to === "submitted" || to === "changes") && versions === 0) return "Nothing has been handed in yet.";
  return null;
}

/** Due-date state for the person and the board: not a judgement, just where it stands. */
export function dueState(due: Date | null, state: DeliverableState, now = new Date()): "none" | "done" | "late" | "today" | "soon" | "later" {
  if (state === "approved" || state === "cancelled") return "done";
  if (!due) return "none";
  const ms = due.getTime() - now.getTime();
  if (ms < 0) return "late";
  if (ms < 24 * 3_600_000) return "today";
  if (ms < 3 * 24 * 3_600_000) return "soon";
  return "later";
}

// ── Bits (Sprint 02 §13): about 110 words, 13–15 panels, no AI imagery ─────

export const BITS_RULES = { words: 110, wordsTolerance: 10, panelsMin: 13, panelsMax: 15 } as const;

export const wordCount = (text: string) => (text.trim().match(/[\p{L}\p{N}'’-]+/gu) ?? []).length;

/**
 * Problems with a Bits script against the studio's format. Advisory: the
 * reviewer decides. AI imagery is a hard rule of company policy, so it is
 * always a problem, never a warning.
 */
export function bitsProblems(input: { script: string; panels: number | null; aiImagery: boolean }): string[] {
  const out: string[] = [];
  const w = wordCount(input.script);
  if (Math.abs(w - BITS_RULES.words) > BITS_RULES.wordsTolerance) out.push(`${w} words: Bits scripts are about ${BITS_RULES.words}.`);
  if (input.panels === null) out.push("How many panels? Bits have 13–15.");
  else if (input.panels < BITS_RULES.panelsMin || input.panels > BITS_RULES.panelsMax) out.push(`${input.panels} panels: Bits have ${BITS_RULES.panelsMin}–${BITS_RULES.panelsMax}.`);
  if (input.aiImagery) out.push("AI imagery can't be used for Bits (company policy). The artwork has to be hand-made.");
  return out;
}

// ── Review checklists ────────────────────────────────────────────────────────

/** A checklist result: every item ticked passes; otherwise the unticked items are what's missing. */
export function checklistResult(items: string[], ticked: Set<number>): { passed: boolean; missing: string[] } {
  const missing = items.filter((_, i) => !ticked.has(i));
  return { passed: missing.length === 0, missing };
}

// ── Timeline (Gantt) ─────────────────────────────────────────────────────────

export interface TimelineItem { id: number; start: string; end: string }
/**
 * Lays items on day columns between `from` and `to` (YYYY-MM-DD, inclusive):
 * each gets its first column and span, clipped to the window; items wholly
 * outside are left out. Columns are 1-based for CSS grid.
 */
export function timelineBars(items: TimelineItem[], from: string, to: string): Array<{ id: number; col: number; span: number; clippedStart: boolean; clippedEnd: boolean }> {
  const day = (d: string) => Math.round(Date.parse(`${d}T12:00:00Z`) / 86_400_000);
  const a = day(from);
  const b = day(to);
  const out = [];
  for (const it of items) {
    let s = day(it.start);
    let e = day(it.end);
    if (e < s) [s, e] = [e, s];
    if (e < a || s > b) continue;
    const cs = Math.max(s, a);
    const ce = Math.min(e, b);
    out.push({ id: it.id, col: cs - a + 1, span: ce - cs + 1, clippedStart: s < a, clippedEnd: e > b });
  }
  return out;
}

/** Shorts batch progress: made so far against the target, and what's ready to post. */
export function batchProgress(target: number, states: string[]): { made: number; ready: number; posted: number; left: number; pct: number } {
  const posted = states.filter((s) => s === "posted").length;
  const ready = states.filter((s) => s === "ready" || s === "assigned").length;
  const made = posted + ready;
  const left = Math.max(0, target - made);
  return { made, ready, posted, left, pct: target > 0 ? Math.min(100, Math.round((made / target) * 100)) : 0 };
}
