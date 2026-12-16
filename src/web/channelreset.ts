/**
 * Channel reset: one channel's upcoming uploads (overdue ones included) put
 * back on a clean run, in the order you choose.
 *
 * The first upload goes on the start day, and each after it the channel's
 * frequency (or the days you pick) after the one before. With "time to make
 * it" on, no video goes sooner than it can be ready, by how far along it is:
 * its VO in (it needs cutting), its VO still to record, or no script yet.
 * A video that can't be ready by its turn waits, and the run carries on from
 * it. A video left out stays where it is, and a run day never lands on it.
 *
 * Pure: the route gathers the channel's videos and applies the plan.
 */
import { shiftDate } from "../parse/derive.js";
import { daysBetween } from "./cadence.js";

/** Every N days, and how far ahead the start can be. */
export const CHANNEL_RESET_BOUNDS = { every: { min: 1, max: 30 }, startDays: 365 };
/** The soonest a video can go up from today, by how far along it is. */
export const READY_DAYS = { cut: 2, vo: 5, script: 8 } as const;

export type Readiness = keyof typeof READY_DAYS;

export interface ResetVideo {
  id: number;
  label: string;
  /** Its upload day now; null when it isn't on the calendar yet. */
  air: string | null;
  /** cut: its VO is in; vo: its VO is still to record; script: no script yet. */
  ready: Readiness;
}

export interface ResetRow extends ResetVideo {
  /** Its new upload day (left out: its own, unchanged). */
  to: string | null;
  /** Days later (+) or sooner (−) than now; null when it had no day. */
  shift: number | null;
  /** Days it waits past its turn to be ready in time. */
  waited: number;
  /** Days later its turn went, to stay off a left-out video's day. */
  bumped: number;
  left: boolean;
}

export interface ResetPlan {
  rows: ResetRow[];
  /** The run's first and last days. */
  first: string | null;
  last: string | null;
  /** Videos whose day changes. */
  moved: number;
  /** Days from the channel's last upload to the run's first: a gap wider than its frequency is worth seeing. */
  gap: number | null;
}

/** The order you'd start from: as they stand, the soonest first, ones not on the calendar last. */
export function currentOrder<T extends { id: number; air: string | null }>(videos: T[]): T[] {
  return [...videos].sort((a, b) => (a.air ?? "9999").localeCompare(b.air ?? "9999") || a.id - b.id);
}

/** Ready first: VO in, then VO to record, then no script; each group in its current order. */
export function readyFirst<T extends { id: number; air: string | null; ready: Readiness }>(videos: T[]): T[] {
  const rank: Record<Readiness, number> = { cut: 0, vo: 1, script: 2 };
  return currentOrder(videos).sort((a, b) => rank[a.ready] - rank[b.ready]);
}

/**
 * Put the chosen order back together: every id once, in the order given;
 * anything the order missed (a video added since) after it, in its current
 * order. Ids that aren't the channel's are ignored.
 */
export function orderOf<T extends { id: number; air: string | null }>(videos: T[], ids: number[]): T[] {
  const byId = new Map(videos.map((v) => [v.id, v]));
  const out: T[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    const v = byId.get(id);
    if (v && !seen.has(id)) { out.push(v); seen.add(id); }
  }
  for (const v of currentOrder(videos)) if (!seen.has(v.id)) out.push(v);
  return out;
}

export function planChannelReset(o: {
  today: string;
  start: string;
  every: number;
  /** In the order they go up. */
  videos: ResetVideo[];
  /** Left out: they stay where they are. */
  left: Set<number>;
  /** Give each video time to be made (READY_DAYS). */
  readiness: boolean;
  /** The channel's last upload that went up. */
  lastUp: string | null;
}): ResetPlan {
  const taken = new Set(o.videos.filter((v) => o.left.has(v.id) && v.air).map((v) => v.air!));
  const rows: ResetRow[] = [];
  let prev: string | null = null;
  const start = o.start < o.today ? o.today : o.start;
  for (const v of o.videos) {
    if (o.left.has(v.id)) {
      rows.push({ ...v, to: v.air, shift: v.air ? 0 : null, waited: 0, bumped: 0, left: true });
      continue;
    }
    const turn: string = prev ? shiftDate(prev, o.every) : start;
    const floor = o.readiness ? shiftDate(o.today, READY_DAYS[v.ready]) : o.today;
    let day = turn < floor ? floor : turn;
    const waited = daysBetween(turn, day);
    let bumped = 0;
    while (taken.has(day) && bumped < 60) { day = shiftDate(day, 1); bumped++; }
    rows.push({ ...v, to: day, shift: v.air ? daysBetween(v.air, day) : null, waited, bumped, left: false });
    prev = day;
  }
  const run = rows.filter((r) => !r.left && r.to);
  const first = run[0]?.to ?? null;
  return {
    rows,
    first,
    last: run[run.length - 1]?.to ?? null,
    moved: rows.filter((r) => !r.left && r.to !== r.air).length,
    gap: first && o.lastUp ? daysBetween(o.lastUp, first) : null,
  };
}
