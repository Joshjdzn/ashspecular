/**
 * Voiceover delegation: whose VO each Stories video is — Ash's, or a
 * narrator's — and the rules around it. Pure, so the pages, the set-up and
 * the tests all decide the same way. The database holds the same ownership
 * rule as vo_owner() (migration 057); a test checks the two agree.
 *
 *   Personal                Ash records it; it's in My Day, as always
 *   Delegated, unassigned   meant for a narrator, nobody confirmed yet
 *   Delegated, assigned     a confirmed, active narrator takes each new VO
 *
 * A video can go against its channel either way (an override). Nothing
 * finished is ever reattributed: a VO done before its channel was delegated
 * stays Ash's, and one a narrator recorded stays theirs when the channel's
 * narrator changes.
 */
import { CHANNELS, type Channel } from "../catalog.js";

// ── states ──────────────────────────────────────────────────────────────────

/** Where a narrator's VO is. Submitted is "awaiting your review": nothing moves on until it's approved. */
export const VO_STATES = ["unassigned", "assigned", "recording", "submitted", "revisions", "approved"] as const;
export type VoState = (typeof VO_STATES)[number];

export const VO_STATE_LABEL: Record<VoState, string> = {
  unassigned: "Needs a narrator",
  assigned: "Assigned",
  recording: "Recording",
  submitted: "Submitted — awaiting your review",
  revisions: "Revisions requested",
  approved: "Approved",
};

/**
 * A narrator's turnaround, in days (their profile; the database allows 0–60).
 * With none set, the production plan assumes the longest any narrator has,
 * else the fallback, so a missing setting never makes a channel look less
 * urgent than it is.
 */
export const TURNAROUND_BOUNDS = { min: 0, max: 60, fallback: 3 };

/** A narrator's onboarding, in order. Only an active narrator is given a channel's VOs by itself. */
export const NARRATOR_STAGES = ["candidate", "trial", "trial_submitted", "trial_review", "approved", "active", "on_hold", "inactive"] as const;
export type NarratorStage = (typeof NARRATOR_STAGES)[number];

export const STAGE_LABEL: Record<NarratorStage, string> = {
  candidate: "Candidate",
  trial: "Paid trial assigned",
  trial_submitted: "Trial submitted",
  trial_review: "Trial under review",
  approved: "Approved",
  active: "Active narrator",
  on_hold: "On hold",
  inactive: "Rejected or inactive",
};

// ── ownership ───────────────────────────────────────────────────────────────

export type Owner = "ash" | "narrator";
export type Override = "personal" | "delegated";
export type NarrationMode = "personal" | "delegated";

/** A channel's narration as the pages show it: the stored mode, and whether a narrator is confirmed for it. */
export type ChannelOwnership = "personal" | "unassigned" | "assigned";

export const OWNERSHIP_LABEL: Record<ChannelOwnership, string> = {
  personal: "Personal",
  unassigned: "Delegated — unassigned",
  assigned: "Delegated — assigned",
};

export function channelOwnership(mode: NarrationMode | null | undefined, primaryId: number | null | undefined): ChannelOwnership {
  if (mode !== "delegated") return "personal";
  return primaryId ? "assigned" : "unassigned";
}

/** Whether a record is a Stories video's VO at all: the only work narration changes. */
export function hasVoOwner(r: { category: string; batchNo: number | null; kind: string }): boolean {
  return r.category === "stories" && r.batchNo === null && r.kind !== "review";
}

/**
 * Whose VO a video is — the same rule as vo_owner() in the database:
 * its own override, then a narrator on it, then Ash's if it's already done
 * or removed, then its channel's setting (none: Personal).
 */
export function voOwnerOf(
  r: { category: string; batchNo: number | null; kind: string; status: string },
  a: { override: Override | null; narratorId: number | null } | null,
  channelMode: NarrationMode | null,
): Owner | null {
  if (!hasVoOwner(r)) return null;
  if (a?.override === "personal") return "ash";
  if (a?.override === "delegated" || a?.narratorId) return "narrator";
  if (r.status !== "open") return "ash";
  return channelMode === "delegated" ? "narrator" : "ash";
}

/** The Stories channels narration applies to: every long-form Stories channel. */
export function narrationChannels(): Channel[] {
  return CHANNELS.filter((c) => c.category === "stories" && !c.recurring);
}

// ── the first set-up ────────────────────────────────────────────────────────

/**
 * The studio's plan, by channel id: these three stay Ash's for good; these
 * ten go to narrators. Specular Law (and anything else) is left as it is.
 */
export const KEEP_PERSONAL = ["studios", "anime", "fnaf"] as const;
export const TO_DELEGATE = ["comics", "animation", "manga", "force", "verse", "horror", "you", "battles", "survives"] as const;

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Specular Piece isn't in the catalog: it was added on the board, perhaps
 * under another name since. Every long-form channel whose name, earlier
 * names or aliases say "piece"; Stories first. One is the channel; none or
 * several, and the set-up asks rather than guessing (and never adds one).
 */
export function findPiece(channels: Channel[] = CHANNELS): Channel[] {
  const says = (n: string) => /(^| )piece( |$)/.test(words(n));
  return channels
    .filter((c) => !c.recurring && ["stories", "gaming", "movies"].includes(c.category))
    .filter((c) => says(c.name) || (c.formerly ?? []).some(says) || (c.aliases ?? []).some(says))
    .sort((a, b) => Number(b.category === "stories") - Number(a.category === "stories"));
}

/** "What If Doctor Doom Fought The Viltrumites?", however it was typed: half recorded, and Ash's to finish. */
export function isDoomVsViltrumites(title: string | null): boolean {
  const w = words(title ?? "");
  return /\bdoom\b/.test(w) && /\bviltrum/.test(w);
}

export interface SetupVideo {
  id: number;
  title: string;
  channel: string;
  status: string;
  /** Minutes tracked on it with the timer. */
  tracked: number;
  /** It already has a row: an override or a narrator, set by hand. */
  decided: boolean;
}

export type SetupAction =
  /** Stays Ash's: on a personal channel, or the channel stays Personal. */
  | "personal"
  /** Goes to the narrators: no narrator yet, deadline and status as they are. */
  | "delegate"
  /** Started already (time tracked): stays Ash's, flagged to look at. */
  | "started"
  /** Named in the plan to stay Ash's (Doctor Doom vs. the Viltrumites). */
  | "exception"
  /** Decided by hand already: left alone. */
  | "decided";

export interface SetupRow {
  video: SetupVideo;
  action: SetupAction;
  why: string;
}

/**
 * What the set-up does to each open Stories VO on a channel it delegates.
 * Videos on the channels that stay personal aren't touched at all, so aren't
 * listed. Nothing here changes a video: the only writes are an override on
 * the ones that stay Ash's and an entry in the history for every one.
 */
export function planSetup(videos: SetupVideo[], delegated: Set<string>, exceptionIds: Set<number>): SetupRow[] {
  return videos
    .filter((v) => v.status === "open" && delegated.has(v.channel))
    .map((v): SetupRow => {
      if (v.decided) return { video: v, action: "decided", why: "already set by hand" };
      if (exceptionIds.has(v.id)) return { video: v, action: "exception", why: "half recorded — yours to finish" };
      if (v.tracked > 0) return { video: v, action: "started", why: `${Math.round(v.tracked)} min tracked — stays yours unless you hand it off` };
      return { video: v, action: "delegate", why: "not started — goes to the narrators" };
    });
}

// ── the workflow (Phase 2) ──────────────────────────────────────────────────

/**
 * What can happen to a narrator's VO from each state. Ash drives every step
 * until narrators have their own access: she approves the script for
 * recording, records the narrator's submission, then approves it or asks
 * for revisions. Approving pays (one expense) and finishes the video's VO.
 */
export type VoStep = "assign" | "unassign" | "script" | "unscript" | "submit" | "revisions" | "approve" | "unapprove" | "reassign";

export const VO_STEPS: Record<VoStep, readonly VoState[]> = {
  assign: ["unassigned", "assigned", "recording", "revisions"],
  unassign: ["assigned", "recording", "revisions"],
  // The script approved for recording: received isn't the same as ready.
  script: ["assigned"],
  unscript: ["recording"],
  submit: ["assigned", "recording", "revisions"],
  revisions: ["submitted"],
  approve: ["submitted"],
  unapprove: ["approved"],
  // Submitted (or back for revisions) or approved, credited to the wrong narrator: it moves where it is, pay with it.
  // Before it's submitted, "assign" changes who has it.
  reassign: ["submitted", "revisions", "approved"],
};

export const canStep = (state: VoState | null | undefined, step: VoStep) => VO_STEPS[step].includes(state ?? "unassigned");

/** Whether a narrator is given a channel's VOs by themselves: confirmed (Active narrator) and active in Finance's People. */
export function canAutoAssign(n: { stage: NarratorStage; active: boolean } | null | undefined): boolean {
  return Boolean(n && n.active && n.stage === "active");
}

/**
 * Who a channel's new VOs go to by themselves: its primary narrator, or its
 * backup while the primary can't take them — and only once the channel was
 * activated (its narrator confirmed for it). Null: they wait for a narrator.
 */
export function autoNarratorFor(
  ch: { mode: NarrationMode; primaryId: number | null; backupId: number | null; activatedAt: Date | null } | null | undefined,
  narrators: Map<number, { stage: NarratorStage; active: boolean }>,
): number | null {
  if (!ch || ch.mode !== "delegated" || !ch.activatedAt) return null;
  if (ch.primaryId && canAutoAssign(narrators.get(ch.primaryId))) return ch.primaryId;
  if (ch.backupId && canAutoAssign(narrators.get(ch.backupId))) return ch.backupId;
  return null;
}

/**
 * The pinned comment's text until another is saved on the Narration page:
 * the studio's explanation of its new human narrators. With no `{narrator}`
 * in it, the narrator's credit goes on its own line at the end.
 */
export const DEFAULT_COMMENT = `Hey everyone! You might notice a different voice in today's video. I'm currently introducing new human narrators across Specular to help us upload more consistently and bring some fresh personalities to our channels.

I'm still actively involved in the creative and production process, and rest assured, these are real people, not AI-generated voices!

I'd love to hear your thoughts on the new narrator as we experiment with this over the next few weeks. Thank you for your continued support!`;

/** The pinned comment's template, at most this long (well inside YouTube's limit). */
export const COMMENT_MAX = 2000;

/**
 * The pinned comment for a narrated video: the studio's explanation
 * (`template`, edited on the Narration page) with the narrator's credit
 * ("@handle", else their name) where it says {narrator}, or on its own line
 * after it when the template doesn't say where.
 */
export function creditComment(name: string, credit: string, template: string = DEFAULT_COMMENT): string {
  const who = credit.trim() || name;
  const t = template.trim() || DEFAULT_COMMENT;
  return t.includes("{narrator}") ? t.split("{narrator}").join(who) : `${t}\n\n🎙️ Narrated by ${who}`;
}
