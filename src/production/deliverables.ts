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
import { CHANNELS } from "../catalog.js";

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
 * Every way a deliverable's state changes (S03-F07), in one table. Each
 * change is one of these actions; db/deliverables.ts transition() is the only
 * code that writes a state, and it asks transitionProblem() first.
 * - submit: the person hands in a version (To do / Changes asked → Waiting for review);
 * - review: a reviewer approves the waiting version or asks for changes (with feedback);
 * - cancel: a manager stops it (from anything but Cancelled);
 * - reopen: a manager puts it back to To do — from Cancelled, from review, or
 *   from Approved (which needs a reason: approved work is someone's history).
 */
export type TransitionAction = "submit" | "review" | "cancel" | "reopen";
export const TRANSITIONS: Array<{ action: TransitionAction; from: DeliverableState[]; to: DeliverableState }> = [
  { action: "submit", from: ["open", "changes"], to: "submitted" },
  { action: "review", from: ["submitted"], to: "approved" },
  { action: "review", from: ["submitted"], to: "changes" },
  { action: "cancel", from: ["open", "submitted", "changes", "approved"], to: "cancelled" },
  { action: "reopen", from: ["cancelled", "submitted", "changes", "approved"], to: "open" },
];

export interface TransitionContext { actor: Actor; canApprove: boolean; hasNewVersion?: boolean; feedback?: string; reason?: string }

/** Why this change can't happen, or null. The same answer for the board, the review form, the portal and any job. */
export function transitionProblem(from: DeliverableState, to: DeliverableState, action: TransitionAction, ctx: TransitionContext): string | null {
  if (from === to) return "It's already there.";
  const rule = TRANSITIONS.find((r) => r.action === action && r.to === to);
  if (!rule || !rule.from.includes(from)) return "That move isn't possible from here.";
  if (action === "submit") return ctx.hasNewVersion ? null : "Hand in a version to send it for review.";
  if (ctx.actor !== "manager") return "Only a manager can do that.";
  if (action === "review" && !ctx.canApprove) return "Reviewing needs review permission.";
  if (action === "review" && to === "changes" && !ctx.feedback?.trim()) return "Say what needs to change.";
  if (action === "reopen" && from === "approved" && !ctx.reason?.trim()) return "Say why approved work is being reopened.";
  return null;
}

/** Which action a board move (drag and drop or the Move menu) is, or why the board can't do it. */
export function boardAction(from: DeliverableState, to: DeliverableState): { action: TransitionAction } | { problem: string } {
  if (from === to) return { problem: "It's already there." };
  if (to === "submitted") return { problem: "Work goes to review when the person hands in a version." };
  if (to === "changes") return { problem: "Ask for changes from the review page, with what needs to change." };
  if (to === "approved") return from === "submitted" ? { action: "review" } : { problem: "Nothing is waiting for review." };
  if (to === "cancelled") return { action: "cancel" };
  return { action: "reopen" };
}

/** Kept for callers that only ask "could a manager/assignee ever do this?" (the portal's buttons). */
export function canMove(from: DeliverableState, to: DeliverableState, actor: Actor): boolean {
  return TRANSITIONS.some((r) => r.to === to && r.from.includes(from) && (actor === "manager" || r.action === "submit"));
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

/** Bits format (Sprint 03): exactly 110 spoken words, 13–15 panels, never AI imagery. */
export const BITS_RULES = { words: 110, panelsMin: 13, panelsMax: 15 } as const;

export const wordCount = (text: string) => (text.trim().match(/[\p{L}\p{N}'’-]+/gu) ?? []).length;

/**
 * The words a narrator says: stage directions in brackets or parentheses,
 * and line labels like "Panel 3:", "SFX:" or "Narrator:", aren't spoken.
 */
export function spokenWords(script: string): number {
  const spoken = script
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, " ")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(panel\s*\d+|sfx|music|narrator|vo|caption|scene\s*\d*)\s*[:.\-–—]\s*/i, ""))
    .join(" ");
  return wordCount(spoken);
}

export interface BitsCheck { words: number | null; panels: number | null; aiImagery: boolean; problems: string[]; blocking: boolean }

/**
 * A Bits version against the format. Words and panels are flagged for the
 * reviewer, who decides; AI imagery is company policy, so it blocks handing in.
 */
export function bitsCheck(input: { script: string; panels: number | null; aiImagery: boolean }): BitsCheck {
  const out: string[] = [];
  const words = input.script.trim() ? spokenWords(input.script) : null;
  if (words === null) out.push(`Paste the script so the words can be counted (Bits are exactly ${BITS_RULES.words} spoken words).`);
  else if (words !== BITS_RULES.words) out.push(`${words} spoken words: Bits are exactly ${BITS_RULES.words} (${words > BITS_RULES.words ? `${words - BITS_RULES.words} over` : `${BITS_RULES.words - words} short`}).`);
  if (input.panels === null) out.push(`How many panels? Bits have ${BITS_RULES.panelsMin}–${BITS_RULES.panelsMax}.`);
  else if (input.panels < BITS_RULES.panelsMin || input.panels > BITS_RULES.panelsMax) out.push(`${input.panels} panels: Bits have ${BITS_RULES.panelsMin}–${BITS_RULES.panelsMax}.`);
  if (input.aiImagery) out.push("AI imagery can't be used for Bits (company policy). The artwork has to be hand-made.");
  return { words, panels: input.panels, aiImagery: input.aiImagery, problems: out, blocking: input.aiImagery };
}

/** The problems only (kept for callers that want a list). */
export const bitsProblems = (input: { script: string; panels: number | null; aiImagery: boolean }) => bitsCheck(input).problems;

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

/** Whether a channel is a Bits channel (its category in the catalog). */
export const isBitsChannel = (channel: string) => CHANNELS.some((c) => c.name === channel && c.category === "bits");
