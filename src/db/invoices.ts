/**
 * Invoices and the payment queue (rules in finance/invoices.ts). Money never
 * moves from here: recording a payment stores the evidence of one made
 * outside the board, and marks the invoice's work paid.
 */
import { allocate, duplicateProblems, invoiceBalance, invoiceMoves, nextPayWindow, payWindowOf, settle, type InvoiceStatus, type LedgerEntry, type PayWindow } from "../finance/invoices.js";
import type { Db } from "./pool.js";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";

export interface Invoice {
  id: number; personId: number; personName: string; number: string; periodStart: string; periodEnd: string; amountCents: number;
  documentUrl: string; note: string; submittedVia: string; submittedBy: string; submittedAt: Date; status: InvoiceStatus;
  calculatedCents: number | null; decidedBy: string | null; disputeReason: string; payWindowStart: string | null;
  paidOn: string | null; paymentReference: string | null; approvedCents: number | null;
}

const SELECT = `SELECT i.*, p.name AS person_name, to_char(i.period_start, 'YYYY-MM-DD') AS ps, to_char(i.period_end, 'YYYY-MM-DD') AS pe,
  to_char(i.pay_window_start, 'YYYY-MM-DD') AS pws, to_char(i.paid_on, 'YYYY-MM-DD') AS po FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id`;
const toInvoice = (r: Record<string, unknown>): Invoice => ({
  id: Number(r.id), personId: Number(r.person_id), personName: String(r.person_name), number: String(r.number), periodStart: String(r.ps), periodEnd: String(r.pe),
  amountCents: Number(r.amount_cents), documentUrl: String(r.document_url), note: String(r.note), submittedVia: String(r.submitted_via), submittedBy: String(r.submitted_by),
  submittedAt: r.submitted_at as Date, status: r.status as InvoiceStatus, calculatedCents: r.calculated_cents === null ? null : Number(r.calculated_cents),
  decidedBy: (r.decided_by as string) ?? null, disputeReason: String(r.dispute_reason ?? ""), payWindowStart: (r.pws as string) ?? null,
  paidOn: (r.po as string) ?? null, paymentReference: (r.payment_reference as string) ?? null, approvedCents: r.approved_cents === null || r.approved_cents === undefined ? null : Number(r.approved_cents),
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

/**
 * The person's contractor work in a period: each piece's amount, how much of
 * it is already covered by an invoice (allocations, or the earlier whole-item
 * links), and what's outstanding. `invoiced` is true only when fully covered.
 */
export async function loggedWork(personId: number, invoiceId: number | null, from: string, to: string): Promise<Array<{ id: number; date: string; amountCents: number; outstandingCents: number; status: string; invoiced: boolean; label: string }>> {
  const { rows } = await pool.query(
    `SELECT e.id, to_char(e.date, 'YYYY-MM-DD') AS d, e.amount_cents, e.status, e.notes, r.title,
            EXISTS (SELECT 1 FROM fin_invoice_expenses x WHERE x.expense_id = e.id AND x.invoice_id IS DISTINCT FROM $4::bigint) AS legacy,
            COALESCE((SELECT sum(a.cents) FROM fin_allocations a WHERE a.expense_id = e.id AND a.released_at IS NULL AND a.invoice_id IS DISTINCT FROM $4::bigint), 0)::bigint AS allocated
       FROM fin_expenses e LEFT JOIN records r ON r.id = e.record_id
      WHERE e.person_id = $1 AND e.type = 'contractor' AND e.date BETWEEN $2::date AND $3::date ORDER BY e.date, e.id`,
    [personId, from, to, invoiceId],
  );
  return rows.map((r) => {
    const amount = Number(r.amount_cents);
    const outstanding = r.legacy || r.status === "paid" ? 0 : Math.max(0, amount - Number(r.allocated));
    return { id: Number(r.id), date: String(r.d), amountCents: amount, outstandingCents: outstanding, status: String(r.status), invoiced: Boolean(r.legacy) || (outstanding === 0 && Number(r.allocated) > 0), label: String(r.title ?? r.notes ?? "") };
  });
}

/** Duplicate checks before an invoice is added (S03-F11). */
export async function invoiceDuplicates(n: { personId: number; number: string; documentUrl: string; periodStart: string; periodEnd: string; amountCents: number }): Promise<{ refuse: string[]; confirm: string[] }> {
  const { rows } = await pool.query("SELECT id, person_id, number, document_url, to_char(period_start, 'YYYY-MM-DD') AS ps, to_char(period_end, 'YYYY-MM-DD') AS pe, amount_cents, status FROM fin_invoices WHERE person_id = $1", [n.personId]);
  return duplicateProblems(n, rows.map((r) => ({ id: Number(r.id), personId: Number(r.person_id), number: String(r.number), documentUrl: String(r.document_url), periodStart: String(r.ps), periodEnd: String(r.pe), amountCents: Number(r.amount_cents), status: String(r.status) })));
}

export async function createInvoice(i: { personId: number; number: string; periodStart: string; periodEnd: string; amountCents: number; documentUrl: string; note: string; via: "portal" | "manual"; by: string }): Promise<number> {
  return inTransaction(async (c) => {
    // Two submissions at once: the person's invoices are taken one at a time, then checked again.
    await c.query("SELECT pg_advisory_xact_lock(hashtext('invoice-person'), $1::int)", [i.personId]);
    const dup = await invoiceDuplicates(i);
    if (dup.refuse.length) throw Object.assign(new Error(dup.refuse[0]), { statusCode: 409 });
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
      // S03-F10: cover the oldest outstanding work up to the invoiced amount; the rest stays owed.
      const work = (await loggedWork(Number(inv.person_id), id, inv.ps, inv.pe)).filter((w) => w.status !== "paid");
      const amount = Number((await c.query("SELECT amount_cents FROM fin_invoices WHERE id = $1", [id])).rows[0].amount_cents);
      const lines = allocate(amount, work);
      let seq = 0;
      for (const l of lines) await c.query("INSERT INTO fin_allocations (invoice_id, expense_id, cents, seq) VALUES ($1, $2, $3, $4)", [id, l.expenseId, l.cents, ++seq]);
      calculated = work.reduce((n, w) => n + w.outstandingCents, 0);
      await c.query("UPDATE fin_invoices SET approved_cents = $2 WHERE id = $1", [id, amount]);
      windowStart = nextPayWindow(opts.today, opts.window).start;
    } else {
      // Not approved any more: its allocations are released (kept, marked released), so the work is free for another invoice.
      const paid = await c.query("SELECT 1 FROM fin_payments WHERE invoice_id = $1 AND kind = 'payment' LIMIT 1", [id]);
      if (paid.rows.length && inv.status === "approved") return "Payments are recorded on this invoice: reverse them first.";
      await c.query("UPDATE fin_allocations SET released_at = now(), released_by = $2 WHERE invoice_id = $1 AND released_at IS NULL", [id, opts.by]);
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

export interface LedgerRow extends LedgerEntry { paidOn: string | null; reference: string; note: string; recordedBy: string; createdAt: Date; reversed: boolean }
export async function ledgerOf(invoiceId: number, db: Db = pool): Promise<LedgerRow[]> {
  const { rows } = await db.query(
    `SELECT p.*, to_char(p.paid_on, 'YYYY-MM-DD') AS po, EXISTS (SELECT 1 FROM fin_payments r WHERE r.reverses_id = p.id) AS reversed
       FROM fin_payments p WHERE p.invoice_id = $1 ORDER BY p.created_at, p.id`, [invoiceId]);
  return rows.map((r) => ({ id: Number(r.id), kind: r.kind, amountCents: Number(r.amount_cents), reversesId: r.reverses_id === null ? null : Number(r.reverses_id), paidOn: r.po ?? null, reference: String(r.reference), note: String(r.note), recordedBy: String(r.recorded_by), createdAt: r.created_at, reversed: Boolean(r.reversed) }));
}
export async function allocationsOf(invoiceId: number, db: Db = pool): Promise<Array<{ id: number; expenseId: number; cents: number; label: string; date: string; expenseCents: number; released: boolean }>> {
  const { rows } = await db.query(
    `SELECT a.id, a.expense_id, a.cents, a.released_at IS NOT NULL AS released, e.amount_cents, to_char(e.date, 'YYYY-MM-DD') AS d, COALESCE(r.title, e.notes, '') AS label
       FROM fin_allocations a JOIN fin_expenses e ON e.id = a.expense_id LEFT JOIN records r ON r.id = e.record_id WHERE a.invoice_id = $1 ORDER BY a.released_at IS NOT NULL, a.seq`, [invoiceId]);
  return rows.map((r) => ({ id: Number(r.id), expenseId: Number(r.expense_id), cents: Number(r.cents), label: String(r.label), date: String(r.d), expenseCents: Number(r.amount_cents), released: Boolean(r.released) }));
}

/**
 * Bring an invoice and its work in line with its ledger (S03-F10): the invoice
 * is paid only when payments cover what's due; each expense is paid only when
 * the payments settling its allocations (on any invoice) cover its whole
 * amount. A reversal can undo both. Expense amounts are never changed.
 */
async function reconcile(c: Db, invoiceId: number): Promise<{ state: string; expensesPaid: number; expensesReopened: number }> {
  const inv = (await c.query("SELECT approved_cents, amount_cents, status FROM fin_invoices WHERE id = $1", [invoiceId])).rows[0];
  const ledger = await ledgerOf(invoiceId, c);
  const bal = invoiceBalance(Number(inv.approved_cents ?? inv.amount_cents), ledger);
  const last = [...ledger].reverse().find((e) => e.kind === "payment" && !e.reversed);
  if (bal.state === "paid" || bal.state === "overpaid") await c.query("UPDATE fin_invoices SET status = 'paid', paid_on = $2, payment_reference = $3 WHERE id = $1", [invoiceId, last?.paidOn, last?.reference]);
  else if (inv.status === "paid") await c.query("UPDATE fin_invoices SET status = 'approved', paid_on = NULL, payment_reference = NULL WHERE id = $1", [invoiceId]);
  const allocs = (await c.query("SELECT id, expense_id, cents FROM fin_allocations WHERE invoice_id = $1 AND released_at IS NULL ORDER BY seq", [invoiceId])).rows.map((r) => ({ id: Number(r.id), expenseId: Number(r.expense_id), cents: Number(r.cents) }));
  let expensesPaid = 0, expensesReopened = 0;
  for (const expenseId of new Set(allocs.map((a) => a.expenseId))) {
    // Settled amount for this expense across every invoice that covers it.
    const others = (await c.query("SELECT DISTINCT invoice_id FROM fin_allocations WHERE expense_id = $1 AND released_at IS NULL", [expenseId])).rows.map((r) => Number(r.invoice_id));
    let settled = 0;
    for (const inv2 of others) {
      const i2 = (await c.query("SELECT approved_cents, amount_cents FROM fin_invoices WHERE id = $1", [inv2])).rows[0];
      const l2 = inv2 === invoiceId ? ledger : await ledgerOf(inv2, c);
      const paid2 = invoiceBalance(Number(i2.approved_cents ?? i2.amount_cents), l2).paidCents;
      const a2 = (await c.query("SELECT id, expense_id, cents FROM fin_allocations WHERE invoice_id = $1 AND released_at IS NULL ORDER BY seq", [inv2])).rows.map((r) => ({ id: Number(r.id), expenseId: Number(r.expense_id), cents: Number(r.cents) }));
      const s = settle(paid2, a2);
      settled += a2.filter((a) => a.expenseId === expenseId).reduce((n, a) => n + (s.get(a.id) ?? 0), 0);
    }
    const e = (await c.query("SELECT amount_cents, status FROM fin_expenses WHERE id = $1 FOR UPDATE", [expenseId])).rows[0];
    if (settled >= Number(e.amount_cents) && e.status !== "paid") { await c.query("UPDATE fin_expenses SET status = 'paid', paid_on = $2 WHERE id = $1", [expenseId, last?.paidOn ?? null]); expensesPaid++; }
    else if (settled < Number(e.amount_cents) && e.status === "paid") { await c.query("UPDATE fin_expenses SET status = 'unpaid', paid_on = NULL WHERE id = $1", [expenseId]); expensesReopened++; }
  }
  return { state: bal.state, expensesPaid, expensesReopened };
}

/**
 * Record a payment made outside the board, with its evidence (S03-F10).
 * `amountCents` defaults to what's still due. A reference can't be recorded
 * twice on one invoice; reusing it on another invoice of the same person
 * needs `sharedReference` (one transfer that covered several invoices).
 */
export async function recordPayment(id: number, p: { paidOn: string; reference: string; by: string; amountCents?: number | null; sharedReference?: boolean }): Promise<string | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT status, person_id, approved_cents, amount_cents FROM fin_invoices WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return "Not found.";
    if (rows[0].status !== "approved") return rows[0].status === "paid" ? "This invoice is already paid in full. Record a reversal first if a payment was wrong." : "Only an approved invoice can be recorded as paid.";
    const bal = invoiceBalance(Number(rows[0].approved_cents ?? rows[0].amount_cents), await ledgerOf(id, c));
    const amount = p.amountCents ?? bal.balanceCents;
    if (!Number.isInteger(amount) || amount <= 0) return "Give the amount paid.";
    const same = await c.query("SELECT 1 FROM fin_payments WHERE invoice_id = $1 AND kind = 'payment' AND lower(reference) = lower($2)", [id, p.reference]);
    if (same.rows.length) return "That payment reference is already recorded on this invoice.";
    const elsewhere = await c.query("SELECT i.id FROM fin_payments f JOIN fin_invoices i ON i.id = f.invoice_id WHERE f.kind = 'payment' AND lower(f.reference) = lower($1) AND i.person_id = $2 AND NOT EXISTS (SELECT 1 FROM fin_payments r WHERE r.reverses_id = f.id) LIMIT 1", [p.reference, rows[0].person_id]);
    if (elsewhere.rows.length && !p.sharedReference) return `That reference is already recorded on invoice #${elsewhere.rows[0].id}. If one transfer paid both, tick "one transfer covered several invoices".`;
    await c.query("INSERT INTO fin_payments (invoice_id, kind, amount_cents, paid_on, reference, recorded_by) VALUES ($1, 'payment', $2, $3, $4, $5)", [id, amount, p.paidOn, p.reference, p.by.slice(0, 120)]);
    await c.query("UPDATE fin_invoices SET paid_recorded_by = $2 WHERE id = $1", [id, p.by.slice(0, 120)]);
    const r = await reconcile(c, id);
    await audit({ action: "invoice.paid_recorded", entityType: "invoice", entityId: id, after: { paidOn: p.paidOn, amountCents: amount, reference: "[recorded]", state: r.state, expensesMarkedPaid: r.expensesPaid } }, c);
    return null;
  });
}

/** Reverse a recorded payment (a mistake, a bounced transfer): a new entry, never a deletion. */
export async function reversePayment(invoiceId: number, paymentId: number, note: string, by: string): Promise<string | null> {
  if (note.trim().length < 4) return "Say why it's being reversed.";
  return inTransaction(async (c) => {
    await c.query("SELECT id FROM fin_invoices WHERE id = $1 FOR UPDATE", [invoiceId]);
    const p = (await c.query("SELECT amount_cents FROM fin_payments WHERE id = $1 AND invoice_id = $2 AND kind = 'payment'", [paymentId, invoiceId])).rows[0];
    if (!p) return "That payment isn't on this invoice.";
    const ins = await c.query("INSERT INTO fin_payments (invoice_id, kind, amount_cents, reverses_id, note, recorded_by) VALUES ($1, 'reversal', $2, $3, $4, $5) ON CONFLICT (reverses_id) WHERE reverses_id IS NOT NULL DO NOTHING RETURNING id", [invoiceId, p.amount_cents, paymentId, note.slice(0, 500), by.slice(0, 120)]);
    if (!ins.rows[0]) return "That payment is already reversed.";
    const r = await reconcile(c, invoiceId);
    await audit({ action: "invoice.payment_reversed", entityType: "invoice", entityId: invoiceId, after: { payment: paymentId, state: r.state, expensesReopened: r.expensesReopened }, reason: note.slice(0, 500) }, c);
    return null;
  });
}

/** A documented adjustment to what's due: a deduction (negative) or a reimbursement or other addition (positive). */
export async function adjustInvoice(invoiceId: number, cents: number, note: string, by: string): Promise<string | null> {
  if (!Number.isInteger(cents) || cents === 0) return "Give the amount (negative for a deduction).";
  if (note.trim().length < 4) return "Say what the adjustment is for.";
  return inTransaction(async (c) => {
    const inv = (await c.query("SELECT status FROM fin_invoices WHERE id = $1 FOR UPDATE", [invoiceId])).rows[0];
    if (!inv || !["approved", "paid"].includes(inv.status)) return "Adjust an approved invoice.";
    await c.query("INSERT INTO fin_payments (invoice_id, kind, amount_cents, note, recorded_by) VALUES ($1, 'adjustment', $2, $3, $4)", [invoiceId, cents, note.slice(0, 500), by.slice(0, 120)]);
    const r = await reconcile(c, invoiceId);
    await audit({ action: "invoice.adjusted", entityType: "invoice", entityId: invoiceId, after: { cents, state: r.state }, reason: note.slice(0, 500) }, c);
    return null;
  });
}

/** Pre-existing anomalies, listed and never changed (S03-F11): duplicate numbers, and earlier settlements that marked more work paid than was invoiced. */
export async function invoiceAnomalies(): Promise<string[]> {
  const out: string[] = [];
  const dups = await pool.query("SELECT p.name, lower(i.number) AS n, array_agg(i.id ORDER BY i.id) AS ids FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id WHERE i.number <> '' AND i.status <> 'void' GROUP BY p.name, i.person_id, lower(i.number) HAVING count(*) > 1");
  for (const d of dups.rows) out.push(`${d.name}: invoice number "${d.n}" appears ${(d.ids as number[]).length} times (#${(d.ids as number[]).join(", #")}).`);
  const over = await pool.query(
    `SELECT i.id, p.name, i.amount_cents, sum(e.amount_cents)::bigint AS linked FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id
       JOIN fin_invoice_expenses x ON x.invoice_id = i.id JOIN fin_expenses e ON e.id = x.expense_id
      WHERE i.status = 'paid' GROUP BY i.id, p.name, i.amount_cents HAVING sum(e.amount_cents) > i.amount_cents`);
  for (const o of over.rows) out.push(`Invoice #${o.id} (${o.name}) was paid for $${(Number(o.amount_cents) / 100).toFixed(2)} but marked $${(Number(o.linked) / 100).toFixed(2)} of work paid, under the earlier way of settling. Check whether the difference is still owed.`);
  return out;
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
