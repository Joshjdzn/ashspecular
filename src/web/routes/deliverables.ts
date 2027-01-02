/**
 * Deliverables (pages/deliverables.ts) for managers, and the contractor's
 * own side of them on My assignments (/me/deliverables/:id).
 *
 * Who may do what:
 * - Managers (production.view to look, production.edit to change) see the
 *   deliverables of the channels in their scope.
 * - A contractor sees only deliverables assigned to their own person, hands
 *   in versions and asks for more time. Anyone else's answers 404, so ids
 *   can't be probed.
 */
import { audit } from "../../db/audit.js";
import { addFinding, completePass, findingsOf, passesOf, resolveFinding, setPass, startScriptReview } from "../../db/scriptreview.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { CHANNELS } from "../../catalog.js";
import { channelScope, seesChannel } from "../../auth/scope.js";
import { hasDatabase } from "../../config.js";
import {
  createDeliverable, decideExtension, deliverableDetail, getDeliverable, listDeliverables, listTemplates, moveDeliverable,
  pendingExtensions, requestExtension, teamDirectory, reviewVersion, submitVersion, assignDeliverable, transitionsOf, generateDeliverables, scheduleFacts, dailyCapacity, setDailyCapacity,
} from "../../db/deliverables.js";
import { capacityGrid, recommend, scenario, scheduleConflicts, type SWindow } from "../../production/schedule.js";
import { renderSchedule, type ScheduleView } from "../pages/schedule.js";
import { dateIn, shiftDate } from "../../parse/derive.js";
import { loadOne, scriptReview } from "../../db/lifecycle.js";
import { pool } from "../../db/pool.js";
import { ORG_TZ, instantIn } from "../../parse/derive.js";
import { DELIVERABLE_KINDS, DELIVERABLE_STATES, KIND_LABEL, bitsCheck, boardAction, checklistResult, isBitsChannel, type DeliverableKind, type DeliverableState } from "../../production/deliverables.js";
import { safeUrl } from "../html.js";
import { formId, formText, safeDate } from "../http.js";
import { renderError } from "../page.js";
import { canonicalPanel, renderDeliverable, renderDeliverables, videoDeliverables, type BoardFilters } from "../pages/deliverables.js";
import { plannedDeliverables, templateFor } from "../lifecycle.js";
import { renderPortalDeliverable, renderReviewerPage } from "../pages/portal.js";
import { renderVideoStages } from "../pages/productioncontrol.js";
import { shell } from "../shell.js";

/** The people this request may see and assign (S03-F06): scoped for limited managers. */
const directory = (request: FastifyRequest) => teamDirectory(channelScope(request.principal));

const notFound = async (reply: FastifyReply) => reply.code(404).type("text/html").send(renderError(404));
const who = (request: FastifyRequest) => request.principal?.label ?? "owner";
const back = (id: number | null, msg: string) => `/production/deliverables/${id ?? ""}?msg=${encodeURIComponent(msg)}`;

/** A manager's deliverable: null when it doesn't exist or is outside their channels. */
async function managed(request: FastifyRequest, id: number | null) {
  const d = id && hasDatabase ? await getDeliverable(id) : null;
  return d && seesChannel(channelScope(request.principal), d.channel) ? d : null;
}

export function registerDeliverables(app: FastifyInstance): void {
  app.get<{ Querystring: Record<string, string | undefined> }>("/production/deliverables", async (request, reply) => {
    const q = request.query;
    const scope = channelScope(request.principal);
    const f: BoardFilters = {
      view: q.view === "timeline" ? "timeline" : "board",
      channel: CHANNELS.some((c) => c.name === q.channel) ? String(q.channel) : "",
      kind: (DELIVERABLE_KINDS as readonly string[]).includes(q.kind ?? "") ? String(q.kind) : "",
      person: formId(q.person) ? String(formId(q.person)) : "",
      only: request.principal?.channels ?? null,
    };
    const [list, people, ext] = hasDatabase
      ? await Promise.all([listDeliverables(scope, { channel: f.channel || undefined, kind: f.kind || undefined, personId: f.person ? Number(f.person) : undefined }), directory(request), pendingExtensions(scope)])
      : [[], [], []];
    return reply.type("text/html").send(renderDeliverables(await shell("deliverables"), list, f, people, ext.length, Boolean(request.principal?.permissions.has("production.edit")), formText(q.msg).slice(0, 200)));
  });

  app.get<{ Params: { id: string }; Querystring: { msg?: string } }>("/production/deliverables/:id", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const [detail, templates, transitions, passes, findings, people] = await Promise.all([deliverableDetail(d.id), listTemplates(), transitionsOf(d.id), passesOf(d.id), findingsOf(d.id), directory(request)]);
    return reply.type("text/html").send(renderDeliverable(await shell("deliverables"), d, { ...detail, transitions, passes, findings, people, canApprove: Boolean(request.principal?.permissions.has("review.approve")) }, templates, formText(request.query.msg).slice(0, 200)));
  });

  // Board moves: drag and drop and the Move menu post here.
  app.post<{ Params: { id: string }; Body: { to?: string; v?: string; reason?: string } }>("/production/deliverables/:id/move", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const to = formText(request.body?.to) as DeliverableState;
    if (!(DELIVERABLE_STATES as readonly string[]).includes(to)) return reply.redirect(back(null, "That isn't a column on the board."));
    const onDetail = request.headers.referer?.includes(`/production/deliverables/${d.id}`);
    const done = (msg: string) => reply.redirect(onDetail ? back(d.id, msg) : `/production/deliverables?msg=${encodeURIComponent(msg)}`);
    const kind = boardAction(d.state, to);
    if ("problem" in kind) return done(kind.problem);
    // Approving from the board is an approval: it needs the approver's permission (S03-F05).
    const canApprove = Boolean(request.principal?.permissions.has("review.approve"));
    if (kind.action === "review" && !canApprove) return reply.code(403).type("text/html").send(renderError(403, "Approving needs review permission."));
    // Reopening approved work needs a reason: send them to the card, which asks for one.
    if (kind.action === "reopen" && d.state === "approved" && !formText(request.body?.reason).trim()) return reply.redirect(back(d.id, "Say why approved work is being reopened (below)."));
    const r = await moveDeliverable(d.id, to, kind.action, { by: who(request), canApprove, reason: formText(request.body?.reason).slice(0, 500), expectedVersion: formId(request.body?.v) });
    if (!r.ok) return r.stale ? reply.redirect(back(d.id, r.reason)) : done(r.reason);
    return done("Moved.");
  });

  app.post<{ Params: { id: string }; Body: Record<string, string | string[] | undefined> }>("/production/deliverables/:id/review", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const b = request.body ?? {};
    const decision = b.decision === "approved" ? "approved" : b.decision === "changes" ? "changes" : null;
    if (!decision) return reply.redirect(back(d.id, "Choose Approve or Ask for changes."));
    const ticks = new Set((Array.isArray(b.tick) ? b.tick : b.tick ? [b.tick] : []).map(String));
    const templates = (await listTemplates()).filter((t) => (Array.isArray(b.template) ? b.template : [b.template]).includes(t.slug));
    const checklist = templates.map((t) => ({ template: t.slug, ...checklistResult(t.items, new Set(t.items.map((_, i) => i).filter((i) => ticks.has(`${t.slug}:${i}`)))) }));
    let feedback = formText(b.feedback).slice(0, 4000);
    const missing = checklist.flatMap((c) => c.missing);
    if (decision === "changes" && missing.length) feedback = `${feedback}${feedback ? "\n\n" : ""}Still to do: ${missing.join("; ")}.`;
    const problem = await reviewVersion(d.id, { decision, feedback, checklist: checklist.length ? checklist : null, by: who(request), canApprove: decision === "changes" || Boolean(request.principal?.permissions.has("review.approve")), expectedVersion: formId(b.v), intendedVersion: formId(b.version), override: b.override_ok === "1" ? formText(b.override).slice(0, 500) : undefined });
    return reply.redirect(back(d.id, problem ?? (decision === "approved" ? "Approved." : "Sent back with your feedback.")));
  });

  app.post<{ Params: { id: string }; Body: { approve?: string } }>("/production/deliverables/extensions/:id/decide", async (request, reply) => {
    const extId = formId(request.params.id);
    if (!extId || !hasDatabase) return notFound(reply);
    const { rows } = await pool.query("SELECT d.id, d.channel FROM deliverable_extensions x JOIN deliverables d ON d.id = x.deliverable_id WHERE x.id = $1", [extId]);
    if (!rows[0] || !seesChannel(channelScope(request.principal), rows[0].channel)) return notFound(reply);
    const r = await decideExtension(extId, request.body?.approve === "1", who(request));
    return reply.redirect(back(Number(rows[0].id), r ? (request.body?.approve === "1" ? "Deadline moved." : "Deadline kept.") : "That request was already answered."));
  });

  // A video's page shows its deliverables, with a form to add one.
  app.get<{ Params: { id: string }; Querystring: { saved?: string } }>("/production/video/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const r = id && hasDatabase ? await loadOne(id) : null;
    if (!r || (request.principal?.channels && !request.principal.channels.includes(r.channel ?? ""))) return notFound(reply);
    const [review, list, people] = await Promise.all([scriptReview(r.id), listDeliverables(channelScope(request.principal), { recordId: r.id, includeDone: true }), directory(request)]);
    const plan = plannedDeliverables(templateFor(r.category), { kinds: list.filter((d) => d.state !== "cancelled").map((d) => d.kind), hasVoAssignment: r.facts.voOwner === "narrator", ownerVo: r.facts.voOwner === "owner" && r.category === "stories", hasEditor: Boolean(r.editor) });
    return reply.type("text/html").send(renderVideoStages(await shell("control"), r, review, formText(request.query.saved).slice(0, 120), canonicalPanel(r, plan) + videoDeliverables(r.id, list, people)));
  });

  // Set up the video's deliverables from its workflow template (S03 §9): idempotent, skips work recorded elsewhere.
  app.post<{ Params: { id: string } }>("/production/video/:id/deliverables/setup", async (request, reply) => {
    const id = formId(request.params.id);
    const r = id && hasDatabase ? await loadOne(id) : null;
    if (!r || (request.principal?.channels && !request.principal.channels.includes(r.channel ?? ""))) return notFound(reply);
    const out = await generateDeliverables(r.id, who(request));
    const msg = !out ? "This video has no channel yet." : out.created.length ? `Set up: ${out.created.map((k) => KIND_LABEL[k as DeliverableKind] ?? k).join(", ")}. Add who and when on each.` : "Nothing new to set up: everything is already tracked.";
    return reply.redirect(`/production/video/${r.id}?saved=${encodeURIComponent(msg)}#deliverables`);
  });

  app.post<{ Params: { id: string }; Body: Record<string, string | undefined> }>("/production/video/:id/deliverable", async (request, reply) => {
    const id = formId(request.params.id);
    const r = id && hasDatabase ? await loadOne(id) : null;
    if (!r || !r.channel) return notFound(reply);
    const b = request.body ?? {};
    const kind = formText(b.kind) as DeliverableKind;
    if (!(DELIVERABLE_KINDS as readonly string[]).includes(kind)) return reply.redirect(`/production/video/${r.id}?saved=${encodeURIComponent("Choose a kind.")}#deliverables`);
    const personId = formId(b.person);
    if (personId && !(await directory(request)).some((p) => p.id === personId)) return reply.redirect(`/production/video/${r.id}?saved=${encodeURIComponent("That person isn't on the team.")}#deliverables`);
    const due = safeDate(b.due);
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time ?? "") ? String(b.time) : "18:00";
    await createDeliverable({ recordId: r.id, channel: r.channel, kind, title: formText(b.title).slice(0, 160), personId, dueAt: due ? instantIn(due, time, ORG_TZ) : null, by: who(request) });
    return reply.redirect(`/production/video/${r.id}?saved=${encodeURIComponent("Deliverable added.")}#deliverables`);
  });

  // ── scheduling (Sprint 02 §12) ───────────────────────────────────────────
  app.get<{ Querystring: Record<string, string | undefined> }>("/production/schedule", async (request, reply) => {
    const today = dateIn(ORG_TZ);
    const scope = channelScope(request.principal);
    const [facts, capacity] = hasDatabase ? await Promise.all([scheduleFacts(scope, today), dailyCapacity()]) : [{ people: [], windows: [], items: [] }, 2];
    const to = shiftDate(today, 13);
    const who = formId(request.query.who);
    const from = safeDate(request.query.from);
    let until = safeDate(request.query.to) ?? from;
    if (from && until && until < from) until = from;
    const person = facts.people.find((p) => p.id === who);
    const extra: SWindow[] = person && from && until && Date.parse(until) - Date.parse(from) <= 92 * 86_400_000 ? [{ personId: person.id, startsOn: from, endsOn: until, kind: "time_off", confidence: "confirmed" }] : [];
    const v: ScheduleView = {
      today, capacity,
      grid: capacityGrid(facts.people, facts.items, facts.windows, today, to, capacity),
      conflicts: scheduleConflicts(facts.people, facts.items, facts.windows, today, capacity),
      suggestions: facts.items.filter((i) => i.personId === null && !i.holder && i.id > 0).sort((a, b) => (a.due ?? "9").localeCompare(b.due ?? "9")).slice(0, 12)
        .map((i) => ({ id: i.id, title: i.title, kind: i.kind, channel: i.channel, due: i.due, candidates: recommend(i, facts.people, facts.items, facts.windows, capacity) })),
      people: facts.people,
      scenario: extra.length && person ? { personId: person.id, from: extra[0]!.startsOn, to: extra[0]!.endsOn, label: person.label, created: scenario(facts.people, facts.items, facts.windows, today, capacity, extra) } : null,
      canEdit: Boolean(request.principal?.permissions.has("production.edit")),
      msg: formText(request.query.msg).slice(0, 200),
    };
    return reply.type("text/html").send(renderSchedule(await shell("schedule"), v));
  });

  app.post<{ Body: { capacity?: string } }>("/production/schedule/capacity", async (request, reply) => {
    if (hasDatabase) await setDailyCapacity(Number(request.body?.capacity));
    return reply.redirect(`/production/schedule?msg=${encodeURIComponent("Capacity saved.")}#capacity`);
  });

  app.post<{ Params: { id: string }; Body: { person?: string; v?: string; exception?: string; reason?: string } }>("/production/deliverables/:id/assign", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const personId = formId(request.body?.person);
    if (personId && !(await directory(request)).some((p) => p.id === personId)) return reply.redirect(`/production/schedule?msg=${encodeURIComponent("That person isn't on the team.")}`);
    // Someone who can't take it (wrong kind of work, away, full, not taking work) only by a stated exception (S03 §14).
    const reason = formText(request.body?.reason).slice(0, 300).trim();
    if (personId) {
      const today = dateIn(ORG_TZ);
      const [facts, capacity] = await Promise.all([scheduleFacts(channelScope(request.principal), today), dailyCapacity()]);
      const item = facts.items.find((i) => i.id === d.id);
      const c = item ? recommend(item, facts.people, facts.items, facts.windows, capacity).find((x) => x.person.id === personId) : null;
      if (c?.blocked && !reason) return reply.redirect(`/production/schedule?msg=${encodeURIComponent(`${c.person.label}: ${c.blocked}. Use "Give anyway" with a reason to make an exception.`)}#suggest`);
      if (c?.blocked) await audit({ action: "deliverable.assignment_exception", entityType: "deliverable", entityId: d.id, after: { personId, blocked: c.blocked }, reason });
    }
    const r = await assignDeliverable(d.id, personId, who(request), formId(request.body?.v));
    return reply.redirect(`/production/schedule?msg=${encodeURIComponent(r === "stale" ? "Someone else changed that deliverable just now. Check it and assign again." : "Assigned.")}#suggest`);
  });

  // ── script review, pass by pass (S03 §10) ─────────────────────────────────
  app.post<{ Params: { id: string } }>("/production/deliverables/:id/review/start", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    if (d.kind !== "script") return reply.redirect(back(d.id, "Pass-by-pass review is for scripts."));
    const added = await startScriptReview(d.id, who(request));
    return reply.redirect(back(d.id, added ? "Script review set up: passes A–I." : "The review is already set up.") + "#passes");
  });
  app.post<{ Params: { id: string; code: string }; Body: { reviewer?: string; stage?: string; state?: string } }>("/production/deliverables/:id/review/pass/:code", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const b = request.body ?? {};
    const reviewer = b.reviewer === undefined ? undefined : b.reviewer === "" ? null : formId(b.reviewer);
    if (reviewer && !(await directory(request)).some((p) => p.id === reviewer)) return reply.redirect(back(d.id, "That person isn't on the team.") + "#passes");
    const state = b.state === "skipped" || b.state === "open" ? b.state : undefined;
    const problem = await setPass(d.id, String(request.params.code).slice(0, 2).toUpperCase(), { ...(reviewer !== undefined ? { reviewerPersonId: reviewer } : {}), ...(b.stage ? { stage: Number(b.stage) } : {}), ...(state ? { state } : {}) }, who(request));
    return reply.redirect(back(d.id, problem ?? "Saved.") + "#passes");
  });
  app.post<{ Params: { id: string; code: string }; Body: { notes?: string } }>("/production/deliverables/:id/review/pass/:code/done", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const problem = await completePass(d.id, String(request.params.code).slice(0, 2).toUpperCase(), formText(request.body?.notes), who(request));
    return reply.redirect(back(d.id, problem ?? "Pass finished.") + "#passes");
  });
  app.post<{ Params: { id: string }; Body: { pass?: string; body?: string; blocking?: string } }>("/production/deliverables/:id/review/findings", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const problem = await addFinding(d.id, { passCode: formText(request.body?.pass).slice(0, 2).toUpperCase(), body: formText(request.body?.body), blocking: request.body?.blocking === "1", by: who(request) });
    return reply.redirect(back(d.id, problem ?? "Finding added.") + "#findings");
  });
  app.post<{ Params: { id: string; fid: string }; Body: { resolution?: string } }>("/production/deliverables/:id/review/findings/:fid/resolve", async (request, reply) => {
    const d = await managed(request, formId(request.params.id));
    const fid = formId(request.params.fid);
    if (!d || !fid) return notFound(reply);
    const problem = await resolveFinding(d.id, fid, formText(request.body?.resolution), who(request));
    return reply.redirect(back(d.id, problem ?? "Resolved.") + "#findings");
  });

  // A reviewer's own passes: they see the script and instructions, finish their pass, raise findings.
  async function reviewing(request: FastifyRequest, id: number | null) {
    const p = request.principal;
    const d = id && hasDatabase ? await getDeliverable(id) : null;
    if (!d || !p?.personId) return null;
    const passes = await passesOf(d.id);
    return passes.some((x) => x.reviewerPersonId === p.personId) ? { d, passes, personId: p.personId } : null;
  }
  app.get<{ Params: { id: string }; Querystring: { msg?: string } }>("/me/reviews/:id", async (request, reply) => {
    const r = await reviewing(request, formId(request.params.id));
    if (!r) return notFound(reply);
    const [detail, findings] = await Promise.all([deliverableDetail(r.d.id), findingsOf(r.d.id)]);
    return reply.type("text/html").send(renderReviewerPage(r.d, r.passes, findings, detail.versions, r.personId, formText(request.query.msg).slice(0, 200)));
  });
  app.post<{ Params: { id: string; code: string }; Body: { notes?: string } }>("/me/reviews/:id/:code/done", async (request, reply) => {
    const r = await reviewing(request, formId(request.params.id));
    if (!r) return notFound(reply);
    const problem = await completePass(r.d.id, String(request.params.code).slice(0, 2).toUpperCase(), formText(request.body?.notes), request.principal?.label ?? "", r.personId);
    return reply.redirect(`/me/reviews/${r.d.id}?msg=${encodeURIComponent(problem ?? "Pass finished. Thank you.")}`);
  });
  app.post<{ Params: { id: string }; Body: { pass?: string; body?: string; blocking?: string } }>("/me/reviews/:id/findings", async (request, reply) => {
    const r = await reviewing(request, formId(request.params.id));
    if (!r) return notFound(reply);
    const code = formText(request.body?.pass).slice(0, 2).toUpperCase();
    if (!r.passes.some((x) => x.code === code && x.reviewerPersonId === r.personId)) return reply.redirect(`/me/reviews/${r.d.id}?msg=${encodeURIComponent("Raise findings from your own pass.")}`);
    const problem = await addFinding(r.d.id, { passCode: code, body: formText(request.body?.body), blocking: request.body?.blocking === "1", by: request.principal?.label ?? "" });
    return reply.redirect(`/me/reviews/${r.d.id}?msg=${encodeURIComponent(problem ?? "Finding added.")}`);
  });

  // ── the contractor's side ─────────────────────────────────────────────────
  async function mine(request: FastifyRequest, id: number | null) {
    const p = request.principal;
    const d = id && hasDatabase ? await getDeliverable(id) : null;
    if (!d || !p?.personId || d.personId !== p.personId || !seesChannel(channelScope(p), d.channel)) return null;
    return d;
  }

  app.get<{ Params: { id: string }; Querystring: { msg?: string } }>("/me/deliverables/:id", async (request, reply) => {
    const d = await mine(request, formId(request.params.id));
    if (!d) return notFound(reply);
    return reply.type("text/html").header("Cache-Control", "private, no-store").send(renderPortalDeliverable(d, await deliverableDetail(d.id), formText(request.query.msg).slice(0, 200)));
  });

  app.post<{ Params: { id: string }; Body: { link?: string; note?: string; script?: string; panels?: string; ai?: string } }>("/me/deliverables/:id/submit", async (request, reply) => {
    const d = await mine(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const raw = formText(request.body?.link).slice(0, 1000);
    const link = safeUrl(raw);
    if (raw && !link) return reply.redirect(`/me/deliverables/${d.id}?msg=${encodeURIComponent("The link has to start with https:// (Frame.io, Google Drive, Dropbox…).")}`);
    const note = formText(request.body?.note).slice(0, 2000);
    if (!link && !note) return reply.redirect(`/me/deliverables/${d.id}?msg=${encodeURIComponent("Add a link to your work, or a note.")}`);
    // Bits: the format is checked as it's handed in (exact words, panels); AI imagery can't be handed in at all.
    const check = isBitsChannel(d.channel) ? bitsCheck({ script: String(request.body?.script ?? "").slice(0, 20_000), panels: /^\d{1,3}$/.test(request.body?.panels ?? "") ? Number(request.body?.panels) : null, aiImagery: request.body?.ai === "1" }) : null;
    if (check?.blocking) return reply.redirect(`/me/deliverables/${d.id}?msg=${encodeURIComponent(check.problems.find((p) => p.includes("AI imagery"))!)}`);
    const body = d.kind === "script" || d.kind === "short" ? String(request.body?.script ?? "").slice(0, 100_000) : "";
    const r = await submitVersion(d.id, { link, note, by: request.principal?.label ?? "", body, ...(check ? { checks: { bits: check } } : {}) });
    const flagged = check?.problems.length ? ` Format: ${check.problems.join(" ")}` : "";
    return reply.redirect(`/me/deliverables/${d.id}?msg=${encodeURIComponent(r.ok ? `Version ${r.version} handed in. You'll see the feedback here.${flagged}` : r.reason)}`);
  });

  app.post<{ Params: { id: string }; Body: { date?: string; time?: string; reason?: string } }>("/me/deliverables/:id/extension", async (request, reply) => {
    const d = await mine(request, formId(request.params.id));
    if (!d) return notFound(reply);
    const date = safeDate(request.body?.date);
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(request.body?.time ?? "") ? String(request.body?.time) : "18:00";
    const at = date ? instantIn(date, time, ORG_TZ) : null;
    if (!at) return reply.redirect(`/me/deliverables/${d.id}?msg=${encodeURIComponent("Pick the date you need.")}`);
    const problem = await requestExtension(d.id, { requestedDue: at, reason: formText(request.body?.reason).slice(0, 1000), by: request.principal?.label ?? "" });
    return reply.redirect(`/me/deliverables/${d.id}?msg=${encodeURIComponent(problem ?? "Asked. The manager will answer here.")}`);
  });
}
