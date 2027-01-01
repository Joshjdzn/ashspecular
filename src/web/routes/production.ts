/**
 * The production plan's pages: /production (the whole queue, the coverage
 * timeline, each channel's lead time, the margin) and Assign, which puts the
 * next video on the board from the queue.
 */
import type { FastifyInstance } from "fastify";
import { CHANNELS } from "../../catalog.js";
import { assignEditor, assignFromBoard, saveAssignMargin } from "../../db/production.js";
import { safeUrl } from "../html.js";
import { formId, formText, localPath, safeDate } from "../http.js";
import { forgetGaps, shell } from "../shell.js";
import { checkTitle, productionView } from "../productiondata.js";
import { renderAssign, renderProduction, titleResults } from "../pages/production.js";

/** Channels a video can be assigned to: the long-form ones that aren't daily batches. */
const assignable = () => CHANNELS.filter((c) => !c.recurring).map((c) => c.name);

export function registerProduction(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string } }>("/production", async (request, reply) => {
    const [s, v] = await Promise.all([shell("dashboard"), productionView().catch((err) => (console.error("[production] plan failed:", err), null))]);
    return reply.type("text/html").send(renderProduction(s, v, formText(request.query.msg).slice(0, 300)));
  });

  // The title check, as you type: the results alone (the dashboard's search bar puts them in place).
  app.get<{ Querystring: { q?: string; channel?: string } }>("/titlecheck", async (request, reply) => {
    const q = formText(request.query.q).slice(0, 200);
    const channel = CHANNELS.find((c) => c.name === formText(request.query.channel))?.name ?? null;
    const found = q ? await checkTitle(q, channel).catch((err) => (console.error("[titlecheck] failed:", err), null)) : null;
    return reply.type("text/html").send(found ? titleResults(q, found.matches, found.checked) : q ? `<p class="tcverdict">The check couldn't run just now. Try again in a moment.</p>` : "");
  });

  // Assign video: a video whose VO is in (recorded, or the narrator's submitted or approved) goes to an editor; it leaves the queue and To assign.
  // Before its VO is in it's refused, whatever sent it.
  app.post<{ Params: { id: string }; Body: { editor?: string; back?: string } }>("/assign-video/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const editor = formText(request.body?.editor).slice(0, 80);
    const back = localPath(request.body?.back, "/#queue");
    // Refused (its VO isn't in): back to the page, which now shows it waiting on the VO.
    if (id && editor && !(await assignEditor(id, editor))) console.log(`[production] video ${id} wasn't given to ${editor}: its VO isn't in yet`);
    return reply.redirect(back);
  });

  app.post<{ Body: { margin?: string } }>("/production/margin", async (request, reply) => {
    const ok = await saveAssignMargin(Number(formText(request.body?.margin)));
    return reply.redirect(`/production?msg=${encodeURIComponent(ok ? "Margin saved: the queue's recommended days are worked out again." : "That margin is out of range.")}#how`);
  });

  app.get<{ Querystring: { channel?: string; date?: string; code?: string } }>("/assign", async (request, reply) => {
    const channels = assignable();
    const channel = channels.find((c) => c === formText(request.query.channel)) ?? "";
    const date = safeDate(request.query.date) ?? "";
    const [s, v] = await Promise.all([shell("dashboard"), productionView().catch((err) => (console.error("[production] plan failed:", err), null))]);
    const slot = v?.plan.channels.find((c) => c.channel === channel)?.slots.find((x) => x.date === date) ?? null;
    return reply.type("text/html").send(
      renderAssign(s, { channels, channel, date, code: formText(request.query.code).slice(0, 40) || slot?.code || "", title: "", assignee: "", scriptUrl: "", note: "", error: "", slot }),
    );
  });

  app.post<{ Body: Record<string, string | undefined> }>("/assign", async (request, reply) => {
    const b = request.body ?? {};
    const channels = assignable();
    const f = {
      channels,
      channel: channels.find((c) => c === formText(b.channel)) ?? "",
      date: safeDate(b.date) ?? "",
      code: formText(b.code).slice(0, 40).toUpperCase(),
      title: formText(b.title).slice(0, 200),
      assignee: formText(b.assignee).slice(0, 80),
      scriptUrl: formText(b.script).slice(0, 500),
      note: formText(b.note).slice(0, 1000),
      error: "",
      slot: null,
    };
    const script = f.scriptUrl ? safeUrl(f.scriptUrl) : "";
    const error = !f.channel ? "Pick the channel." : !f.date ? "Give it a real upload day." : !f.title ? "Give it a title." : f.scriptUrl && !script ? "The script link needs to be a web address (https://…)." : "";
    if (error) return reply.type("text/html").send(renderAssign(await shell("dashboard"), { ...f, error }));
    const id = await assignFromBoard({ channel: f.channel, airDate: f.date, title: f.title, code: f.code || null, assignee: f.assignee || null, scriptUrl: script || null, note: f.note || null });
    forgetGaps();
    return reply.redirect(`/?assigned=${id}#queue`);
  });
}
