/**
 * Invoices (Sprint 02 §21, §22): the list and payment queue, one invoice with
 * its check against the logged work, and the contractor's own invoices on
 * My assignments. The board never sends money; "Record payment" stores the
 * evidence of a payment made elsewhere.
 */
import type { Invoice, LedgerRow } from "../../db/invoices.js";
import { INVOICE_LABEL, PAY_WINDOW_BOUNDS, invoiceBalance, invoiceMoves, settle, type PayWindow, type Verification } from "../../finance/invoices.js";
import { fmtMoney } from "../../finance/money.js";
import { usDate } from "../../parse/derive.js";
import { esc, safeUrl } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

const money = (c: number | null) => (c === null ? "—" : fmtMoney(c, { exact: true }));
const period = (i: Invoice) => `${usDate(i.periodStart)}–${usDate(i.periodEnd)}`;

export function renderInvoices(shell: Shell, d: { queue: Invoice[]; toCheck: Invoice[]; recent: Invoice[]; window: PayWindow; nextWindow: { start: string; end: string }; people: Array<{ id: number; name: string }>; anomalies?: string[]; msg: string; canEdit: boolean }): string {
  const row = (i: Invoice) => `<tr><td><a href="/finance/invoices/${i.id}">${esc(i.personName)}</a>${i.number ? `<div class="sub">#${esc(i.number)}</div>` : ""}</td><td>${esc(period(i))}</td><td class="num">${esc(money(i.amountCents))}</td><td>${esc(INVOICE_LABEL[i.status])}${i.payWindowStart && i.status === "approved" ? `<div class="sub">window from ${esc(usDate(i.payWindowStart))}</div>` : ""}</td></tr>`;
  const table = (list: Invoice[], empty: string) => list.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Who</th><th>Period</th><th class="num">Amount</th><th>Where it stands</th></tr></thead><tbody>${list.map(row).join("")}</tbody></table></div>` : `<div class="empty">${esc(empty)}</div>`;
  const due = d.queue.reduce((n, i) => n + i.amountCents, 0);
  return layout("Invoices", shell, `${pageHeader("Invoices", `<a class="clear secondary" href="/finance/contractors">Contractors</a>`)}
    ${d.msg ? `<p class="flash" role="status">${esc(d.msg)}</p>` : ""}
    <section class="panel"><h2>To check <span class="n">${d.toCheck.length}</span></h2>${table(d.toCheck, "No invoices waiting to be checked.")}</section>
    <section class="panel" id="queue"><h2>Payment queue <span class="n">${d.queue.length}</span></h2>
      <p class="hint">Approved invoices, in the order their payment window comes round. Next window: <strong>${esc(usDate(d.nextWindow.start))}–${esc(usDate(d.nextWindow.end))}</strong> (the ${d.window.start}${ordinal(d.window.start)}–${d.window.end}${ordinal(d.window.end)} of each month). ${d.queue.length ? `Total: <strong>${esc(money(due))}</strong>.` : ""}</p>
      ${table(d.queue, "Nothing waiting to be paid.")}
      <p class="hint">The board doesn't send money. Pay as usual, then open the invoice and record the payment with its reference.</p></section>
    <section class="panel"><h2>Recent</h2>${table(d.recent, "No invoices yet.")}</section>
    ${d.anomalies?.length ? `<section class="panel" id="anomalies"><h2>Worth a look <span class="n">${d.anomalies.length}</span></h2><p class="hint">Found in records from before the current checks. Nothing here has been changed.</p><ul class="plain">${d.anomalies.map((a) => `<li>${esc(a)}</li>`).join("")}</ul></section>` : ""}
    ${d.canEdit ? `<section class="panel"><details><summary class="linkbtn">Add an invoice you received</summary>
      <form method="post" action="/finance/invoices" class="acctform">
        <label>Who <select name="person" required>${d.people.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("")}</select></label>
        <label>Invoice number <input name="number" maxlength="60"></label>
        <label>From <input type="date" name="from" required></label><label>To <input type="date" name="to" required></label>
        <label>Amount <input name="amount" inputmode="decimal" placeholder="0.00" required></label>
        <label>Link to the invoice <input name="link" type="url" placeholder="https://…" maxlength="1000"></label>
        <label class="check"><input type="checkbox" name="dup_ok" value="1"> This is a separate invoice (not the same one again)</label>
        <button class="btn small">Add</button></form></details>
      <form method="post" action="/finance/invoices/window" class="acctform inline"><label>Payment window: day <input type="number" name="start" min="${PAY_WINDOW_BOUNDS.minDay}" max="${PAY_WINDOW_BOUNDS.maxDay}" value="${d.window.start}"></label><label>to <input type="number" name="end" min="${PAY_WINDOW_BOUNDS.minDay}" max="${PAY_WINDOW_BOUNDS.maxDay}" value="${d.window.end}"></label><button class="clear secondary">Save</button></form>
    </section>` : ""}`);
}

const ordinal = (n: number) => (n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th");

export interface SettlementView { ledger: LedgerRow[]; allocations: Array<{ id: number; expenseId: number; cents: number; label: string; date: string; expenseCents: number; released: boolean }>; canReconcile: boolean }

/** What the invoice covers and what's been paid against it (S03-F10). */
function settlementPanel(i: Invoice, s: SettlementView, today: string): string {
  const live = s.allocations.filter((a) => !a.released);
  if (!live.length && !s.ledger.length) return "";
  const bal = invoiceBalance(i.approvedCents ?? i.amountCents, s.ledger);
  const settled = settle(bal.paidCents, live.map((a) => ({ id: a.id, cents: a.cents })));
  const kindLabel = { payment: "Payment", reversal: "Reversal", adjustment: "Adjustment" } as const;
  return `<section class="panel" id="ledger"><h2>Settlement</h2>
    <dl class="facts"><div><dt>Due</dt><dd>${esc(money(bal.dueCents))}</dd></div><div><dt>Paid</dt><dd>${esc(money(bal.paidCents))}</dd></div>
      <div><dt>${bal.balanceCents < 0 ? "Overpaid" : "Still due"}</dt><dd><strong>${esc(money(Math.abs(bal.balanceCents)))}</strong></dd></div></dl>
    ${bal.state === "overpaid" ? `<p class="warnflash">Paid more than is due. Keep it as a credit against their next invoice (record an adjustment there), or reverse the extra payment.</p>` : ""}
    ${live.length ? `<h3>Work this invoice covers</h3><div class="tablewrap"><table class="tbl"><thead><tr><th>Date</th><th>Work</th><th class="num">Covered</th><th class="num">Settled</th></tr></thead><tbody>${live.map((a) => `<tr><td>${esc(usDate(a.date))}</td><td><a href="/finance/expenses/${a.expenseId}">${esc(a.label || "Work")}</a>${a.cents < a.expenseCents ? `<div class="sub">part of ${esc(money(a.expenseCents))}; the rest stays owed</div>` : ""}</td><td class="num">${esc(money(a.cents))}</td><td class="num">${esc(money(settled.get(a.id) ?? 0))}</td></tr>`).join("")}</tbody></table></div>
      <p class="hint">Work is marked paid only when payments cover all of it. Logged work beyond this invoice stays outstanding until another invoice or a documented adjustment covers it.</p>` : ""}
    ${s.ledger.length ? `<h3>Payments and adjustments</h3><ul class="plain">${s.ledger.map((e) => `<li class="${e.reversed ? "muted" : ""}">${kindLabel[e.kind]} ${esc(fmtMoney(e.kind === "reversal" ? -e.amountCents : e.amountCents, { sign: e.kind !== "payment", exact: true }))}${e.paidOn ? ` · ${esc(usDate(e.paidOn))}` : ""}${e.kind === "payment" ? " · ref. recorded" : ""}${e.note ? ` · ${esc(e.note)}` : ""}${e.reversed ? " · reversed" : ""} <span class="sub">${esc(e.recordedBy)}</span>
      ${s.canReconcile && e.kind === "payment" && !e.reversed ? `<details><summary class="linkbtn">Reverse</summary><form method="post" action="/finance/invoices/${i.id}/payments/${e.id}/reverse" class="acctform"><label>Why <input name="note" minlength="4" maxlength="500" required placeholder="e.g. bounced, recorded twice"></label><button class="clear secondary">Reverse this payment</button></form></details>` : ""}</li>`).join("")}</ul>` : ""}
    ${s.canReconcile && (i.status === "approved" || i.status === "paid") ? `<details><summary class="linkbtn">Adjust what's due</summary><form method="post" action="/finance/invoices/${i.id}/adjust" class="acctform">
      <label>Type <select name="sign"><option value="minus">Deduction (less due)</option><option value="plus">Reimbursement or addition (more due)</option></select></label>
      <label>Amount <input name="amount" inputmode="decimal" required placeholder="0.00"></label><label>What it's for <input name="note" minlength="4" maxlength="500" required></label>
      <button class="clear secondary">Record</button><p class="hint">Recorded beside the invoice; the invoice and the logged work keep their original amounts. As of ${esc(usDate(today))}.</p></form></details>` : ""}
  </section>`;
}

export function renderInvoice(shell: Shell, i: Invoice, v: Verification, work: Array<{ id: number; date: string; amountCents: number; status: string; invoiced: boolean; label: string }>, today: string, msg: string, canEdit: boolean, settlement: SettlementView = { ledger: [], allocations: [], canReconcile: false }): string {
  const moves = canEdit ? invoiceMoves(i.status) : [];
  const levelText = { match: "Matches the logged work.", small: "Small difference from the logged work.", large: "Large difference from the logged work.", nothing_logged: "No logged work to compare with." }[v.level];
  return layout(`Invoice · ${i.personName}`, shell, `${pageHeader(esc(`${i.personName} · ${period(i)}`), `<a class="clear secondary" href="/finance/invoices">← Invoices</a>`)}
    ${msg ? `<p class="flash" role="status">${esc(msg)}</p>` : ""}
    <section class="panel"><dl class="facts">
      <div><dt>Amount</dt><dd><strong>${esc(money(i.amountCents))}</strong></dd></div>
      <div><dt>Where it stands</dt><dd>${esc(INVOICE_LABEL[i.status])}</dd></div>
      <div><dt>Sent</dt><dd>${esc(i.submittedVia === "portal" ? "by them, on the board" : `added by ${i.submittedBy || "finance"}`)}</dd></div>
      ${i.number ? `<div><dt>Number</dt><dd>${esc(i.number)}</dd></div>` : ""}
      ${safeUrl(i.documentUrl) ? `<div><dt>Document</dt><dd><a href="${esc(safeUrl(i.documentUrl))}" rel="noopener noreferrer" target="_blank">Open ↗</a></dd></div>` : ""}
      ${i.payWindowStart ? `<div><dt>Payment window</dt><dd>from ${esc(usDate(i.payWindowStart))}</dd></div>` : ""}
      ${i.status === "paid" ? `<div><dt>Paid</dt><dd>${esc(usDate(i.paidOn))} · ref. recorded</dd></div>` : ""}
    </dl>${i.note ? `<blockquote>${esc(i.note)}</blockquote>` : ""}${i.status === "disputed" && i.disputeReason ? `<p><strong>Disputed:</strong> ${esc(i.disputeReason)}</p>` : ""}</section>
    <section class="panel" id="check"><h2>Check against the logged work</h2>
      <p class="${v.level === "large" || v.level === "nothing_logged" ? "seterr" : v.level === "small" ? "warnflash" : "saved"}">${esc(levelText)} Logged, unpaid and not covered by another invoice: <strong>${esc(money(v.calculatedCents))}</strong>. Difference: <strong>${esc(fmtMoney(v.varianceCents, { sign: true, exact: true }))}</strong>${v.variancePct !== null ? ` (${v.variancePct > 0 ? "+" : ""}${v.variancePct}%)` : ""}.</p>
      ${v.notes.map((n) => `<p class="hint">${esc(n)}</p>`).join("")}
      ${work.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Date</th><th>Work</th><th class="num">Amount</th><th>State</th></tr></thead><tbody>${work.map((w) => `<tr class="${w.invoiced || w.status === "paid" ? "muted" : ""}"><td>${esc(usDate(w.date))}</td><td><a href="/finance/expenses/${w.id}">${esc(w.label || "Work")}</a></td><td class="num">${esc(money(w.amountCents))}</td><td>${w.invoiced ? "on another invoice" : esc(w.status)}${"outstandingCents" in w && (w as { outstandingCents: number }).outstandingCents < w.amountCents && !w.invoiced && w.status !== "paid" ? `<div class="sub">${esc(money((w as { outstandingCents: number }).outstandingCents))} still owed</div>` : ""}</td></tr>`).join("")}</tbody></table></div>` : ""}
    </section>
    ${moves.length ? `<section class="panel"><h2>Decide</h2>
      ${moves.includes("approved") ? `<form method="post" action="/finance/invoices/${i.id}/decide" class="inline"><input type="hidden" name="to" value="approved"><button class="btn small">Approve for payment</button></form>` : ""}
      ${moves.includes("disputed") ? `<form method="post" action="/finance/invoices/${i.id}/decide" class="acctform"><input type="hidden" name="to" value="disputed"><label>What's wrong <input name="reason" maxlength="500" required></label><button class="clear secondary">Dispute</button></form>` : ""}
      ${moves.includes("void") ? `<form method="post" action="/finance/invoices/${i.id}/decide" class="inline" data-confirm="Void this invoice? It stays on record as void."><input type="hidden" name="to" value="void"><button class="linkbtn">Void</button></form>` : ""}
      ${moves.includes("paid") && settlement.canReconcile ? `<form method="post" action="/finance/invoices/${i.id}/paid" class="acctform" data-confirm="Record this payment? Only do this once the money has actually gone out."><h3>Record a payment you made</h3>
        <label>Paid on <input type="date" name="paidOn" max="${esc(today)}" required></label>
        <label>Amount <input name="amount" inputmode="decimal" placeholder="${esc((invoiceBalance(i.approvedCents ?? i.amountCents, settlement.ledger).balanceCents / 100).toFixed(2))} (what's still due)"></label>
        <label>Payment reference <input name="reference" minlength="4" maxlength="120" required placeholder="Transfer ID, transaction number…"></label>
        <label class="check"><input type="checkbox" name="shared" value="1"> One transfer covered several invoices</label>
        <button class="btn small">Record payment</button><p class="hint">This doesn't send money. A part payment settles the oldest work first; work is marked paid only when it's fully covered.</p></form>` : ""}
    </section>` : ""}
    ${settlementPanel(i, settlement, today)}`);
}

/** The contractor's invoices on My assignments: send one, and see where each stands. */
export function portalInvoices(list: Invoice[], today: string): string {
  return `<section class="panel" id="invoices"><h2>Your invoices</h2>
    ${list.length ? `<ul class="plain dlist">${list.map((i) => `<li><strong>${esc(period(i))}</strong> · ${esc(money(i.amountCents))} · ${esc(i.status === "approved" ? `Approved${i.payWindowStart ? `, paid in the window from ${usDate(i.payWindowStart)}` : ""}` : i.status === "paid" ? `Paid ${usDate(i.paidOn)}` : i.status === "disputed" ? "Question from finance" : i.status === "void" ? "Void" : "Received, being checked")}
      ${i.status === "disputed" && i.disputeReason ? `<div class="sub">${esc(i.disputeReason)}</div>` : ""}</li>`).join("")}</ul>` : `<p class="sub">No invoices sent yet.</p>`}
    <details><summary class="linkbtn">Send an invoice</summary><form method="post" action="/me/invoices" class="acctform">
      <label>Invoice number <input name="number" maxlength="60"></label>
      <label>Work from <input type="date" name="from" max="${esc(today)}" required></label><label>to <input type="date" name="to" max="${esc(today)}" required></label>
      <label>Amount <input name="amount" inputmode="decimal" placeholder="0.00" required></label>
      <label>Link to the invoice (PDF on Drive, Dropbox…) <input name="link" type="url" placeholder="https://…" maxlength="1000"></label>
      <label>Note <input name="note" maxlength="500"></label>
      <label class="check"><input type="checkbox" name="dup_ok" value="1"> This is a separate invoice (not one I sent before)</label>
      <button class="btn small">Send</button></form>
      <p class="hint">Finance checks it against the work logged for you and pays in the monthly payment window.</p></details>
  </section>`;
}
