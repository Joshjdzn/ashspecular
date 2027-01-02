/**
 * Team (pages/team.ts). Who sees what:
 * - Knowledge: published articles for everyone signed in ("everyone") or
 *   managers; writing needs people.manage.
 * - Goals: production.view to look, people.manage to set.
 * - Delivery metrics: people.view. Cases: cases.view (S03-F05). Hiring: people.manage.
 * The route rule is "self" so contractors can read policies; each tab and
 * action checks its own permission here.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasDatabase } from "../../config.js";
import { pool } from "../../db/pool.js";
import { ackCounts, acknowledge, addCandidate, addCaseNote, closeCase, deliveryFacts, goalValues, listArticles, listCandidates, listCases, listGoals, moveCandidate, openCase, saveArticle, saveGoal, updateGoal } from "../../db/team.js";
import { CASE_KINDS, HIRING_STAGES, hiringMoves, workforceMetrics, type HiringStage } from "../../team/rules.js";
import { safeUrl } from "../html.js";
import { formId, formText, safeDate } from "../http.js";
import { ALL_TABS, renderTeam, type TeamTab, type TeamView } from "../pages/team.js";
import { shell } from "../shell.js";

const can = (r: FastifyRequest, perm: string) => Boolean(r.principal?.permissions.has(perm as never));
const unrestricted = (r: FastifyRequest) => r.principal?.channels === null;
function tabsFor(r: FastifyRequest): TeamTab[] {
  return ALL_TABS.filter((t) => t === "knowledge" || (t === "goals" && can(r, "production.view") && unrestricted(r)) || (t === "metrics" && can(r, "people.view") && unrestricted(r)) || (t === "cases" && can(r, "cases.view") && unrestricted(r)) || (t === "hiring" && can(r, "people.manage") && unrestricted(r)));
}
const back = (reply: FastifyReply, tab: TeamTab, msg: string) => reply.redirect(`/team?tab=${tab}&msg=${encodeURIComponent(msg)}`);
const forbid = (reply: FastifyReply) => reply.code(403).type("text/plain").send("You don't have access to this.");

async function directory() {
  const { rows } = await pool.query("SELECT id, display_name FROM people WHERE status = 'active' ORDER BY display_name");
  return rows.map((r) => ({ id: Number(r.id), label: String(r.display_name) }));
}

export function registerTeam(app: FastifyInstance): void {
  app.get<{ Querystring: { tab?: string; msg?: string; edit?: string } }>("/team", async (request, reply) => {
    const tabs = tabsFor(request);
    const tab = (tabs as string[]).includes(request.query.tab ?? "") ? (request.query.tab as TeamTab) : "knowledge";
    const manager = can(request, "people.manage") && unrestricted(request);
    const v: TeamView = { tab, tabs, canManage: manager, msg: formText(request.query.msg).slice(0, 200) };
    if (hasDatabase) {
      if (tab === "knowledge") {
        v.articles = await listArticles({ managers: can(request, "production.view") && unrestricted(request), drafts: manager, accountId: request.principal?.accountId ?? null });
        if (manager) { v.acks = await ackCounts(); v.accounts = Number((await pool.query("SELECT count(*)::int AS n FROM accounts WHERE status = 'active'")).rows[0].n); }
        const e = formId(request.query.edit);
        v.edit = manager && e ? v.articles.find((a) => a.id === e) ?? null : null;
      } else if (tab === "goals") {
        const m = workforceMetrics(await deliveryFacts());
        const timed = m.reduce((n, x) => n + (x.onTimeRate === null ? 0 : 1), 0);
        const rate = timed ? m.filter((x) => x.onTimeRate !== null).reduce((n, x) => n + (x.onTimeRate ?? 0), 0) / timed : null;
        const values = await goalValues(rate);
        v.goals = (await listGoals()).map((g) => ({ ...g, value: g.metric === "manual" ? g.manualValue : values[g.metric] ?? null }));
      } else if (tab === "metrics") {
        const names = new Map((await directory()).map((p) => [p.id, p.label]));
        v.metrics = workforceMetrics(await deliveryFacts()).map((m) => ({ ...m, name: names.get(m.personId) ?? `Person ${m.personId}` }));
      } else if (tab === "cases") {
        [v.cases, v.people] = await Promise.all([listCases(), directory()]);
      } else {
        v.candidates = await listCandidates();
      }
    }
    return reply.type("text/html").header("Cache-Control", "private, no-store").send(renderTeam(await shell("team"), v));
  });

  // Knowledge
  app.post<{ Body: Record<string, string | undefined> }>("/team/knowledge", async (request, reply) => {
    if (!can(request, "people.manage") || !unrestricted(request)) return forbid(reply);
    const b = request.body ?? {};
    const title = formText(b.title).slice(0, 160);
    if (!title) return back(reply, "knowledge", "Give it a title.");
    const id = await saveArticle({ id: formId(b.id), title, body: String(b.body ?? "").slice(0, 20000), kind: ["guide", "policy", "template"].includes(b.kind ?? "") ? String(b.kind) : "guide", audience: b.audience === "managers" ? "managers" : "everyone", published: b.published === "1", by: request.principal?.label ?? "" });
    return back(reply, "knowledge", id ? "Saved." : "That article is gone.");
  });
  app.post<{ Params: { id: string } }>("/team/knowledge/:id/ack", async (request, reply) => {
    const id = formId(request.params.id);
    if (id && request.principal?.accountId && hasDatabase) await acknowledge(id, request.principal.accountId);
    return back(reply, "knowledge", "Thanks — noted that you've read it.");
  });

  // Goals
  app.post<{ Body: Record<string, string | undefined> }>("/team/goals", async (request, reply) => {
    if (!can(request, "people.manage") || !unrestricted(request)) return forbid(reply);
    const b = request.body ?? {};
    const metric = ["monthly_revenue", "uploads_month", "deliverables_on_time", "shorts_ready", "manual"].includes(b.metric ?? "") ? String(b.metric) : "manual";
    const target = Number(b.target);
    if (!formText(b.title) || !Number.isFinite(target) || target < 0 || target > 1e12) return back(reply, "goals", "Give the goal a name and a target.");
    await saveGoal({ title: formText(b.title).slice(0, 160), metric, target, dueDate: safeDate(b.due), owner: formText(b.owner).slice(0, 80) });
    return back(reply, "goals", "Goal added.");
  });
  app.post<{ Params: { id: string }; Body: { status?: string; value?: string } }>("/team/goals/:id", async (request, reply) => {
    if (!can(request, "people.manage") || !unrestricted(request)) return forbid(reply);
    const id = formId(request.params.id);
    if (!id) return back(reply, "goals", "That goal is gone.");
    const status = ["done", "dropped", "active"].includes(request.body?.status ?? "") ? request.body!.status : undefined;
    const value = request.body?.value !== undefined && request.body.value !== "" && Number.isFinite(Number(request.body.value)) ? Math.max(0, Number(request.body.value)) : undefined;
    await updateGoal(id, { status, manualValue: value });
    return back(reply, "goals", "Updated.");
  });

  // Cases (people.manage only)
  app.post<{ Body: Record<string, string | undefined> }>("/team/cases", async (request, reply) => {
    if (!can(request, "cases.view") || !unrestricted(request)) return forbid(reply);
    const b = request.body ?? {};
    const summary = formText(b.summary).slice(0, 4000);
    if (!summary || !(CASE_KINDS as readonly string[]).includes(b.kind ?? "")) return back(reply, "cases", "Say what happened.");
    const personId = formId(b.person);
    await openCase({ personId: personId && (await directory()).some((p) => p.id === personId) ? personId : null, kind: String(b.kind), summary, by: request.principal?.label ?? "" });
    return back(reply, "cases", "Case opened.");
  });
  app.post<{ Params: { id: string }; Body: { note?: string } }>("/team/cases/:id/note", async (request, reply) => {
    if (!can(request, "cases.view") || !unrestricted(request)) return forbid(reply);
    const id = formId(request.params.id);
    const note = formText(request.body?.note).slice(0, 4000);
    if (id && note) await addCaseNote(id, note, request.principal?.label ?? "");
    return back(reply, "cases", "Note added.");
  });
  app.post<{ Params: { id: string }; Body: { outcome?: string; status?: string } }>("/team/cases/:id/close", async (request, reply) => {
    if (!can(request, "cases.view") || !unrestricted(request)) return forbid(reply);
    const id = formId(request.params.id);
    const outcome = formText(request.body?.outcome).slice(0, 1000);
    if (!id || !outcome) return back(reply, "cases", "Write the outcome first.");
    const ok = await closeCase(id, request.body?.status === "withdrawn" ? "withdrawn" : "resolved", outcome, request.principal?.label ?? "");
    return back(reply, "cases", ok ? "Case closed." : "That case was already closed.");
  });

  // Hiring (people.manage only)
  app.post<{ Body: Record<string, string | undefined> }>("/team/hiring", async (request, reply) => {
    if (!can(request, "people.manage") || !unrestricted(request)) return forbid(reply);
    const b = request.body ?? {};
    const name = formText(b.name).slice(0, 120);
    if (!name) return back(reply, "hiring", "Give a name.");
    await addCandidate({ name, role: formText(b.role).slice(0, 80), portfolio: safeUrl(formText(b.portfolio).slice(0, 500)), note: formText(b.note).slice(0, 500), by: request.principal?.label ?? "" });
    return back(reply, "hiring", "Candidate added.");
  });
  app.post<{ Params: { id: string }; Body: { stage?: string } }>("/team/hiring/:id", async (request, reply) => {
    if (!can(request, "people.manage") || !unrestricted(request)) return forbid(reply);
    const id = formId(request.params.id);
    const stage = formText(request.body?.stage) as HiringStage;
    if (!id || !(HIRING_STAGES as readonly string[]).includes(stage)) return back(reply, "hiring", "Unknown stage.");
    const current = (await listCandidates()).find((c) => c.id === id);
    if (!current || !hiringMoves(current.stage as HiringStage).includes(stage)) return back(reply, "hiring", "That move isn't possible.");
    await moveCandidate(id, stage, request.principal?.label ?? "");
    return back(reply, "hiring", "Moved.");
  });
}
