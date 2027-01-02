/**
 * Operations pages: /audit (with Undo where a change is reversible),
 * /automation (pause, resume, run now, dry run, thresholds), /integrations,
 * and /settings/data (Data protection & business continuity: backup status,
 * history, retention, off-site copies, restore tests, manual backups,
 * encrypted downloads and recovery copies — never backup contents on a page).
 * Permissions per path are in auth/permissions.ts.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";
import { RETENTION_BOUNDS, backupDir, catalog, catalogEntry, copyOffsite, protectionAlerts, protectionStatus, recoveryCopy, restoreTest, scheduledBackup, setRetention, testOffsite, withProtectionLock } from "../../ops/protection.js";
import { hasDatabase } from "../../config.js";
import { listAudit, audit as record } from "../../db/audit.js";
import { pool } from "../../db/pool.js";
import { undoMatch } from "../../db/publications.js";
import { restoreVoided } from "../../db/finvoid.js";
import { historyProblem, migrationStatus } from "../../db/migrate.js";
import { appEnv } from "../../db/release.js";
import { SEALED_LOCATIONS, dataKeys, formatOf, openValue } from "../../db/crypto.js";
import { jobDef, jobRuns, jobStatuses, registeredWork, runJob, setAlertThreshold, setPaused } from "../../jobs/runner.js";
import { contentDisposition, formId, formText, safeDate } from "../http.js";
import type { Permission } from "../../auth/permissions.js";
import { integrationHealth } from "../integrations.js";
import { renderAudit, renderAutomation, renderIntegrations, renderRecovery } from "../pages/operations.js";
import { shell } from "../shell.js";

/** Audit actions that can be reversed from the explorer, and how. */
/**
 * Reversible actions, each with the permission the reversal itself needs
 * (S02-F02): seeing the audit trail never lets anyone change finance or
 * publications. A run returns null when there was nothing left to reverse.
 */
const UNDO: Record<string, { perm: Permission; run: (after: Record<string, unknown>, by: string) => Promise<unknown> }> = {
  "publication.matched": { perm: "publications.review", run: (a, by) => undoMatch(Number(a.matchId), by, "undone from the audit trail") },
  "finance.expense.voided": { perm: "finance.edit", run: (a, by) => restoreVoided(Number(a.voidedId), by) },
  "finance.income.voided": { perm: "finance.edit", run: (a, by) => restoreVoided(Number(a.voidedId), by) },
  "finance.recurring.voided": { perm: "finance.edit", run: (a, by) => restoreVoided(Number(a.voidedId), by) },
  "finance.attachment.voided": { perm: "finance.edit", run: (a, by) => restoreVoided(Number(a.voidedId), by) },
};

/** Running these by hand changes another area, so it needs that area's permission as well as automation.manage. */
const RUN_PERMISSION: Record<string, Permission> = {
  "finance-bills": "finance.edit",
  "automation-rules": "automation.manage",
  "narration-assign": "narration.manage",
  "batches-open": "production.edit",
  "my-day-batches": "production.edit",
  "days-off": "production.schedule",
  "hourly-read": "publications.review",
  digest: "settings.manage",
  nudge: "settings.manage",
  "data-backup": "backups.manage",
  "restore-test": "backups.manage",
};

/** Audit entries whose before/after values only some people may read (the entry itself stays listed). */
function detailPermission(entityType: string, action: string): Permission | null {
  if (/^(fin_|finance)/.test(entityType) || action.startsWith("finance.")) return "finance.view";
  if (/^(account|invitation|password_reset|session|secrets)/.test(entityType) || action.startsWith("account.") || action.startsWith("secrets.")) return "security.manage";
  if (entityType.startsWith("eco_") || action.startsWith("ecosystem.")) return "ecosystem.manage";
  if (entityType === "backup" || action.startsWith("backup.")) return "backups.manage";
  return null;
}

export function registerOperations(app: FastifyInstance): void {
  app.get<{ Querystring: Record<string, string | undefined> }>("/audit", async (request, reply) => {
    const q = request.query;
    const f = { q: formText(q.q).slice(0, 80), actorType: formText(q.actorType), entityType: formText(q.entityType).slice(0, 60), action: formText(q.action).slice(0, 80), since: safeDate(q.since) ?? "", until: safeDate(q.until) ?? "" };
    const all = hasDatabase ? await listAudit({ ...f, since: f.since || undefined, until: f.until || undefined, before: formId(q.before) ?? undefined, limit: 50 }) : [];
    const perms = request.principal?.permissions;
    const may = (perm: Permission | null) => !perm || !perms || perms.has(perm);
    // Sensitive before/after values are withheld from people who couldn't see that area (S02-F02).
    const rows = all.map((r) => (may(detailPermission(r.entityType, r.action)) ? r : { ...r, before: null, after: { withheld: "You don't have access to this area's details." } }));
    const undoable = new Set(rows.filter((r) => UNDO[r.action] && may(UNDO[r.action]!.perm) && !r.reversedBy && r.result === "ok").map((r) => r.id));
    return reply.type("text/html").send(renderAudit(await shell("audit"), rows, f, rows.length === 50 ? rows.at(-1)!.id : null, undoable));
  });

  app.post<{ Params: { id: string } }>("/audit/:id/undo", async (request, reply) => {
    const id = formId(request.params.id);
    const back = (msg: string) => reply.redirect(`/audit?msg=${encodeURIComponent(msg)}`);
    if (!id || !hasDatabase) return back("Nothing to undo.");
    const { rows } = await pool.query("SELECT action, after FROM audit_events WHERE id = $1", [id]);
    const spec = rows[0] ? UNDO[String(rows[0].action)] : undefined;
    if (!spec) return back("That change can't be undone here.");
    // The reversal needs the area's own permission, checked here on the server.
    if (request.principal && !request.principal.permissions.has(spec.perm)) {
      await record({ action: "audit.undo.refused", entityType: "audit", entityId: id, reason: `needs ${spec.perm}`, result: "refused" });
      return reply.code(403).type("text/html").send((await import("../page.js")).renderError(403, "Undoing this needs access to that area. Ask the owner if you need it."));
    }
    // One undo at a time per entry: a second click waits, then finds it already done.
    const c = await pool.connect();
    try {
      await c.query("SELECT pg_advisory_lock(hashtext('audit-undo'), $1)", [id]);
      const done = await c.query("SELECT 1 FROM audit_events WHERE reverses_id = $1 AND result = 'ok' LIMIT 1", [id]);
      if (done.rows.length) return back("Already undone.");
      const by = request.principal?.label ?? "owner";
      let result: unknown = null;
      try {
        result = await spec.run((rows[0].after ?? {}) as Record<string, unknown>, by);
      } catch (err) {
        console.error("[audit] undo failed:", err);
      }
      if (!result) {
        await record({ action: `${rows[0].action}.reversed`, entityType: "audit", entityId: id, reversesId: id, reason: "Undo from the audit trail: nothing left to reverse, or it failed", result: "failed" });
        return back("Couldn't undo that: it may already have been reversed elsewhere.");
      }
      await record({ action: `${rows[0].action}.reversed`, entityType: "audit", entityId: id, reversesId: id, reason: "Undo from the audit trail" });
      return back("Undone.");
    } finally {
      await c.query("SELECT pg_advisory_unlock(hashtext('audit-undo'), $1)", [id]).catch(() => undefined);
      c.release();
    }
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
      // Running a job does what the job does: it needs that area's permission too (S02-F12).
      const need = RUN_PERMISSION[def.name];
      if (op === "run" && need && request.principal && !request.principal.permissions.has(need)) return reply.code(403).type("text/html").send((await import("../page.js")).renderError(403, "Running this needs access to the area it changes."));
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

  app.get<{ Querystring: { msg?: string } }>("/settings/data", async (request, reply) => {
    const runs = hasDatabase ? (await pool.query("SELECT kind, ok, started_at, label, file_name, schema_last, encrypted, operator FROM backup_runs ORDER BY started_at DESC LIMIT 20").catch(() => ({ rows: [] as Array<Record<string, unknown>> }))).rows : [];
    const status = hasDatabase ? await migrationStatus().catch(() => null) : null;
    const sealed: string[] = [];
    if (hasDatabase) for (const loc of SEALED_LOCATIONS) {
      if (!(await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2", [loc.table, loc.column])).rows.length) continue;
      const { rows } = await pool.query(`SELECT ${loc.column} AS v FROM ${loc.table} WHERE ${loc.where}`).catch(() => ({ rows: [] as Array<{ v: string }> }));
      sealed.push(...rows.map((r) => String(r.v)));
    }
    const byFormat: Record<string, number> = {};
    for (const s of sealed) { const f = formatOf(s); const k = f.kind === "v2" ? `v2:${f.keyId}` : "legacy"; byFormat[k] = (byFormat[k] ?? 0) + 1; }
    const protection = hasDatabase ? await protectionStatus().catch((err) => (console.error("[protection] status failed:", err), null)) : null;
    const backups = hasDatabase ? await catalog(60).catch(() => []) : [];
    return reply.type("text/html").send(renderRecovery(await shell("settings"), {
      runs: runs.map((r) => ({ kind: String(r.kind), ok: Boolean(r.ok), startedAt: r.started_at as Date, label: String(r.label ?? ""), fileName: (r.file_name as string) ?? null, schemaLast: (r.schema_last as string) ?? null, encrypted: Boolean(r.encrypted), operator: String(r.operator ?? "") })),
      migrations: { applied: status?.applied.length ?? 0, pending: status?.pending ?? [], problem: status ? historyProblem(status) : "can't read the schema", last: status?.applied.at(-1)?.name ?? null },
      encryption: { currentKey: dataKeys().current?.id ?? null, values: sealed.length, byFormat, unreadable: sealed.filter((s) => openValue(s) === null).length },
      env: appEnv(),
      protection,
      alerts: protection ? protectionAlerts(protection) : [],
      backups,
      msg: formText(request.query.msg).slice(0, 300),
    }));
  });

  // ── data protection actions (backups.manage; each POST re-asks for the password within 15 minutes: auth/reauth.ts) ──
  const backToData = (reply: FastifyReply, msg: string) => reply.redirect(`/settings/data?msg=${encodeURIComponent(msg)}`);
  const by = (request: FastifyRequest) => request.principal?.label ?? "owner";
  /** Long work runs after the redirect; its outcome lands in the history (and the log on failure). */
  const inBackground = (label: string, work: () => Promise<unknown>) => void work().catch((err) => console.error(`[protection] ${label} failed:`, err));

  app.post("/settings/data/backup", async (request, reply) => {
    const work = registeredWork("data-backup");
    const who = by(request);
    await record({ action: "backup.manual", entityType: "backup", entityId: "new" });
    inBackground("manual backup", () => work ? runJob("data-backup", work, { trigger: "manual", actor: who }) : scheduledBackup({ actor: who, tier: "manual" }));
    return backToData(reply, "Backup started. It appears in the history when it's done (usually under a minute).");
  });
  app.post("/settings/data/restore-test", async (request, reply) => {
    const work = registeredWork("restore-test");
    const who = by(request);
    await record({ action: "backup.restore_test", entityType: "backup", entityId: "test" });
    inBackground("restore test", () => work ? runJob("restore-test", work, { trigger: "manual", actor: who }) : withProtectionLock(() => restoreTest({ actor: who })));
    return backToData(reply, "Restore test started on a temporary database. The live data isn't touched.");
  });
  app.post("/settings/data/offsite-test", async (request, reply) => {
    const r = await testOffsite(by(request));
    await record({ action: "backup.offsite_test", entityType: "backup", entityId: "storage", result: r.ok ? "ok" : "failed" });
    return backToData(reply, r.ok ? `Off-site storage works: ${r.message}.` : `Off-site storage test failed: ${r.message}`);
  });
  app.post<{ Body: Record<string, string | undefined> }>("/settings/data/retention", async (request, reply) => {
    const raw: Record<string, unknown> = {};
    for (const k of Object.keys(RETENTION_BOUNDS)) raw[k] = formText(request.body?.[k]).slice(0, 6);
    const r = await setRetention(raw, by(request));
    await record({ action: "backup.retention", entityType: "backup", entityId: "retention", after: r });
    return backToData(reply, "Retention saved. Pinned and verified backups are never removed.");
  });
  app.post<{ Body: { confirmed?: string; schedule?: string } }>("/settings/data/railway-volume", async (request, reply) => {
    const on = request.body?.confirmed === "1";
    const value = on ? JSON.stringify({ confirmedAt: new Date().toISOString(), by: by(request), schedule: formText(request.body?.schedule).slice(0, 80) }) : null;
    if (value) await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('railway_volume_backups', $1, false) ON CONFLICT (key) DO UPDATE SET value = $1", [value]);
    else await pool.query("DELETE FROM app_settings WHERE key = 'railway_volume_backups'");
    await record({ action: "backup.railway_volume", entityType: "backup", entityId: "railway", after: { confirmed: on } });
    return backToData(reply, on ? "Noted: Railway's volume backups are on." : "Cleared.");
  });
  app.post<{ Params: { id: string; op: string }; Body: { reason?: string } }>("/settings/data/:id/:op", async (request, reply) => {
    const id = formId(request.params.id);
    const op = request.params.op;
    const e = id ? await catalogEntry(id) : null;
    if (!e) return backToData(reply, "That backup isn't in the catalog.");
    const who = by(request);
    if (op === "pin" || op === "unpin") {
      if (op === "unpin" && e.tier === "pre-migration" && Date.now() - e.createdAt.getTime() < 90 * 86_400_000) return backToData(reply, "Pre-migration backups stay pinned for 90 days.");
      await pool.query("UPDATE backup_catalog SET pinned = $2, pin_reason = $3 WHERE id = $1", [e.id, op === "pin", op === "pin" ? formText(request.body?.reason).slice(0, 120) || `pinned by ${who}` : ""]);
      await record({ action: `backup.${op}`, entityType: "backup", entityId: String(e.id) });
      return backToData(reply, op === "pin" ? "Pinned: retention won't remove it." : "Unpinned: normal retention applies.");
    }
    if (op === "offsite") {
      const r = await copyOffsite(e.id);
      await record({ action: "backup.offsite", entityType: "backup", entityId: String(e.id), result: r.ok ? "ok" : "failed" });
      return backToData(reply, r.ok ? "Copied off-site." : `Not copied: ${r.message}`);
    }
    if (op === "recover") {
      await record({ action: "backup.recovery_copy", entityType: "backup", entityId: String(e.id) });
      inBackground("recovery copy", () => recoveryCopy(e.id, who));
      return backToData(reply, "Restoring into a NEW database on the same server. Its name appears in the history; nothing live changes.");
    }
    if (op === "download") {
      // Only encrypted files leave the server; the key stays with the owner.
      if (!e.encrypted) return backToData(reply, "Only encrypted backups can be downloaded. Set BACKUP_ENCRYPTION_KEY and take a new backup.");
      const path = join(backupDir().dir, e.file);
      if (e.removedAt || !existsSync(path)) return backToData(reply, "That file isn't on this server any more (retention or a redeploy).");
      await record({ action: "backup.download", entityType: "backup", entityId: String(e.id) });
      reply.header("Content-Disposition", contentDisposition("attachment", e.file)).header("Cache-Control", "no-store").type("application/octet-stream");
      return reply.send(createReadStream(path));
    }
    return backToData(reply, "Unknown action.");
  });
}
