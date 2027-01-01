/**
 * The Shorts reserve: finished, unassigned Shorts per channel and how many
 * days of posting they cover. The pace is what the channel actually posted
 * over the last 28 days (uploads with format 'short'); with no history the
 * days covered is unknown, never guessed. Individual Shorts live in
 * short_items; a day's batch record stays the parent and its counts stay.
 */
export const SHORT_STATES = ["idea", "script", "asset", "illustration", "editing", "qa", "ready", "assigned", "posted", "unsuitable"] as const;
export type ShortState = (typeof SHORT_STATES)[number];
export const SHORT_LABEL: Record<ShortState, string> = {
  idea: "Idea", script: "Script", asset: "Assets", illustration: "Illustration", editing: "Editing", qa: "QA",
  ready: "Ready", assigned: "Given a slot", posted: "Posted", unsuitable: "Unsuitable",
};
/** Made but not yet ready: the pipeline behind the reserve. */
const IN_PROGRESS: ShortState[] = ["script", "asset", "illustration", "editing", "qa"];

export interface ReserveRow {
  channel: string;
  counts: Partial<Record<ShortState, number>>;
  ready: number;
  inProgress: number;
  perDay: number | null;
  daysCovered: number | null;
  /** 'short' when covered days fall under the warning, 'unknown' with no posting history, 'ok' otherwise. */
  tone: "short" | "unknown" | "ok";
}

export function reserve(rows: Array<{ channel: string; state: string; n: number }>, posted28: Map<string, number>, warnDays: number): ReserveRow[] {
  const byChannel = new Map<string, Partial<Record<ShortState, number>>>();
  for (const r of rows) {
    if (!(SHORT_STATES as readonly string[]).includes(r.state)) continue;
    const c = byChannel.get(r.channel) ?? {};
    c[r.state as ShortState] = (c[r.state as ShortState] ?? 0) + r.n;
    byChannel.set(r.channel, c);
  }
  for (const ch of posted28.keys()) if (!byChannel.has(ch)) byChannel.set(ch, {});
  return [...byChannel].map(([channel, counts]) => {
    const ready = counts.ready ?? 0;
    const inProgress = IN_PROGRESS.reduce((s, k) => s + (counts[k] ?? 0), 0);
    const n = posted28.get(channel) ?? 0;
    const perDay = n > 0 ? Math.round((n / 28) * 10) / 10 : null;
    const daysCovered = perDay ? Math.floor((ready / perDay) * 10) / 10 : null;
    const tone: ReserveRow["tone"] = daysCovered === null ? "unknown" : daysCovered < warnDays ? "short" : "ok";
    return { channel, counts, ready, inProgress, perDay, daysCovered, tone };
  }).sort((a, b) => (a.tone === "short" ? 0 : 1) - (b.tone === "short" ? 0 : 1) || (a.daysCovered ?? 1e9) - (b.daysCovered ?? 1e9) || a.channel.localeCompare(b.channel));
}
