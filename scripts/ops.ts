/**
 * Backup, verification, restoration and preservation checks.
 *
 *   npm run ops -- backup   --dir <private dir> [--label pre-migration] [--pin]
 *   npm run ops -- verify   <file.meta.json>             checksum + the archive reads back
 *   npm run ops -- rehearse <file.meta.json> --target <postgres URL of a NEW database>
 *                                                        restore, then compare with the backup's inventory
 *   npm run ops -- restore  <file.meta.json> --target <postgres URL of a NEW database>
 *   npm run ops -- inventory --out <file.json> [--columns-from <earlier.json>]
 *   npm run ops -- check    --before <inventory.json> [--expect <expected.json>]
 *                                                        the current database against an earlier inventory
 *   npm run ops -- prune    --dir <dir> --keep-days 14 --keep-min 3
 *   npm run ops -- status
 *
 * Rules it keeps:
 *   - A backup is one consistent snapshot: pg_dump runs on a snapshot exported
 *     from the same REPEATABLE READ transaction the inventory is read in.
 *   - With BACKUP_ENCRYPTION_KEY (32 bytes, base64 or hex) the dump is written
 *     encrypted (AES-256-GCM); the metadata names the key by fingerprint only.
 *   - Restore and rehearse only ever write into a database that is NEW or
 *     EMPTY and is not the DATABASE_URL of this process. Never over the source.
 *   - "Verified" means rehearsed: restored elsewhere and compared. A file that
 *     merely exists, or passes its checksum, is reported as "checked", not verified.
 *   - Prune never removes a pinned backup (pre-migration copies) or the newest
 *     rehearsed one, and keeps at least --keep-min.
 *   - Backups never go in the repository: --dir must be outside it.
 *
 * Needs PostgreSQL client tools (pg_dump, pg_restore) of the server's major
 * version or newer: PG_DUMP / PG_RESTORE point at them if not on PATH.
 */
import "../src/preflight.js";
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createRequire } from "node:module";
import { compareInventories, takeInventory, type ExpectedChange, type Inventory } from "../src/ops/inventory.js";
import { expectedProblems, historySha, manifestProblems, sealManifest, type PreservationManifest } from "../src/ops/manifest.js";
import { TRANSFORMS, type TransformName } from "../src/ops/inventory.js";
const require = createRequire(import.meta.url);
import { unseal } from "../src/db/keys.js";
import { sslOptions } from "../src/db/pool.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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

// ── helpers ────────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

/** The URL without its password, and the password for PGPASSWORD (never on a command line). */
export function splitUrl(url: string): { url: string; password: string } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = "";
  return { url: u.toString(), password };
}

function client(url: string): pg.Client {
  return new pg.Client({ connectionString: url, ssl: sslOptions(url) });
}

function run(cmd: string, args: string[], password: string, stdout?: NodeJS.WritableStream): Promise<void> {
  return new Promise((ok, fail) => {
    const p = spawn(cmd, args, { env: { ...process.env, PGPASSWORD: password }, stdio: ["ignore", stdout ? "pipe" : "inherit", "pipe"] });
    let err = "";
    p.stderr?.on("data", (d) => (err += String(d)));
    if (stdout && p.stdout) p.stdout.pipe(stdout);
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`${basename(cmd)} exited ${code}: ${err.trim().slice(0, 800)}`))));
  });
}

export function encryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env.BACKUP_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes (64 hex characters or base64).");
  return key;
}
export const keyId = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 12);

async function sha256File(path: string): Promise<string> {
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

function appCommit(): string | null {
  const env = process.env.RAILWAY_GIT_COMMIT_SHA?.trim() || process.env.GIT_COMMIT?.trim();
  if (env) return env;
  try {
    // From a checkout: the commit this code is at (the release must migrate with the code that was rehearsed).
    return require("node:child_process").execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || null;
  } catch {
    return null;
  }
}

async function record(url: string, row: Record<string, unknown>): Promise<void> {
  const c = client(url);
  try {
    await c.connect();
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

const operator = () => process.env.OPERATOR?.trim() || process.env.USER || "operator";

function outsideRepo(dir: string): void {
  const abs = resolve(dir);
  if (abs === REPO || abs.startsWith(`${REPO}/`)) throw new Error(`--dir ${abs} is inside the repository. Backups must never be stored with the code.`);
}

const canUnseal = (sealed: string) => unseal(sealed) !== null;

/** The applied migrations (names and checksums, in order) of a database. Works on old histories without a checksum column. */
async function appliedHistory(c: pg.ClientBase): Promise<Array<{ name: string; checksum: string | null }>> {
  if (!(await c.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0]?.t) return [];
  const { rows } = await c.query("SELECT name, to_jsonb(s)->>'checksum' AS checksum FROM schema_migrations s ORDER BY name");
  return rows.map((r) => ({ name: String(r.name), checksum: r.checksum ?? null }));
}

async function roleOf(c: pg.ClientBase): Promise<string | null> {
  if (!(await c.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t) return null;
  return (await c.query("SELECT role FROM db_identity LIMIT 1")).rows[0]?.role ?? null;
}

/** The backup's files are the ones the metadata describes (dump and inventory checksums), checked before anything is restored or migrated. */
async function evidenceProblems(meta: BackupMeta, dir: string): Promise<string[]> {
  const out: string[] = [];
  if (meta.format !== "specular-backup/2") out.push("this backup was made before Sprint 03 (format 1): it isn't bound to its source database. Take a new backup.");
  if (!existsSync(join(dir, meta.file))) out.push(`the dump ${meta.file} is missing`);
  else if ((await sha256File(join(dir, meta.file))) !== meta.sha256) out.push("the dump's checksum doesn't match its metadata (changed or corrupted)");
  if (!existsSync(join(dir, meta.inventoryFile))) out.push(`the inventory ${meta.inventoryFile} is missing`);
  else if (meta.inventorySha256 && createHash("sha256").update(await readFile(join(dir, meta.inventoryFile))).digest("hex") !== meta.inventorySha256) out.push("the inventory was modified after the backup (its checksum doesn't match)");
  if (!meta.inventorySha256 || !meta.sourceIdentity || !meta.historySha256) out.push("the backup's metadata doesn't record its source identity, history and inventory checksum");
  return out;
}

/** The working tree must be exactly the commit being released (nothing uncommitted). */
function treeProblems(): string[] {
  if (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT) return [];
  try {
    const dirty = require("node:child_process").execSync("git status --porcelain --untracked-files=no", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return dirty ? [`the checkout has uncommitted changes (${dirty.split("\n").length} file(s)): release exactly a commit`] : [];
  } catch {
    return ["the checkout's state can't be read (run from a git checkout, or set GIT_COMMIT)"];
  }
}

/** The approved-transformations file: required, validated, and hashed. */
async function loadExpected(path: string | undefined): Promise<{ expect: { changes: ExpectedChange[] }; sha: string; transforms: Record<string, Record<string, TransformName>> }> {
  if (!path) throw new Error("--expect <approved-transformations.json> is required (use a file with \"changes\": [] when none are approved)");
  const raw = await readFile(path);
  const parsed = JSON.parse(raw.toString("utf8")) as { changes: ExpectedChange[] };
  const problems = expectedProblems(parsed, Object.keys(TRANSFORMS));
  if (problems.length) throw new Error(`the approved-transformations file isn't valid:\n  ${problems.join("\n  ")}`);
  const transforms: Record<string, Record<string, TransformName>> = {};
  for (const c of parsed.changes) if (c.transforms) transforms[c.table] = c.transforms;
  return { expect: parsed, sha: createHash("sha256").update(raw).digest("hex"), transforms };
}

// ── commands ───────────────────────────────────────────────────────────────

export async function backup(url: string, dir: string, label: string, pin: boolean): Promise<BackupMeta> {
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
    const { databaseIdentity } = await import("../src/db/release.js");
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
    await record(url, { kind: "backup", ok: false, label, operator: operator(), finished_at: new Date(), detail: { error: String(err instanceof Error ? err.message : err).slice(0, 500) } });
    throw err;
  }
  await c.end();
  await record(url, { kind: "backup", ok: true, label, file_name: meta.file, sha256: meta.sha256, bytes: meta.bytes, encrypted: meta.encrypted, key_id: meta.keyId, schema_last: meta.schemaLast, migrations: meta.migrations, app_commit: meta.appCommit, operator: operator(), finished_at: new Date(), detail: { tables: meta.tables, rows: meta.rows, pinned: pin } });
  return meta;
}

async function readMeta(path: string): Promise<{ meta: BackupMeta; dir: string }> {
  const meta = JSON.parse(await readFile(path, "utf8")) as BackupMeta;
  if (meta.format !== "specular-backup/1" && meta.format !== "specular-backup/2") throw new Error(`${path} isn't a Specular backup's metadata`);
  return { meta, dir: dirname(resolve(path)) };
}

/** The plain dump to read: the file itself, or a decrypted temporary copy (removed afterwards). */
async function plainDump(meta: BackupMeta, dir: string): Promise<{ path: string; cleanup: () => Promise<void> }> {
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
    await run(process.env.PG_RESTORE || "pg_restore", ["--no-owner", "--no-privileges", "--exit-on-error", `--dbname=${url}`, path], password);
  } finally {
    await cleanup();
  }
}

/** The live database's identity and pending migrations (names + checksums), read with the app's own migration files. */
async function liveState(): Promise<{ identity: string; pending: Array<{ name: string; checksum: string }>; historySha256: string; drift: string | null }> {
  const { databaseIdentity } = await import("../src/db/release.js");
  const { historyProblem, migrationStatus, readMigrationFiles } = await import("../src/db/migrate.js");
  const [identity, status, files] = await Promise.all([databaseIdentity(), migrationStatus(), readMigrationFiles()]);
  const c = client(process.env.DATABASE_URL ?? "");
  await c.connect();
  const history = await appliedHistory(c).finally(() => c.end());
  return { identity, pending: status.pending.map((name) => ({ name, checksum: files.find((f) => f.name === name)!.checksum })), historySha256: historySha(history), drift: historyProblem(status) };
}

/**
 * The release gate's evidence: rehearse this backup into a new database,
 * re-mark the copy as a rehearsal, migrate it with this code, check it
 * against the backup's inventory and the expected transformations, and write
 * the manifest. DATABASE_URL is production (read only here).
 */
export async function gate(metaPath: string, target: string, expectPath: string | undefined, out: string): Promise<PreservationManifest> {
  if (!out) throw new Error("gate needs --out <manifest.json>");
  const { expect, sha: expSha, transforms } = await loadExpected(expectPath);
  const { meta, dir } = await readMeta(metaPath);
  const live = await liveState();
  const problems: string[] = [...treeProblems()];
  // S03-F01: the evidence must be this database's, untouched, from its current history.
  problems.push(...(await evidenceProblems(meta, dir)));
  if (meta.sourceIdentity && meta.sourceIdentity !== live.identity) problems.push("the backup was taken from a different database than DATABASE_URL (identity differs): a copy or a synthetic backup can't authorise this release");
  if (meta.historySha256 && meta.historySha256 !== live.historySha256) problems.push("DATABASE_URL's migration history changed since the backup: take a new backup");
  if (live.drift) problems.push(live.drift);
  let restored = { ok: false, problems: [] as string[], notes: [] as string[] };
  let migrated = { ok: false, problems: [] as string[], notes: [] as string[] };
  let pendingMatched = false;
  if (!problems.length) {
    restored = await rehearse(metaPath, target);
    problems.push(...restored.problems.map((p) => `restore: ${p}`));
  }
  if (restored.ok && !problems.length) {
    const c = client(target);
    await c.connect();
    await c.query("DO $$ BEGIN IF to_regclass('public.db_identity') IS NOT NULL THEN UPDATE db_identity SET role = 'rehearsal', id = gen_random_uuid(); END IF; END $$");
    // The copy before migrating, with the approved per-record transformations applied (S03-F03).
    const pre = await takeInventory(c, { canUnseal, transforms });
    const historyBefore = await appliedHistory(c);
    await c.end();
    // Migrate the copy with this code, in a child process pointed at it (never at production).
    await new Promise<void>((ok, fail) => {
      const p = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("../src/db/migrate.ts", import.meta.url))], { env: { ...process.env, DATABASE_URL: target, APP_ENV: "test", ALLOW_REMOTE_DATABASE: "1", CONFIRM_PRODUCTION: "" }, stdio: ["ignore", "inherit", "pipe"] });
      let err = "";
      p.stderr?.on("data", (d) => (err += String(d)));
      p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`migrating the rehearsal copy failed: ${err.trim().slice(0, 500)}`))));
    }).catch((e) => problems.push(String(e.message)));
    if (!problems.length) {
      const c2 = client(target);
      await c2.connect();
      const post = await takeInventory(c2, { canUnseal, columnsFrom: pre });
      const ran = (await appliedHistory(c2)).filter((h) => !historyBefore.some((b) => b.name === h.name));
      await c2.end();
      // The copy must have run exactly production's pending migrations, byte for byte.
      pendingMatched = ran.map((r) => `${r.name}:${r.checksum}`).join(",") === live.pending.map((p) => `${p.name}:${p.checksum}`).join(",");
      if (!pendingMatched) problems.push(`the copy ran ${ran.map((r) => r.name).join(", ") || "nothing"}, production has pending ${live.pending.map((p) => p.name).join(", ") || "nothing"}`);
      migrated = compareInventories(pre, post, expect);
      problems.push(...migrated.problems.map((p) => `migrated copy: ${p}`));
    }
  }
  const invSha = meta.inventorySha256 ?? createHash("sha256").update(await readFile(join(dir, meta.inventoryFile))).digest("hex");
  const manifest = sealManifest({
    createdAt: new Date().toISOString(), operator: operator(),
    database: { identity: live.identity, name: meta.database }, targetCommit: appCommit(), pending: live.pending,
    backup: { file: meta.file, sha256: meta.sha256, inventorySha256: invSha, schemaLast: meta.schemaLast, sourceIdentity: meta.sourceIdentity ?? "", historySha256: meta.historySha256 ?? "" },
    rehearsal: { restoredVerified: restored.ok, migratedPreserved: migrated.ok && !problems.length, at: new Date().toISOString(), problems: problems.slice(0, 40), notes: migrated.notes.length, pendingMatched },
    expected: { sha256: expSha, changes: expect.changes.length },
  });
  await writeFile(out, JSON.stringify({ ...manifest, backupInventoryPath: join(dir, meta.inventoryFile), backupMetaPath: resolve(metaPath) }, null, 1), { mode: 0o600 });
  return manifest;
}

/**
 * Migrate production under a manifest. Before anything changes (S03-F01/F02):
 * the manifest must match this database, history, migrations and commit; the
 * backup's files must still be the ones rehearsed; the board must be frozen
 * (no job holding a lease); and the live database must still equal the
 * backup row for row — otherwise nothing is migrated. Then: migrate, and
 * check every existing row against the frozen state.
 */
async function release(manifestPath: string, expectPath: string | undefined): Promise<number> {
  const { assertSafeTarget, assertUnmarkedOrConfirmed } = await import("../src/db/release.js");
  assertSafeTarget("release");
  await assertUnmarkedOrConfirmed("release");
  if (!manifestPath) throw new Error("release needs --manifest <file> from `npm run ops -- gate`");
  const { expect, sha: expSha, transforms } = await loadExpected(expectPath);
  const raw = JSON.parse(await readFile(manifestPath, "utf8")) as PreservationManifest & { backupInventoryPath?: string; backupMetaPath?: string };
  const { backupInventoryPath, backupMetaPath, ...manifest } = raw;
  const live = await liveState();
  const problems = [...manifestProblems(manifest, { identity: live.identity, pending: live.pending, commit: appCommit(), historySha256: live.historySha256 }), ...treeProblems()];
  if (expSha !== manifest.expected.sha256) problems.push("the approved-transformations file isn't the one rehearsed");
  if (live.drift) problems.push(live.drift);
  if (!backupInventoryPath || !backupMetaPath) problems.push("the manifest doesn't say where its backup is");
  else {
    const { meta, dir } = await readMeta(backupMetaPath);
    problems.push(...(await evidenceProblems(meta, dir)));
    if (meta.sha256 !== manifest.backup.sha256 || (meta.inventorySha256 ?? "") !== manifest.backup.inventorySha256) problems.push("the backup files aren't the ones the gate rehearsed");
  }
  const c = client(process.env.DATABASE_URL ?? "");
  await c.connect();
  try {
    // The freeze (S03-F02): on, and nothing running.
    const { maintenance } = await import("../src/db/maintenance.js");
    if (!(await maintenance(c, true)).on) problems.push("the board isn't frozen: run `npm run ops -- freeze on` before the backup (and stop the service when production runs code older than Sprint 03)");
    if ((await c.query("SELECT to_regclass('public.job_state') AS t")).rows[0]?.t) {
      const { rows } = await c.query("SELECT name FROM job_state WHERE lease_until > now()");
      if (rows.length) problems.push(`job(s) still running: ${rows.map((r) => r.name).join(", ")} — wait for them to finish`);
    }
    if (!problems.length) {
      // Final pre-migration check: the live database is still exactly the backup (journals may only have gained rows).
      const backed = JSON.parse(await readFile(backupInventoryPath!, "utf8")) as Inventory;
      const now = await takeInventory(c, { canUnseal, columnsFrom: backed });
      const same = compareInventories(backed, now, {}, { mode: "exact" });
      if (!same.ok) problems.push(...same.problems.map((p) => `changed since the backup: ${p}`));
    }
    if (problems.length) {
      console.log("REFUSED before migrating: nothing was changed.");
      for (const p of problems) console.log(`  ${p}`);
      return 2;
    }
    const pre = await takeInventory(c, { canUnseal, transforms });
    const { migrate } = await import("../src/db/migrate.js");
    const applied = await migrate({ by: `release ${manifest.sha256.slice(0, 12)} by ${operator()}` });
    const post = await takeInventory(c, { canUnseal, columnsFrom: pre });
    const r = compareInventories(pre, post, expect);
    const result = r.ok ? "preserved" : "problems";
    console.log(r.ok ? "PRESERVED after the release migration." : "PROBLEMS after the release migration (review before lifting the freeze):");
    for (const p of r.problems) console.log(`  problem: ${p}`);
    await c.query("INSERT INTO release_runs (manifest_sha, target_commit, migrations, result, detail, operator, finished_at) VALUES ($1, $2, $3, $4, $5, $6, now())", [manifest.sha256, manifest.targetCommit, applied, result, JSON.stringify({ problems: r.problems.slice(0, 40), notes: r.notes.length }), operator()]).catch((e) => console.error("[ops] couldn't record the release run:", e));
    console.log(`Applied ${applied.length} migration(s). Next: npm run ops -- mark --role production (once), deploy the same commit, check, then npm run ops -- freeze off.`);
    return r.ok ? 0 : 1;
  } finally {
    await c.end();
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

async function status(url: string): Promise<void> {
  const c = client(url);
  await c.connect();
  const { rows } = await c.query("SELECT kind, ok, started_at, label, file_name, schema_last FROM backup_runs ORDER BY started_at DESC LIMIT 10").catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  await c.end();
  for (const r of rows) console.log(`${(r.started_at as Date).toISOString()}  ${String(r.kind).padEnd(9)} ${r.ok ? "ok    " : "FAILED"} ${r.label ?? ""} ${r.file_name ?? ""} ${r.schema_last ?? ""}`);
  if (!rows.length) console.log("No backup runs recorded.");
}

// ── CLI ────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const [cmd, pos] = process.argv.slice(2);
  const url = process.env.DATABASE_URL?.trim() ?? "";
  switch (cmd) {
    case "backup": {
      const dir = arg("dir");
      if (!dir || !url) throw new Error("backup needs --dir and DATABASE_URL");
      const m = await backup(url, dir, arg("label") ?? "", flag("pin"));
      console.log(`Backup written: ${m.file} (${m.bytes} bytes, ${m.encrypted ? `encrypted, key ${m.keyId}` : "NOT encrypted"}), ${m.tables} tables, ${m.rows} rows, schema at ${m.schemaLast}.`);
      console.log(`Next: npm run ops -- verify ${join(dir, m.file.replace(/\.dump(\.enc)?$/, ".meta.json"))}  then rehearse it into a new database.`);
      return 0;
    }
    case "verify": {
      const r = await verify(pos ?? "");
      for (const l of r.lines) console.log(l);
      if (url) await record(url, { kind: "verify", ok: r.ok, operator: operator(), finished_at: new Date(), file_name: basename(pos ?? ""), detail: { lines: r.lines } });
      return r.ok ? 0 : 1;
    }
    case "restore": {
      await restore(pos ?? "", arg("target") ?? "");
      console.log("Restored into the target. Verify it: npm run ops -- check --before <the backup's inventory.json> with DATABASE_URL set to the target.");
      if (url) await record(url, { kind: "restore", ok: true, operator: operator(), finished_at: new Date(), file_name: basename(pos ?? "") });
      return 0;
    }
    case "rehearse": {
      const r = await rehearse(pos ?? "", arg("target") ?? "");
      console.log(r.ok ? "VERIFIED: restored into the target and every table, identifier, attachment and encrypted setting matches." : "NOT VERIFIED:");
      for (const p of r.problems) console.log(`  problem: ${p}`);
      for (const n of r.notes) console.log(`  note: ${n}`);
      return r.ok ? 0 : 1;
    }
    case "inventory": {
      const out = arg("out");
      if (!out || !url) throw new Error("inventory needs --out and DATABASE_URL");
      outsideRepo(dirname(out));
      const from = arg("columns-from") ? (JSON.parse(await readFile(arg("columns-from")!, "utf8")) as Inventory) : undefined;
      const c = client(url);
      await c.connect();
      const inv = await takeInventory(c, { canUnseal, columnsFrom: from });
      await c.end();
      await writeFile(out, JSON.stringify(inv), { mode: 0o600 });
      console.log(`Inventory: ${Object.keys(inv.tables).length} tables, ${inv.migrations.count} migrations → ${out}`);
      return 0;
    }
    case "check": {
      const before = JSON.parse(await readFile(arg("before") ?? "", "utf8")) as Inventory;
      const expect = arg("expect") ? (JSON.parse(await readFile(arg("expect")!, "utf8")) as { changes?: ExpectedChange[] }) : {};
      const c = client(url);
      await c.connect();
      const after = await takeInventory(c, { canUnseal, columnsFrom: before });
      await c.end();
      const r = compareInventories(before, after, expect);
      console.log(r.ok ? "PRESERVED: nothing from the earlier inventory is missing or changed (beyond the expected)." : "PROBLEMS:");
      for (const p of r.problems) console.log(`  problem: ${p}`);
      for (const n of r.notes) console.log(`  note: ${n}`);
      return r.ok ? 0 : 1;
    }
    case "mark": {
      // Mark this database as protected (production/staging): no ordinary start will migrate it again.
      const role = arg("role") ?? "";
      if (!["production", "staging"].includes(role)) throw new Error("mark needs --role production|staging");
      const { assertSafeTarget } = await import("../src/db/release.js");
      assertSafeTarget("mark");
      const c = client(url);
      await c.connect();
      try {
        const exists = (await c.query("SELECT to_regclass('public.db_identity') AS t")).rows[0]?.t;
        if (!exists) throw new Error("db_identity doesn't exist yet (migration 078): mark after the release migration");
        await c.query("INSERT INTO db_identity (id, role, marked_by) SELECT gen_random_uuid(), $1, $2 WHERE NOT EXISTS (SELECT 1 FROM db_identity)", [role, operator()]);
        await c.query("UPDATE db_identity SET role = $1, marked_at = now(), marked_by = $2", [role, operator()]);
      } finally {
        await c.end();
      }
      console.log(`Marked ${role}.`);
      return 0;
    }
    case "gate": {
      const m = await gate(pos ?? "", arg("target") ?? "", arg("expect"), arg("out") ?? "");
      console.log(m.rehearsal.restoredVerified && m.rehearsal.migratedPreserved ? `READY: manifest ${m.sha256.slice(0, 12)} written to ${arg("out")} for ${m.pending.length} migration(s).` : "NOT READY (manifest written with the problems):");
      for (const p of m.rehearsal.problems) console.log(`  problem: ${p}`);
      return m.rehearsal.restoredVerified && m.rehearsal.migratedPreserved ? 0 : 1;
    }
    case "release": {
      return release(arg("manifest") ?? "", arg("expect"));
    }
    case "freeze": {
      // The release write freeze (db/maintenance.ts): on before the backup, off once the release is checked.
      if (!url) throw new Error("freeze needs DATABASE_URL");
      const c = client(url);
      await c.connect();
      try {
        const { maintenance, setMaintenance } = await import("../src/db/maintenance.js");
        if (pos === "status" || !pos) {
          const m = await maintenance(c, true);
          console.log(m.on ? `FROZEN since ${m.since} by ${m.by}${m.reason ? ` (${m.reason})` : ""}` : "Not frozen.");
          return 0;
        }
        if (pos !== "on" && pos !== "off") throw new Error("freeze on|off|status");
        const { assertSafeTarget, assertUnmarkedOrConfirmed } = await import("../src/db/release.js");
        assertSafeTarget(`freeze ${pos}`);
        await assertUnmarkedOrConfirmed(`freeze ${pos}`);
        await setMaintenance(c, pos === "on", operator(), arg("reason") ?? "release");
        if ((await c.query("SELECT to_regclass('public.audit_events') AS t")).rows[0]?.t) await c.query("INSERT INTO audit_events (actor_type, actor_label, action, entity_type, entity_id, after) VALUES ('system', $1, $2, 'setting', 'maintenance', $3)", [`ops by ${operator()}`, pos === "on" ? "maintenance.on" : "maintenance.off", JSON.stringify({ reason: arg("reason") ?? "release" })]);
        console.log(pos === "on" ? "FROZEN: the board refuses changes, jobs skip, the bot waits. Check that running jobs have finished (npm run ops -- status), then take the backup." : "Lifted: changes, jobs and the bot resume; the bot catches up messages posted meanwhile.");
      } finally {
        await c.end();
      }
      return 0;
    }
    case "prune": {
      const removed = await prune(arg("dir") ?? "", Number(arg("keep-days") ?? 14), Number(arg("keep-min") ?? 3));
      console.log(removed.length ? `Moved to .pruned/: ${removed.join(", ")}` : "Nothing to prune.");
      return 0;
    }
    case "status":
      await status(url);
      return 0;
    default:
      console.log("npm run ops -- backup | verify | rehearse | restore | inventory | check | prune | status   (see scripts/ops.ts)");
      return cmd ? 1 : 0;
  }
}

if (process.argv[1] && /ops\.(ts|js)$/.test(process.argv[1])) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[ops] ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    });
}
