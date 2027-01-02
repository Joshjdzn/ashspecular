/**
 * The backup core (Sprint 01 toolkit, moved here in Sprint 03 so the board's
 * own jobs and `npm run ops` share one implementation): consistent encrypted
 * dumps with an inventory and metadata, checks, restores into a new database
 * only, rehearsals (restore + compare), and pruning that moves files aside.
 * Rules are the ones described in scripts/ops.ts.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import pg from "pg";
import { compareInventories, takeInventory, type Inventory } from "./inventory.js";
import { historySha } from "./manifest.js";
import { unseal } from "../db/keys.js";
import { APP_NAME, sslOptions } from "../db/pool.js";

const require = createRequire(import.meta.url);
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAGIC = Buffer.from("SPBK1\n");

export interface BackupMeta {
  /** 2 (Sprint 03): bound to its source database, its migration history and its inventory's checksum. */
  format: "specular-backup/1" | "specular-backup/2";
  sourceIdentity?: string;
  sourceRole?: string | null;
  inventorySha256?: string;
  migrationHistory?: Array<{ name: string; checksum: string | null }>;
  historySha256?: string;
  file: string;
  createdAt: string;
  database: string;
  serverVersion: string;
  schemaLast: string | null;
  migrations: number;
  appCommit: string | null;
  sha256: string;
  bytes: number;
  encrypted: boolean;
  keyId: string | null;
  label: string;
  pinned: boolean;
  inventoryFile: string;
  tables: number;
  rows: number;
}

/** The URL without its password, and the password for PGPASSWORD (never on a command line). */
export function splitUrl(url: string): { url: string; password: string } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = "";
  return { url: u.toString(), password };
}

export function client(url: string): pg.Client {
  const c = new pg.Client({ connectionString: url, ssl: sslOptions(url), application_name: APP_NAME });
  // A connection ended from the server side (a release draining writers, a restart) must not crash the process.
  c.on("error", (err) => console.error("[ops] database connection error:", err.message));
  return c;
}

export function run(cmd: string, args: string[], password: string, stdout?: NodeJS.WritableStream): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { env: { ...process.env, PGPASSWORD: password }, stdio: ["ignore", stdout ? "pipe" : "inherit", "pipe"] });
    let err = "";
    p.stderr?.on("data", (d) => (err += String(d)));
    if (stdout && p.stdout) p.stdout.pipe(stdout);
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`${basename(cmd)} exited ${code}: ${err.trim().slice(0, 800)}`))));
  });
}

/** Like run(), but resolves with the exit code and stderr instead of failing. */
export function runCapture(cmd: string, args: string[], password: string): Promise<{ code: number; stderr: string }> {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { env: { ...process.env, PGPASSWORD: password }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr?.on("data", (d) => (err += String(d)));
    p.on("error", fail);
    p.on("close", (code) => ok({ code: code ?? 1, stderr: err }));
  });
}

/** Settings a newer client sets that an older server rejects; harmless for the data. */
const TOLERATED = /unrecognized configuration parameter "(transaction_timeout)"/;

/** pg_restore's errors, less the tolerated version differences (each error is its line plus the "Command was:" after it). */
export function restoreErrors(stderr: string): string[] {
  const lines = stderr.split("\n");
  const out: string[] = [];
  for (const [i, l] of lines.entries()) {
    if (!/pg_restore: error:/.test(l)) continue;
    const block = [l, lines[i + 1] ?? ""].join(" ");
    if (!TOLERATED.test(block)) out.push(l.trim());
  }
  return out;
}

let derived: { from: string; key: Buffer } | null = null;
/**
 * BACKUP_ENCRYPTION_KEY, or — so backups are encrypted with no setup — a key
 * derived (scrypt) from the board's own long secret (DATA_ENCRYPTION_KEY, else
 * SESSION_SECRET, else LEGACY_KEY_SECRET). Keep that secret outside Railway
 * too: it opens the backups. Never derived from the sign-in password.
 */
export function encryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env.BACKUP_ENCRYPTION_KEY?.trim();
  if (!raw) {
    const secret = env.DATA_ENCRYPTION_KEY?.trim() || env.SESSION_SECRET?.trim() || env.LEGACY_KEY_SECRET?.trim() || "";
    if (secret.length < 16) return null;
    if (derived?.from !== secret) derived = { from: secret, key: scryptSync(secret, "specular-backup-key/v1", 32) };
    return derived.key;
  }
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64).");
  return key;
}
/** Where the backup key comes from, for the dashboard (never the key). */
export function keySource(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.BACKUP_ENCRYPTION_KEY?.trim()) return "BACKUP_ENCRYPTION_KEY";
  const from = env.DATA_ENCRYPTION_KEY?.trim() ? "DATA_ENCRYPTION_KEY" : env.SESSION_SECRET?.trim() ? "SESSION_SECRET" : env.LEGACY_KEY_SECRET?.trim() ? "LEGACY_KEY_SECRET" : null;
  return from && (env[from]?.trim().length ?? 0) >= 16 ? `derived from ${from}` : null;
}
export const keyId = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 12);

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  await pipeline(createReadStream(path), new Transform({ transform(chunk, _e, cb) { h.update(chunk); cb(null); } }));
  return h.digest("hex");
}

/** MAGIC + iv(12) + ciphertext + tag(16). */
export async function encryptFile(src: string, dest: string, key: Buffer): Promise<void> {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const out = createWriteStream(dest);
  out.write(Buffer.concat([MAGIC, iv]));
  await pipeline(createReadStream(src), c, out, { end: false });
  await new Promise<void>((ok, fail) => out.end(c.getAuthTag(), (e?: Error | null) => (e ? fail(e) : ok())));
}

export async function decryptFile(src: string, dest: string, key: Buffer): Promise<void> {
  const { size } = await stat(src);
  const head = Buffer.alloc(MAGIC.length + 12);
  const fh = await import("node:fs/promises").then((m) => m.open(src, "r"));
  await fh.read(head, 0, head.length, 0);
  const tag = Buffer.alloc(16);
  await fh.read(tag, 0, 16, size - 16);
  await fh.close();
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an encrypted Specular backup");
  const d = createDecipheriv("aes-256-gcm", key, head.subarray(MAGIC.length));
  d.setAuthTag(tag);
  await pipeline(createReadStream(src, { start: head.length, end: size - 17 }), d, createWriteStream(dest));
}

export function appCommit(): string | null {
  const env = process.env.RAILWAY_GIT_COMMIT_SHA?.trim() || process.env.GIT_COMMIT?.trim();
  if (env) return env;
  try {
    // From a checkout: the commit this code is at (the release must migrate with the code that was rehearsed).
    return require("node:child_process").execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || null;
  } catch {
    return null;
  }
}

export async function record(url: string, row: Record<string, unknown>): Promise<void> {
  const c = client(url);
  try {
    await c.connect();
    // A guarded migration makes the database read only for other sessions; the journal is this process's own write.
    await c.query("SET default_transaction_read_only = off");
    const exists = await c.query("SELECT to_regclass('public.backup_runs') AS t");
    if (!exists.rows[0]?.t) return void console.warn("[ops] backup_runs doesn't exist yet (migration 065): not recorded in the database.");
    const cols = Object.keys(row);
    await c.query(`INSERT INTO backup_runs (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`, cols.map((k) => (k === "detail" ? JSON.stringify(row[k]) : row[k])));
  } catch (err) {
    console.error("[ops] couldn't record the run:", err instanceof Error ? err.message : err);
  } finally {
    await c.end().catch(() => undefined);
  }
}

const safeUser = () => { try { return userInfo().username; } catch { return ""; } };
export const operator = () => process.env.OPERATOR?.trim() || safeUser() || "operator";

export function outsideRepo(dir: string): void {
  const abs = resolve(dir);
  if (abs === REPO || abs.startsWith(`${REPO}/`)) throw new Error(`--dir ${abs} is inside the repository. Backups must never be stored with the code.`);
}

export const canUnseal = (sealed: string) => unseal(sealed) !== null;

/** The applied migrations (names and checksums, in order) of a database. Works on old histories without a checksum column. */
export async function appliedHistory(c: pg.ClientBase): Promise<Array<{ name: string; checksum: string | null }>> {
  if (!(await c.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0]?.t) return [];
  const { rows } = await c.query("SELECT name, to_jsonb(s)->>'checksum' AS checksum FROM schema_migrations s ORDER BY name");
  return rows.map((r) => ({ name: String(r.name), checksum: r.checksum ?? null }));
}

export async function roleOf(c: pg.ClientBase): Promise<string | null> {
  if (!(await c.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t) return null;
  return (await c.query("SELECT role FROM db_identity LIMIT 1")).rows[0]?.role ?? null;
}

/** The backup's files are the ones the metadata describes (dump and inventory checksums), checked before anything is restored or migrated. */
export async function evidenceProblems(meta: BackupMeta, dir: string): Promise<string[]> {
  const out: string[] = [];
  if (meta.format !== "specular-backup/2") out.push("this backup was made before Sprint 03 (format 1): it isn't bound to its source database. Take a new backup.");
  if (!existsSync(join(dir, meta.file))) out.push(`the dump ${meta.file} is missing`);
  else if ((await sha256File(join(dir, meta.file))) !== meta.sha256) out.push("the dump's checksum doesn't match its metadata (changed or corrupted)");
  if (!existsSync(join(dir, meta.inventoryFile))) out.push(`the inventory ${meta.inventoryFile} is missing`);
  else if (meta.inventorySha256 && createHash("sha256").update(await readFile(join(dir, meta.inventoryFile))).digest("hex") !== meta.inventorySha256) out.push("the inventory was modified after the backup (its checksum doesn't match)");
  if (!meta.inventorySha256 || !meta.sourceIdentity || !meta.historySha256) out.push("the backup's metadata doesn't record its source identity, history and inventory checksum");
  return out;
}

/** opts.record false: write nothing to the source database (a read-only copy of production for a rehearsal). */
export async function backup(url: string, dir: string, label: string, pin: boolean, opts: { record?: boolean } = {}): Promise<BackupMeta> {
  const journal = opts.record === false ? async () => undefined : record;
  outsideRepo(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const c = client(url);
  await c.connect();
  let meta: BackupMeta;
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snap = await c.query("SELECT pg_export_snapshot() AS s");
    const inventory = await takeInventory(c, { canUnseal });
    const { databaseIdentity } = await import("../db/release.js");
    const sourceIdentity = await databaseIdentity(c);
    const sourceRole = await roleOf(c);
    const history = await appliedHistory(c);
    const base = `${inventory.database}-${stamp}${label ? `-${label.replace(/[^a-z0-9-]/gi, "")}` : ""}`;
    const plain = join(dir, `${base}.dump`);
    const { url: bare, password } = splitUrl(url);
    await run(process.env.PG_DUMP || "pg_dump", ["--format=custom", "--no-owner", "--no-privileges", `--snapshot=${snap.rows[0].s}`, `--file=${plain}`, `--dbname=${bare}`], password);
    await c.query("COMMIT");
    const key = encryptionKey();
    let file = plain;
    if (key) {
      file = `${plain}.enc`;
      await encryptFile(plain, file, key);
      await unlink(plain);
    }
    const invFile = join(dir, `${base}.inventory.json`);
    const invText = JSON.stringify(inventory);
    await writeFile(invFile, invText, { mode: 0o600 });
    const st = await stat(file);
    meta = {
      format: "specular-backup/2", sourceIdentity, sourceRole, inventorySha256: createHash("sha256").update(invText).digest("hex"), migrationHistory: history, historySha256: historySha(history), file: basename(file), createdAt: inventory.takenAt, database: inventory.database, serverVersion: inventory.serverVersion,
      schemaLast: inventory.migrations.last, migrations: inventory.migrations.count, appCommit: appCommit(), sha256: await sha256File(file), bytes: st.size,
      encrypted: Boolean(key), keyId: key ? keyId(key) : null, label, pinned: pin, inventoryFile: basename(invFile),
      tables: Object.keys(inventory.tables).length, rows: Object.values(inventory.tables).reduce((n, t) => n + t.rows, 0),
    };
    await writeFile(join(dir, `${base}.meta.json`), JSON.stringify(meta, null, 2), { mode: 0o600 });
    if (pin) await writeFile(join(dir, `${base}.pin`), `${label || "pinned"}\n`, { mode: 0o600 });
  } catch (err) {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end().catch(() => undefined);
    await journal(url, { kind: "backup", ok: false, label, operator: operator(), finished_at: new Date(), detail: { error: String(err instanceof Error ? err.message : err).slice(0, 500) } });
    throw err;
  }
  await c.end();
  await journal(url, { kind: "backup", ok: true, label, file_name: meta.file, sha256: meta.sha256, bytes: meta.bytes, encrypted: meta.encrypted, key_id: meta.keyId, schema_last: meta.schemaLast, migrations: meta.migrations, app_commit: meta.appCommit, operator: operator(), finished_at: new Date(), detail: { tables: meta.tables, rows: meta.rows, pinned: pin } });
  return meta;
}

export async function readMeta(path: string): Promise<{ meta: BackupMeta; dir: string }> {
  const meta = JSON.parse(await readFile(path, "utf8")) as BackupMeta;
  if (meta.format !== "specular-backup/1" && meta.format !== "specular-backup/2") throw new Error(`${path} isn't a Specular backup's metadata`);
  return { meta, dir: dirname(resolve(path)) };
}

/** The plain dump to read: the file itself, or a decrypted temporary copy (removed afterwards). */
export async function plainDump(meta: BackupMeta, dir: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
  const file = join(dir, meta.file);
  if (!meta.encrypted) return { path: file, cleanup: async () => undefined };
  const key = encryptionKey();
  if (!key) throw new Error("This backup is encrypted: set BACKUP_ENCRYPTION_KEY.");
  if (keyId(key) !== meta.keyId) throw new Error(`BACKUP_ENCRYPTION_KEY is not the key this backup was made with (${meta.keyId}).`);
  const tmp = join(dir, `.${meta.file}.${process.pid}.tmp`);
  await decryptFile(file, tmp, key);
  return { path: tmp, cleanup: () => unlink(tmp).catch(() => undefined) };
}

export async function verify(metaPath: string): Promise<{ ok: boolean; lines: string[] }> {
  const { meta, dir } = await readMeta(metaPath);
  const lines: string[] = [];
  const sum = await sha256File(join(dir, meta.file));
  if (sum !== meta.sha256) return { ok: false, lines: [`checksum MISMATCH: ${sum} (expected ${meta.sha256})`] };
  lines.push("checksum matches");
  const { path, cleanup } = await plainDump(meta, dir);
  try {
    let entries = 0;
    const sink = new Transform({ transform(chunk, _e, cb) { entries += String(chunk).split("\n").filter((l) => l.includes("TABLE DATA")).length; cb(); } });
    await run(process.env.PG_RESTORE || "pg_restore", ["--list", path], "", sink);
    lines.push(`archive reads back: ${entries} table data entries`);
  } finally {
    await cleanup();
  }
  lines.push("CHECKED, not verified: only a rehearsal (restore + compare) verifies a backup.");
  return { ok: true, lines };
}

/** Refuse anything but a new or empty database that isn't this process's own. */
export async function safeTarget(target: string, source = process.env.DATABASE_URL ?? ""): Promise<string | null> {
  const norm = (u: string) => {
    try {
      const x = new URL(u);
      return `${x.hostname}:${x.port || 5432}/${x.pathname.replace(/^\//, "")}`;
    } catch {
      return u;
    }
  };
  if (!target) return "--target is required: the URL of a NEW, empty database.";
  if (source && norm(target) === norm(source)) return "The target is this process's own DATABASE_URL. A restore never goes over the source or production.";
  const c = client(target);
  try {
    await c.connect();
  } catch (err) {
    return `Can't connect to the target (create the empty database first): ${err instanceof Error ? err.message : err}`;
  }
  try {
    const { rows } = await c.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
    if (rows[0].n > 0) return `The target already has ${rows[0].n} table(s). Restore only into an empty database.`;
    return null;
  } finally {
    await c.end().catch(() => undefined);
  }
}

export async function restore(metaPath: string, target: string): Promise<void> {
  const why = await safeTarget(target);
  if (why) throw new Error(why);
  const { meta, dir } = await readMeta(metaPath);
  const sum = await sha256File(join(dir, meta.file));
  if (sum !== meta.sha256) throw new Error("checksum mismatch: not restoring a damaged backup");
  const { path, cleanup } = await plainDump(meta, dir);
  try {
    const { url, password } = splitUrl(target);
    // A newer pg_restore (17+) sets settings an older server doesn't know (transaction_timeout). Those, and only
    // those, are tolerated; any other error fails the restore, and the inventory comparison checks every row after.
    const { code, stderr } = await runCapture(process.env.PG_RESTORE || "pg_restore", ["--no-owner", "--no-privileges", `--dbname=${url}`, path], password);
    const problems = restoreErrors(stderr);
    if (code !== 0 && (problems.length || !/errors ignored on restore/.test(stderr))) throw new Error(`pg_restore exited ${code}: ${(problems.join("\n") || stderr).trim().slice(0, 800)}`);
  } finally {
    await cleanup();
  }
}

export async function rehearse(metaPath: string, target: string): Promise<{ ok: boolean; problems: string[]; notes: string[] }> {
  const { meta, dir } = await readMeta(metaPath);
  const started = new Date();
  let result: { ok: boolean; problems: string[]; notes: string[] };
  try {
    await restore(metaPath, target);
    const before = JSON.parse(await readFile(join(dir, meta.inventoryFile), "utf8")) as Inventory;
    const c = client(target);
    await c.connect();
    const after = await takeInventory(c, { canUnseal, columnsFrom: before });
    await c.end();
    result = compareInventories(before, after, {}, { mode: "exact" });
  } catch (err) {
    result = { ok: false, problems: [String(err instanceof Error ? err.message : err)], notes: [] };
  }
  if (process.env.DATABASE_URL) {
    await record(process.env.DATABASE_URL, { kind: "rehearsal", ok: result.ok, label: meta.label, file_name: meta.file, sha256: meta.sha256, schema_last: meta.schemaLast, migrations: meta.migrations, operator: operator(), started_at: started, finished_at: new Date(), detail: { problems: result.problems.slice(0, 20), notes: result.notes.length } });
  }
  return result;
}

export async function prune(dir: string, keepDays: number, keepMin: number): Promise<string[]> {
  outsideRepo(dir);
  const metas: Array<{ meta: BackupMeta; path: string; pinned: boolean }> = [];
  for (const f of (await readdir(dir)).filter((x) => x.endsWith(".meta.json"))) {
    const m = JSON.parse(await readFile(join(dir, f), "utf8")) as BackupMeta;
    metas.push({ meta: m, path: join(dir, f), pinned: m.pinned || existsSync(join(dir, f.replace(/\.meta\.json$/, ".pin"))) });
  }
  metas.sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt));
  const cutoff = Date.now() - keepDays * 86_400_000;
  const removed: string[] = [];
  for (const [i, m] of metas.entries()) {
    if (i < keepMin || m.pinned || Date.parse(m.meta.createdAt) >= cutoff) continue;
    // Moved aside, not deleted: the operator empties .pruned/ once sure.
    await mkdir(join(dir, ".pruned"), { recursive: true });
    for (const f of [m.meta.file, m.meta.inventoryFile, basename(m.path)]) if (existsSync(join(dir, f))) await rename(join(dir, f), join(dir, ".pruned", f));
    removed.push(m.meta.file);
  }
  return removed;
}

