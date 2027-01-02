/** The Executive Command Centre (src/web/executive.ts for the numbers). */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { executive, visibleTo } from "../executive.js";
import { renderExecutive } from "../pages/executive.js";
import { shell } from "../shell.js";

export function registerExecutive(app: FastifyInstance): void {
  app.get("/executive", async (request, reply) => {
    const s = await shell("executive");
    const canFinance = request.principal?.permissions.has("finance.view") ?? true;
    const x = hasDatabase
      ? await executive(new Date(), { finance: canFinance })
      : { today: "", finance: null, financeHidden: !canFinance, health: [], decisions: [], automation: { ok: 0, failing: 0, paused: 0, neverRun: 0, names: [] }, production: { activeChannels: 0, upcoming7: 0, overdue: 0, onTime: null, coveredDays: null } };
    // Only the decisions whose module this person can open (S03-F06).
    if (request.principal) x.decisions = x.decisions.filter(visibleTo(request.principal));
    return reply.type("text/html").send(renderExecutive(s, x));
  });
}
