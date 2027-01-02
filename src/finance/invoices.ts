/**
 * Invoices: the rules (Sprint 02 §21, §22). Pure functions.
 *
 * - Verification compares an invoice to the work logged for that person in
 *   its period (their contractor expenses not yet paid or already invoiced).
 *   A difference is shown with its size; it never blocks, and nothing is
 *   changed automatically. People decide.
 * - The payment window is a range of days each month (the studio's is the
 *   22nd–25th; Finance settings can change it within bounds). An approved
 *   invoice waits for the next window that starts on or after approval.
 * - Recording a payment needs evidence: the date it was paid and a payment
 *   reference (a transfer ID, a PayPal transaction, a cheque number). The
 *   board never sends money.
 */

export const PAY_WINDOW_BOUNDS = { minDay: 1, maxDay: 28, fallback: { start: 22, end: 25 } } as const;
export interface PayWindow { start: number; end: number }

export function payWindowOf(v: unknown): PayWindow {
  const o = (v ?? {}) as { start?: unknown; end?: unknown };
  const s = Math.round(Number(o.start));
  const e = Math.round(Number(o.end));
  const ok = (n: number) => Number.isInteger(n) && n >= PAY_WINDOW_BOUNDS.minDay && n <= PAY_WINDOW_BOUNDS.maxDay;
  return ok(s) && ok(e) && e >= s ? { start: s, end: e } : { ...PAY_WINDOW_BOUNDS.fallback };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The window a payment due on/after `day` (YYYY-MM-DD) falls in: this month's if it hasn't ended, else next month's. */
export function nextPayWindow(day: string, w: PayWindow): { start: string; end: string } {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  let year = y;
  let month = m;
  if (d > w.end) { month += 1; if (month > 12) { month = 1; year += 1; } }
  return { start: `${year}-${pad(month)}-${pad(w.start)}`, end: `${year}-${pad(month)}-${pad(w.end)}` };
}

export type InvoiceStatus = "submitted" | "approved" | "disputed" | "paid" | "void";
export const INVOICE_LABEL: Record<InvoiceStatus, string> = { submitted: "To check", approved: "Approved · waiting to be paid", disputed: "Disputed", paid: "Paid", void: "Void" };

/** Which decisions a finance manager can make from each status. Paid and void are final. */
export function invoiceMoves(from: InvoiceStatus): InvoiceStatus[] {
  if (from === "submitted") return ["approved", "disputed", "void"];
  if (from === "disputed") return ["approved", "void", "submitted"];
  if (from === "approved") return ["paid", "disputed"];
  return [];
}

export interface Verification {
  calculatedCents: number;
  varianceCents: number;
  /** Variance as a share of the calculated amount (null when nothing was logged). */
  variancePct: number | null;
  level: "match" | "small" | "large" | "nothing_logged";
  notes: string[];
}

/**
 * Checks an invoice against the work logged for the period. Within 1% (or
 * $5) is a match; within 10% small; more is large. Each note says what to
 * look at, not what to conclude.
 */
export function verifyInvoice(amountCents: number, logged: Array<{ amountCents: number; status: string; invoiced: boolean; date: string }>, period: { start: string; end: string }): Verification {
  const inPeriod = logged.filter((e) => e.date >= period.start && e.date <= period.end);
  const counted = inPeriod.filter((e) => !e.invoiced && e.status !== "paid");
  const calculatedCents = counted.reduce((n, e) => n + e.amountCents, 0);
  const varianceCents = amountCents - calculatedCents;
  const notes: string[] = [];
  const already = inPeriod.filter((e) => e.invoiced).length;
  const paid = inPeriod.filter((e) => !e.invoiced && e.status === "paid").length;
  if (already) notes.push(`${already} piece${already === 1 ? "" : "s"} of work in this period ${already === 1 ? "is" : "are"} already on another invoice.`);
  if (paid) notes.push(`${paid} piece${paid === 1 ? " was" : "s were"} already marked paid.`);
  if (!counted.length) return { calculatedCents: 0, varianceCents, variancePct: null, level: "nothing_logged", notes: [...notes, "No unpaid work is logged for this person in this period. Check the period, or log the work first."] };
  const pct = varianceCents / calculatedCents;
  const abs = Math.abs(varianceCents);
  const level = abs <= Math.max(500, Math.round(calculatedCents * 0.01)) ? "match" : Math.abs(pct) <= 0.1 ? "small" : "large";
  if (level !== "match") notes.push(varianceCents > 0 ? "The invoice is more than the logged work: is some work missing from the board, or is there an extra charge?" : "The invoice is less than the logged work: was something logged twice, or left off the invoice?");
  return { calculatedCents, varianceCents, variancePct: Math.round(pct * 1000) / 10, level, notes };
}

/** What's missing before a payment can be recorded; [] when it can. */
export function paymentEvidenceProblems(p: { paidOn: string | null; reference: string; today: string; approved: boolean }): string[] {
  const out: string[] = [];
  if (!p.approved) out.push("Approve the invoice first.");
  if (!p.paidOn) out.push("Give the date it was paid.");
  else if (p.paidOn > p.today) out.push("The payment date can't be in the future.");
  if (p.reference.trim().length < 4) out.push("Give the payment reference (transfer ID, transaction number…).");
  return out;
}

// ── Allocation and settlement (Sprint 03 S03-F10) ─────────────────────────

/**
 * Which logged work an approved invoice covers: the oldest unpaid work first,
 * up to the approved amount, splitting the last piece if needed. Work beyond
 * the invoice stays outstanding — a $100 invoice against $1,000 of work covers
 * $100 of it, and $900 is still owed. Amounts are integer cents throughout.
 */
export function allocate(approvedCents: number, work: Array<{ id: number; date: string; outstandingCents: number }>): Array<{ expenseId: number; cents: number }> {
  let left = Math.max(0, Math.round(approvedCents));
  const out: Array<{ expenseId: number; cents: number }> = [];
  for (const w of [...work].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)) {
    if (left <= 0) break;
    if (w.outstandingCents <= 0) continue;
    const cents = Math.min(left, w.outstandingCents);
    out.push({ expenseId: w.id, cents });
    left -= cents;
  }
  return out;
}

export type LedgerKind = "payment" | "reversal" | "adjustment";
export interface LedgerEntry { id: number; kind: LedgerKind; amountCents: number; reversesId: number | null }

/**
 * An invoice's balance from its ledger: what's due (approved amount plus
 * adjustments — a deduction is negative, a reimbursement positive), what's
 * been paid (payments less reversals), and what's left. A negative balance is
 * an overpayment, kept as a credit until it's reversed or carried forward.
 */
export function invoiceBalance(approvedCents: number, ledger: LedgerEntry[]): { dueCents: number; paidCents: number; balanceCents: number; state: "unpaid" | "partly_paid" | "paid" | "overpaid" } {
  const adj = ledger.filter((e) => e.kind === "adjustment").reduce((n, e) => n + e.amountCents, 0);
  const paid = ledger.filter((e) => e.kind === "payment").reduce((n, e) => n + e.amountCents, 0) - ledger.filter((e) => e.kind === "reversal").reduce((n, e) => n + e.amountCents, 0);
  const dueCents = approvedCents + adj;
  const balanceCents = dueCents - paid;
  return { dueCents, paidCents: paid, balanceCents, state: paid <= 0 ? "unpaid" : balanceCents > 0 ? "partly_paid" : balanceCents === 0 ? "paid" : "overpaid" };
}

/**
 * How much of each allocation the payments so far settle, in allocation
 * order. Only money actually paid settles work: a partial payment settles the
 * oldest work first, and the rest stays unpaid.
 */
export function settle(paidCents: number, allocations: Array<{ id: number; cents: number }>): Map<number, number> {
  let left = Math.max(0, paidCents);
  const out = new Map<number, number>();
  for (const a of allocations) {
    const s = Math.min(left, a.cents);
    out.set(a.id, s);
    left -= s;
  }
  return out;
}

/**
 * Duplicate checks for a new invoice (S03-F11). `refuse` can't be overridden
 * (same number from the same person, or the same document); `confirm` needs a
 * person to say it's intended (an overlapping period with a similar amount).
 * Void invoices don't count.
 */
export function duplicateProblems(n: { personId: number; number: string; documentUrl: string; periodStart: string; periodEnd: string; amountCents: number }, existing: Array<{ id: number; personId: number; number: string; documentUrl: string; periodStart: string; periodEnd: string; amountCents: number; status: string }>): { refuse: string[]; confirm: string[] } {
  const live = existing.filter((e) => e.status !== "void" && e.personId === n.personId);
  const refuse: string[] = [], confirm: string[] = [];
  const num = n.number.trim().toLowerCase();
  const same = num ? live.find((e) => e.number.trim().toLowerCase() === num) : undefined;
  if (same) refuse.push(`Invoice ${n.number} from this person is already on the board (#${same.id}). Correct that one instead.`);
  const doc = n.documentUrl.trim();
  const sameDoc = doc ? live.find((e) => e.documentUrl.trim() === doc) : undefined;
  if (sameDoc) refuse.push(`That document is already attached to invoice #${sameDoc.id}.`);
  for (const e of live) {
    if (e === same || e === sameDoc) continue;
    const overlaps = e.periodStart <= n.periodEnd && n.periodStart <= e.periodEnd;
    const similar = Math.abs(e.amountCents - n.amountCents) <= Math.max(500, Math.round(Math.max(e.amountCents, n.amountCents) * 0.02));
    if (overlaps && similar) confirm.push(`Invoice #${e.id} covers an overlapping period for a similar amount. Is this a second invoice, not the same one again?`);
  }
  return { refuse, confirm };
}
