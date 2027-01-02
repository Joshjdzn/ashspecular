/**
 * Publications: the review queue and history of upload matches
 * (db/publications.ts), with confirm, reject and Undo. POST only for changes.
 */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { confirmReview, listMatchHistory, listReviewQueue, rejectReview, undoMatch } from "../../db/publications.js";
import { currentContext } from "../../context.js";
import { formId, formText } from "../http.js";
import { renderPublications } from "../pages/publications.js";
import { shell } from "../shell.js";

const who = () => currentContext().actor.label || "owner";
const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;

export function registerPublications(app: FastifyInstance): void {
  app.get<{ Querystring: { before?: string; done?: string } }>("/publications", async (request, reply) => {
    const before = formId(request.query.before) ?? undefined;
    const [queue, history] = hasDatabase ? await Promise.all([listReviewQueue(), listMatchHistory({ before, limit: 50 })]) : [[], []];
    const flash = ({ confirmed: "Marked uploaded.", rejected: "Kept open. You won't be asked about that upload again.", undone: "Undone: the video is back as it was." } as Record<string, string>)[request.query.done ?? ""];
    return reply.type("text/html").send(renderPublications(await shell("publications"), queue, history, { next: history.length === 50 ? history.at(-1)!.id : undefined, flash }));
  });
  app.post<{ Params: { id: string }; Body: { video?: string } }>("/publications/:id/confirm", async (request, reply) => {
    const id = formId(request.params.id);
    const video = formText(request.body?.video).slice(0, 20);
    if (id && hasDatabase) await confirmReview(id, who(), VIDEO_ID.test(video) ? video : undefined);
    return reply.redirect("/publications?done=confirmed");
  });
  app.post<{ Params: { id: string } }>("/publications/:id/reject", async (request, reply) => {
    const id = formId(request.params.id);
    if (id && hasDatabase) await rejectReview(id, who());
    return reply.redirect("/publications?done=rejected");
  });
  app.post<{ Params: { id: string } }>("/publications/:id/undo", async (request, reply) => {
    const id = formId(request.params.id);
    if (id && hasDatabase) await undoMatch(id, who());
    return reply.redirect("/publications?done=undone");
  });
}
