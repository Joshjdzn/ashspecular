/**
 * Which environment this process is, and what a start is allowed to do to the
 * database in it.
 *
 *   production  APP_ENV=production, or Railway's production environment, or
 *               NODE_ENV=production. A start only CHECKS the schema: pending
 *               migrations stop it with instructions, nothing is applied.
 *               Migrations run only through the release gate
 *               (`npm run ops -- gate`, then `npm run ops -- release`), which
 *               needs a fresh preservation manifest for this database.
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

/**
 * What a start should do about the schema, given where it stands. Pure, for tests.
 *
 * A start migrates by itself only when nothing suggests the database is
 * protected: a local/test environment, a database on this machine, and no
 * protected marker in the database itself. A remote database or a marked one
 * is treated as protected even if the environment label says "local" (a
 * wrong label must not migrate production). Protected databases are migrated
 * only through the release gate; MIGRATE_ON_START can't force a start to do it.
 */
export function startDecision(status: MigrationStatus, env: NodeJS.ProcessEnv = process.env, db: { marked?: string | null } = {}): StartDecision {
  const problem = historyProblem(status);
  if (problem) return { action: "refuse", message: problem, status };
  if (!status.pending.length) return { action: "ok", message: `schema current (${status.applied.length} migrations)`, status };
  const e = appEnv(env);
  const remote = !isLocalHost(databaseHost(env.DATABASE_URL?.trim() ?? ""));
  const marked = db.marked === "production" || db.marked === "staging";
  const protectedDb = isProtectedEnv(e) || remote || marked;
  // A protected database is migrated only through the release gate (npm run ops -- release), never by a start.
  const auto = protectedDb ? false : env.MIGRATE_ON_START?.trim().toLowerCase() !== "false";
  if (!auto && protectedDb && !isProtectedEnv(e)) {
    return { action: "refuse", message: `${status.pending.length} migration(s) are pending and this database is ${marked ? `marked ${db.marked}` : `on a remote host (${databaseHost(env.DATABASE_URL ?? "")})`}: a start won't migrate it whatever APP_ENV says. Use the release steps in DEPLOYMENT.md.`, status };
  }
  if (auto) return { action: "migrate", message: `${status.pending.length} pending migration(s) applied at start (${e})`, status };
  return {
    action: "refuse",
    message: `${status.pending.length} migration(s) are pending (${status.pending.join(", ")}) and this ${e} start doesn't apply them. Follow the release steps in DEPLOYMENT.md: npm run ops -- gate (backup, rehearse, migrate a copy, check), then npm run ops -- release --manifest, then deploy.`,
    status,
  };
}

/** Bring the schema to where the code needs it, or stop with a plain reason. */
export async function ensureSchema(): Promise<void> {
  // A guarded migration that stopped part-way may have left the database read only: undo that first.
  const protection = await import("../ops/protection.js");
  await protection.recoverDrain().catch((err) => console.error("[release] couldn't check for a leftover drain:", err));
  const files = await readMigrationFiles();
  const exists = await pool.query("SELECT to_regclass('public.schema_migrations') AS t");
  const applied = exists.rows[0]?.t
    ? (await pool.query("SELECT name, applied_at, " + ((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='schema_migrations' AND column_name='checksum'")).rows.length ? "checksum" : "NULL AS checksum") + " FROM schema_migrations")).rows.map((r) => ({ name: String(r.name), appliedAt: r.applied_at as Date, checksum: r.checksum ? String(r.checksum) : null }))
    : [];
  const marker = (await pool.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t
    ? ((await pool.query("SELECT role FROM db_identity LIMIT 1")).rows[0]?.role ?? null)
    : null;
  const decision = startDecision(compareHistory(files, applied), process.env, { marked: marker });
  if (decision.action === "refuse") {
    // AUTO_RELEASE=on: a protected database is migrated by the guarded release (backup, rehearsal on a copy,
    // exact checks before and after), or not at all — never by a plain start (ops/protection.ts).
    if (decision.status.pending.length && !historyProblem(decision.status) && protection.autoReleaseEnabled(process.env, marker)) {
      const applied = await protection.guardedRelease();
      console.log(`[release] guarded migration applied ${applied.length} change(s)`);
      return;
    }
    throw new SchemaNotReadyError(decision.message);
  }
  if (decision.action === "migrate") await migrate({ by: `start (${appEnv()})` });
  else console.log(`[release] ${decision.message}`);
}

/** The database's own marker (db_identity): trusted over environment labels (S03-F04). */
export async function markedRole(db: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }> } = pool): Promise<string | null> {
  const t = (await db.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t;
  return t ? (((await db.query("SELECT role FROM db_identity LIMIT 1")).rows[0]?.role as string | undefined) ?? null) : null;
}

/**
 * A database marked production or staging is changed only with
 * CONFIRM_PRODUCTION naming it — whatever APP_ENV or the host say, so a
 * mislabelled environment can't reach it by accident.
 */
export async function markerRefusal(purpose: string, env: NodeJS.ProcessEnv = process.env, db?: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }> }): Promise<string | null> {
  const role = await markedRole(db ?? pool).catch(() => null);
  if (role !== "production" && role !== "staging") return null;
  const name = databaseName(env.DATABASE_URL ?? "");
  if (env.CONFIRM_PRODUCTION?.trim() === name) return null;
  return `${purpose}: this database is marked ${role} (db_identity). Set CONFIRM_PRODUCTION=${name} to confirm you mean it.`;
}

export async function assertUnmarkedOrConfirmed(purpose: string): Promise<void> {
  const why = await markerRefusal(purpose);
  if (why) {
    console.error(`[release] ${why}`);
    process.exit(2);
  }
}

export class SchemaNotReadyError extends Error {
  override name = "SchemaNotReadyError";
}

/**
 * A database's identity for the release gate: its name, its catalog oid and
 * when its first migration was applied (a restored copy shares the last but
 * not the first two), plus its marker's id when it has one. Evidence taken on
 * one database can't authorise another.
 */
export async function databaseIdentity(db: { query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }> } = pool): Promise<string> {
  const { rows } = await db.query("SELECT current_database() AS name, (SELECT oid FROM pg_database WHERE datname = current_database())::text AS oid");
  const first = (await db.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0]?.t
    ? (await db.query("SELECT min(applied_at)::text AS f FROM schema_migrations")).rows[0]?.f ?? ""
    : "";
  const marker = (await db.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t ? (await db.query("SELECT id::text AS id FROM db_identity LIMIT 1")).rows[0]?.id ?? "" : "";
  return [rows[0]?.name, rows[0]?.oid, first, marker].join("|");
}
