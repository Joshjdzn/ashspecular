/**
 * The production plan: which upload needs a video assigned first, and why.
 *
 * Next to assign used to go by the upload day alone. But two channels
 * uploading the same day don't need their videos assigned the same day: a
 * video has to be assigned, scripted and voiced before it can go up, and
 * that takes longer on some channels than others. So each empty upload slot
 * (a gap, as gaps.ts finds them: past the end of what's lined up, at the
 * channel's upload frequency) is worked back to:
 *
 *   latest safe day   upload − (VO buffer + narrator's turnaround + prep)
 *                     VO buffer: the VO is due VO_BUFFER_DAYS before the upload;
 *                     narrator: a delegated channel's narrator needs their
 *                     turnaround (Narration → their profile) to record it;
 *                     prep: days to assign it and get its script ready
 *                     (Settings → Channels, LEAD_BOUNDS).
 *   recommended day   the latest safe day − the margin (MARGIN_BOUNDS), room for slips
 *   buffer            days from today to the latest safe day; below 0, overdue
 *
 * and ranked by buffer, least first. Ties go to the channel with fewer days
 * lined up, then the sooner upload.
 *
 * Videos already assigned can still be at risk: no script yet, a delegated
 * VO with no narrator, or a narrator's VO that's late. Those join the same
 * queue, ranked by the same buffer (days until the VO work has to start).
 *
 * Pure: the route gathers each channel's days, settings and narration, and
 * My Day's "What should I do next?" ranks assignments on the same clock as
 * VOs (urgencyAt in work.ts), so the two can't disagree.
 */
import { DEADLINE_TIME, ORG_TZ, VO_BUFFER_DAYS, instantIn, shiftDate, usDate } from "../parse/derive.js";
import { daysBetween } from "./cadence.js";
import { channelGaps } from "./gaps.js";
import { titleOverlap } from "./postcheck.js";
import { TURNAROUND_BOUNDS } from "../narration/rules.js";

/** The margin: assign this many days before the latest safe day. One setting for the studio, set on the dashboard's queue. */
export const MARGIN_BOUNDS = { min: 0, max: 14, fallback: 2 };

/** How far ahead empty slots are worked out, and how many per channel join the queue. */
export const PLAN_HORIZON_DAYS = 120;
export const QUEUE_PER_CHANNEL = 3;

/** How an upload or a video stands: past its latest safe day, due to be dealt with now, within the margin of it, or fine. */
export type Health = "overdue" | "now" | "soon" | "ok";

export interface ChannelPlanInput {
  channel: string;
  /** Its upload frequency, in days. */
  every: number;
  /** Every day it has a video on: uploaded, or with an air date. */
  days: string[];
  /** Days to assign a video and get its script ready (Settings → Channels). */
  prep: number;
  /** Whether prep was set for this channel, or is the default (LEAD_BOUNDS' fallback). */
  prepSet: boolean;
  /**
   * Who records its VOs: a delegated channel's narrator, and how long they
   * take to (null: not set). `assumed` stands in for a turnaround that isn't
   * set (no narrator, or none on their profile): never 0, so a missing
   * setting can't make the channel look less urgent than it is.
   */
  narration: { delegated: boolean; narrator: string | null; turnaround: number | null; assumed?: number };
}

/** The days a video needs before it goes up. */
export interface Lead {
  vo: number;
  narrator: number;
  prep: number;
  total: number;
  /** Prep is the default, not set for the channel. */
  prepDefault: boolean;
  /** A delegated channel's narrator turnaround isn't set: `narrator` is assumed. */
  narratorAssumed: boolean;
}

export interface Slot {
  kind: "slot";
  channel: string;
  /** The upload day with nothing on it. */
  date: string;
  inDays: number;
  /** The channel's last video lined up before it. */
  after: string;
  every: number;
  /** The video # it would get ("VIDEO-046"), when the codes say. */
  code?: string;
  latest: string;
  recommended: string;
  buffer: number;
  health: Health;
  lead: Lead;
  /** Days of uploads lined up from today (0 with nothing ahead). */
  covered: number;
  /** 0 for the channel's first empty upload, 1 the one after, … */
  nth: number;
  /** A delegated channel with no narrator confirmed: its VO has nobody to record it. */
  needsNarrator: boolean;
  /** Where its lead time is an estimate rather than a setting, in words. Empty when it's all configured. */
  estimates: string[];
  reasons: string[];
}

/** A video already on the board, and what might stop it going up on time. */
export interface RiskInput {
  id: number;
  channel: string;
  title: string;
  code: string | null;
  airDate: string;
  /** The day its VO is due (ET), else null. */
  voDay: string | null;
  noScript: boolean;
  /** Delegated, and nobody's on it. */
  needsNarrator: boolean;
  /** A narrator's VO past its due day. */
  narratorLate: boolean;
}

export interface Risk {
  kind: "risk";
  id: number;
  channel: string;
  title: string;
  code: string | null;
  airDate: string;
  /** What's wrong, short: "No script", "Needs a narrator", "Narrator's VO is late". */
  issues: string[];
  /** The day it has to be sorted by. */
  by: string;
  buffer: number;
  health: Health;
  reasons: string[];
}

/** A video whose VO is in and that needs an editor: Assign video. */
export interface EditInput {
  id: number;
  channel: string;
  title: string;
  code: string | null;
  airDate: string;
  /** The day its VO was due (ET), else null. */
  voDay: string | null;
  /** Its VO is in (recorded, or a narrator's submitted or approved): only then can it go to an editor. Left out: it is. */
  voIn?: boolean;
}

export interface EditJob {
  kind: "edit";
  id: number;
  channel: string;
  title: string;
  code: string | null;
  airDate: string;
  /** The day an editor's due: the VO buffer (6 days) before the upload, the editor's time. */
  by: string;
  buffer: number;
  health: Health;
  /** Its VO is in: it can go now. Not in yet: it's shown on its countdown, but can't go to an editor until it is. */
  voIn: boolean;
  reasons: string[];
}

export type QueueItem = Slot | Risk | EditJob;

export interface ChannelHealth {
  channel: string;
  every: number;
  /** Its last video lined up (uploaded or scheduled). */
  last: string | null;
  covered: number;
  /** Its first empty upload, when there is one. */
  first: Slot | null;
  health: Health;
  /** Every empty upload ahead, within PLAN_HORIZON_DAYS. */
  slots: Slot[];
  /** Its lead time, and where that's an estimate. */
  lead: Lead;
  estimates: string[];
}

export interface ProductionPlan {
  today: string;
  margin: number;
  /** Most urgent first: empty uploads and videos at risk. */
  queue: QueueItem[];
  /** The top empty upload: the next video to assign. */
  next: Slot | null;
  /** Every channel with a target, least healthy first. */
  channels: ChannelHealth[];
  /** Settings that are missing, so the plan uses estimates: channels on default prep, delegated channels with no narrator turnaround. */
  setup: { defaultPrep: string[]; noTurnaround: string[] };
}

const md = (d: string) => usDate(d).replace(/\/\d{4}$/, "");
const wd = (d: string) => new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(new Date(`${d}T12:00:00Z`));
/** "Fri 12/12". */
export const dayName = (d: string) => `${wd(d)} ${md(d)}`;
const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;

/** The margin to use: within MARGIN_BOUNDS, else its fallback. */
export function marginOf(n: unknown): number {
  const v = Number(n);
  return Number.isInteger(v) && v >= MARGIN_BOUNDS.min && v <= MARGIN_BOUNDS.max ? v : MARGIN_BOUNDS.fallback;
}

export function leadOf(c: Pick<ChannelPlanInput, "prep" | "narration"> & { prepSet?: boolean }): Lead {
  const n = c.narration;
  const narratorAssumed = n.delegated && n.turnaround == null;
  const narrator = !n.delegated ? 0 : Math.max(0, n.turnaround ?? n.assumed ?? TURNAROUND_BOUNDS.fallback);
  const prep = Math.max(0, c.prep);
  return { vo: VO_BUFFER_DAYS, narrator, prep, total: VO_BUFFER_DAYS + narrator + prep, prepDefault: c.prepSet === false, narratorAssumed };
}

/** Where a channel's lead time is an estimate, in words. */
export function estimatesOf(c: ChannelPlanInput, lead: Lead = leadOf(c)): string[] {
  return [
    lead.narratorAssumed
      ? c.narration.narrator
        ? `${c.narration.narrator}'s turnaround isn't set on their profile, so ${days(lead.narrator)} is assumed.`
        : `No narrator is confirmed for ${c.channel}, so their turnaround is assumed to be ${days(lead.narrator)}.`
      : "",
    lead.prepDefault ? `${c.channel}'s prep days aren't set (Settings → Channels), so the default ${days(lead.prep)} is used.` : "",
  ].filter(Boolean);
}

/** How a deadline stands today, given its latest and recommended days. */
export function healthOf(today: string, latest: string, recommended: string, margin: number): Health {
  if (latest < today) return "overdue";
  if (recommended <= today) return "now";
  return daysBetween(today, recommended) <= margin ? "soon" : "ok";
}

const HEALTH_ORDER: Record<Health, number> = { overdue: 0, now: 1, soon: 2, ok: 3 };
export const worse = (a: Health, b: Health): Health => (HEALTH_ORDER[a] <= HEALTH_ORDER[b] ? a : b);

const KIND_ORDER: Record<QueueItem["kind"], number> = { risk: 0, edit: 1, slot: 2 };
/** Most urgent first: least buffer; then a video already scheduled (at risk, then waiting for an editor) before an empty upload; then fewer days lined up; then the sooner upload. */
export function byUrgency(a: QueueItem, b: QueueItem): number {
  return (
    a.buffer - b.buffer ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    (a.kind === "slot" && b.kind === "slot" ? a.covered - b.covered : 0) ||
    (a.kind === "slot" ? a.date : a.airDate).localeCompare(b.kind === "slot" ? b.date : b.airDate) ||
    a.channel.localeCompare(b.channel)
  );
}

/** One channel's empty uploads, each worked back to when it has to be assigned. */
export function channelSlots(c: ChannelPlanInput, today: string, margin: number, skip: (channel: string, date: string) => boolean = () => false): Slot[] {
  const lead = leadOf(c);
  const estimates = estimatesOf(c, lead);
  const needsNarrator = c.narration.delegated && !c.narration.narrator;
  return channelGaps(c.channel, c.every, c.days, today, PLAN_HORIZON_DAYS)
    .filter((g) => !skip(g.channel, g.date))
    .map((g, nth) => {
      const latest = shiftDate(g.date, -lead.total);
      const recommended = shiftDate(latest, -margin);
      const buffer = daysBetween(today, latest);
      const covered = g.after >= today ? daysBetween(today, g.after) : 0;
      const health = healthOf(today, latest, recommended, margin);
      const reasons = [
        `${c.channel} uploads every ${days(c.every)}. Its last video lined up is ${dayName(g.after)}, so ${nth ? "this one" : "the next"} goes up ${dayName(g.date)} with nothing on it yet.`,
        `A video needs ${days(lead.total)} before it goes up: ${[
          `the VO is due ${days(lead.vo)} before the upload`,
          lead.narrator ? `${c.narration.narrator ?? "the narrator"} takes ${days(lead.narrator)} to record it${lead.narratorAssumed ? " (assumed)" : ""}` : "",
          `${days(lead.prep)} to assign it and get the script ready${lead.prepDefault ? " (the default)" : ""}`,
        ].filter(Boolean).join(", ")}.`,
        `So it has to be assigned by ${dayName(latest)} at the latest${margin ? `; assigning it by ${dayName(recommended)} leaves ${days(margin)} for slips` : ""}.`,
        buffer < 0
          ? `That was ${days(-buffer)} ago: assign it today, or move the upload later.`
          : buffer === 0 ? "That's today." : `That leaves ${days(buffer)}.`,
        covered ? `${c.channel} has ${days(covered)} of uploads lined up.` : `${c.channel} has nothing lined up past today.`,
        ...(needsNarrator ? [`${c.channel}'s VOs go to a narrator and none is confirmed yet: give it one on the Narration page, or its VOs have nobody to record them.`] : []),
        ...estimates,
      ];
      return { kind: "slot" as const, channel: g.channel, date: g.date, inDays: g.inDays, after: g.after, every: c.every, latest, recommended, buffer, health, lead, covered, nth, needsNarrator, estimates, reasons };
    });
}

/** A video on the board that could miss its upload, and by when it has to be sorted. */
export function riskOf(r: RiskInput, today: string, margin: number, turnaround: number): Risk | null {
  const issues = [
    r.narratorLate ? "Narrator's VO is late" : "",
    r.needsNarrator ? "Needs a narrator" : "",
    r.noScript ? "No script" : "",
  ].filter(Boolean);
  if (!issues.length) return null;
  const voDay = r.voDay ?? shiftDate(r.airDate, -VO_BUFFER_DAYS);
  // The VO work has to start its narrator's turnaround before the VO's due; a late VO is due now.
  const by = r.narratorLate ? voDay : shiftDate(voDay, -Math.max(0, turnaround));
  const buffer = daysBetween(today, by);
  const health = healthOf(today, by, shiftDate(by, -margin), margin);
  const reasons = [
    `${r.title} goes up ${dayName(r.airDate)} on ${r.channel}; its VO is due ${dayName(voDay)}.`,
    ...(r.narratorLate ? [`The narrator's VO was due ${dayName(voDay)} and isn't in: chase it, or record it yourself from the video's page.`] : []),
    ...(r.needsNarrator ? [`Its VO goes to a narrator and nobody's on it: give it to one from the video's page${turnaround ? `, ${days(turnaround)} before it's due` : ""}.`] : []),
    ...(r.noScript ? ["It's marked No script: the VO can't start until the script's in."] : []),
    buffer < 0 ? `It needed sorting by ${dayName(by)}, ${days(-buffer)} ago.` : buffer === 0 ? "It needs sorting today." : `It needs sorting by ${dayName(by)}, in ${days(buffer)}.`,
  ];
  return { kind: "risk", id: r.id, channel: r.channel, title: r.title, code: r.code, airDate: r.airDate, issues, by, buffer, health, reasons };
}

/**
 * A video to give an editor, on the 6-day schedule: an editor is due the VO
 * buffer (VO_BUFFER_DAYS) before its upload, so they have those days to cut
 * it. It comes up the margin before that, like a script to assign, so it's
 * seen on its countdown whether or not its VO is in; it can only go to an
 * editor once the VO is in.
 */
export function editJob(e: EditInput, today: string, margin = 2): EditJob {
  const voIn = e.voIn ?? true;
  const voDay = e.voDay ?? shiftDate(e.airDate, -VO_BUFFER_DAYS);
  const by = shiftDate(e.airDate, -VO_BUFFER_DAYS);
  const buffer = daysBetween(today, by);
  const health = healthOf(today, by, shiftDate(by, -margin), margin);
  const editDays = daysBetween(today, e.airDate);
  const reasons = [
    voIn
      ? `Its VO is in. ${e.title} goes up ${dayName(e.airDate)} on ${e.channel}, so an editor has ${days(Math.max(0, editDays))} if it goes to one today.`
      : `${e.title} goes up ${dayName(e.airDate)} on ${e.channel}; its VO is due ${dayName(voDay)}. It can go to an editor once the VO's in (recorded, or the narrator's submitted): until then it waits.`,
    `An editor's due ${days(VO_BUFFER_DAYS)} before the upload, by ${dayName(by)}, so they have that long to cut it.`,
    buffer < 0 ? `That was ${days(-buffer)} ago: every day it waits comes off their time.` : buffer === 0 ? "That's today." : `That's in ${days(buffer)}${voIn ? "; the sooner, the more time they get" : ""}.`,
  ];
  return { kind: "edit", id: e.id, channel: e.channel, title: e.title, code: e.code, airDate: e.airDate, by, buffer, health, voIn, reasons };
}

/**
 * The whole plan: every channel's empty uploads and videos at risk, most
 * urgent first, and how each channel stands.
 */
export function productionPlan(o: {
  channels: ChannelPlanInput[];
  today: string;
  margin: number;
  risks?: RiskInput[];
  /** A day cleared from Nothing assigned: not expected after all. */
  skip?: (channel: string, date: string) => boolean;
  /** Videos whose VO is in, waiting for an editor. */
  edits?: EditInput[];
}): ProductionPlan {
  const margin = marginOf(o.margin);
  const health: ChannelHealth[] = o.channels.map((c) => {
    const slots = channelSlots(c, o.today, margin, o.skip);
    const known = [...new Set(c.days)].sort();
    const last = known[known.length - 1] ?? null;
    const first = slots[0] ?? null;
    const lead = leadOf(c);
    return { channel: c.channel, every: c.every, last, covered: last && last >= o.today ? daysBetween(o.today, last) : 0, first, health: first?.health ?? "ok", slots, lead, estimates: estimatesOf(c, lead) };
  });
  const turnaround = new Map(o.channels.map((c) => [c.channel, leadOf(c).narrator]));
  const risks = (o.risks ?? []).map((r) => riskOf(r, o.today, margin, turnaround.get(r.channel) ?? 0)).filter((r): r is Risk => r !== null);
  const edits = (o.edits ?? []).map((e) => editJob(e, o.today, margin));
  for (const r of [...risks, ...edits]) {
    const h = health.find((c) => c.channel === r.channel);
    if (h) h.health = worse(h.health, r.health);
  }
  const queue: QueueItem[] = [...health.flatMap((c) => c.slots.slice(0, QUEUE_PER_CHANNEL)), ...risks, ...edits].sort(byUrgency);
  const next = queue.find((q): q is Slot => q.kind === "slot") ?? null;
  health.sort((a, b) => HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || (a.first?.buffer ?? Infinity) - (b.first?.buffer ?? Infinity) || a.covered - b.covered || a.channel.localeCompare(b.channel));
  const setup = {
    defaultPrep: o.channels.filter((c) => leadOf(c).prepDefault).map((c) => c.channel),
    noTurnaround: o.channels.filter((c) => leadOf(c).narratorAssumed).map((c) => c.channel),
  };
  return { today: o.today, margin, queue, next, channels: health, setup };
}

/** When an assignment has to be done by: its latest safe day, at the studio's deadline time. */
export function assignDeadline(s: Slot): Date | null {
  return instantIn(s.latest, DEADLINE_TIME, ORG_TZ);
}

/** Whether it's an assignment to do today: past or at its recommended day. */
export const assignDue = (s: Slot) => s.health === "overdue" || s.health === "now";

/** One line on where it stands: "2 days overdue", "assign today", "assign by Mon 12/8". */
export function standing(x: QueueItem): string {
  const verb = x.kind === "slot" ? "assign" : x.kind === "edit" ? "give it out" : "sort";
  if (x.buffer < 0) return `${days(-x.buffer)} overdue`;
  if (x.health === "now") return x.buffer === 0 ? `${verb} today` : `${verb} now · ${days(x.buffer)} left`;
  if (x.kind === "edit" && x.voIn) return `${verb} now · ${days(x.buffer)} left`;
  return `${verb} by ${dayName(x.kind === "slot" ? x.recommended : x.by)}`;
}

export const HEALTH_LABEL: Record<Health, string> = { overdue: "Overdue", now: "Assign now", soon: "Coming up", ok: "Healthy" };

/** The queue's filters, and which an item falls under (a video at risk can be under more than one). */
export const QUEUE_FILTERS = [
  { id: "script", label: "Assign script" },
  { id: "video", label: "Assign video" },
  { id: "narrator", label: "Needs a narrator" },
  { id: "noscript", label: "No script" },
  { id: "late", label: "Narrator VO late" },
] as const;
export type QueueFilter = (typeof QUEUE_FILTERS)[number]["id"];
export function filtersOf(q: QueueItem): QueueFilter[] {
  if (q.kind === "slot") return ["script"];
  if (q.kind === "edit") return ["video"];
  return [
    ...(q.issues.includes("Needs a narrator") ? (["narrator"] as const) : []),
    ...(q.issues.includes("No script") ? (["noscript"] as const) : []),
    ...(q.issues.includes("Narrator's VO is late") ? (["late"] as const) : []),
  ];
}

// ── the coverage timeline ──────────────────────────────────────────────────

/** What's on a channel's day, most pressing first. */
export const CELL_STATES = ["late", "risk", "slot", "production", "assigned", "ready", "published"] as const;
export type CellState = (typeof CELL_STATES)[number];

export const CELL_LABEL: Record<CellState, string> = {
  late: "Empty, past its assign-by day",
  risk: "At risk",
  slot: "Empty upload",
  production: "In production",
  assigned: "Assigned, not started",
  ready: "VO done, to go up",
  published: "Published",
};

/** A video on a channel's day, as the timeline shows it. */
export interface CoverageVideo {
  id: number | null;
  day: string;
  label: string;
  state: CellState;
}

/** How a video on the board stands, for the timeline. */
export function videoState(v: { uploaded: boolean; done: boolean; started: boolean; atRisk: boolean }): CellState {
  if (v.uploaded) return "published";
  if (v.done) return "ready";
  if (v.atRisk) return "risk";
  return v.started ? "production" : "assigned";
}

export interface CoverageCell {
  day: string;
  state: CellState | null;
  items: Array<{ id: number | null; label: string; state: CellState }>;
}

/** An upload this many days from a video marked uploaded, with its title, is that video (posted a day early, or late). */
export const SAME_VIDEO_DAYS = 3;

/**
 * Uploads with nothing on the board for them, so each video is on the
 * timeline once: not matched to a video on the board (by the upload itself),
 * not on the day of a video marked uploaded, and not within a few days of
 * one with its title (one marked uploaded by hand has no upload linked).
 */
export function boardlessUploads<U extends { videoId: string; title: string; day: string }>(
  uploads: U[],
  uploaded: Array<{ day: string; title: string }>,
  claimed: Set<string>,
): U[] {
  const days = new Set(uploaded.map((r) => r.day));
  return uploads.filter((u) =>
    !claimed.has(u.videoId) && !days.has(u.day) &&
    !uploaded.some((r) => Math.abs(daysBetween(r.day, u.day)) <= SAME_VIDEO_DAYS && titleOverlap(r.title, u.title) >= 0.5));
}

/** A channel's days from `from` to `to`, each with the most pressing thing on it. */
export function coverageCells(from: string, to: string, videos: CoverageVideo[], slots: Slot[]): CoverageCell[] {
  const rank = (s: CellState) => CELL_STATES.indexOf(s);
  const out: CoverageCell[] = [];
  for (let d = from, guard = 0; d <= to && guard < 400; d = shiftDate(d, 1), guard++) {
    const items = [
      ...videos.filter((v) => v.day === d).map((v) => ({ id: v.id, label: v.label, state: v.state })),
      ...slots.filter((s) => s.date === d).map((s) => ({ id: null, label: `Nothing assigned · ${standing(s)}`, state: (s.health === "overdue" ? "late" : "slot") as CellState })),
    ];
    const state = items.length ? items.map((i) => i.state).sort((a, b) => rank(a) - rank(b))[0]! : null;
    out.push({ day: d, state, items });
  }
  return out;
}
