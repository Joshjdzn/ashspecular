/**
 * Invoices (pages/invoices.ts): finance's list, checks, decisions and
 * payment records (/finance/invoices, finance.view to look, finance.edit to
 * change), and the contractor sending their own (/me/invoices, only for the
 * finance person their account is linked to).
 */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { adjustInvoice, allocationsOf, createInvoice, decideInvoice, finPersonOf, getInvoice, invoiceAnomalies, invoiceDuplicates, ledgerOf, listInvoices, loggedWork, payWindow, recordPayment, reversePayment, savePayWindow } from "../../db/invoices.js";
import { pool } from "../../db/pool.js";
import { nextPayWindow, paymentEvidenceProblems, verifyInvoice } from "../../finance/invoices.js";
import { parseMoney } from "../../finance/money.js";
import { ORG_TZ, dateIn } from "../../parse/derive.js";
import { safeUrl } from "../html.js";
import { formId, formText, safeDate } from "../http.js";
import { renderError } from "../page.js";
import { renderInvoice, renderInvoices } from "../pages/invoices.js";
import { shell } from "../shell.js";

const MAX_CENTS = 10_000_000_00; // $10M: anything larger is a typo

export function registerInvoices(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string } }>("/finance/invoices", async (request, reply) => {
    const today = dateIn(ORG_TZ);
    const [toCheck, queue, recent, window, people] = hasDatabase
      ? await Promise.all([
          listInvoices({ status: ["submitted", "disputed"] }),
          listInvoices({ status: ["approved"] }),
          listInvoices({ status: ["paid", "void"] }, 30),
          payWindow(),
          pool.query("SELECT id, name FROM fin_people WHERE active ORDER BY name").then((r) => r.rows.map((p) => ({ id: Number(p.id), name: String(p.name) }))),
        ])
      : [[], [], [], { start: 22, end: 25 }, []];
    const anomalies = hasDatabase ? await invoiceAnomalies() : [];
    return reply.type("text/html").send(renderInvoices(await shell("invoices"), { toCheck, queue, recent, window, nextWindow: nextPayWindow(today, window), people, anomalies, msg: formText(request.query.msg).slice(0, 200), canEdit: Boolean(request.principal?.permissions.has("finance.edit")) }));
  });

  app.get<{ Params: { id: string }; Querystring: { msg?: string } }>("/finance/invoices/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const i = id && hasDatabase ? await getInvoice(id) : null;
    if (!i) return reply.code(404).type("text/html").send(renderError(404));
    const work = await loggedWork(i.personId, i.id, i.periodStart, i.periodEnd);
    const v = verifyInvoice(i.amountCents, work.map((w) => ({ ...w, amountCents: w.outstandingCents || w.amountCents })), { start: i.periodStart, end: i.periodEnd });
    const [ledger, allocations] = await Promise.all([ledgerOf(i.id), allocationsOf(i.id)]);
    return reply.type("text/html").header("Cache-Control", "private, no-store")
      .send(renderInvoice(await shell("invoices"), i, v, work, dateIn(ORG_TZ), formText(request.query.msg).slice(0, 200), Boolean(request.principal?.permissions.has("finance.edit")), { ledger, allocations, canReconcile: Boolean(request.principal?.permissions.has("finance.reconcile")) }));
  });

  app.post<{ Body: Record<string, string | undefined> }>("/finance/invoices", async (request, reply) => {
    const b = request.body ?? {};
    const personId = formId(b.person);
    const from = safeDate(b.from);
    const to = safeDate(b.to);
    const cents = parseMoney(b.amount);
    const rawLink = formText(b.link).slice(0, 1000);
    if (!personId || !from || !to || to < from || cents === null || cents < 0 || cents > MAX_CENTS || (rawLink && !safeUrl(rawLink))) return reply.redirect(`/finance/invoices?msg=${encodeURIComponent("Check the person, dates, amount and link (https only).")}`);
    const exists = await pool.query("SELECT 1 FROM fin_people WHERE id = $1", [personId]);
    if (!exists.rows.length) return reply.redirect(`/finance/invoices?msg=${encodeURIComponent("That person isn't in Finance.")}`);
    const draft = { personId, number: formText(b.number).slice(0, 60), periodStart: from, periodEnd: to, amountCents: cents, documentUrl: safeUrl(rawLink) };
    const dup = await invoiceDuplicates(draft);
    if (dup.refuse.length) return reply.redirect(`/finance/invoices?msg=${encodeURIComponent(dup.refuse.join(" "))}`);
    if (dup.confirm.length && b.dup_ok !== "1") return reply.redirect(`/finance/invoices?msg=${encodeURIComponent(`${dup.confirm.join(" ")} If it is, add it again with "This is a separate invoice" ticked.`)}`);
    const id = await createInvoice({ ...draft, note: "", via: "manual", by: request.principal?.label ?? "finance" });
    return reply.redirect(`/finance/invoices/${id}`);
  });

  app.post<{ Params: { id: string }; Body: { to?: string; reason?: string } }>("/finance/invoices/:id/decide", async (request, reply) => {
    const id = formId(request.params.id);
    const to = formText(request.body?.to);
    if (!id || !["approved", "disputed", "void", "submitted"].includes(to)) return reply.redirect("/finance/invoices");
    const problem = await decideInvoice(id, to as "approved", { by: request.principal?.label ?? "finance", reason: formText(request.body?.reason).slice(0, 500), window: await payWindow(), today: dateIn(ORG_TZ) });
    return reply.redirect(`/finance/invoices/${id}?msg=${encodeURIComponent(problem ?? (to === "approved" ? "Approved: it's in the payment queue." : to === "disputed" ? "Disputed: they'll see why on My assignments." : "Updated."))}`);
  });

  app.post<{ Params: { id: string }; Body: { paidOn?: string; reference?: string; amount?: string; shared?: string } }>("/finance/invoices/:id/paid", async (request, reply) => {
    const id = formId(request.params.id);
    const i = id && hasDatabase ? await getInvoice(id) : null;
    if (!i) return reply.code(404).type("text/html").send(renderError(404));
    const paidOn = safeDate(request.body?.paidOn);
    const reference = formText(request.body?.reference).slice(0, 120);
    const problems = paymentEvidenceProblems({ paidOn, reference, today: dateIn(ORG_TZ), approved: i.status === "approved" });
    if (problems.length) return reply.redirect(`/finance/invoices/${i.id}?msg=${encodeURIComponent(problems.join(" "))}`);
    const rawAmount = formText(request.body?.amount);
    const amountCents = rawAmount ? parseMoney(rawAmount) : null;
    if (rawAmount && (amountCents === null || amountCents <= 0 || amountCents > MAX_CENTS)) return reply.redirect(`/finance/invoices/${i.id}?msg=${encodeURIComponent("Check the amount paid.")}`);
    const problem = await recordPayment(i.id, { paidOn: paidOn!, reference, by: request.principal?.label ?? "finance", amountCents, sharedReference: request.body?.shared === "1" });
    return reply.redirect(`/finance/invoices/${i.id}?msg=${encodeURIComponent(problem ?? "Payment recorded.")}`);
  });

  app.post<{ Params: { id: string; pid: string }; Body: { note?: string } }>("/finance/invoices/:id/payments/:pid/reverse", async (request, reply) => {
    const id = formId(request.params.id), pid = formId(request.params.pid);
    if (!id || !pid || !hasDatabase) return reply.code(404).type("text/html").send(renderError(404));
    const problem = await reversePayment(id, pid, formText(request.body?.note), request.principal?.label ?? "finance");
    return reply.redirect(`/finance/invoices/${id}?msg=${encodeURIComponent(problem ?? "Reversed. The work it settled is owed again.")}#ledger`);
  });

  app.post<{ Params: { id: string }; Body: { amount?: string; sign?: string; note?: string } }>("/finance/invoices/:id/adjust", async (request, reply) => {
    const id = formId(request.params.id);
    if (!id || !hasDatabase) return reply.code(404).type("text/html").send(renderError(404));
    const cents = parseMoney(formText(request.body?.amount));
    if (cents === null || cents <= 0 || cents > MAX_CENTS) return reply.redirect(`/finance/invoices/${id}?msg=${encodeURIComponent("Check the amount.")}#ledger`);
    const problem = await adjustInvoice(id, request.body?.sign === "minus" ? -cents : cents, formText(request.body?.note), request.principal?.label ?? "finance");
    return reply.redirect(`/finance/invoices/${id}?msg=${encodeURIComponent(problem ?? "Adjustment recorded.")}#ledger`);
  });

  app.post<{ Body: { start?: string; end?: string } }>("/finance/invoices/window", async (request, reply) => {
    const w = await savePayWindow({ start: Number(request.body?.start), end: Number(request.body?.end) });
    return reply.redirect(`/finance/invoices?msg=${encodeURIComponent(`Payment window: the ${w.start}–${w.end} of each month.`)}#queue`);
  });

  // The contractor's side: only for the finance person their account is linked to.
  app.post<{ Body: Record<string, string | undefined> }>("/me/invoices", async (request, reply) => {
    const p = request.principal!;
    const fin = p.personId && hasDatabase ? await finPersonOf(p.personId) : null;
    if (!fin) return reply.redirect("/me#invoices");
    const b = request.body ?? {};
    const today = dateIn(ORG_TZ);
    const from = safeDate(b.from);
    const to = safeDate(b.to);
    const cents = parseMoney(b.amount);
    const rawLink = formText(b.link).slice(0, 1000);
    if (!from || !to || to < from || to > today || cents === null || cents <= 0 || cents > MAX_CENTS || (rawLink && !safeUrl(rawLink))) return reply.redirect(`/me?msg=${encodeURIComponent("Check the dates (not in the future), the amount and the link (https only).")}#invoices`);
    const draft = { personId: fin, number: formText(b.number).slice(0, 60), periodStart: from, periodEnd: to, amountCents: cents, documentUrl: safeUrl(rawLink) };
    const dup = await invoiceDuplicates(draft);
    if (dup.refuse.length) return reply.redirect(`/me?msg=${encodeURIComponent(dup.refuse.join(" "))}#invoices`);
    if (dup.confirm.length && b.dup_ok !== "1") return reply.redirect(`/me?msg=${encodeURIComponent(`${dup.confirm.join(" ")} If it is, send it again with "This is a separate invoice" ticked.`)}#invoices`);
    await createInvoice({ ...draft, note: formText(b.note).slice(0, 500), via: "portal", by: p.label });
    return reply.redirect(`/me?msg=${encodeURIComponent("Invoice sent. Finance will check it against your logged work.")}#invoices`);
  });
}
