/**
 * The schema's migrations: the numbered files in migrations/, applied in
 * name order, each recorded in schema_migrations with a checksum.
 *
 * Applying them is a deliberate step (`npm run migrate`), not something every
 * start does: see release.ts for when a start may apply them itself (local
 * and test databases) and when it only checks (production).
 *
 * Guarantees:
 *   - One migrator at a time: a PostgreSQL advisory lock is held on one
 *     connection for the whole run, so two instances booting together, or
 *     someone running `npm run migrate` during a deploy, wait for each other.
 *   - Each file runs in its own transaction with its record, so it is all
 *     applied or none of it. A file whose first line is
 *     `-- migrate: no-transaction` runs without one (CREATE INDEX
 *     CONCURRENTLY and the like); such a file must be written to be safe to
 *     run again, because a failure part-way leaves what it had done.
 *   - History is validated before anything runs: an applied file whose text
 *     changed since (checksum drift), or an applied name this code doesn't
 *     have (the database is newer than the code), stops the run.
 *   - Applied files are never edited; changes are new, additive files.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { pool } from "./pool.js";

const here = dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = join(here, "migrations");

/** The advisory lock every migrator takes ("specular-migrate" as a 64-bit key). */
export const MIGRATION_LOCK = 7_305_224_410_101n;

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
  transactional: boolean;
}

export interface MigrationStatus {
  applied: Array<{ name: string; appliedAt: Date; checksum: string | null }>;
  pending: string[];
  /** Applied here, but not in this code: the database is newer than the code. */
  unknown: string[];
  /** Applied, but the file's text no longer matches what was applied. */
  drift: string[];
  /** Applied before checksums were kept: recorded on the next migrate run. */
  unchecked: string[];
}

/** Line endings don't count, so a checkout on another system reads the same. */
export const checksumOf = (sql: string) => createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");

export const isTransactional = (sql: string) => !/^\s*--\s*migrate:\s*no-transaction\b/i.test(sql);

export async function readMigrationFiles(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const out: MigrationFile[] = [];
  for (const name of names) {
    const sql = await readFile(join(dir, name), "utf8");
    out.push({ name, sql, checksum: checksumOf(sql), transactional: isTransactional(sql) });
  }
  return out;
}

/** The bookkeeping table and its columns; additive, safe on the rows already there. */
async function ensureTable(db: pg.Pool | pg.PoolClient): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await db.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT");
  await db.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS duration_ms INTEGER");
  await db.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS applied_by TEXT");
}

/** Compare the files with what the database says was applied. Reads only. */
export function compareHistory(files: MigrationFile[], applied: MigrationStatus["applied"]): MigrationStatus {
  const byName = new Map(files.map((f) => [f.name, f]));
  const done = new Set(applied.map((a) => a.name));
  return {
    applied,
    pending: files.filter((f) => !done.has(f.name)).map((f) => f.name),
    unknown: applied.filter((a) => !byName.has(a.name)).map((a) => a.name),
    drift: applied.filter((a) => a.checksum && byName.has(a.name) && byName.get(a.name)!.checksum !== a.checksum).map((a) => a.name),
    unchecked: applied.filter((a) => !a.checksum && byName.has(a.name)).map((a) => a.name),
  };
}

async function readApplied(db: pg.Pool | pg.PoolClient): Promise<MigrationStatus["applied"]> {
  const exists = await db.query("SELECT to_regclass('public.schema_migrations') AS t");
  if (!exists.rows[0]?.t) return [];
  const cols = await db.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'schema_migrations' AND column_name = 'checksum'");
  const { rows } = await db.query(`SELECT name, applied_at, ${cols.rows.length ? "checksum" : "NULL AS checksum"} FROM schema_migrations ORDER BY name`);
  return rows.map((r) => ({ name: String(r.name), appliedAt: r.applied_at as Date, checksum: r.checksum ? String(r.checksum) : null }));
}

/** Where the schema stands, without changing anything. */
export async function migrationStatus(dir = MIGRATIONS_DIR): Promise<MigrationStatus> {
  return compareHistory(await readMigrationFiles(dir), await readApplied(pool));
}

export class MigrationHistoryError extends Error {}

/** Why this history can't be migrated (or run against), or null when it can. */
export function historyProblem(s: MigrationStatus): string | null {
  if (s.unknown.length) return `The database has migrations this code doesn't know (${s.unknown.join(", ")}): it is newer than the code. Deploy the newer code, or restore a matching backup.`;
  if (s.drift.length) return `Applied migration file(s) were edited after they ran (${s.drift.join(", ")}). Put the original text back and add a new migration instead.`;
  return null;
}

export interface MigrateOptions {
  dir?: string;
  /** Who ran it, kept with each file (e.g. "npm run migrate", "start (local)"). */
  by?: string;
  /** Say what would run, change nothing. */
  dryRun?: boolean;
  log?: (line: string) => void;
}

/**
 * Apply every pending migration, in order, under the migration lock.
 * Returns the names applied (or that would be, on a dry run).
 */
export async function migrate(opts: MigrateOptions = {}): Promise<string[]> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const files = await readMigrationFiles(opts.dir);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
    try {
      if (!opts.dryRun) await ensureTable(client);
      const status = compareHistory(files, await readApplied(client));
      const problem = historyProblem(status);
      if (problem) throw new MigrationHistoryError(problem);
      if (opts.dryRun) {
        for (const name of status.pending) log(`[migrate] would apply ${name}`);
        return status.pending;
      }
      // Files applied before checksums were kept: record what they read as now.
      for (const name of status.unchecked) {
        await client.query("UPDATE schema_migrations SET checksum = $2 WHERE name = $1 AND checksum IS NULL", [name, files.find((f) => f.name === name)!.checksum]);
      }
      const applied: string[] = [];
      for (const file of files.filter((f) => status.pending.includes(f.name))) {
        const started = Date.now();
        const record = () => client.query("INSERT INTO schema_migrations (name, checksum, duration_ms, applied_by) VALUES ($1, $2, $3, $4)", [file.name, file.checksum, Date.now() - started, opts.by ?? "migrate"]);
        try {
          if (file.transactional) {
            await client.query("BEGIN");
            await client.query(file.sql);
            await record();
            await client.query("COMMIT");
          } else {
            await client.query(file.sql);
            await record();
          }
        } catch (err) {
          if (file.transactional) await client.query("ROLLBACK").catch(() => undefined);
          throw new Error(`Migration ${file.name} failed${file.transactional ? " (rolled back)" : " (no transaction: check what it did before re-running)"}: ${String(err)}`);
        }
        applied.push(file.name);
        log(`[migrate] applied ${file.name}`);
      }
      return applied;
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK.toString()]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

// `npm run migrate` runs this file directly: `-- --dry-run` to see what would run, `-- --status` for where it stands.
if (process.argv[1] && /migrate\.(js|ts)$/.test(process.argv[1])) {
  const args = process.argv.slice(2);
  (async () => {
    const { assertSafeTarget, appEnv, isProtectedEnv } = await import("./release.js");
    assertSafeTarget("migrate");
    if (!args.includes("--status") && !args.includes("--dry-run")) {
      const marked = (await pool.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t ? (await pool.query("SELECT role FROM db_identity LIMIT 1")).rows[0]?.role : null;
      if (isProtectedEnv(appEnv()) || marked === "production" || marked === "staging") {
        console.error(`[migrate] this is a protected database (${marked ?? appEnv()}): migrate it with the release gate — npm run ops -- gate, then npm run ops -- release --manifest <file> (DEPLOYMENT.md).`);
        process.exit(2);
      }
    }
    if (args.includes("--status")) {
      const s = await migrationStatus();
      console.log(JSON.stringify({ applied: s.applied.length, pending: s.pending, unknown: s.unknown, drift: s.drift, unchecked: s.unchecked.length }, null, 2));
      return;
    }
    await migrate({ by: "npm run migrate", dryRun: args.includes("--dry-run") });
  })()
    .then(() => pool.end())
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
