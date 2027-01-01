/**
 * Invoices and the payment queue (rules in finance/invoices.ts). Money never
 * moves from here: recording a payment stores the evidence of one made
 * outside the board, and marks the invoice's work paid.
 */
import { invoiceMoves, nextPayWindow, payWindowOf, type InvoiceStatus, type PayWindow } from "../finance/invoices.js";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";

export interface Invoice {
  id: number; personId: number; personName: string; number: string; periodStart: string; periodEnd: string; amountCents: number;
  documentUrl: string; note: string; submittedVia: string; submittedBy: string; submittedAt: Date; status: InvoiceStatus;
  calculatedCents: number | null; decidedBy: string | null; disputeReason: string; payWindowStart: string | null;
  paidOn: string | null; paymentReference: string | null;
}

const SELECT = `SELECT i.*, p.name AS person_name, to_char(i.period_start, 'YYYY-MM-DD') AS ps, to_char(i.period_end, 'YYYY-MM-DD') AS pe,
  to_char(i.pay_window_start, 'YYYY-MM-DD') AS pws, to_char(i.paid_on, 'YYYY-MM-DD') AS po FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id`;
const toInvoice = (r: Record<string, unknown>): Invoice => ({
  id: Number(r.id), personId: Number(r.person_id), personName: String(r.person_name), number: String(r.number), periodStart: String(r.ps), periodEnd: String(r.pe),
  amountCents: Number(r.amount_cents), documentUrl: String(r.document_url), note: String(r.note), submittedVia: String(r.submitted_via), submittedBy: String(r.submitted_by),
  submittedAt: r.submitted_at as Date, status: r.status as InvoiceStatus, calculatedCents: r.calculated_cents === null ? null : Number(r.calculated_cents),
  decidedBy: (r.decided_by as string) ?? null, disputeReason: String(r.dispute_reason ?? ""), payWindowStart: (r.pws as string) ?? null,
  paidOn: (r.po as string) ?? null, paymentReference: (r.payment_reference as string) ?? null,
});

export async function listInvoices(f: { status?: InvoiceStatus[]; personId?: number } = {}, limit = 300): Promise<Invoice[]> {
  const params: unknown[] = [];
  let where = "WHERE true";
  if (f.status?.length) { params.push(f.status); where += ` AND i.status = ANY($${params.length}::text[])`; }
  if (f.personId) { params.push(f.personId); where += ` AND i.person_id = $${params.length}`; }
  params.push(limit);
  const { rows } = await pool.query(`${SELECT} ${where} ORDER BY i.pay_window_start NULLS LAST, i.submitted_at DESC LIMIT $${params.length}`, params);
  return rows.map(toInvoice);
}

export async function getInvoice(id: number): Promise<Invoice | null> {
  const { rows } = await pool.query(`${SELECT} WHERE i.id = $1`, [id]);
  return rows[0] ? toInvoice(rows[0]) : null;
}

/** The person's contractor work in a period, with whether each piece is on another invoice already. */
export async function loggedWork(personId: number, invoiceId: number | null, from: string, to: string): Promise<Array<{ id: number; date: string; amountCents: number; status: string; invoiced: boolean; label: string }>> {
  const { rows } = await pool.query(
    `SELECT e.id, to_char(e.date, 'YYYY-MM-DD') AS d, e.amount_cents, e.status, e.notes, r.title,
            EXISTS (SELECT 1 FROM fin_invoice_expenses x WHERE x.expense_id = e.id AND x.invoice_id IS DISTINCT FROM $4::bigint) AS invoiced
       FROM fin_expenses e LEFT JOIN records r ON r.id = e.record_id
      WHERE e.person_id = $1 AND e.type = 'contractor' AND e.date BETWEEN $2::date AND $3::date ORDER BY e.date`,
    [personId, from, to, invoiceId],
  );
  return rows.map((r) => ({ id: Number(r.id), date: String(r.d), amountCents: Number(r.amount_cents), status: String(r.status), invoiced: Boolean(r.invoiced), label: String(r.title ?? r.notes ?? "") }));
}

export async function createInvoice(i: { personId: number; number: string; periodStart: string; periodEnd: string; amountCents: number; documentUrl: string; note: string; via: "portal" | "manual"; by: string }): Promise<number> {
  return inTransaction(async (c) => {
    const { rows } = await c.query(
      "INSERT INTO fin_invoices (person_id, number, period_start, period_end, amount_cents, document_url, note, submitted_via, submitted_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id",
      [i.personId, i.number, i.periodStart, i.periodEnd, i.amountCents, i.documentUrl, i.note, i.via, i.by],
    );
    const id = Number(rows[0].id);
    await audit({ action: "invoice.submitted", entityType: "invoice", entityId: id, after: { personId: i.personId, amountCents: i.amountCents, period: [i.periodStart, i.periodEnd], via: i.via } }, c);
    return id;
  });
}

/** Approve (links the period's unpaid, uninvoiced work and places it in the next payment window), dispute, void or reopen. */
export async function decideInvoice(id: number, to: "approved" | "disputed" | "void" | "submitted", opts: { by: string; reason?: string; window: PayWindow; today: string }): Promise<string | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT status, person_id, to_char(period_start, 'YYYY-MM-DD') AS ps, to_char(period_end, 'YYYY-MM-DD') AS pe FROM fin_invoices WHERE id = $1 FOR UPDATE", [id]);
    const inv = rows[0];
    if (!inv) return "Not found.";
    if (!invoiceMoves(inv.status).includes(to)) return "That isn't possible from here.";
    if (to === "disputed" && !opts.reason?.trim()) return "Say what's wrong, so the contractor can fix it.";
    let calculated: number | null = null;
    let windowStart: string | null = null;
    if (to === "approved") {
      await c.query(
        `INSERT INTO fin_invoice_expenses (invoice_id, expense_id)
           SELECT $1, e.id FROM fin_expenses e
            WHERE e.person_id = $2 AND e.type = 'contractor' AND e.status <> 'paid' AND e.date BETWEEN $3::date AND $4::date
              AND NOT EXISTS (SELECT 1 FROM fin_invoice_expenses x WHERE x.expense_id = e.id)
         ON CONFLICT DO NOTHING`, [id, inv.person_id, inv.ps, inv.pe]);
      const sum = await c.query("SELECT COALESCE(sum(e.amount_cents), 0)::bigint AS s FROM fin_invoice_expenses x JOIN fin_expenses e ON e.id = x.expense_id WHERE x.invoice_id = $1", [id]);
      calculated = Number(sum.rows[0].s);
      windowStart = nextPayWindow(opts.today, opts.window).start;
    } else {
      // Not approved any more: the work it covered is free for another invoice.
      await c.query("DELETE FROM fin_invoice_expenses WHERE invoice_id = $1", [id]);
    }
    await c.query(
      `UPDATE fin_invoices SET status = $2, decided_by = $3, decided_at = now(), dispute_reason = CASE WHEN $2 = 'disputed' THEN $4 ELSE dispute_reason END,
              calculated_cents = COALESCE($5::bigint, calculated_cents), pay_window_start = CASE WHEN $2 = 'approved' THEN $6::date ELSE NULL END WHERE id = $1`,
      [id, to, opts.by, opts.reason ?? "", calculated, windowStart],
    );
    await audit({ action: `invoice.${to}`, entityType: "invoice", entityId: id, before: { status: inv.status }, after: { status: to, calculatedCents: calculated, payWindowStart: windowStart, reason: opts.reason || undefined } }, c);
    return null;
  });
}

/** Record a payment made outside the board, with its evidence; the invoice's work is marked paid the same day. */
export async function recordPayment(id: number, p: { paidOn: string; reference: string; by: string }): Promise<string | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT status FROM fin_invoices WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return "Not found.";
    if (rows[0].status !== "approved") return "Only an approved invoice can be recorded as paid.";
    await c.query("UPDATE fin_invoices SET status = 'paid', paid_on = $2, payment_reference = $3, paid_recorded_by = $4 WHERE id = $1", [id, p.paidOn, p.reference, p.by]);
    const marked = await c.query("UPDATE fin_expenses e SET status = 'paid', paid_on = $2 FROM fin_invoice_expenses x WHERE x.expense_id = e.id AND x.invoice_id = $1 AND e.status <> 'paid' RETURNING e.id", [id, p.paidOn]);
    await audit({ action: "invoice.paid_recorded", entityType: "invoice", entityId: id, after: { paidOn: p.paidOn, reference: "[recorded]", expensesMarkedPaid: marked.rows.length } }, c);
    return null;
  });
}

export async function payWindow(): Promise<PayWindow> {
  const { rows } = await pool.query("SELECT value FROM fin_settings WHERE key = 'pay_window'");
  return payWindowOf(rows[0]?.value);
}
export async function savePayWindow(w: PayWindow): Promise<PayWindow> {
  const v = payWindowOf(w);
  await pool.query("INSERT INTO fin_settings (key, value) VALUES ('pay_window', $1) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(v)]);
  await audit({ action: "finance.pay_window.set", entityType: "setting", entityId: "pay_window", after: v });
  return v;
}

/** The finance person a board person is linked to (for the contractor portal). */
export async function finPersonOf(peopleId: number): Promise<number | null> {
  const { rows } = await pool.query("SELECT fin_person_id FROM people WHERE id = $1", [peopleId]);
  return rows[0]?.fin_person_id ? Number(rows[0].fin_person_id) : null;
}
