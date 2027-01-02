/**
 * The scheduling service (Sprint 02 §12): one place that answers "who can
 * take this, and when?" from the facts the board already has —
 * deliverables and their deadlines (which come from production policies),
 * each person's time away (availability windows), and a daily capacity.
 *
 * Pure functions. It recommends and explains; it never assigns or moves
 * anything by itself. A manager picks, and the normal forms (with audit and
 * Undo) make the change. Scenarios ("what if Priya is away next week?") are
 * computed, never saved.
 */

/** How many deliverables one person can have due on one day before the day counts as over capacity. */
export const CAPACITY_BOUNDS = { min: 1, max: 10, fallback: 2 } as const;
export const capacityOf = (v: unknown) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= CAPACITY_BOUNDS.min && n <= CAPACITY_BOUNDS.max ? n : CAPACITY_BOUNDS.fallback;
};

/** Which team role usually does each kind of deliverable (people.roles). */
export const KIND_ROLES: Record<string, string[]> = {
  script: ["writer", "scriptwriter"],
  voiceover: ["narrator"],
  illustration: ["artist", "illustrator"],
  thumbnail: ["artist", "thumbnail", "editor"],
  first_cut: ["editor"],
  revision: ["editor"],
  final: ["editor"],
  short: ["editor", "artist"],
  other: [],
};

export interface SPerson {
  id: number; label: string; roles: string[]; channels: string[];
  /** Their own day's capacity in effort units (S03 §14/§16); unset uses the studio's. */
  capacity?: number | null;
  /** False when they've stopped taking new work: never recommended. */
  accepting?: boolean;
}

/**
 * Estimated effort by kind, in "typical deliverable" units (S03 §14): a first
 * cut is a day's main job, a revision or thumbnail much less. Capacity is
 * counted in these units, so two first cuts and two thumbnails aren't the same day.
 */
export const EFFORT: Record<string, number> = { script: 1, voiceover: 1, illustration: 1, first_cut: 2, revision: 0.5, thumbnail: 0.5, final: 0.5, short: 0.5, other: 1 };
export const effortOf = (kind: string) => EFFORT[kind] ?? 1;

/** A person's own daily capacity (people.daily_capacity): ½ to 10 units, in halves; empty uses the studio's. */
export const PERSON_CAPACITY_BOUNDS = { min: 0.5, max: 10, step: 0.5 } as const;
export function personCapacityOf(raw: string): number | null | undefined {
  if (raw.trim() === "") return null;
  const n = Number(raw);
  const b = PERSON_CAPACITY_BOUNDS;
  return Number.isFinite(n) && n >= b.min && n <= b.max && Math.round(n / b.step) * b.step === n ? n : undefined;
}
export interface SWindow { personId: number; startsOn: string; endsOn: string; kind: string; confidence: string }
export interface SItem {
  id: number; personId: number | null; kind: string; channel: string; due: string | null; state: string; title: string;
  /** Where the fact came from (S03-F09). Deliverables are the default; legacy VO and editing work and the owner's own VOs count too. */
  source?: "deliverable" | "vo" | "edit" | "owner" | "elsewhere";
  /** The video it's for, when there is one (deduplication, links). */
  recordId?: number | null;
  /** A name typed on the board that isn't matched to a person yet (Who's who). The work has someone; the board just doesn't know who. */
  holder?: string;
}

/** The owner's own row in the grid: their VOs count, but they're never recommended for deliverables. */
export const OWNER_ID = 0;

/** Where an item lives on the board. */
export const itemHref = (i: SItem) => (i.source && i.source !== "deliverable" ? (i.recordId ? `/production/video/${i.recordId}` : "/production/schedule") : `/production/deliverables/${i.id}`);

export interface LegacyWork { who: string; recordId: number; title: string; channel: string | null; due: string; what: string }

/**
 * One list of work for scheduling (S03-F09): deliverables, plus the older VO
 * and editing assignments and the owner's own VOs, each counted once. Legacy
 * work for a video that already has a deliverable of the same kind is the
 * same work, so the deliverable wins. `personOf` resolves a legacy key
 * ("narrator:<fin id>", "editor:<name>") to a person; an unmatched editor name
 * keeps its name as `holder` instead of looking unassigned.
 */
export function canonicalItems(deliverables: SItem[], legacy: LegacyWork[], personOf: (who: string) => number | null): SItem[] {
  const has = new Set(deliverables.filter((d) => d.recordId).map((d) => `${d.recordId}|${d.kind}`));
  const out = [...deliverables.map((d) => ({ ...d, source: d.source ?? "deliverable" as const }))];
  const seen = new Set<string>();
  for (const w of legacy) {
    const kind = w.what === "First cut" ? "first_cut" : "voiceover";
    const key = `${w.recordId}|${kind}`;
    if (has.has(key) || seen.has(key)) continue;
    seen.add(key);
    const source = w.who === "owner" ? "owner" : kind === "first_cut" ? "edit" : "vo";
    const personId = w.who === "owner" ? OWNER_ID : personOf(w.who);
    const base = source === "owner" ? 3e9 : source === "edit" ? 2e9 : 1e9;
    out.push({
      id: -(base + w.recordId), personId, kind, channel: w.channel ?? "", due: w.due, state: "open", title: w.title, source, recordId: w.recordId,
      ...(personId === null && w.who.startsWith("editor:") ? { holder: w.who.slice(7) } : {}),
    });
  }
  return out;
}

const open = (i: SItem) => i.state === "open" || i.state === "changes" || i.state === "submitted";

function addDays(d: string, n: number): string {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}
export const daysBetween = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 400; d = addDays(d, 1)) out.push(d);
  return out;
};

/** Time away covering a day. A confirmed absence always wins over a tentative one that overlaps it (S03 §14). */
export function isAway(windows: SWindow[], personId: number, day: string, includeTentative = true): SWindow | null {
  const hits = windows.filter((w) => w.personId === personId && w.kind !== "working_hours" && w.startsOn <= day && day <= w.endsOn);
  return hits.find((w) => w.confidence !== "tentative") ?? (includeTentative ? hits[0] ?? null : null);
}

export interface DayLoad { day: string; due: number; load: number; away: boolean; over: boolean }
/** Each person's days in a window: deliverables due, away or not, over capacity or not. */
export function capacityGrid(people: SPerson[], items: SItem[], windows: SWindow[], from: string, to: string, capacity: number): Array<{ person: SPerson; days: DayLoad[]; total: number }> {
  const days = daysBetween(from, to);
  return people.map((p) => {
    const mine = items.filter((i) => i.personId === p.id && open(i) && i.due);
    const cap = p.capacity ?? capacity;
    const grid = days.map((day) => {
      const that = mine.filter((i) => i.due === day);
      const load = that.reduce((n, i) => n + effortOf(i.kind), 0);
      return { day, due: that.length, load, away: Boolean(isAway(windows, p.id, day)), over: load > cap };
    });
    return { person: p, days: grid, total: grid.reduce((n, d) => n + d.due, 0) };
  });
}

export interface ScheduleConflict { item: SItem; person: SPerson | null; why: "away" | "over_capacity" | "unassigned_soon" | "unmatched" | "overdue"; detail: string }
/**
 * What needs a decision: work due on a day its person is away, days whose
 * effort is over the person's capacity, unassigned work due within
 * `soonDays` or already overdue (S03 §14: overdue unassigned work is the most
 * urgent, not invisible), and assigned work past its deadline.
 */
export function scheduleConflicts(people: SPerson[], items: SItem[], windows: SWindow[], today: string, capacity: number, soonDays = 5): ScheduleConflict[] {
  const out: ScheduleConflict[] = [];
  const byId = new Map(people.map((p) => [p.id, p]));
  const perDay = new Map<string, SItem[]>();
  for (const i of items) {
    if (!open(i) || !i.due) continue;
    const overdue = i.due < today;
    if (i.personId === null) {
      if (i.holder) { if (i.due <= addDays(today, soonDays)) out.push({ item: i, person: null, why: "unmatched", detail: `Typed as “${i.holder}”, who isn't matched to a person yet, so their time away can't be checked.` }); }
      else if (i.due <= addDays(today, soonDays)) out.push({ item: i, person: null, why: "unassigned_soon", detail: overdue ? "Overdue, and nobody has it." : "Nobody has this yet." });
      continue;
    }
    const p = byId.get(i.personId) ?? null;
    if (overdue) {
      if (i.source !== "elsewhere" && i.state !== "submitted") out.push({ item: i, person: p, why: "overdue", detail: `Was due ${i.due}; ${p?.label ?? "they"} still ${p ? "has" : "have"} it.` });
      continue;
    }
    const w = isAway(windows, i.personId, i.due);
    if (w) out.push({ item: i, person: p, why: "away", detail: `${p?.label ?? "They"} ${w.confidence === "tentative" ? "may be" : "is"} away that day.` });
    const key = `${i.personId}|${i.due}`;
    perDay.set(key, [...(perDay.get(key) ?? []), i]);
  }
  for (const [, list] of perDay) {
    const p = byId.get(list[0]!.personId!) ?? null;
    const cap = p?.capacity ?? capacity;
    let load = 0;
    for (const i of list) {
      load += effortOf(i.kind);
      if (load > cap) out.push({ item: i, person: p, why: "over_capacity", detail: `${list.reduce((n, x) => n + effortOf(x.kind), 0)} units of work due that day (a first cut is 2, a thumbnail ½); ${p?.label ?? "their"} capacity is ${cap}.` });
    }
  }
  return out.sort((a, b) => (a.item.due ?? "").localeCompare(b.item.due ?? "") || a.item.id - b.item.id);
}

/**
 * Where someone stands for a piece of work (S03 §14):
 * - recommended: eligible, available, with room, and the best fits;
 * - eligible: does this kind of work and is available, with room;
 * - at_capacity: would go over their capacity that day;
 * - unavailable: confirmed away on or just before the due day, or not taking new work;
 * - not_eligible: doesn't do this kind of work (an exception can still be made, with a reason);
 * - unknown: no roles recorded, so the board can't tell.
 */
export type CandidateStatus = "recommended" | "eligible" | "at_capacity" | "unavailable" | "not_eligible" | "unknown";
export interface Candidate { person: SPerson; score: number; reasons: string[]; blocked: string | null; status: CandidateStatus }
/**
 * Who could take a deliverable, best first, with the reasons. Only people who
 * do this kind of work are ever "recommended"; others are listed with why not.
 * Score among the eligible: knows the channel +20, lighter load −8 per unit
 * due in the week before the deadline, tentative time away nearby −15.
 */
export function recommend(item: SItem, people: SPerson[], items: SItem[], windows: SWindow[], capacity: number): Candidate[] {
  const roles = KIND_ROLES[item.kind] ?? [];
  const due = item.due;
  const list = people
    .filter((p) => p.id !== OWNER_ID)
    .map((p): Candidate => {
      const reasons: string[] = [];
      let score = 0;
      let blocked: string | null = null;
      let status: CandidateStatus = "eligible";
      const label = item.kind.replace("_", " ");
      if (!roles.length) reasons.push("any role can do this");
      else if (!p.roles.length) { status = "unknown"; reasons.push("no roles recorded for them"); }
      else if (p.roles.some((r) => roles.includes(r))) { score += 40; reasons.push(`does ${label} work`); }
      else { status = "not_eligible"; blocked = `doesn't do ${label} work`; }
      if (p.channels.includes(item.channel)) { score += 20; reasons.push(`works on ${item.channel}`); }
      if (p.accepting === false) { status = "unavailable"; blocked = "not taking new work"; }
      if (due) {
        const week = daysBetween(addDays(due, -6), due);
        const load = items.filter((i) => i.id !== item.id && i.personId === p.id && open(i) && i.due && week.includes(i.due)).reduce((n, i) => n + effortOf(i.kind), 0);
        score -= load * 8;
        reasons.push(load ? `${load} unit${load === 1 ? "" : "s"} of other work due that week` : "nothing else due that week");
        const sameDay = items.filter((i) => i.id !== item.id && i.personId === p.id && open(i) && i.due === due).reduce((n, i) => n + effortOf(i.kind), 0);
        const cap = p.capacity ?? capacity;
        if (sameDay + effortOf(item.kind) > cap && status !== "unavailable") { status = status === "not_eligible" ? status : "at_capacity"; blocked ??= `already has ${sameDay} unit${sameDay === 1 ? "" : "s"} due that day (capacity ${cap})`; }
        for (const d of [due, addDays(due, -1), addDays(due, -2)]) {
          const w = isAway(windows, p.id, d);
          if (w && w.confidence !== "tentative") { status = "unavailable"; blocked = `away ${d === due ? "on the due day" : "just before it"}`; break; }
          if (w) { score -= 15; reasons.push("might be away around then"); break; }
        }
      }
      return { person: p, score, reasons, blocked, status };
    })
    .sort((a, b) => rank(a.status) - rank(b.status) || b.score - a.score || a.person.label.localeCompare(b.person.label));
  // The top eligible few are "recommended"; the board never recommends someone who can't do the work.
  let n = 0;
  for (const c of list) if (c.status === "eligible" && n < 3 && (roles.length === 0 || c.score >= 40)) { c.status = "recommended"; n++; }
  return list;
}
const rank = (s: CandidateStatus) => ({ recommended: 0, eligible: 0, unknown: 1, at_capacity: 2, not_eligible: 3, unavailable: 4 })[s];

/**
 * A what-if: add time away (not saved) and see what would newly conflict.
 * Returns only the conflicts the scenario creates.
 */
export function scenario(people: SPerson[], items: SItem[], windows: SWindow[], today: string, capacity: number, extra: SWindow[]): ScheduleConflict[] {
  const key = (c: ScheduleConflict) => `${c.item.id}|${c.why}`;
  const before = new Set(scheduleConflicts(people, items, windows, today, capacity).map(key));
  return scheduleConflicts(people, items, [...windows, ...extra], today, capacity).filter((c) => !before.has(key(c)));
}
