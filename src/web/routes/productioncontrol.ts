/** Production Control (pages/productioncontrol.ts) and each video's stages. */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { loadLifecycle, loadOne, scriptReview, setMilestone, setScriptReviewStage } from "../../db/lifecycle.js";
import { ORG_TZ, dateIn, instantIn, shiftDate } from "../../parse/derive.js";
import { formId, formText, safeDate } from "../http.js";
import { renderControl, renderVideoStages, type ControlFilters, type ControlView } from "../pages/productioncontrol.js";
import { productionView } from "../productiondata.js";
import { shell } from "../shell.js";
import { BOARD_COLUMNS } from "../lifecycle.js";

const VIEWS: ControlView[] = ["timeline", "kanban", "coverage", "bottlenecks"];

export function registerProductionControl(app: FastifyInstance): void {
  app.get<{ Querystring: Record<string, string | undefined> }>("/production/control", async (request, reply) => {
    const q = request.query;
    const today = dateIn(ORG_TZ);
    const from = safeDate(q.from) ?? shiftDate(today, -7);
    let to = safeDate(q.to) ?? shiftDate(today, 28);
    if (to < from) to = from;
    if (Date.parse(to) - Date.parse(from) > 180 * 86_400_000) to = shiftDate(from, 180);
    const f: ControlFilters = {
      view: VIEWS.includes(q.view as ControlView) ? (q.view as ControlView) : "timeline",
      channel: formText(q.channel).slice(0, 80), category: formText(q.category).slice(0, 20), assignee: formText(q.assignee).slice(0, 60), from, to,
      column: BOARD_COLUMNS.some((c) => c.id === q.column) ? String(q.column) : "",
    };
    const [list, view] = hasDatabase
      ? await Promise.all([loadLifecycle({ from, to, channel: f.channel || undefined, category: f.category || undefined, assignee: f.assignee || undefined, channels: request.principal?.channels ?? null }), f.view === "coverage" && request.principal?.channels == null ? productionView() : Promise.resolve(null)])
      : [[], null];
    const channels = (view?.plan.channels ?? []).filter((c) => !request.principal?.channels || request.principal.channels.includes(c.channel));
    return reply.type("text/html").send(renderControl(await shell("control"), list, { ...f, only: request.principal?.channels ?? null }, channels));
  });

  app.get<{ Params: { id: string }; Querystring: { saved?: string } }>("/production/video/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const r = id && hasDatabase ? await loadOne(id) : null;
    if (!r || (request.principal?.channels && !request.principal.channels.includes(r.channel ?? ""))) return reply.code(404).type("text/html").send((await import("../page.js")).renderError(404));
    return reply.type("text/html").send(renderVideoStages(await shell("control"), r, await scriptReview(r.id), formText(request.query.saved).slice(0, 120)));
  });

  app.post<{ Params: { id: string }; Body: { milestone?: string; state?: string; assignee?: string; due?: string; note?: string } }>("/production/video/:id/stage", async (request, reply) => {
    const id = formId(request.params.id);
    const b = request.body ?? {};
    const due = safeDate(b.due);
    const ok = id && hasDatabase ? await setMilestone(id, formText(b.milestone), { state: formText(b.state), assignee: formText(b.assignee) || null, dueAt: due ? instantIn(due, "23:59", ORG_TZ) : null, note: formText(b.note) }, request.principal?.label ?? "owner") : false;
    return reply.redirect(`/production/video/${id ?? 0}?saved=${encodeURIComponent(ok ? "Stage saved." : "That stage or state isn't one the board knows.")}`);
  });

  app.post<{ Params: { id: string }; Body: { stage?: string; state?: string; note?: string } }>("/production/video/:id/review", async (request, reply) => {
    const id = formId(request.params.id);
    const ok = id && hasDatabase ? await setScriptReviewStage(id, formText(request.body?.stage), formText(request.body?.state), formText(request.body?.note), request.principal?.label ?? "owner") : false;
    return reply.redirect(`/production/video/${id ?? 0}?saved=${encodeURIComponent(ok ? "Review stage saved." : "Couldn't save that.")}#script`);
  });
}
