/**
 * HQ 4.0 Phase B: what is holding production up. Pure; the data comes from
 * the lifecycle (web/lifecycle.ts), the production plan (web/production.ts)
 * and the deliverables. Three things:
 *
 * - heldUpBy(): for one video, which open milestones stand between it and
 *   publication, and which of those can be worked on now (everything before
 *   them is done). A milestone the board never recorded ("not tracked") is
 *   never counted as done and never as late: it is listed as unknown.
 * - consolidate(): one finding per video or empty upload, however many
 *   separate issues point at it, with the most urgent action first.
 * - turnaround(): how long work actually takes per deliverable kind,
 *   measured from the deliverables' own history, next to what the plan
 *   assumes. Too few samples and the measurement isn't used.
 */
import { usDate } from "../parse/derive.js";
import { MILESTONES, type MilestoneView } from "../web/lifecycle.js";

// ── Held up by ─────────────────────────────────────────────────────────────

export interface HeldUp {
  /** Published (or further): nothing holds it up. */
  published: boolean;
  /** Open milestones that can be worked on now: their prerequisites are all done or skipped. */
  now: MilestoneView[];
  /** Marked blocked on the board. */
  blocked: MilestoneView[];
  /** Everything still to do before publication, in order. */
  remaining: MilestoneView[];
  /** Milestones on the way that the board has never recorded for this video. */
  untracked: MilestoneView[];
}

const closed = (v: MilestoneView) => v.state === "done" || v.state === "skipped";

/**
 * Every step before publication, in order. Not only the ones publication
 * strictly waits on: a VO review still has to happen even though editing can
 * start from the submitted VO. Revisions happen only when asked for.
 */
const TO_PUBLISH = new Set(MILESTONES.slice(0, MILESTONES.findIndex((m) => m.id === "published")).map((m) => m.id).filter((id) => id !== "edit_revisions"));

export function heldUpBy(views: MilestoneView[]): HeldUp {
  const by = new Map(views.map((v) => [v.def.id, v]));
  const pub = by.get("published");
  if (!pub || closed(pub)) return { published: true, now: [], blocked: [], remaining: [], untracked: [] };
  const path = views.filter((v) => TO_PUBLISH.has(v.def.id) || v.def.id === "published");
  const remaining = path.filter((v) => !closed(v));
  const untracked = remaining.filter((v) => v.state === "not-tracked");
  const open = remaining.filter((v) => v.state !== "not-tracked");
  const blocked = open.filter((v) => v.state === "blocked");
  // Workable now: every prerequisite is closed. A not-tracked prerequisite is unknown, so it doesn't free the step.
  const now = open.filter((v) => v.state !== "blocked" && v.def.after.every((p) => { const pv = by.get(p); return !pv || closed(pv); }));
  return { published: false, now, blocked, remaining, untracked };
}

/** One line for a video: "Held up by Script approved (blocked)" or "Next: Voiceover recording". */
export function heldUpLine(h: HeldUp): string {
  if (h.published) return "Published.";
  if (h.blocked.length) return `Held up by ${h.blocked.map((v) => v.def.label).join(", ")} (blocked).`;
  if (h.now.length) return `Next: ${h.now.map((v) => v.def.label).join(", ")}.`;
  if (h.untracked.length) return `No open step is recorded. ${h.untracked.length === 1 ? "One step" : `${h.untracked.length} steps`} before it goes up ${h.untracked.length === 1 ? "was" : "were"} never recorded: set them on the stages below.`;
  return "Nothing recorded as open.";
}

// ── One finding per video or upload ────────────────────────────────────────

export type Severity = "critical" | "high" | "medium" | "low";
export const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
export const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };

/** One issue from one source. Several issues about the same thing share a key. */
export interface Issue {
  /** "video:123" or "slot:Channel|2027-01-20". */
  key: string;
  severity: Severity;
  /** Short: "No script", "Thumbnail overdue 2 days". */
  what: string;
  /** What to do about it. */
  action: string;
  href: string;
  /** The thing it's about. */
  title: string;
  channel: string;
  /** The day that matters (the upload day), when there is one. */
  day: string | null;
}

export interface Finding {
  key: string;
  title: string;
  channel: string;
  day: string | null;
  severity: Severity;
  /** Every issue about it, most severe first. */
  issues: Array<{ what: string; severity: Severity }>;
  /** The most severe issue's action. */
  action: string;
  href: string;
}

export function consolidate(issues: Issue[]): Finding[] {
  const by = new Map<string, Issue[]>();
  for (const i of issues) by.set(i.key, [...(by.get(i.key) ?? []), i]);
  const out: Finding[] = [];
  for (const [key, list] of by) {
    const sorted = [...list].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
    const top = sorted[0]!;
    const seen = new Set<string>();
    const unique = sorted.filter((i) => (seen.has(i.what) ? false : (seen.add(i.what), true)));
    out.push({ key, title: top.title, channel: top.channel, day: sorted.find((i) => i.day)?.day ?? null, severity: top.severity, issues: unique.map((i) => ({ what: i.what, severity: i.severity })), action: top.action, href: top.href });
  }
  return out.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || (a.day ?? "9999").localeCompare(b.day ?? "9999") || a.title.localeCompare(b.title));
}

/** How urgent an issue with a deadline is, from the days left (negative: past). */
export function severityFor(daysLeft: number): Severity {
  if (daysLeft < 0) return "critical";
  if (daysLeft <= 2) return "high";
  if (daysLeft <= 7) return "medium";
  return "low";
}

// ── Measured turnaround ────────────────────────────────────────────────────

/** How far back turnaround is measured. */
export const TURNAROUND_WINDOW_DAYS = 180;
/** Fewer samples than this and the measurement isn't used: the assumption stays. */
export const MIN_SAMPLES = 5;

export interface TurnaroundSample { kind: string; stage: "work" | "review"; days: number }
export interface TurnaroundRow {
  kind: string;
  stage: "work" | "review";
  n: number;
  /** Median days, when there are any samples. */
  median: number | null;
  /** 80th percentile days: four in five finished within this. */
  p80: number | null;
  /** What the plan assumes, in days, and where it comes from; null when it assumes nothing. */
  assumed: { days: number; from: string } | null;
  /** "measured" with enough samples, else "assumed" (or "none" with no assumption either). */
  use: "measured" | "assumed" | "none";
}

const quantile = (sorted: number[], q: number): number => {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
};
const round1 = (n: number) => Math.round(n * 10) / 10;

export function turnaround(samples: TurnaroundSample[], assumptions: Record<string, { days: number; from: string }>, kinds: readonly string[]): TurnaroundRow[] {
  const rows: TurnaroundRow[] = [];
  for (const kind of kinds) for (const stage of ["work", "review"] as const) {
    const xs = samples.filter((s) => s.kind === kind && s.stage === stage && Number.isFinite(s.days) && s.days >= 0).map((s) => s.days).sort((a, b) => a - b);
    const assumed = stage === "work" ? assumptions[kind] ?? null : null;
    if (!xs.length && !assumed) continue;
    const n = xs.length;
    rows.push({ kind, stage, n, median: n ? round1(quantile(xs, 0.5)) : null, p80: n ? round1(quantile(xs, 0.8)) : null, assumed, use: n >= MIN_SAMPLES ? "measured" : assumed ? "assumed" : "none" });
  }
  return rows;
}

// ── Where the issues come from ─────────────────────────────────────────────
// Each source says what it knows; consolidate() merges them per video or upload.

type Health = "overdue" | "now" | "soon" | "ok";
const FROM_HEALTH: Record<Health, Severity | null> = { overdue: "critical", now: "high", soon: "medium", ok: null };

/** Empty uploads, videos at risk and videos waiting for an editor, from the production plan. */
export function planIssues(plan: {
  channels: Array<{ channel: string; slots: Array<{ channel: string; date: string; code?: string; health: Health; recommended: string; latest: string; needsNarrator: boolean }> }>;
  queue: Array<{ kind: string; id?: number; channel: string; title?: string; code?: string | null; airDate?: string; health: Health; issues?: string[]; by?: string; voIn?: boolean }>;
}): Issue[] {
  const out: Issue[] = [];
  for (const c of plan.channels) for (const s of c.slots) {
    const sev = FROM_HEALTH[s.health];
    if (!sev) continue;
    const title = `${s.code ? `${s.code} · ` : ""}Empty upload`;
    out.push({ key: `slot:${s.channel}|${s.date}`, severity: sev, what: s.health === "overdue" ? `Nothing assigned; it needed assigning by ${usDate(s.latest)}` : `Nothing assigned; assign by ${usDate(s.recommended)}`, action: "Assign a script", href: `/assign?channel=${encodeURIComponent(s.channel)}&date=${s.date}`, title, channel: s.channel, day: s.date });
    if (s.needsNarrator) out.push({ key: `slot:${s.channel}|${s.date}`, severity: sev, what: "The channel has no narrator confirmed", action: "Confirm a narrator on the Narration page", href: "/narration", title, channel: s.channel, day: s.date });
  }
  for (const q of plan.queue) {
    const sev = FROM_HEALTH[q.health];
    if (!sev || q.id === undefined) continue;
    const title = `${q.code ? `${q.code} · ` : ""}${q.title ?? "Untitled"}`;
    if (q.kind === "risk") for (const what of q.issues ?? []) out.push({ key: `video:${q.id}`, severity: sev, what, action: what === "No script" ? "Get the script in" : "Give the VO to a narrator, or chase it", href: `/r/${q.id}`, title, channel: q.channel, day: q.airDate ?? null });
    if (q.kind === "edit" && q.voIn) out.push({ key: `video:${q.id}`, severity: sev, what: `Needs an editor by ${usDate(q.by ?? null)}`, action: "Assign an editor", href: "/#queue", title, channel: q.channel, day: q.airDate ?? null });
  }
  return out;
}

/** Deliverables past their due time, or waiting too long for a review. */
export function deliverableIssues(list: Array<{ id: number; recordId: number | null; channel: string; kind: string; kindLabel: string; title: string; person: string | null; state: string; dueDay: string | null; waitingSince: string | null; airDate: string | null }>, today: string, reviewDays = 2): Issue[] {
  const out: Issue[] = [];
  const daysFrom = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
  for (const d of list) {
    const key = d.recordId ? `video:${d.recordId}` : `deliverable:${d.id}`;
    const href = `/production/deliverables/${d.id}`;
    if ((d.state === "open" || d.state === "changes") && d.dueDay && d.dueDay < today) {
      const late = daysFrom(d.dueDay, today);
      out.push({ key, severity: late >= 3 ? "critical" : "high", what: `${d.kindLabel} overdue ${late} day${late === 1 ? "" : "s"}${d.person ? ` (${d.person})` : " (nobody on it)"}`, action: d.person ? `Chase ${d.person} or move the deadline` : "Assign someone", href, title: d.title, channel: d.channel, day: d.airDate });
    } else if ((d.state === "open" || d.state === "changes") && !d.person) {
      const left = d.dueDay ? daysFrom(today, d.dueDay) : null;
      const sev: Severity = left === null ? "low" : severityFor(left);
      if (sev !== "low") out.push({ key, severity: sev, what: `${d.kindLabel} has nobody on it`, action: "Assign someone", href, title: d.title, channel: d.channel, day: d.airDate });
    }
    if (d.state === "submitted" && d.waitingSince && daysFrom(d.waitingSince, today) >= reviewDays) {
      const w = daysFrom(d.waitingSince, today);
      out.push({ key, severity: w >= reviewDays * 2 ? "high" : "medium", what: `${d.kindLabel} waiting ${w} days for review`, action: "Review it", href, title: d.title, channel: d.channel, day: d.airDate });
    }
  }
  return out;
}

/**
 * From each video's lifecycle: milestones marked blocked or past the due day
 * set on them, no script, and no editor close to the upload. Untracked
 * milestones never count. `covered` holds the videos the production plan
 * already reported, so the same delay isn't listed twice in other words.
 */
export function lifecycleIssues(list: Array<{ id: number; title: string; channel: string; air: string | null; noScript: boolean; views: MilestoneView[] }>, today: string, dayOf: (d: Date) => string, covered: Set<string> = new Set()): Issue[] {
  const out: Issue[] = [];
  const daysTo = (d: string) => Math.round((Date.parse(`${d}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  for (const r of list) {
    const h = heldUpBy(r.views);
    if (h.published) continue;
    const key = `video:${r.id}`;
    const href = `/production/video/${r.id}`;
    const base = { key, href, title: r.title, channel: r.channel, day: r.air };
    for (const v of h.blocked) out.push({ ...base, severity: r.air && r.air <= today ? "critical" : "high", what: `${v.def.label} is blocked`, action: "Unblock it on the video's stages" });
    for (const v of h.remaining) {
      if (v.provenance !== "tracked" || !v.dueAt || v.state === "blocked") continue;
      const due = dayOf(v.dueAt);
      if (due < today) out.push({ ...base, severity: "high", what: `${v.def.label} was due ${usDate(due)}`, action: "Move it on or set a new date" });
    }
    if (covered.has(key) || !r.air) continue;
    const left = daysTo(r.air);
    if (r.noScript) out.push({ ...base, severity: left <= 8 ? "high" : "medium", what: "No script", action: "Get the script in" });
    const edit = r.views.find((v) => v.def.id === "edit_assigned");
    if (edit && edit.state !== "done" && edit.state !== "skipped" && left <= 6 && left >= -3) out.push({ ...base, severity: left < 0 ? "critical" : "high", what: left < 0 ? `No editor, ${-left} day${left === -1 ? "" : "s"} past its upload day` : left === 0 ? "No editor, and it goes up today" : `No editor, ${left} day${left === 1 ? "" : "s"} to its upload`, action: "Assign an editor" });
  }
  return out;
}
