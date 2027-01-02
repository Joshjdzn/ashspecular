/**
 * Team & workload rules: who has what due, and what lands on a day someone
 * can't work. Pure functions; src/db/people.ts loads the facts and
 * pages/people.ts shows them.
 *
 * A person is a key: "owner" (you), "editor:<name>" (an editor as the board
 * knows them) or "narrator:<id>". An availability window names a person by
 * people.id (or NULL for you); loadPeople resolves those to the same keys
 * through decided aliases, so a window only matches when the link is known.
 */
export interface Window {
  id: number;
  who: string;
  label: string;
  kind: "time_off" | "unavailable" | "working_hours";
  startsOn: string;
  endsOn: string;
  source: string;
  confidence: "confirmed" | "tentative";
}

export interface WorkItem {
  who: string;
  recordId: number;
  title: string;
  channel: string | null;
  /** The day the work is due from that person (YYYY-MM-DD, ET). */
  due: string;
  what: string;
}

export interface Conflict {
  item: WorkItem;
  window: Window | null;
  /** 'time_off' / 'unavailable' from a window, 'owner_day_off' from your days off (Settings → Days off). */
  why: "time_off" | "unavailable" | "owner_day_off";
  tentative: boolean;
}

/**
 * Work due on a day its person is off (time off or unavailable). Your days
 * off (days_off) count only against your own work: they're yours, not the
 * studio's, and editors and narrators keep working. Pass your work with its
 * deadlines as placed (the board already moves them off your days off), so
 * only what still lands on one shows. Working hours never conflict.
 */
export function findConflicts(items: WorkItem[], windows: Window[], ownerDaysOff: Set<string>): Conflict[] {
  const out: Conflict[] = [];
  for (const item of items) {
    const w = windows.find((x) => x.who === item.who && x.kind !== "working_hours" && x.startsOn <= item.due && item.due <= x.endsOn);
    if (w) out.push({ item, window: w, why: w.kind as "time_off" | "unavailable", tentative: w.confidence === "tentative" });
    else if (item.who === "owner" && ownerDaysOff.has(item.due)) out.push({ item, window: null, why: "owner_day_off", tentative: false });
  }
  return out.sort((a, b) => a.item.due.localeCompare(b.item.due) || a.item.who.localeCompare(b.item.who));
}

export interface Load {
  who: string;
  label: string;
  role: "owner" | "editor" | "narrator";
  overdue: number;
  next7: number;
  next14: number;
  offDays: number;
}

/** Per-person counts: overdue, due in the next 7 and 14 days, and days off in the next 14. */
export function workload(people: Array<{ who: string; label: string; role: Load["role"] }>, items: WorkItem[], windows: Window[], today: string, in7: string, in14: string): Load[] {
  return people.map((p) => {
    const mine = items.filter((i) => i.who === p.who);
    const offDays = new Set<string>();
    for (const w of windows) {
      if (w.who !== p.who || w.kind === "working_hours") continue;
      for (let d = w.startsOn < today ? today : w.startsOn; d <= w.endsOn && d <= in14; d = nextDay(d)) offDays.add(d);
    }
    return {
      ...p,
      overdue: mine.filter((i) => i.due < today).length,
      next7: mine.filter((i) => i.due >= today && i.due <= in7).length,
      next14: mine.filter((i) => i.due >= today && i.due <= in14).length,
      offDays: offDays.size,
    };
  });
}

function nextDay(d: string): string {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/**
 * Identity reconciliation (Sprint 03 §8): who a free-text name on the board
 * (an editor typed on an assignment) might be. Suggestions only — a person
 * decides every link; nothing merges by itself. "exact": the same name
 * ignoring case, spacing and punctuation; "likely": one name's words all
 * appear in the other's ("Sam" ↔ "Sam Rivera"). More than one candidate makes
 * the name ambiguous, which the page says plainly.
 */
export interface MatchSuggestion { personId: number; label: string; strength: "exact" | "likely" }
const words = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ").filter(Boolean);
export function suggestMatches(alias: string, people: Array<{ id: number; label: string }>): { suggestions: MatchSuggestion[]; ambiguous: boolean } {
  const a = words(alias);
  if (!a.length) return { suggestions: [], ambiguous: false };
  const out: MatchSuggestion[] = [];
  for (const p of people) {
    const b = words(p.label);
    if (!b.length) continue;
    if (a.join(" ") === b.join(" ")) out.push({ personId: p.id, label: p.label, strength: "exact" });
    else if (a.every((w) => b.includes(w)) || b.every((w) => a.includes(w))) out.push({ personId: p.id, label: p.label, strength: "likely" });
  }
  out.sort((x, y) => (x.strength === y.strength ? x.label.localeCompare(y.label) : x.strength === "exact" ? -1 : 1));
  return { suggestions: out, ambiguous: out.length > 1 };
}
