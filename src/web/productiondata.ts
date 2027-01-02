/**
 * Gathers what the production plan (production.ts) works from: each
 * channel's uploads and scheduled videos (as Next to assign always did), its
 * prep days and narration, the studio's margin, the videos already on the
 * board that are at risk, and the coverage timeline's days. One call for the
 * dashboard and for My Day, so both rank assignments the same way.
 */
import { ORG_TZ, dateIn, shiftDate } from "../parse/derive.js";
import { type StoredRecord, boardTitles, calendarRange, claimedUploads, usedCodes } from "../db/records.js";
import { listUploads } from "../jobs/youtube.js";
import { type TitleMatch, type TitleRef, similarTitles } from "./titlecheck.js";
import { listChannelNarration, listNarrators } from "../db/narration.js";
import { getAssignMargin, knownEditors, videosToEdit } from "../db/production.js";
import { minutesSpent } from "../db/timers.js";
import { hasDatabase } from "../config.js";
import { dayOf } from "./cadence.js";
import { withCodes } from "./gaps.js";
import { leadFor, leadIsSet } from "./targets.js";
import { TURNAROUND_BOUNDS } from "../narration/rules.js";
import { CHANNELS } from "../catalog.js";
import { gapInputs } from "./shell.js";
import {
  type ChannelHealth, type CoverageCell, type CoverageVideo, type ProductionPlan, type RiskInput, type Slot,
  boardlessUploads, coverageCells, productionPlan, videoState,
} from "./production.js";

/** The production queue and the title check are about Stories: its channels, by name, as they're called now. */
export const storiesChannels = (): Set<string> => new Set(CHANNELS.filter((c) => c.category === "stories").map((c) => c.name));

/** The timeline's days: this far back, and this far ahead. */
export const TIMELINE_BACK_DAYS = 14;
export const TIMELINE_AHEAD_DAYS = 28;
/** Videos this far ahead are checked for what could stop them going up. */
export const RISK_AHEAD_DAYS = 45;

export interface TimelineRow {
  channel: ChannelHealth;
  cells: CoverageCell[];
}

export interface ProductionView {
  plan: ProductionPlan;
  from: string;
  to: string;
  timeline: TimelineRow[];
  /** Editors used before, offered in Assign video. */
  editors: string[];
}

/** A turnaround that isn't set is assumed to be the longest any working narrator has (else the fallback): never shorter than what's known. */
export function assumedTurnaround(narrators: Array<{ stage: string; turnaroundDays: number | null }>): number {
  const known = narrators.filter((n) => n.stage !== "inactive" && n.turnaroundDays !== null).map((n) => n.turnaroundDays!);
  return known.length ? Math.max(TURNAROUND_BOUNDS.fallback, ...known) : TURNAROUND_BOUNDS.fallback;
}

const STARTED_STATES = new Set(["recording", "submitted", "revisions", "approved"]);

export async function productionView(now: Date = new Date()): Promise<ProductionView | null> {
  if (!hasDatabase) return null;
  const today = dateIn(ORG_TZ, now);
  const from = shiftDate(today, -TIMELINE_BACK_DAYS);
  const to = shiftDate(today, TIMELINE_AHEAD_DAYS);
  const [inputs, narration, narrators, margin, entries, codes, toEdit, editors, claimed] = await Promise.all([
    gapInputs(),
    listChannelNarration().catch(() => new Map()),
    listNarrators().catch(() => []),
    getAssignMargin().catch((err) => { console.error("[production] reading the margin failed:", err); return undefined; }),
    calendarRange(from, shiftDate(today, RISK_AHEAD_DAYS), "posting", ORG_TZ, { batches: false }).catch((err) => { console.error("[production] reading the schedule failed:", err); return []; }),
    usedCodes().catch(() => []),
    videosToEdit(shiftDate(today, -TIMELINE_BACK_DAYS), shiftDate(today, RISK_AHEAD_DAYS)).catch((err) => (console.error("[production] reading videos to edit failed:", err), [])),
    knownEditors().catch(() => []),
    claimedUploads().catch((err) => (console.error("[production] reading matched uploads failed:", err), new Set<string>())),
  ]);
  const byId = new Map(narrators.map((n) => [n.id, n]));
  const assumed = assumedTurnaround(narrators);
  const narrationOf = (channel: string) => {
    const n = narration.get(channel);
    const primary = n?.primaryId ? byId.get(n.primaryId) ?? null : null;
    return { delegated: n?.mode === "delegated", narrator: primary?.name ?? null, turnaround: primary?.turnaroundDays ?? null, assumed };
  };
  // Stories only: Gaming and Movies keep their own pages.
  const stories = storiesChannels();
  const plannedChannels = inputs.channels.filter((c) => stories.has(c.channel));
  const planned = new Set(plannedChannels.map((c) => c.channel));
  const records = entries.map((e) => e.record).filter((r) => r.channel && planned.has(r.channel) && r.airDate && r.status !== "removed");
  const spent = await minutesSpent(records.map((r) => r.id)).catch(() => new Map<number, number>());

  const flags = (r: StoredRecord) => {
    const narr = r.voOwner === "narrator";
    return {
      noScript: r.status === "open" && r.noScriptAt !== null,
      needsNarrator: r.status === "open" && narr && (!r.voState || r.voState === "unassigned"),
      // Late with a narrator on it; with nobody on it, it needs a narrator (the issue that says what to do).
      narratorLate: r.status === "open" && narr && r.voDue !== null && r.voDue < now && (r.voState === "assigned" || r.voState === "recording" || r.voState === "revisions"),
    };
  };
  const risks: RiskInput[] = records
    .filter((r) => r.airDate! >= today && !r.uploadedAt)
    .map((r) => ({ id: r.id, channel: r.channel!, title: r.title ?? r.code ?? "Untitled", code: r.code, airDate: r.airDate!, voDay: r.voDue ? dayOf(r.voDue) : null, ...flags(r) }));

  const plan = productionPlan({
    channels: plannedChannels.map((c) => ({ ...c, prep: leadFor(c.channel), prepSet: leadIsSet(c.channel), narration: narrationOf(c.channel) })),
    today,
    margin: margin ?? Number.NaN,
    risks,
    skip: (channel, date) => inputs.dismissed.has(`${channel}|${date}`),
    // Videos whose VO is in, on channels the plan follows (a paused channel's wait).
    edits: toEdit.filter((e) => planned.has(e.channel)).map((e) => ({ ...e, voDay: e.voDue ? dayOf(e.voDue) : null })),
  });
  // The video # each empty upload would get, counted in the order they come up.
  const slots = plan.channels.flatMap((c) => c.slots);
  const coded = withCodes(slots, codes);
  slots.forEach((s, i) => { if (coded[i]!.code) s.code = coded[i]!.code; });

  const timeline = plan.channels.map((c): TimelineRow => {
    const mine = records.filter((r) => r.channel === c.channel && r.airDate! <= to);
    const videos: CoverageVideo[] = mine.map((r) => {
      const f = flags(r);
      const lateVo = r.status === "open" && r.voDue !== null && r.voDue < now;
      return {
        id: r.id, day: r.airDate!, label: `${r.code ? `${r.code} · ` : ""}${r.title ?? "Untitled"}`,
        state: videoState({
          uploaded: Boolean(r.uploadedAt), done: r.status === "done",
          started: (spent.get(r.id) ?? 0) > 0 || STARTED_STATES.has(r.voState ?? ""),
          atRisk: f.noScript || f.needsNarrator || f.narratorLate || lateVo,
        }),
      };
    });
    // Published on YouTube with nothing on the board for it: one already shown as a video marked uploaded isn't shown again.
    const uploaded = records.filter((r) => r.channel === c.channel && r.uploadedAt && r.airDate).map((r) => ({ day: r.airDate!, title: r.title ?? "" }));
    const ups = inputs.uploads.filter((x) => x.channel === c.channel).map((u) => ({ videoId: u.videoId, title: u.title, day: dayOf(u.publishedAt) }));
    for (const u of boardlessUploads(ups, uploaded, claimed)) {
      if (u.day >= from && u.day <= to) videos.push({ id: null, day: u.day, label: u.title, state: "published" });
    }
    return { channel: c, cells: coverageCells(from, to, videos, c.slots.filter((s: Slot) => s.date <= to)) };
  });
  return { plan, from, to, timeline, editors };
}

/**
 * Every title the title check compares against: each upload on a linked
 * channel, and each video on the board (not removed, not a revision or a
 * daily batch). Read at most once a minute.
 */
let titleCache: { at: number; refs: TitleRef[] } | null = null;
export async function titleRefs(): Promise<TitleRef[]> {
  if (!hasDatabase) return [];
  if (titleCache && Date.now() - titleCache.at < 60_000) return titleCache.refs;
  const [uploads, board] = await Promise.all([
    listUploads(new Date(0)).catch((err) => (console.error("[titlecheck] reading uploads failed:", err), [])),
    boardTitles().catch((err) => (console.error("[titlecheck] reading the board failed:", err), [])),
  ]);
  // Stories titles only: what a new Stories video could repeat.
  const stories = storiesChannels();
  const refs: TitleRef[] = [
    ...uploads.filter((u) => stories.has(u.channel)).map((u) => ({ kind: "upload" as const, title: u.title, channel: u.channel, url: u.url, day: dayOf(u.publishedAt) })),
    ...board.filter((r) => stories.has(r.channel)).map((r) => ({ kind: "board" as const, title: r.title, channel: r.channel, id: r.id, day: r.airDate })),
  ];
  titleCache = { at: Date.now(), refs };
  return refs;
}

/** The title check: what `q` is close to, on one channel or all. */
export async function checkTitle(q: string, channel: string | null): Promise<{ matches: TitleMatch[]; checked: number }> {
  const refs = await titleRefs();
  return { matches: similarTitles(q, refs, 8, channel), checked: channel ? refs.filter((r) => r.channel === channel).length : refs.length };
}
