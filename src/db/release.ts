/**
 * Which environment this process is, and what a start is allowed to do to the
 * database in it.
 *
 *   production  APP_ENV=production, or Railway's production environment, or
 *               NODE_ENV=production. A start only CHECKS the schema: pending
 *               migrations stop it with instructions, nothing is applied.
 *               Migrations run by `npm run migrate` after the backup gate
 *               (DEPLOYMENT.md), or at start only with MIGRATE_ON_START=true.
 *   staging     APP_ENV=staging. Same as production (it rehearses it).
 *   local/test  Anything else. A start applies pending migrations itself,
 *               as it always has, so `npm run web` keeps working.
 *
 * Commands that change data (migrate, repair, restore) call assertSafeTarget()
 * first, so a laptop with a production DATABASE_URL in its shell can't change
 * production by accident.
 */
import { compareHistory, historyProblem, migrate, readMigrationFiles, type MigrationStatus } from "./migrate.js";
import { pool } from "./pool.js";

export type AppEnv = "production" | "staging" | "local" | "test";

export function appEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  const explicit = env.APP_ENV?.trim().toLowerCase();
  if (explicit === "production" || explicit === "staging" || explicit === "local" || explicit === "test") return explicit;
  const railway = env.RAILWAY_ENVIRONMENT_NAME?.trim().toLowerCase() ?? env.RAILWAY_ENVIRONMENT?.trim().toLowerCase();
  if (railway) return railway === "production" ? "production" : "staging";
  if (env.NODE_ENV?.trim().toLowerCase() === "production") return "production";
  return "local";
}

export const isProtectedEnv = (e: AppEnv) => e === "production" || e === "staging";

/** The database's host, "" for a Unix socket. */
export function databaseHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}

export const isLocalHost = (host: string) => host === "" || host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");

export function databaseName(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

/**
 * Why `purpose` must not run against this database from this process, or null.
 * Production needs CONFIRM_PRODUCTION set to the database's name; a remote
 * database from a non-production process needs ALLOW_REMOTE_DATABASE=1.
 */
export function unsafeTargetReason(purpose: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const url = env.DATABASE_URL?.trim() ?? "";
  if (!url) return `${purpose}: DATABASE_URL isn't set.`;
  const e = appEnv(env);
  const name = databaseName(url);
  if (isProtectedEnv(e)) {
    if ((env.CONFIRM_PRODUCTION?.trim() ?? "") !== name) {
      return `${purpose} would change the ${e} database "${name}". Take and verify a backup first (npm run backup, npm run backup:verify), then run again with CONFIRM_PRODUCTION=${name}.`;
    }
    return null;
  }
  if (!isLocalHost(databaseHost(url)) && env.ALLOW_REMOTE_DATABASE?.trim() !== "1") {
    return `${purpose}: DATABASE_URL points at a remote host (${databaseHost(url)}) but this isn't a production or staging process. If that's deliberate (a rehearsal copy), set ALLOW_REMOTE_DATABASE=1.`;
  }
  return null;
}

export function assertSafeTarget(purpose: string): void {
  const why = unsafeTargetReason(purpose);
  if (why) {
    console.error(`[release] ${why}`);
    process.exit(2);
  }
}

export interface StartDecision {
  action: "ok" | "migrate" | "refuse";
  message: string;
  status: MigrationStatus;
}

/** What a start should do about the schema, given where it stands. Pure, for tests. */
export function startDecision(status: MigrationStatus, env: NodeJS.ProcessEnv = process.env): StartDecision {
  const problem = historyProblem(status);
  if (problem) return { action: "refuse", message: problem, status };
  if (!status.pending.length) return { action: "ok", message: `schema current (${status.applied.length} migrations)`, status };
  const e = appEnv(env);
  const auto = isProtectedEnv(e) ? /^(1|true|yes)$/i.test(env.MIGRATE_ON_START?.trim() ?? "") : env.MIGRATE_ON_START?.trim().toLowerCase() !== "false";
  if (auto) return { action: "migrate", message: `${status.pending.length} pending migration(s) applied at start (${e})`, status };
  return {
    action: "refuse",
    message: `${status.pending.length} migration(s) are pending (${status.pending.join(", ")}) and this ${e} start doesn't apply them. Follow the release steps in DEPLOYMENT.md: back up, verify, then CONFIRM_PRODUCTION=<db> npm run migrate, then start.`,
    status,
  };
}

/** Bring the schema to where the code needs it, or stop with a plain reason. */
export async function ensureSchema(): Promise<void> {
  const files = await readMigrationFiles();
  const exists = await pool.query("SELECT to_regclass('public.schema_migrations') AS t");
  const applied = exists.rows[0]?.t
    ? (await pool.query("SELECT name, applied_at, " + ((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='schema_migrations' AND column_name='checksum'")).rows.length ? "checksum" : "NULL AS checksum") + " FROM schema_migrations")).rows.map((r) => ({ name: String(r.name), appliedAt: r.applied_at as Date, checksum: r.checksum ? String(r.checksum) : null }))
    : [];
  const decision = startDecision(compareHistory(files, applied));
  if (decision.action === "refuse") throw new SchemaNotReadyError(decision.message);
  if (decision.action === "migrate") await migrate({ by: `start (${appEnv()})` });
  else console.log(`[release] ${decision.message}`);
}

export class SchemaNotReadyError extends Error {
  override name = "SchemaNotReadyError";
}
