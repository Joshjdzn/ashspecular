/**
 * Global search beyond records (Sprint 02 §35): deliverables, people,
 * invoices and pages, each only for someone who may see it — deliverables by
 * channel scope, people with people.view, invoices with finance.view.
 * Records themselves are searched by records.search (with the same scope).
 */
import type { Principal } from "../auth/permissions.js";
import { channelScope, scopeClause } from "../auth/scope.js";
import { pool } from "./pool.js";

export interface Hit { kind: string; title: string; sub: string; href: string }

const like = (q: string) => `%${q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function searchMore(q: string, p: Principal): Promise<Hit[]> {
  const out: Hit[] = [];
  const pattern = like(q);
  if (p.permissions.has("production.view")) {
    const params: unknown[] = [pattern];
    const { rows } = await pool.query(
      `SELECT d.id, d.kind, d.state, d.channel, COALESCE(NULLIF(d.title, ''), r.title, d.kind) AS title FROM deliverables d LEFT JOIN records r ON r.id = d.record_id
        WHERE (d.title ILIKE $1 OR r.title ILIKE $1)${scopeClause(channelScope(p), "d.channel", params)} ORDER BY d.updated_at DESC LIMIT 15`, params);
    out.push(...rows.map((r) => ({ kind: "Deliverable", title: String(r.title), sub: `${r.kind} · ${r.channel} · ${r.state}`, href: `/production/deliverables/${r.id}` })));
  }
  if (p.permissions.has("people.view") && p.channels === null) {
    const { rows } = await pool.query("SELECT id, display_name, roles FROM people WHERE display_name ILIKE $1 AND status <> 'archived' ORDER BY display_name LIMIT 10", [pattern]);
    out.push(...rows.map((r) => ({ kind: "Person", title: String(r.display_name), sub: ((r.roles as string[]) ?? []).join(", "), href: "/people" })));
  }
  if (p.permissions.has("finance.view") && p.channels === null) {
    const { rows } = await pool.query("SELECT i.id, p.name, i.number, i.status FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id WHERE p.name ILIKE $1 OR i.number ILIKE $1 ORDER BY i.submitted_at DESC LIMIT 10", [pattern]);
    out.push(...rows.map((r) => ({ kind: "Invoice", title: `${r.name}${r.number ? ` #${r.number}` : ""}`, sub: String(r.status), href: `/finance/invoices/${r.id}` })));
  }
  return out;
}
