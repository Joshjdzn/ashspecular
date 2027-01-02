/**
 * Voiding finance entries instead of destroying them (migration 070). The row,
 * its splits, attachments (bytes included) and, for a recurring cost, the
 * expenses it had posted, are copied to fin_voided in the same transaction
 * that removes them from the live tables, with an audit event. Restore puts
 * everything back with the same ids. Reports keep reading the live tables, so
 * a voided entry leaves every total exactly as a delete did.
 */
import { audit } from "./audit.js";
import { inTransaction, pool, type Db } from "./pool.js";

type Entity = "expense" | "income" | "recurring" | "attachment";
const TABLE: Record<Entity, string> = { expense: "fin_expenses", income: "fin_income", recurring: "fin_recurring", attachment: "fin_attachments" };

/** Void one entry. Returns the fin_voided id, or null when there was nothing to void. Pass a client to join a transaction. */
export async function voidEntry(entity: Entity, id: number, by: string, reason: string | null = null, db?: Db): Promise<number | null> {
  const work = async (c: Db): Promise<number | null> => {
    const table = TABLE[entity];
    const { rows } = await c.query(`SELECT to_jsonb(t) - 'data' AS row FROM ${table} t WHERE id = $1 FOR UPDATE`, [id]);
    if (!rows[0]) return null;
    // Work on an invoice is settled through the invoice (correction, credit or void), never by deleting the expense under it (§8).
    if (entity === "expense" && (await c.query("SELECT to_regclass('public.fin_invoice_expenses') AS t")).rows[0]?.t) {
      const on = await c.query("SELECT invoice_id FROM fin_invoice_expenses WHERE expense_id = $1 LIMIT 1", [id]);
      if (on.rows[0]) throw Object.assign(new Error(`This expense is on invoice ${on.rows[0].invoice_id}: correct it through the invoice instead.`), { statusCode: 409 });
    }
    const children: Record<string, unknown> = {};
    if (entity === "expense") children.splits = (await c.query("SELECT channel, weight FROM fin_expense_splits WHERE expense_id = $1", [id])).rows;
    if (entity === "recurring") {
      children.splits = (await c.query("SELECT channel, weight FROM fin_recurring_splits WHERE recurring_id = $1", [id])).rows;
      children.postedExpenses = (await c.query("SELECT id FROM fin_expenses WHERE recurring_id = $1", [id])).rows.map((r) => Number(r.id));
    }
    if (entity === "expense") children.voAssignments = (await c.query("SELECT record_id FROM vo_assignments WHERE expense_id = $1", [id])).rows.map((r) => Number(r.record_id));
    const { rows: v } = await c.query("INSERT INTO fin_voided (entity, entity_id, row_data, children, voided_by, reason) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [entity, id, JSON.stringify(rows[0].row), JSON.stringify(children), by.slice(0, 120), reason?.slice(0, 500) ?? null]);
    const voidedId = Number(v[0].id);
    const attachIds = entity === "expense" ? "expense_id = $2" : entity === "attachment" ? "id = $2" : null;
    if (attachIds) {
      await c.query(`INSERT INTO fin_voided_attachments (voided_id, original_id, expense_id, filename, mime, size, data, created_at) SELECT $1, id, expense_id, filename, mime, size, data, created_at FROM fin_attachments WHERE ${attachIds}`, [voidedId, id]);
    }
    await c.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    const row = rows[0].row as Record<string, unknown>;
    await audit({ action: `finance.${entity}.voided`, entityType: table, entityId: id, before: { amount: row.amount ?? row.amount_cents ?? null, date: row.date ?? row.period_start ?? row.next_bill ?? null, status: row.status ?? null, filename: row.filename ?? null }, after: { voidedId }, reason }, c);
    return voidedId;
  };
  return db ? work(db) : inTransaction(work);
}

/** Put a voided entry back exactly (same id), with its splits, attachments and links. */
export async function restoreVoided(voidedId: number, by: string): Promise<{ entity: Entity; id: number } | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT * FROM fin_voided WHERE id = $1 AND restored_at IS NULL FOR UPDATE", [voidedId]);
    const v = rows[0];
    if (!v) return null;
    const entity = v.entity as Entity;
    const table = TABLE[entity];
    const id = Number(v.entity_id);
    const children = (v.children ?? {}) as { splits?: Array<{ channel: string; weight: string }>; postedExpenses?: number[]; voAssignments?: number[] };
    if (entity !== "attachment") {
      await c.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`, [JSON.stringify(v.row_data)]);
    }
    for (const s of children.splits ?? []) {
      if (entity === "expense") await c.query("INSERT INTO fin_expense_splits (expense_id, channel, weight) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [id, s.channel, s.weight]);
      if (entity === "recurring") await c.query("INSERT INTO fin_recurring_splits (recurring_id, channel, weight) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [id, s.channel, s.weight]);
    }
    if (entity === "recurring" && children.postedExpenses?.length) await c.query("UPDATE fin_expenses SET recurring_id = $1 WHERE id = ANY($2::bigint[]) AND recurring_id IS NULL", [id, children.postedExpenses]);
    if (entity === "expense" && children.voAssignments?.length) await c.query("UPDATE vo_assignments SET expense_id = $1 WHERE record_id = ANY($2::bigint[]) AND expense_id IS NULL", [id, children.voAssignments]);
    await c.query(`INSERT INTO fin_attachments (id, expense_id, filename, mime, size, data, created_at) SELECT original_id, expense_id, filename, mime, size, data, COALESCE(created_at, now()) FROM fin_voided_attachments WHERE voided_id = $1 ON CONFLICT (id) DO NOTHING`, [voidedId]);
    await c.query("UPDATE fin_voided SET restored_at = now() WHERE id = $1", [voidedId]);
    await audit({ action: `finance.${entity}.restored`, entityType: table, entityId: id, after: { voidedId, by } }, c);
    return { entity, id };
  });
}

export async function listVoided(limit = 50): Promise<Array<{ id: number; entity: string; entityId: number; voidedAt: Date; voidedBy: string; reason: string | null; restoredAt: Date | null; summary: Record<string, unknown> }>> {
  const { rows } = await pool.query("SELECT id, entity, entity_id, voided_at, voided_by, reason, restored_at, row_data FROM fin_voided ORDER BY id DESC LIMIT $1", [limit]);
  return rows.map((r) => {
    const d = r.row_data as Record<string, unknown>;
    return { id: Number(r.id), entity: String(r.entity), entityId: Number(r.entity_id), voidedAt: r.voided_at, voidedBy: String(r.voided_by), reason: r.reason ?? null, restoredAt: r.restored_at ?? null, summary: { payee: d.payee ?? d.vendor ?? d.filename ?? null, amount: d.amount ?? null, date: d.date ?? d.period_start ?? null } };
  });
}
