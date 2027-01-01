/** Automation rules (pages/rules.ts), under /automation: automation.manage only. */
import type { FastifyInstance } from "fastify";
import { isTrigger, thresholdOf } from "../../automation/rules.js";
import type { Permission } from "../../auth/permissions.js";
import { hasDatabase } from "../../config.js";
import { createRule, listRules, recentRuns, updateRule } from "../../db/rules.js";
import { formId, formText } from "../http.js";
import { renderRules } from "../pages/rules.js";
import { shell } from "../shell.js";

export function registerRules(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string } }>("/automation/rules", async (request, reply) => {
    const [rules, runs] = hasDatabase ? await Promise.all([listRules(), recentRuns()]) : [[], []];
    return reply.type("text/html").send(renderRules(await shell("automation"), rules, runs, formText(request.query.msg).slice(0, 200)));
  });
  app.post<{ Body: Record<string, string | undefined> }>("/automation/rules", async (request, reply) => {
    const b = request.body ?? {};
    if (!isTrigger(b.trigger) || !hasDatabase) return reply.redirect("/automation/rules?msg=Choose+a+trigger.");
    const r = await createRule({ name: formText(b.name).slice(0, 80), trigger: b.trigger, threshold: thresholdOf(b.trigger, b.threshold), notify: formText(b.notify) as Permission, by: request.principal?.label ?? "owner" });
    return reply.redirect(`/automation/rules?msg=${encodeURIComponent(typeof r === "string" ? r : "Rule added. It's off and in dry run until you turn it on.")}`);
  });
  app.post<{ Params: { id: string }; Body: { enabled?: string; dryRun?: string } }>("/automation/rules/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const b = request.body ?? {};
    const ok = id && hasDatabase ? await updateRule(id, { enabled: b.enabled === undefined ? undefined : b.enabled === "1", dryRun: b.dryRun === undefined ? undefined : b.dryRun === "1" }) : false;
    return reply.redirect(`/automation/rules?msg=${encodeURIComponent(ok ? "Saved." : "That rule is gone.")}`);
  });
}
