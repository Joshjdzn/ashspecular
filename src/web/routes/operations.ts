/**
 * Operations pages: /audit (with Undo where a change is reversible),
 * /automation (pause, resume, run now, dry run, thresholds), /integrations,
 * and /settings/data (backup and recovery status, never backup contents).
 * Permissions per path are in auth/permissions.ts.
 */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { listAudit, audit as record } from "../../db/audit.js";
import { pool } from "../../db/pool.js";
import { undoMatch } from "../../db/publications.js";
import { restoreVoided } from "../../db/finvoid.js";
import { historyProblem, migrationStatus } from "../../db/migrate.js";
import { appEnv } from "../../db/release.js";
import { SEALED_LOCATIONS, dataKeys, formatOf, openValue } from "../../db/crypto.js";
import { jobDef, jobRuns, jobStatuses, registeredWork, runJob, setAlertThreshold, setPaused } from "../../jobs/runner.js";
import { formId, formText, safeDate } from "../http.js";
import { integrationHealth } from "../integrations.js";
import { renderAudit, renderAutomation, renderIntegrations, renderRecovery } from "../pages/operations.js";
import { shell } from "../shell.js";

/** Audit actions that can be reversed from the explorer, and how. */
const UNDO: Record<string, (after: Record<string, unknown>, by: string) => Promise<unknown>> = {
  "publication.matched": (a, by) => undoMatch(Number(a.matchId), by, "undone from the audit trail"),
  "finance.expense.voided": (a, by) => restoreVoided(Number(a.voidedId), by),
  "finance.income.voided": (a, by) => restoreVoided(Number(a.voidedId), by),
  "finance.recurring.voided": (a, by) => restoreVoided(Number(a.voidedId), by),
  "finance.attachment.voided": (a, by) => restoreVoided(Number(a.voidedId), by),
};

export function registerOperations(app: FastifyInstance): void {
  app.get<{ Querystring: Record<string, string | undefined> }>("/audit", async (request, reply) => {
    const q = request.query;
    const f = { q: formText(q.q).slice(0, 80), actorType: formText(q.actorType), entityType: formText(q.entityType).slice(0, 60), action: formText(q.action).slice(0, 80), since: safeDate(q.since) ?? "", until: safeDate(q.until) ?? "" };
    const rows = hasDatabase ? await listAudit({ ...f, since: f.since || undefined, until: f.until || undefined, before: formId(q.before) ?? undefined, limit: 50 }) : [];
    const undoable = new Set(rows.filter((r) => UNDO[r.action] && !r.reversedBy && r.result === "ok").map((r) => r.id));
    return reply.type("text/html").send(renderAudit(await shell("audit"), rows, f, rows.length === 50 ? rows.at(-1)!.id : null, undoable));
  });

  app.post<{ Params: { id: string } }>("/audit/:id/undo", async (request, reply) => {
    const id = formId(request.params.id);
    if (!id || !hasDatabase) return reply.redirect("/audit");
    const { rows } = await pool.query("SELECT action, after, (SELECT 1 FROM audit_events r WHERE r.reverses_id = a.id LIMIT 1) AS done FROM audit_events a WHERE id = $1", [id]);
    const row = rows[0];
    const undo = row && !row.done ? UNDO[String(row.action)] : undefined;
    if (undo) {
      const by = request.principal?.label ?? "owner";
      await undo((row.after ?? {}) as Record<string, unknown>, by);
      await record({ action: `${row.action}.reversed`, entityType: "audit", entityId: id, reversesId: id, reason: "Undo from the audit trail" });
    }
    return reply.redirect("/audit");
  });

  app.get<{ Querystring: { msg?: string } }>("/automation", async (request, reply) => {
    const [jobs, runs] = await Promise.all([jobStatuses(), jobRuns(null, 40)]);
    return reply.type("text/html").send(renderAutomation(await shell("automation"), jobs, runs, formText(request.query.msg).slice(0, 200)));
  });
  app.post<{ Params: { name: string; op: string }; Body: { n?: string } }>("/automation/:name/:op", async (request, reply) => {
    const def = jobDef(request.params.name);
    const by = request.principal?.label ?? "owner";
    const back = (msg: string) => reply.redirect(`/automation?msg=${encodeURIComponent(msg)}#${def?.name ?? ""}`);
    if (!def) return back("No such automation.");
    const op = request.params.op;
    if (op === "pause" || op === "resume") {
      await setPaused(def.name, op === "pause", by);
      await record({ action: `automation.${op}d`, entityType: "job", entityId: def.name });
      return back(`${def.label} ${op === "pause" ? "paused" : "resumed"}.`);
    }
    if (op === "threshold") {
      const n = Number(request.body?.n);
      if (!Number.isInteger(n) || n < 1 || n > 50) return back("Choose 1 to 50 failures.");
      await setAlertThreshold(def.name, n);
      return back(`${def.label} alerts after ${n} failure${n === 1 ? "" : "s"} in a row.`);
    }
    if (op === "run" || op === "dry-run") {
      if (op === "dry-run" && !def.dryRun) return back("This automation has no dry run.");
      const work = registeredWork(def.name);
      if (!work) return back(`${def.label} isn't scheduled in this process (it runs with the ${def.effects.includes("external-write") ? "bot" : "board"} half).`);
      const r = await runJob(def.name, work, { trigger: op === "dry-run" ? "dry-run" : "manual", actor: by });
      await record({ action: `automation.${op === "run" ? "run" : "dry-run"}`, entityType: "job", entityId: def.name, after: { status: r.status }, result: op === "dry-run" ? "dry-run" : r.status === "failed" ? "failed" : "ok" });
      return back(`${def.label}: ${r.status}${r.summary ? ` — ${r.summary}` : ""}${r.error ? ` — ${r.error}` : ""}`);
    }
    return back("Unknown action.");
  });

  app.get("/integrations", async (_request, reply) => reply.type("text/html").send(renderIntegrations(await shell("integrations"), hasDatabase ? await integrationHealth() : [])));

  app.get("/settings/data", async (_request, reply) => {
    const runs = hasDatabase ? (await pool.query("SELECT kind, ok, started_at, label, file_name, schema_last, encrypted, operator FROM backup_runs ORDER BY started_at DESC LIMIT 20").catch(() => ({ rows: [] as Array<Record<string, unknown>> }))).rows : [];
    const status = hasDatabase ? await migrationStatus().catch(() => null) : null;
    const sealed: string[] = [];
    if (hasDatabase) for (const loc of SEALED_LOCATIONS) {
      const { rows } = await pool.query(`SELECT ${loc.column} AS v FROM ${loc.table} WHERE ${loc.where}`).catch(() => ({ rows: [] as Array<{ v: string }> }));
      sealed.push(...rows.map((r) => String(r.v)));
    }
    const byFormat: Record<string, number> = {};
    for (const s of sealed) { const f = formatOf(s); const k = f.kind === "v2" ? `v2:${f.keyId}` : "legacy"; byFormat[k] = (byFormat[k] ?? 0) + 1; }
    return reply.type("text/html").send(renderRecovery(await shell("settings"), {
      runs: runs.map((r) => ({ kind: String(r.kind), ok: Boolean(r.ok), startedAt: r.started_at as Date, label: String(r.label ?? ""), fileName: (r.file_name as string) ?? null, schemaLast: (r.schema_last as string) ?? null, encrypted: Boolean(r.encrypted), operator: String(r.operator ?? "") })),
      migrations: { applied: status?.applied.length ?? 0, pending: status?.pending ?? [], problem: status ? historyProblem(status) : "can't read the schema", last: status?.applied.at(-1)?.name ?? null },
      encryption: { currentKey: dataKeys().current?.id ?? null, values: sealed.length, byFormat, unreadable: sealed.filter((s) => openValue(s) === null).length },
      env: appEnv(),
    }));
  });
}
