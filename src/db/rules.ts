/**
 * Automation rules: storage, the candidate events each trigger looks at, and
 * a run (rules in automation/rules.ts). A run records each firing once; in
 * dry run it records what would have fired and notifies no one.
 */
import { NOTIFY, TRIGGERS, evaluate, isTrigger, thresholdOf, type Candidate, type Trigger } from "../automation/rules.js";
import type { Permission } from "../auth/permissions.js";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";

export interface Rule { id: number; name: string; trigger: Trigger; threshold: number; notify: Permission; enabled: boolean; dryRun: boolean; createdBy: string; fired: number; lastFired: Date | null }

export async function listRules(): Promise<Rule[]> {
  const { rows } = await pool.query(
    `SELECT r.*, (SELECT count(*)::int FROM automation_rule_runs x WHERE x.rule_id = r.id) AS fired, (SELECT max(fired_at) FROM automation_rule_runs x WHERE x.rule_id = r.id) AS last_fired
       FROM automation_rules r ORDER BY r.id`);
  return rows.filter((r) => isTrigger(r.trigger)).map((r) => ({ id: Number(r.id), name: String(r.name), trigger: r.trigger, threshold: Number(r.threshold), notify: r.notify, enabled: Boolean(r.enabled), dryRun: Boolean(r.dry_run), createdBy: String(r.created_by), fired: Number(r.fired), lastFired: r.last_fired ?? null }));
}

export async function createRule(r: { name: string; trigger: Trigger; threshold: number; notify: Permission; by: string }): Promise<number | string> {
  if (!NOTIFY[r.trigger].includes(r.notify)) return "Choose who to tell from the list.";
  const { rows } = await pool.query("INSERT INTO automation_rules (name, trigger, threshold, notify, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id", [r.name || TRIGGERS[r.trigger].label, r.trigger, thresholdOf(r.trigger, r.threshold), r.notify, r.by]);
  const id = Number(rows[0].id);
  await audit({ action: "automation.rule.created", entityType: "automation_rule", entityId: id, after: { trigger: r.trigger, threshold: r.threshold, notify: r.notify, enabled: false, dryRun: true } });
  return id;
}

export async function updateRule(id: number, change: { enabled?: boolean; dryRun?: boolean }): Promise<boolean> {
  const { rows } = await pool.query("UPDATE automation_rules SET enabled = COALESCE($2, enabled), dry_run = COALESCE($3, dry_run), updated_at = now() WHERE id = $1 RETURNING id", [id, change.enabled ?? null, change.dryRun ?? null]);
  if (rows.length) await audit({ action: "automation.rule.updated", entityType: "automation_rule", entityId: id, after: change });
  return rows.length > 0;
}

export async function recentRuns(limit = 50): Promise<Array<{ ruleId: number; rule: string; outcome: string; title: string; href: string; firedAt: Date }>> {
  const { rows } = await pool.query("SELECT x.rule_id, r.name, x.outcome, x.title, x.href, x.fired_at FROM automation_rule_runs x JOIN automation_rules r ON r.id = x.rule_id ORDER BY x.fired_at DESC LIMIT $1", [limit]);
  return rows.map((r) => ({ ruleId: Number(r.rule_id), rule: String(r.name), outcome: String(r.outcome), title: String(r.title), href: String(r.href), firedAt: r.fired_at }));
}

/** What each trigger looks at right now. Ages are in the trigger's unit. */
export async function candidates(trigger: Trigger): Promise<Candidate[]> {
  if (trigger === "deliverable_overdue") {
    const { rows } = await pool.query(`SELECT d.id, d.channel, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title, d.due_at, EXTRACT(EPOCH FROM now() - d.due_at) / 3600 AS h
      FROM deliverables d LEFT JOIN records r ON r.id = d.record_id WHERE d.state IN ('open', 'changes') AND d.due_at < now()`);
    return rows.map((r) => ({ key: `deliverable:${r.id}:${new Date(r.due_at).toISOString()}`, age: Math.floor(Number(r.h)), title: `Late: ${r.title}`, href: `/production/deliverables/${r.id}`, channel: String(r.channel) }));
  }
  if (trigger === "review_waiting") {
    const { rows } = await pool.query(`SELECT d.id, d.channel, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title, v.version, EXTRACT(EPOCH FROM now() - v.submitted_at) / 3600 AS h
      FROM deliverables d JOIN deliverable_versions v ON v.deliverable_id = d.id AND v.review = 'pending' LEFT JOIN records r ON r.id = d.record_id WHERE d.state = 'submitted'`);
    return rows.map((r) => ({ key: `review:${r.id}:v${r.version}`, age: Math.floor(Number(r.h)), title: `Waiting for review: ${r.title} (v${r.version})`, href: `/production/deliverables/${r.id}#review`, channel: String(r.channel) }));
  }
  if (trigger === "extension_waiting") {
    const { rows } = await pool.query(`SELECT x.id, d.id AS did, d.channel, COALESCE(NULLIF(d.title, ''), d.kind) AS title, EXTRACT(EPOCH FROM now() - x.created_at) / 3600 AS h
      FROM deliverable_extensions x JOIN deliverables d ON d.id = x.deliverable_id WHERE x.state = 'pending'`);
    return rows.map((r) => ({ key: `extension:${r.id}`, age: Math.floor(Number(r.h)), title: `More time asked, no answer yet: ${r.title}`, href: `/production/deliverables/${r.did}#ext`, channel: String(r.channel) }));
  }
  if (trigger === "invoice_waiting") {
    const { rows } = await pool.query(`SELECT i.id, p.name, EXTRACT(EPOCH FROM now() - i.submitted_at) / 86400 AS d FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id WHERE i.status = 'submitted'`);
    return rows.map((r) => ({ key: `invoice:${r.id}`, age: Math.floor(Number(r.d)), title: `Invoice waiting to be checked: ${r.name}`, href: `/finance/invoices/${r.id}#check`, channel: null }));
  }
  // shorts_reserve_low: one event per channel per day, so a low reserve is raised once a day at most.
  const { rows } = await pool.query(`SELECT channel, count(*) FILTER (WHERE state = 'ready')::int AS ready, to_char(now() AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS day
    FROM short_items GROUP BY channel HAVING count(*) FILTER (WHERE state <> 'posted' AND state <> 'unsuitable') > 0`);
  return rows.map((r) => ({ key: `reserve:${r.channel}:${r.day}`, age: Number(r.ready), title: `Shorts reserve low: ${r.channel} (${r.ready} ready)`, href: `/production/shorts?channel=${encodeURIComponent(String(r.channel))}`, channel: String(r.channel) }));
}

/** One pass over every enabled rule. `forceDry` (the Automation Centre's dry run) records nothing. */
export async function runRules(opts: { forceDry?: boolean; assertOwner?: () => Promise<void> } = {}): Promise<{ fired: number; dry: number; preview: string[] }> {
  const rules = (await listRules()).filter((r) => r.enabled);
  let fired = 0, dry = 0;
  const preview: string[] = [];
  for (const rule of rules) {
    const list = await candidates(rule.trigger);
    const done = new Set((await pool.query("SELECT event_key FROM automation_rule_runs WHERE rule_id = $1", [rule.id])).rows.map((r) => String(r.event_key)));
    const hits = evaluate(rule, list, done);
    if (opts.forceDry) { preview.push(...hits.map((h) => `${rule.name}: ${h.title}`)); continue; }
    if (!hits.length) continue;
    await opts.assertOwner?.();
    await inTransaction(async (c) => {
      for (const h of hits) {
        const r = await c.query("INSERT INTO automation_rule_runs (rule_id, event_key, outcome, title, href, channel) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (rule_id, event_key) DO NOTHING RETURNING id", [rule.id, h.key, rule.dryRun ? "dry_run" : "notified", h.title, h.href, h.channel]);
        if (r.rows.length) { if (rule.dryRun) dry++; else fired++; }
      }
    });
  }
  return { fired, dry, preview };
}

/** Notices from rules for the Inbox: recent, not dry run, for people with the rule's permission. */
export async function ruleNotices(permissions: ReadonlySet<string>): Promise<Array<{ id: number; rule: string; title: string; href: string; channel: string | null; firedAt: Date }>> {
  const { rows } = await pool.query(
    `SELECT x.id, r.name, r.notify, x.title, x.href, x.channel, x.fired_at FROM automation_rule_runs x JOIN automation_rules r ON r.id = x.rule_id
      WHERE x.outcome = 'notified' AND x.fired_at > now() - interval '14 days' ORDER BY x.fired_at DESC LIMIT 100`);
  return rows.filter((r) => permissions.has(String(r.notify))).map((r) => ({ id: Number(r.id), rule: String(r.name), title: String(r.title), href: String(r.href), channel: r.channel ?? null, firedAt: r.fired_at }));
}
