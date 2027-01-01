/** System health and data quality (pages/system.ts). Read-only; people who manage integrations. */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { qualityChecks, systemHealth } from "../../db/quality.js";
import { renderSystem } from "../pages/system.js";
import { shell } from "../shell.js";

export function registerSystem(app: FastifyInstance): void {
  app.get("/integrations/system", async (_request, reply) => {
    if (!hasDatabase) return reply.redirect("/integrations");
    const [h, checks] = await Promise.all([systemHealth(), qualityChecks()]);
    return reply.type("text/html").header("Cache-Control", "private, no-store").send(renderSystem(await shell("system"), h, checks));
  });
}
