/** Production Control (pages/productioncontrol.ts) and each video's stages. */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { loadLifecycle, setMilestone, setScriptReviewStage, type LifecycleRecord } from "../../db/lifecycle.js";
import { openDeliverables, turnaroundSamples } from "../../db/blockers.js";
import { listNarrators } from "../../db/narration.js";
import { channelScope } from "../../auth/scope.js";
import { CHANNELS } from "../../catalog.js";
import { DELIVERABLE_KINDS } from "../../production/deliverables.js";
import { consolidate, deliverableIssues, lifecycleIssues, planIssues, turnaround, type Finding, type TurnaroundRow } from "../../production/blockers.js";
import { VO_BUFFER_DAYS } from "../../parse/derive.js";
import { ORG_TZ, dateIn, instantIn, shiftDate } from "../../parse/derive.js";
import { formId, formText, safeDate } from "../http.js";
import { renderControl, type ControlFilters, type ControlView } from "../pages/productioncontrol.js";
import { assumedTurnaround, productionView, type ProductionView } from "../productiondata.js";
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
    const unrestricted = request.principal?.channels == null;
    const [list, view] = hasDatabase
      ? await Promise.all([loadLifecycle({ from, to, channel: f.channel || undefined, category: f.category || undefined, assignee: f.assignee || undefined, channels: request.principal?.channels ?? null }), (f.view === "coverage" || f.view === "bottlenecks") && unrestricted ? productionView() : Promise.resolve(null)])
      : [[], null];
    const channels = (view?.plan.channels ?? []).filter((c) => !request.principal?.channels || request.principal.channels.includes(c.channel));
    const gaps = f.view === "bottlenecks" && hasDatabase ? await gapList(request.principal?.channels ?? null, list, view, f, today) : null;
    return reply.type("text/html").send(renderControl(await shell("control"), list, { ...f, only: request.principal?.channels ?? null }, channels, gaps));
  });

  // The video's page itself is in routes/deliverables.ts (it shows the video's deliverables too).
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

/**
 * The consolidated gap list (HQ 4.0 Phase B): the production plan (whole
 * studio, so only for an account that sees every channel), open deliverables
 * and each video's lifecycle, merged to one finding per video or empty
 * upload; and measured turnaround beside what the plan assumes.
 */
async function gapList(only: string[] | null, list: LifecycleRecord[], view: ProductionView | null, f: ControlFilters, today: string): Promise<{ findings: Finding[]; turnaround: TurnaroundRow[]; planIncluded: boolean }> {
  const scope = channelScope({ channels: only });
  const [open, samples, narrators] = await Promise.all([
    openDeliverables(scope).catch((err) => (console.error("[production] reading open deliverables failed:", err), [])),
    turnaroundSamples(scope).catch((err) => (console.error("[production] reading turnaround failed:", err), [])),
    listNarrators().catch(() => []),
  ]);
  const fromPlan = view ? planIssues(view.plan) : [];
  const covered = new Set(fromPlan.map((i) => i.key));
  const issues = [
    ...fromPlan,
    ...deliverableIssues(open, today),
    ...lifecycleIssues(list.map((r) => ({ id: r.id, title: `${r.code ? `${r.code} · ` : ""}${r.title ?? "Untitled"}`, channel: r.channel ?? "", air: r.air, noScript: r.facts.noScript, views: r.views })), today, (d) => dateIn(ORG_TZ, d), covered),
  ];
  const category = (ch: string) => CHANNELS.find((c) => c.name === ch)?.category;
  const findings = consolidate(issues.filter((i) => (!only || only.includes(i.channel)) && (!f.channel || i.channel === f.channel) && (!f.category || category(i.channel) === f.category)));
  const assumptions = {
    voiceover: { days: assumedTurnaround(narrators), from: "narrator turnaround when a channel's narrator has none set" },
    first_cut: { days: VO_BUFFER_DAYS, from: "the editor's window: the VO is due this long before the upload" },
  };
  return { findings, turnaround: turnaround(samples, assumptions, DELIVERABLE_KINDS), planIncluded: view !== null };
}
