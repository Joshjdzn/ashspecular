/**
 * The unified inbox (Sprint 02 §9, §10, §32): everything that needs a person,
 * from every area, in one ranked list with its reason and next step. Items
 * are worked out live (executive.ts decisions, deliverables, scheduling);
 * only "done" and "snoozed until" are stored per person (inbox_state), so an
 * item that's still true comes back after its snooze, and one that's no
 * longer true simply disappears.
 *
 * Scope: an account limited to some channels sees only items about those
 * channels (deliverable items carry their channel); studio-wide items need
 * an unrestricted account.
 */
import { createHash } from "node:crypto";
import { seesChannel, type ChannelScope } from "../auth/scope.js";
import { pendingExtensions, scheduleFacts, dailyCapacity } from "../db/deliverables.js";
import { pool } from "../db/pool.js";
import { ORG_TZ, dateIn, usDate } from "../parse/derive.js";
import { scheduleConflicts } from "../production/schedule.js";
import type { Decision } from "./executive.js";

export interface InboxItem extends Decision { key: string; channel: string | null; area: string }

export const itemKey = (parts: string[]) => createHash("sha256").update(parts.join("|")).digest("base64url").slice(0, 24);

/** Inbox items from deliverables and scheduling, for someone whose scope is `scope`. */
export async function deliverableItems(scope: ChannelScope, today: string): Promise<InboxItem[]> {
  const params: unknown[] = [];
  const clause = scope.kind === "all" ? "" : (params.push([...scope.channels]), ` AND d.channel = ANY($1::text[])`);
  const [waiting, ext, facts, capacity] = await Promise.all([
    pool.query(`SELECT d.id, d.channel, d.kind, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title, pe.display_name AS person, v.submitted_at
                  FROM deliverables d JOIN deliverable_versions v ON v.deliverable_id = d.id AND v.version = (SELECT max(version) FROM deliverable_versions WHERE deliverable_id = d.id)
                  LEFT JOIN records r ON r.id = d.record_id LEFT JOIN people pe ON pe.id = d.person_id
                 WHERE d.state = 'submitted'${clause} ORDER BY v.submitted_at LIMIT 30`, params),
    pendingExtensions(scope),
    scheduleFacts(scope, today),
    dailyCapacity(),
  ]);
  const out: InboxItem[] = [];
  for (const w of waiting.rows) {
    out.push({ key: itemKey(["review", String(w.id), new Date(w.submitted_at).toISOString()]), channel: String(w.channel), area: "Deliverables", kind: "decision", tone: "warn",
      title: `Review: ${w.title}`, why: `${w.person ?? "Someone"} handed in a version.`, source: "Deliverables", deadline: null, confidence: "certain",
      impact: "They wait for your feedback before going on.", actions: [{ label: "Review", href: `/production/deliverables/${w.id}#review` }], rank: 5 });
  }
  for (const x of ext) {
    out.push({ key: itemKey(["extension", String(x.id)]), channel: x.channel, area: "Deliverables", kind: "decision", tone: "warn",
      title: `More time asked: ${x.title}`, why: `${x.person ?? "Someone"} asks to move the deadline to ${usDate(x.requestedDue.toISOString().slice(0, 10))}.${x.reason ? ` “${x.reason.slice(0, 120)}”` : ""}`,
      source: "Deliverables", deadline: x.previousDue ? x.previousDue.toISOString().slice(0, 10) : null, confidence: "certain",
      impact: "Until you answer, the old deadline stands.", actions: [{ label: "Answer", href: `/production/deliverables/${x.deliverableId}#ext` }], rank: 4 });
  }
  for (const c of scheduleConflicts(facts.people, facts.items, facts.windows, today, capacity)) {
    out.push({ key: itemKey(["schedule", c.why, String(c.item.id), c.item.due ?? "", String(c.item.personId ?? "")]), channel: c.item.channel, area: "Scheduling", kind: "decision",
      tone: c.why === "away" || c.why === "overdue" ? "late" : "warn", title: `${c.why === "away" ? "Due while away" : c.why === "over_capacity" ? "Too much in one day" : c.why === "unmatched" ? "Who is this?" : c.why === "overdue" ? "Overdue" : "Nobody assigned"}: ${c.item.title}`,
      why: c.detail, source: "Scheduling (deliverables, VO and editing assignments, time away, capacity)", deadline: c.item.due, confidence: "calculated",
      impact: c.item.due ? `Due ${usDate(c.item.due)}.` : "", actions: [c.why === "unmatched" ? { label: "Match the name", href: "/people/reconcile" } : { label: "See options", href: "/production/schedule#suggest" }], rank: c.why === "away" ? 3 : 6 });
  }
  return out.filter((i) => seesChannel(scope, i.channel));
}

/** Give an executive decision a stable key (same title from the same source = same item). */
export const keyed = (d: Decision): InboxItem => ({ ...d, key: itemKey(["decision", d.source, d.title]), channel: null, area: d.source.split(" (")[0] ?? d.source });

/** Drop what this person marked done or snoozed (until the snooze ends). */
export async function visible(accountId: number | null, items: InboxItem[]): Promise<{ shown: InboxItem[]; hidden: number }> {
  if (!accountId) return { shown: items, hidden: 0 };
  const { rows } = await pool.query("SELECT item_key FROM inbox_state WHERE account_id = $1 AND (state = 'done' OR until > now())", [accountId]);
  const off = new Set(rows.map((r) => String(r.item_key)));
  const shown = items.filter((i) => !off.has(i.key));
  return { shown, hidden: items.length - shown.length };
}

export async function setItemState(accountId: number, key: string, state: "done" | "snoozed" | "clear", hours = 24): Promise<void> {
  if (state === "clear") {
    await pool.query("DELETE FROM inbox_state WHERE account_id = $1 AND item_key = $2", [accountId, key]);
    return;
  }
  await pool.query(
    "INSERT INTO inbox_state (account_id, item_key, state, until) VALUES ($1, $2, $3, CASE WHEN $3 = 'snoozed' THEN now() + make_interval(hours => $4) END) ON CONFLICT (account_id, item_key) DO UPDATE SET state = EXCLUDED.state, until = EXCLUDED.until, updated_at = now()",
    [accountId, key, state, hours],
  );
}

/** Finance's items: invoices to check, and approved ones whose payment window has opened. Only for finance managers. */
export async function invoiceItems(today: string): Promise<InboxItem[]> {
  const { rows } = await pool.query(
    `SELECT i.id, i.status, i.amount_cents, p.name, to_char(i.pay_window_start, 'YYYY-MM-DD') AS pws, i.submitted_at
       FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id
      WHERE i.status = 'submitted' OR (i.status = 'approved' AND i.pay_window_start <= $1::date) ORDER BY i.submitted_at LIMIT 40`, [today]);
  return rows.map((r) => r.status === "submitted"
    ? { key: itemKey(["invoice-check", String(r.id)]), channel: null, area: "Finance", kind: "decision" as const, tone: "warn" as const, title: `Check an invoice: ${r.name}`,
        why: "Sent and waiting to be checked against the logged work.", source: "Invoices", deadline: null, confidence: "certain" as const, impact: "It can't be paid until it's approved.", actions: [{ label: "Check", href: `/finance/invoices/${r.id}#check` }], rank: 6 }
    : { key: itemKey(["invoice-pay", String(r.id)]), channel: null, area: "Finance", kind: "decision" as const, tone: "late" as const, title: `Pay ${r.name}: the payment window is open`,
        why: "Approved and in this month's payment window. Pay outside the board, then record it with the reference.", source: "Invoices (payment queue)", deadline: String(r.pws), confidence: "certain" as const, impact: "", actions: [{ label: "Record payment", href: `/finance/invoices/${r.id}` }], rank: 4 });
}

/** Notices from automation rules, for whoever the rule tells. */
export async function ruleItems(permissions: ReadonlySet<string>, scope: ChannelScope): Promise<InboxItem[]> {
  const { ruleNotices } = await import("../db/rules.js");
  return (await ruleNotices(permissions)).filter((n) => n.channel === null ? scope.kind === "all" : seesChannel(scope, n.channel)).map((n) => ({
    key: itemKey(["rule", String(n.id)]), channel: n.channel, area: "Rules", kind: "info" as const, tone: "warn" as const, title: n.title,
    why: `Your rule “${n.rule}” spotted this.`, source: "Automation rules", deadline: null, confidence: "certain" as const, impact: "",
    actions: n.href ? [{ label: "Open", href: n.href }] : [], rank: 7,
  }));
}

/** Data protection problems (a stale or failed backup, no off-site copy, no recent restore test), for whoever holds backups.manage. */
export async function protectionItems(permissions: ReadonlySet<string>): Promise<InboxItem[]> {
  if (!permissions.has("backups.manage")) return [];
  const { protectionAlerts, protectionStatus } = await import("../ops/protection.js");
  return protectionAlerts(await protectionStatus()).map((a) => ({
    key: itemKey(["protection", a.key, dateIn(ORG_TZ)]), channel: null, area: "Data protection", kind: "decision" as const, tone: a.tone === "danger" ? "late" as const : "warn" as const,
    title: a.title, why: a.why, source: "Data protection", deadline: null, confidence: "certain" as const, impact: a.tone === "danger" ? "A recovery could lose recent business records." : "",
    actions: [{ label: "Open Data protection", href: "/settings/data" }], rank: a.tone === "danger" ? 3 : 8, needs: "backups.manage" as const,
  }));
}
