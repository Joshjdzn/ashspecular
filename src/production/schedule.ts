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

export interface SPerson { id: number; label: string; roles: string[]; channels: string[] }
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

export function isAway(windows: SWindow[], personId: number, day: string, includeTentative = true): SWindow | null {
  return windows.find((w) => w.personId === personId && w.kind !== "working_hours" && w.startsOn <= day && day <= w.endsOn && (includeTentative || w.confidence !== "tentative")) ?? null;
}

export interface DayLoad { day: string; due: number; away: boolean; over: boolean }
/** Each person's days in a window: deliverables due, away or not, over capacity or not. */
export function capacityGrid(people: SPerson[], items: SItem[], windows: SWindow[], from: string, to: string, capacity: number): Array<{ person: SPerson; days: DayLoad[]; total: number }> {
  const days = daysBetween(from, to);
  return people.map((p) => {
    const mine = items.filter((i) => i.personId === p.id && open(i) && i.due);
    const grid = days.map((day) => {
      const due = mine.filter((i) => i.due === day).length;
      return { day, due, away: Boolean(isAway(windows, p.id, day)), over: due > capacity };
    });
    return { person: p, days: grid, total: grid.reduce((n, d) => n + d.due, 0) };
  });
}

export interface ScheduleConflict { item: SItem; person: SPerson | null; why: "away" | "over_capacity" | "unassigned_soon" | "unmatched"; detail: string }
/**
 * What needs a decision: work due on a day its person is away, days with more
 * due than one person can do, and unassigned work due within `soonDays`.
 */
export function scheduleConflicts(people: SPerson[], items: SItem[], windows: SWindow[], today: string, capacity: number, soonDays = 5): ScheduleConflict[] {
  const out: ScheduleConflict[] = [];
  const byId = new Map(people.map((p) => [p.id, p]));
  const perDay = new Map<string, SItem[]>();
  for (const i of items) {
    if (!open(i) || !i.due || i.due < today) continue;
    if (i.personId === null) {
      if (i.holder) { if (i.due <= addDays(today, soonDays)) out.push({ item: i, person: null, why: "unmatched", detail: `Typed as “${i.holder}”, who isn't matched to a person yet, so their time away can't be checked.` }); }
      else if (i.due <= addDays(today, soonDays)) out.push({ item: i, person: null, why: "unassigned_soon", detail: "Nobody has this yet." });
      continue;
    }
    const p = byId.get(i.personId) ?? null;
    const w = isAway(windows, i.personId, i.due);
    if (w) out.push({ item: i, person: p, why: "away", detail: `${p?.label ?? "They"} ${w.confidence === "tentative" ? "may be" : "is"} away that day.` });
    const key = `${i.personId}|${i.due}`;
    perDay.set(key, [...(perDay.get(key) ?? []), i]);
  }
  for (const [, list] of perDay) {
    if (list.length <= capacity) continue;
    const p = byId.get(list[0]!.personId!) ?? null;
    for (const i of list.slice(capacity)) out.push({ item: i, person: p, why: "over_capacity", detail: `${list.length} things due that day; capacity is ${capacity}.` });
  }
  return out.sort((a, b) => (a.item.due ?? "").localeCompare(b.item.due ?? "") || a.item.id - b.item.id);
}

export interface Candidate { person: SPerson; score: number; reasons: string[]; blocked: string | null }
/**
 * Who could take a deliverable, best first, with the reasons. Someone away on
 * the due day (or the two working days before it) is listed but blocked.
 * Score: right role +40, knows the channel +20, lighter load −8 per item due
 * in the week before the deadline, tentative time away nearby −15.
 */
export function recommend(item: SItem, people: SPerson[], items: SItem[], windows: SWindow[], capacity: number): Candidate[] {
  const roles = KIND_ROLES[item.kind] ?? [];
  const due = item.due;
  return people
    .filter((p) => p.id !== OWNER_ID)
    .map((p) => {
      const reasons: string[] = [];
      let score = 0;
      let blocked: string | null = null;
      if (roles.length && p.roles.some((r) => roles.includes(r))) { score += 40; reasons.push(`does ${item.kind.replace("_", " ")} work`); }
      else if (roles.length) reasons.push("not usually their kind of work");
      if (p.channels.includes(item.channel)) { score += 20; reasons.push(`works on ${item.channel}`); }
      if (due) {
        const week = daysBetween(addDays(due, -6), due);
        const load = items.filter((i) => i.id !== item.id && i.personId === p.id && open(i) && i.due && week.includes(i.due)).length;
        score -= load * 8;
        reasons.push(load ? `${load} other thing${load === 1 ? "" : "s"} due that week` : "nothing else due that week");
        const sameDay = items.filter((i) => i.id !== item.id && i.personId === p.id && open(i) && i.due === due).length;
        if (sameDay >= capacity) blocked = `already has ${sameDay} due that day`;
        for (const d of [due, addDays(due, -1), addDays(due, -2)]) {
          const w = isAway(windows, p.id, d);
          if (w && w.confidence !== "tentative") { blocked = `away ${d === due ? "on the due day" : "just before it"}`; break; }
          if (w) { score -= 15; reasons.push("might be away around then"); break; }
        }
      }
      return { person: p, score, reasons, blocked };
    })
    .sort((a, b) => Number(Boolean(a.blocked)) - Number(Boolean(b.blocked)) || b.score - a.score || a.person.label.localeCompare(b.person.label));
}

/**
 * A what-if: add time away (not saved) and see what would newly conflict.
 * Returns only the conflicts the scenario creates.
 */
export function scenario(people: SPerson[], items: SItem[], windows: SWindow[], today: string, capacity: number, extra: SWindow[]): ScheduleConflict[] {
  const key = (c: ScheduleConflict) => `${c.item.id}|${c.why}`;
  const before = new Set(scheduleConflicts(people, items, windows, today, capacity).map(key));
  return scheduleConflicts(people, items, [...windows, ...extra], today, capacity).filter((c) => !before.has(key(c)));
}
