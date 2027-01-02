/**
 * "Nothing assigned": a channel with a posting target (a Stories channel,
 * every four days) that has nothing lined up. It's counted from the
 * channel's LAST video — the furthest one scheduled, or, with nothing ahead,
 * the most recent uploaded or due — so a video that was pushed back, or one
 * running late, never makes an empty day in between look unassigned. Only the
 * days past the end of what's lined up, within the next eight, are gaps
 * (eight days is the VO's six-day buffer plus two to get one assigned).
 *
 * With nothing ahead and the channel already past when its next was due,
 * the next is expected today. A channel quiet for a month with nothing ahead
 * is resting, not behind.
 */
import { daysBetween } from "./cadence.js";
import { shiftDate } from "../parse/derive.js";

export const GAP_HORIZON_DAYS = 8;

export interface UploadGap {
  channel: string;
  /** The day an upload is expected and nothing is on. */
  date: string;
  /** Days from today. */
  inDays: number;
  /** The channel's last video before it (uploaded or scheduled). */
  after: string;
  /** The video # it would get ("VIDEO-046"), when the channel's codes say. */
  code?: string;
}

/**
 * The gaps for one channel.
 * @param days every day the channel has a video on: uploaded, or with an air date
 */
export function channelGaps(channel: string, every: number, days: string[], today: string, horizon = GAP_HORIZON_DAYS): UploadGap[] {
  const known = [...new Set(days)].sort();
  if (!known.length || every <= 0) return [];
  const end = shiftDate(today, horizon);
  // The end of what's lined up: the furthest video, scheduled or not.
  const last = known[known.length - 1]!;
  const ahead = last >= today;
  // Nothing ahead and nothing for a month: resting, not behind.
  if (!ahead && daysBetween(last, today) > 30) return [];
  let expected = shiftDate(last, every);
  // Nothing ahead and already past when the next was due: it's due today.
  if (expected < today) expected = today;
  const gaps: UploadGap[] = [];
  for (let guard = 0; expected <= end && guard < 100; guard++) {
    gaps.push({ channel, date: expected, inDays: daysBetween(today, expected), after: last });
    expected = shiftDate(expected, every);
  }
  return gaps;
}

/** Every channel's gaps, soonest first. */
export function uploadGaps(
  channels: Array<{ channel: string; every: number; days: string[] }>,
  today: string,
  horizon = GAP_HORIZON_DAYS,
): UploadGap[] {
  return channels
    .flatMap((c) => channelGaps(c.channel, c.every, c.days, today, horizon))
    .sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel));
}

/** "VIDEO-045" → prefix "VIDEO-", 45, width 3. */
function splitCode(code: string): { prefix: string; n: number; width: number } | null {
  const m = /^(.*?)(\d+)\s*$/.exec(code.trim());
  return m ? { prefix: m[1]!, n: Number(m[2]), width: m[2]!.length } : null;
}

/**
 * The video # each upload to assign would get, from the codes already used —
 * always in the slot's OWN channel's convention (F14: an Anime slot is never
 * offered a Studios code). A channel's prefix is the one its codes use most
 * (ties: the one with the highest number); a channel with no codes gets no
 * suggestion. Within a prefix:
 *   - used by that channel alone: its highest + 1, counting on per slot;
 *   - shared by several channels with numbers that repeat between them:
 *     counted per channel (each channel's highest + 1);
 *   - shared with numbers unique across them (one studio-wide sequence):
 *     counted across those channels in the order their uploads come up
 *     (`all`: every upload still to assign, soonest first).
 * Existing codes are never changed; this only suggests.
 */
export function withCodes<T extends UploadGap>(list: T[], used: Array<{ channel: string; code: string }>, all: UploadGap[] = list): Array<T & { code?: string }> {
  const parsed = used.map((u) => ({ channel: u.channel, c: splitCode(u.code) })).filter((u): u is { channel: string; c: NonNullable<ReturnType<typeof splitCode>> } => u.c !== null);
  if (!parsed.length) return list;
  const fmt = (c: { prefix: string; width: number }, n: number) => `${c.prefix}${String(n).padStart(c.width, "0")}`;
  const top = (xs: typeof parsed) => xs.reduce((a, b) => (b.c.n > a.c.n ? b : a));
  /** The prefix a channel numbers its videos with. */
  const prefixOf = new Map<string, string>();
  for (const ch of new Set(parsed.map((u) => u.channel))) {
    const mine = parsed.filter((u) => u.channel === ch);
    const counts = new Map<string, number>();
    for (const u of mine) counts.set(u.c.prefix, (counts.get(u.c.prefix) ?? 0) + 1);
    const best = [...counts.entries()].sort((a, b) => b[1] - a[1] || top(mine.filter((u) => u.c.prefix === b[0])).c.n - top(mine.filter((u) => u.c.prefix === a[0])).c.n)[0]![0];
    prefixOf.set(ch, best);
  }
  const channelsOn = (prefix: string) => [...prefixOf.entries()].filter(([, p]) => p === prefix).map(([c]) => c);
  const inPrefix = (prefix: string) => parsed.filter((u) => u.c.prefix === prefix && prefixOf.get(u.channel) === prefix);
  const repeats = (prefix: string) => {
    const owners = new Map<number, Set<string>>();
    for (const u of inPrefix(prefix)) owners.set(u.c.n, (owners.get(u.c.n) ?? new Set()).add(u.channel));
    return [...owners.values()].some((s) => s.size > 1);
  };
  const taken = new Map<string, number>();
  return list.map((g) => {
    const prefix = prefixOf.get(g.channel);
    if (prefix === undefined) return g;
    const sharers = channelsOn(prefix);
    if (sharers.length === 1 || repeats(prefix)) {
      const mine = inPrefix(prefix).filter((u) => u.channel === g.channel);
      const t0 = top(mine);
      const n = (taken.get(g.channel) ?? t0.c.n) + 1;
      taken.set(g.channel, n);
      return { ...g, code: fmt(t0.c, n) };
    }
    // One sequence shared by these channels: count in the order their uploads come up.
    const t0 = top(inPrefix(prefix));
    const order = [...all].filter((x) => sharers.includes(x.channel)).sort((a, b) => a.date.localeCompare(b.date) || a.channel.localeCompare(b.channel));
    const i = order.findIndex((x) => x.channel === g.channel && x.date === g.date);
    return i < 0 ? g : { ...g, code: fmt(t0.c, t0.c.n + 1 + i) };
  });
}
