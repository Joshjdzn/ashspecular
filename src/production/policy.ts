/**
 * The production policy engine: configurable rules with scopes (studio,
 * category, channel, person — most specific wins), effective dates and
 * bounds. It describes deliverable deadlines; it does not replace the
 * scheduling engine's own lead-time calculation (when to ASSIGN an editor is
 * production.ts's editJob, six days out; when the editor must DELIVER is the
 * editing policy here).
 *
 * Defaults mirror what the board does today; a policy only changes things
 * from its effective date, so deadlines already set aren't shifted.
 * Local times are resolved in ORG_TZ with instantIn (DST-safe); a local time
 * that doesn't exist on a spring-forward day, or happens twice on a fall-back
 * day, is detected (localTimeProblem) and reported, never silently moved.
 */
import { ORG_TZ, TEAM_TZ, instantIn, renderIn, shiftDate } from "../parse/derive.js";

export interface PolicyDef {
  key: string;
  label: string;
  describe: string;
  /** JSON-able default, and a validator returning the cleaned value or null. */
  fallback: unknown;
  clean: (v: unknown) => unknown | null;
}

const daysTime = (v: unknown, maxDays: number): { daysBefore: number; time: string } | null => {
  const o = v as { daysBefore?: unknown; time?: unknown } | null;
  const d = Number(o?.daysBefore);
  const t = String(o?.time ?? "");
  if (!Number.isInteger(d) || d < 0 || d > maxDays || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) return null;
  return { daysBefore: d, time: t };
};
const intIn = (v: unknown, min: number, max: number) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };

export const POLICY_DEFS: PolicyDef[] = [
  { key: "edit.initial_deadline", label: "Initial edit due", describe: "Days before the upload, and the time (ET), the first cut is due.", fallback: { daysBefore: 1, time: "00:00" }, clean: (v) => daysTime(v, 14) },
  { key: "edit.revision_deadline", label: "Edit revisions due", describe: "Days before the upload, and the time (ET), revisions are due.", fallback: { daysBefore: 1, time: "12:00" }, clean: (v) => daysTime(v, 14) },
  { key: "thumbnail.deadline", label: "Thumbnail due", describe: "Days before the upload the thumbnail is due (ET time).", fallback: { daysBefore: 2, time: "23:59" }, clean: (v) => daysTime(v, 21) },
  { key: "qa.deadline", label: "QA done", describe: "Days before the upload QA is finished (ET time).", fallback: { daysBefore: 1, time: "18:00" }, clean: (v) => daysTime(v, 14) },
  { key: "vo.edit_gate", label: "Editor can start on", describe: "A submitted VO (current rule) or only an approved one.", fallback: "submitted", clean: (v) => (v === "submitted" || v === "approved" ? v : null) },
  { key: "publication.auto_apply_probable", label: "Probable upload matches", describe: "Whether a probable match (a clearly similar title, near the day) may mark a video uploaded by itself, or waits for you in Publications.", fallback: false, clean: (v) => (v === true || v === "true" || v === "yes" ? true : v === false || v === "false" || v === "no" ? false : null) },
  { key: "publication.windows", label: "Upload match window", describe: "How many days early and late an upload may be and still be matched to its video.", fallback: { early: 14, late: 14 }, clean: (v) => { const o = v as { early?: unknown; late?: unknown } | null; const e = Number(o?.early), l = Number(o?.late); return Number.isInteger(e) && Number.isInteger(l) && e >= 0 && e <= 60 && l >= 0 && l <= 60 ? { early: e, late: l } : null; } },
  { key: "shorts.reserve_days_warn", label: "Shorts reserve warning", describe: "Warn when finished, unassigned Shorts cover fewer days than this.", fallback: 3, clean: (v) => intIn(v, 0, 60) },
];
export const policyDef = (key: string) => POLICY_DEFS.find((d) => d.key === key);

export interface PolicyRow {
  id: number;
  scope: "studio" | "category" | "channel" | "person";
  scopeKey: string;
  key: string;
  value: unknown;
  effectiveFrom: string;
  effectiveTo: string | null;
}

const SCOPE_RANK: Record<PolicyRow["scope"], number> = { person: 0, channel: 1, category: 2, studio: 3 };

/** The policy in force for a key on a day, for a context. Falls back to the default. */
export function resolvePolicy<T = unknown>(rows: PolicyRow[], key: string, ctx: { day: string; channel?: string | null; category?: string | null; person?: string | null }): { value: T; from: PolicyRow | null } {
  const def = policyDef(key);
  const matches = rows
    .filter((r) => r.key === key && r.effectiveFrom <= ctx.day && (!r.effectiveTo || ctx.day <= r.effectiveTo))
    .filter((r) => r.scope === "studio" || (r.scope === "channel" && r.scopeKey === ctx.channel) || (r.scope === "category" && r.scopeKey === ctx.category) || (r.scope === "person" && r.scopeKey === ctx.person))
    .sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope] || b.effectiveFrom.localeCompare(a.effectiveFrom));
  const hit = matches.find((r) => def?.clean(r.value) !== null);
  return { value: (hit ? def!.clean(hit.value) : def?.fallback) as T, from: hit ?? null };
}

/** Why a local time can't be used as given on that day in that zone, or null. */
export function localTimeProblem(day: string, hhmm: string, zone = ORG_TZ): string | null {
  const at = instantIn(day, hhmm, zone);
  if (!at) return "not a real date or time";
  const back = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  if (back !== hhmm) return `${hhmm} doesn't exist on ${day} in ${zone} (clocks jump forward)`;
  const hourLater = new Date(at.getTime() + 3_600_000);
  const again = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(hourLater);
  if (again === hhmm) return `${hhmm} happens twice on ${day} in ${zone} (clocks fall back); the first is used`;
  return null;
}

export interface Deadline {
  label: string;
  at: Date | null;
  et: string;
  ist: string;
  problem: string | null;
}

/** A deliverable deadline from a days-before/time policy and an upload day. */
export function deadlineFor(label: string, uploadDay: string, p: { daysBefore: number; time: string }): Deadline {
  const day = shiftDate(uploadDay, -p.daysBefore);
  const at = instantIn(day, p.time, ORG_TZ);
  return { label, at, et: at ? renderIn(at, ORG_TZ, "ET") : "", ist: at ? renderIn(at, TEAM_TZ, "IST") : "", problem: localTimeProblem(day, p.time) };
}

/** The editor's deliverable deadlines for an upload, under the policies in force on that day. */
export function editingDeadlines(rows: PolicyRow[], uploadDay: string, ctx: { channel?: string | null; category?: string | null; person?: string | null } = {}): Deadline[] {
  const c = { ...ctx, day: uploadDay };
  return [
    deadlineFor("Initial edit", uploadDay, resolvePolicy<{ daysBefore: number; time: string }>(rows, "edit.initial_deadline", c).value),
    deadlineFor("Revisions", uploadDay, resolvePolicy<{ daysBefore: number; time: string }>(rows, "edit.revision_deadline", c).value),
  ];
}
