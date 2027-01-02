/**
 * Team & workload facts: people, availability windows, the work each person
 * has due, production policies and individual Shorts. Rules live in
 * web/people.ts, production/policy.ts and web/shorts.ts.
 */
import { editingDeadlines, policyDef, type PolicyRow } from "../production/policy.js";
import { ORG_TZ, dateIn, shiftDate } from "../parse/derive.js";
import type { Window, WorkItem } from "../web/people.js";
import { audit } from "./audit.js";
import { pool } from "./pool.js";
import { voOwnerSql } from "./records.js";

export interface Person { who: string; label: string; role: "owner" | "editor" | "narrator"; personId: number | null }

/** Everyone who has work on the board: you, each editor named on an assignment, each active narrator. */
export async function loadPeople(): Promise<{ people: Person[]; directory: Array<{ id: number; label: string; keys: string[] }> }> {
  const [editors, narrators, dir, aliases] = await Promise.all([
    pool.query("SELECT DISTINCT e.editor FROM edit_assignments e JOIN records r ON r.id = e.record_id WHERE r.status = 'open' ORDER BY 1"),
    pool.query("SELECT p.id, p.name FROM fin_people p JOIN narrator_profiles n ON n.person_id = p.id WHERE p.active AND n.stage IN ('trial', 'approved', 'active') ORDER BY p.name"),
    pool.query("SELECT id, display_name, fin_person_id FROM people WHERE status = 'active' ORDER BY display_name"),
    pool.query("SELECT alias, person_id FROM person_aliases WHERE source = 'editor' AND person_id IS NOT NULL"),
  ]);
  const people: Person[] = [{ who: "owner", label: "You", role: "owner", personId: null }];
  const personOfEditor = new Map<string, number>(aliases.rows.map((a) => [String(a.alias), Number(a.person_id)]));
  for (const e of editors.rows) people.push({ who: `editor:${e.editor}`, label: String(e.editor), role: "editor", personId: personOfEditor.get(String(e.editor)) ?? null });
  for (const n of narrators.rows) {
    const linked = dir.rows.find((d) => Number(d.fin_person_id) === Number(n.id));
    people.push({ who: `narrator:${n.id}`, label: String(n.name), role: "narrator", personId: linked ? Number(linked.id) : null });
  }
  const directory = dir.rows.map((d) => ({
    id: Number(d.id),
    label: String(d.display_name),
    keys: [
      ...[...personOfEditor].filter(([, pid]) => pid === Number(d.id)).map(([alias]) => `editor:${alias}`),
      ...(d.fin_person_id ? [`narrator:${d.fin_person_id}`] : []),
    ],
  }));
  return { people, directory };
}

/** Windows that end on or after a day, each resolved to the person keys it covers (one window can cover an editor and a narrator who are the same person). */
export async function loadWindows(since: string): Promise<Window[]> {
  const { directory } = await loadPeople();
  const { rows } = await pool.query(
    `SELECT w.id, w.person_id, w.kind, to_char(w.starts_on, 'YYYY-MM-DD') AS s, to_char(w.ends_on, 'YYYY-MM-DD') AS e, w.source, w.confidence, p.display_name
       FROM availability_windows w LEFT JOIN people p ON p.id = w.person_id
      WHERE w.ends_on >= $1::date AND w.archived_at IS NULL ORDER BY w.starts_on, w.id LIMIT 500`,
    [since],
  );
  const out: Window[] = [];
  for (const r of rows) {
    const base = { id: Number(r.id), kind: r.kind, startsOn: String(r.s), endsOn: String(r.e), source: String(r.source), confidence: r.confidence };
    if (r.person_id === null) out.push({ ...base, who: "owner", label: "You" });
    else {
      const keys = directory.find((d) => d.id === Number(r.person_id))?.keys ?? [];
      if (!keys.length) out.push({ ...base, who: `person:${r.person_id}`, label: String(r.display_name ?? "Someone") });
      for (const k of keys) out.push({ ...base, who: k, label: String(r.display_name ?? "Someone") });
    }
  }
  return out;
}

/** What each person has due: your VOs, narrators' VOs in progress, editors' first cuts (by the editing policy). From two weeks back. */
export async function loadWork(today: string): Promise<WorkItem[]> {
  const since = shiftDate(today, -14), until = shiftDate(today, 45);
  const [owner, narr, edit, policies] = await Promise.all([
    pool.query(
      `SELECT id, COALESCE(title, code, 'Untitled') AS title, channel, to_char((off_placed(id, vo_due) AT TIME ZONE '${ORG_TZ}')::date, 'YYYY-MM-DD') AS due
         FROM records WHERE status = 'open' AND batch_no IS NULL AND paused_at IS NULL AND kind <> 'review' AND vo_due IS NOT NULL
          AND ${voOwnerSql()} IS DISTINCT FROM 'narrator' AND (off_placed(id, vo_due) AT TIME ZONE '${ORG_TZ}')::date BETWEEN $1::date AND $2::date`,
      [since, until],
    ),
    pool.query(
      `SELECT r.id, COALESCE(r.title, r.code, 'Untitled') AS title, r.channel, a.narrator_id, to_char((r.vo_due AT TIME ZONE '${ORG_TZ}')::date, 'YYYY-MM-DD') AS due
         FROM vo_assignments a JOIN records r ON r.id = a.record_id
        WHERE r.status = 'open' AND a.narrator_id IS NOT NULL AND a.state IN ('assigned', 'recording', 'revisions') AND r.vo_due IS NOT NULL
          AND (r.vo_due AT TIME ZONE '${ORG_TZ}')::date BETWEEN $1::date AND $2::date`,
      [since, until],
    ),
    pool.query(
      `SELECT r.id, COALESCE(r.title, r.code, 'Untitled') AS title, r.channel, r.category, e.editor, to_char(r.air_date, 'YYYY-MM-DD') AS air
         FROM edit_assignments e JOIN records r ON r.id = e.record_id
        WHERE r.status = 'open' AND r.air_date BETWEEN $1::date AND $2::date`,
      [since, until],
    ),
    loadPolicies(),
  ]);
  const items: WorkItem[] = [];
  for (const r of owner.rows) items.push({ who: "owner", recordId: Number(r.id), title: String(r.title), channel: r.channel, due: String(r.due), what: "Your voiceover" });
  for (const r of narr.rows) items.push({ who: `narrator:${r.narrator_id}`, recordId: Number(r.id), title: String(r.title), channel: r.channel, due: String(r.due), what: "Voiceover" });
  for (const r of edit.rows) {
    const first = editingDeadlines(policies, String(r.air), { channel: r.channel, category: r.category, person: r.editor })[0];
    const due = first?.at ? dateIn(ORG_TZ, new Date(first.at.getTime() - 1)) : shiftDate(String(r.air), -1);
    items.push({ who: `editor:${r.editor}`, recordId: Number(r.id), title: String(r.title), channel: r.channel, due, what: "First cut" });
  }
  return items;
}

export async function ownerDaysOff(since: string): Promise<Set<string>> {
  const { rows } = await pool.query("SELECT to_char(day, 'YYYY-MM-DD') AS d FROM days_off WHERE day >= $1::date", [since]);
  return new Set(rows.map((r) => String(r.d)));
}

export async function addWindow(w: { personId: number | null; kind: string; startsOn: string; endsOn: string; confidence: string }): Promise<number> {
  const { rows } = await pool.query(
    "INSERT INTO availability_windows (person_id, kind, starts_on, ends_on, confidence, source) VALUES ($1, $2, $3, $4, $5, 'manual') RETURNING id",
    [w.personId, w.kind, w.startsOn, w.endsOn, w.confidence],
  );
  const id = Number(rows[0].id);
  await audit({ action: "availability.add", entityType: "availability_window", entityId: String(id), after: w });
  return id;
}

export async function removeWindow(id: number): Promise<boolean> {
  const { rows } = await pool.query(
    `DELETE FROM availability_windows WHERE id = $1
     RETURNING person_id, kind, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on, source, confidence`,
    [id],
  );
  if (!rows[0]) return false;
  await audit({ action: "availability.remove", entityType: "availability_window", entityId: String(id), before: rows[0] });
  return true;
}

// ---- Production policies ----

export async function loadPolicies(): Promise<PolicyRow[]> {
  const { rows } = await pool.query(
    `SELECT id, scope, scope_key, key, value, to_char(effective_from, 'YYYY-MM-DD') AS f, to_char(effective_to, 'YYYY-MM-DD') AS t
       FROM production_policies ORDER BY key, effective_from DESC, id DESC`,
  );
  return rows.map((r) => ({ id: Number(r.id), scope: r.scope, scopeKey: String(r.scope_key), key: String(r.key), value: r.value, effectiveFrom: String(r.f), effectiveTo: r.t ?? null }));
}

/** Add a policy from a day on. Returns why not, or null. Earlier deadlines aren't recomputed: a policy only applies from its date. */
export async function addPolicy(p: { scope: PolicyRow["scope"]; scopeKey: string; key: string; value: unknown; effectiveFrom: string; note: string }): Promise<string | null> {
  const def = policyDef(p.key);
  if (!def) return "unknown policy";
  const clean = def.clean(p.value);
  if (clean === null) return "that value is outside what the policy allows";
  if (p.scope !== "studio" && !p.scopeKey) return "choose what it applies to";
  const { rows } = await pool.query(
    "INSERT INTO production_policies (scope, scope_key, key, value, effective_from, note) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    [p.scope, p.scope === "studio" ? "" : p.scopeKey, p.key, JSON.stringify(clean), p.effectiveFrom, p.note.slice(0, 300)],
  );
  await audit({ action: "policy.add", entityType: "production_policy", entityId: String(rows[0].id), after: { ...p, value: clean } });
  return null;
}

/** End a policy (it stays in the history, with the day it stopped applying). */
export async function endPolicy(id: number, lastDay: string): Promise<boolean> {
  const { rows } = await pool.query(
    "UPDATE production_policies SET effective_to = GREATEST($2::date, effective_from) WHERE id = $1 AND effective_to IS NULL RETURNING key, scope, scope_key",
    [id, lastDay],
  );
  if (!rows[0]) return false;
  await audit({ action: "policy.end", entityType: "production_policy", entityId: String(id), after: { ...rows[0], effectiveTo: lastDay } });
  return true;
}

// ---- Individual Shorts (the reserve) ----

export async function shortsReserveFacts(): Promise<{ rows: Array<{ channel: string; state: string; n: number }>; posted28: Map<string, number> }> {
  const [items, posted] = await Promise.all([
    pool.query("SELECT channel, state, count(*)::int AS n FROM short_items GROUP BY channel, state"),
    pool.query("SELECT channel, count(*)::int AS n FROM uploads WHERE format = 'short' AND published_at >= now() - interval '28 days' GROUP BY channel"),
  ]);
  return { rows: items.rows.map((r) => ({ channel: String(r.channel), state: String(r.state), n: Number(r.n) })), posted28: new Map(posted.rows.map((r) => [String(r.channel), Number(r.n)])) };
}

export async function listShorts(channel: string | null, limit = 200): Promise<Array<{ id: number; channel: string; title: string; state: string; slotDate: string | null; updatedAt: Date; batchId: number | null }>> {
  const { rows } = await pool.query(
    `SELECT id, channel, title, state, to_char(slot_date, 'YYYY-MM-DD') AS slot, updated_at, batch_id FROM short_items
      WHERE ($1::text IS NULL OR channel = $1) AND state NOT IN ('posted', 'unsuitable') ORDER BY channel, updated_at DESC LIMIT $2`,
    [channel, limit],
  );
  return rows.map((r) => ({ id: Number(r.id), channel: String(r.channel), title: String(r.title), state: String(r.state), slotDate: r.slot ?? null, updatedAt: r.updated_at, batchId: r.batch_id === null ? null : Number(r.batch_id) }));
}

export async function addShort(s: { channel: string; title: string; state: string }): Promise<number> {
  const { rows } = await pool.query("INSERT INTO short_items (channel, title, state) VALUES ($1, $2, $3) RETURNING id", [s.channel, s.title, s.state]);
  await audit({ action: "short.add", entityType: "short_item", entityId: String(rows[0].id), after: s });
  return Number(rows[0].id);
}

export async function setShortState(id: number, state: string): Promise<boolean> {
  const { rows } = await pool.query(
    "UPDATE short_items n SET state = $2, updated_at = now() FROM short_items o WHERE n.id = o.id AND n.id = $1 RETURNING o.state AS before",
    [id, state],
  );
  if (!rows[0]) return false;
  await audit({ action: "short.state", entityType: "short_item", entityId: String(id), before: { state: rows[0].before }, after: { state } });
  return true;
}
