/**
 * Data protection database tests (Sprint 03), on the isolated *_test database
 * with a private temporary backup folder and an in-process S3-compatible
 * store that checks every request's signature. Nothing leaves this machine.
 */
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Ctx } from "./test-db-sprint.js";

/** An S3-compatible store in memory that refuses any request whose SigV4 signature doesn't match. */
async function fakeS3(secret: string): Promise<{ url: string; objects: Map<string, Buffer>; refused: () => number; close: () => Promise<void> }> {
  const { signV4 } = await import("../src/ops/s3.js");
  const objects = new Map<string, Buffer>();
  let refused = 0;
  const body = (req: IncomingMessage) => new Promise<Buffer>((ok) => { const parts: Buffer[] = []; req.on("data", (d) => parts.push(d)); req.on("end", () => ok(Buffer.concat(parts))); });
  const server = createServer(async (req, res) => {
    const data = await body(req);
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const amz = String(req.headers["x-amz-date"] ?? "");
    const now = new Date(`${amz.slice(0, 4)}-${amz.slice(4, 6)}-${amz.slice(6, 8)}T${amz.slice(9, 11)}:${amz.slice(11, 13)}:${amz.slice(13, 15)}Z`);
    const auth = String(req.headers.authorization ?? "");
    const signed = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(";") ?? [];
    const headers: Record<string, string> = {};
    for (const h of signed) if (h !== "host" && h !== "x-amz-date" && h !== "x-amz-content-sha256") headers[h] = String(req.headers[h] ?? "");
    const payload = String(req.headers["x-amz-content-sha256"] ?? "");
    const expect = signV4({ method: req.method ?? "GET", url, headers, payloadSha256: payload, region: "auto", accessKeyId: "test-key", secretAccessKey: secret, now }).authorization;
    const bodyOk = req.method !== "PUT" || createHash("sha256").update(data).digest("hex") === payload;
    if (auth !== expect || !bodyOk) { refused++; res.writeHead(403).end("<Error>SignatureDoesNotMatch</Error>"); return; }
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\/?/, ""));
    if (req.method === "PUT") { objects.set(key, data); res.writeHead(200).end(); return; }
    if (req.method === "DELETE") { objects.delete(key); res.writeHead(204).end(); return; }
    if (req.method === "HEAD") { const o = objects.get(key); if (!o) res.writeHead(404).end(); else res.writeHead(200, { "content-length": String(o.length) }).end(); return; }
    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const xml = [...objects].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join("");
      res.writeHead(200, { "content-type": "application/xml" }).end(`<ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`);
      return;
    }
    const o = objects.get(key);
    if (!o) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-length": String(o.length) }).end(o);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, objects, refused: () => refused, close: () => new Promise((ok) => server.close(() => ok())) };
}

/** fetch for the fake store only (the isolation refuses every other fetch), over a plain loopback socket. */
function loopbackFetch(base: string): typeof fetch {
  return (async (input: unknown, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as { url?: string }).url);
    if (!url.startsWith(base)) throw new Error(`[test] fetch to ${url} refused`);
    const method = init.method ?? "GET";
    return new Promise<Response>((ok, fail) => {
      const req = httpRequest(url, { method, headers: init.headers as Record<string, string> }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d) => parts.push(d));
        res.on("end", () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
          const status = res.statusCode ?? 500;
          ok(new Response(method === "HEAD" || status === 204 ? null : Buffer.concat(parts), { status, headers }));
        });
      });
      req.on("error", fail);
      const b = init.body as unknown;
      if (!b) req.end();
      else if (b instanceof Uint8Array) req.end(b);
      else Readable.fromWeb(b as never).pipe(req);
    });
  }) as typeof fetch;
}

export async function dataProtectionTests(ctx: Ctx): Promise<void> {
  const { t, pool, app } = ctx;
  const saved = { ...process.env };
  const dir = await mkdtemp(join(tmpdir(), "specular-dp-test-"));
  const s3 = await fakeS3("test-secret");
  const isolatedFetch = globalThis.fetch;
  globalThis.fetch = loopbackFetch(s3.url);
  Object.assign(process.env, {
    BACKUP_DIR: dir, DATA_PROTECTION: "on", BACKUP_ENCRYPTION_KEY: "ab".repeat(32), GIT_COMMIT: "dp-test-commit-1",
    BACKUP_S3_ENDPOINT: s3.url, BACKUP_S3_BUCKET: "bucket", BACKUP_S3_REGION: "auto", BACKUP_S3_ACCESS_KEY_ID: "test-key", BACKUP_S3_SECRET_ACCESS_KEY: "test-secret", BACKUP_S3_PREFIX: "specular-hq/",
  });
  const dp = await import("../src/ops/protection.js");
  const { forgetMaintenance, maintenance } = await import("../src/db/maintenance.js");
  try {
    // ── the guarded automatic migration, first (it re-applies 098 on this database) ──
    // Everything from 098 (which adds the catalog) onwards looks pending, as on a database from before data protection.
    const { readMigrationFiles } = await import("../src/db/migrate.js");
    const fromDp = (await readMigrationFiles()).map((f) => f.name).filter((n) => n >= "098");
    const newest = fromDp.at(-1)!;
    await pool.query("DROP TABLE IF EXISTS protection_events; DROP TABLE IF EXISTS backup_catalog; DELETE FROM schema_migrations WHERE name >= '098'");
    const recordsBefore = Number((await pool.query("SELECT count(*)::int AS n FROM records")).rows[0].n);
    const applied = await dp.guardedRelease();
    forgetMaintenance();
    const rel = (await pool.query("SELECT result, detail FROM release_runs ORDER BY id DESC LIMIT 1")).rows[0];
    t("guarded migration: pinned backup, rehearsal on a temporary copy, exact check, migrate, check again — applied and preserved", [applied, rel?.result, (await pool.query("SELECT count(*)::int AS n FROM records")).rows[0].n === recordsBefore], [fromDp, "preserved", true]);
    const mig = (await pool.query("SELECT ok, summary FROM protection_events WHERE kind = 'migration' ORDER BY id DESC LIMIT 1")).rows[0];
    const pre = (await dp.catalog()).find((e) => e.tier === "pre-migration");
    t("…the backup taken before the catalog existed is catalogued as pinned, checked and verified, and copied off-site", [pre?.pinned, pre?.checkOk, pre?.rehearsalOk, Boolean(pre?.externalAt)], [true, true, true, true]);
    t("…recorded, the freeze lifted, no temporary database left, the manifest kept with the backup", [mig?.ok, (await maintenance(pool, true)).on, (await pool.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'specular_releasetest_%'")).rows[0].n, readdirSync(dir).some((f) => f.endsWith(".release.json")), readdirSync(dir).some((f) => f.endsWith(".pin"))], [true, false, 0, true, true]);
    // Refused: no approved transformations for the step (097 and 098 look pending, from 096).
    await pool.query("DELETE FROM schema_migrations WHERE name >= '097'");
    let refusal = "";
    try { await dp.guardedRelease(); } catch (err) { refusal = `${(err as Error).name}: ${(err as Error).message}`; }
    t("a step with no reviewed entry in release/expected.json is refused before anything changes", [refusal.startsWith("SchemaNotReadyError") && refusal.includes("expected.json"), (await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name >= '097'")).rows[0].n, (await maintenance(pool, true)).on], [true, 0, false]);
    const { migrate } = await import("../src/db/migrate.js");
    await migrate({ by: "test restore", log: () => undefined });
    // Refused: the pre-migration backup can't be taken (pg_dump missing) → freeze lifted, nothing migrated.
    await pool.query("DELETE FROM schema_migrations WHERE name = $1", [newest]);
    process.env.PG_DUMP = "/bin/false";
    refusal = "";
    try { await dp.guardedRelease(); } catch (err) { refusal = (err as Error).message; }
    delete process.env.PG_DUMP;
    forgetMaintenance();
    t("if the pre-migration backup fails, the deploy stops, nothing is migrated and the freeze is lifted", [refusal.includes("backup failed"), (await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name = $1", [newest])).rows[0].n, (await maintenance(pool, true)).on], [true, 0, false]);
    await migrate({ by: "test restore", log: () => undefined });

    // ── the storage test (what the owner runs once after setting up Backblaze B2) ──
    const st = await dp.testOffsite("test");
    t("the off-site storage test uploads, lists, reads back, decrypts and deletes a test object, leaving nothing behind", [st.ok, [...s3.objects.keys()].some((k) => k.includes("_storage-test-"))], [true, false]);
    process.env.BACKUP_S3_SECRET_ACCESS_KEY = "wrong-secret";
    const stBad = await dp.testOffsite("test");
    process.env.BACKUP_S3_SECRET_ACCESS_KEY = "test-secret";
    t("…and says plainly when the key is wrong", [stBad.ok, stBad.message.includes("403")], [false, true]);

    // ── the scheduled backup, off-site copy and retention ──
    const refusedBefore = s3.refused();
    const summary = await dp.scheduledBackup({ actor: "test" });
    const cat = await dp.catalog();
    const first = cat[0]!;
    t("the nightly job's first backup of the month is monthly, checked, encrypted and catalogued", [first.tier, first.checkOk, first.encrypted, existsSync(join(dir, first.file)), summary.includes("copied off-site")], ["monthly", true, true, true, true]);
    const keys = [...s3.objects.keys()];
    const base = first.file.replace(/\.dump\.enc$/, "");
    t("…copied off Railway: the dump, its metadata and its inventory, all three encrypted (no plaintext leaves)", [keys.filter((k) => k.startsWith(`specular-hq/${base}`)).length, keys.every((k) => k.endsWith(".enc")), [...s3.objects.values()].some((v) => v.includes(Buffer.from("specular-backup/2")) || v.includes(Buffer.from("rowHashes")))], [3, true, false]);
    t("…every request was signed correctly (the store refused none)", s3.refused() - refusedBefore, 0);
    process.env.BACKUP_S3_SECRET_ACCESS_KEY = "wrong-secret";
    const bad = await dp.copyOffsite(first.id);
    process.env.BACKUP_S3_SECRET_ACCESS_KEY = "test-secret";
    t("a wrong storage key is refused by the store and recorded as a failed copy", [bad.ok, s3.refused() > 0, (await pool.query("SELECT ok FROM protection_events WHERE kind = 'external' ORDER BY id DESC LIMIT 1")).rows[0].ok], [false, true, false]);
    await dp.copyOffsite(first.id);
    const keyVars = ["BACKUP_ENCRYPTION_KEY", "DATA_ENCRYPTION_KEY", "SESSION_SECRET", "LEGACY_KEY_SECRET"] as const;
    const keySaved = Object.fromEntries(keyVars.map((k) => [k, process.env[k]]));
    const noKeys = () => { for (const k of keyVars) delete process.env[k]; };
    const restoreKeys = () => { for (const k of keyVars) if (keySaved[k] !== undefined) process.env[k] = keySaved[k]; };
    noKeys();
    t("with no key at all (none set, nothing to derive one from) nothing is copied off-site", (await dp.copyOffsite(first.id)).message.includes("BACKUP_ENCRYPTION_KEY"), true);
    restoreKeys();
    await pool.query("UPDATE backup_catalog SET external_error = NULL");

    // ── the restore test, from the off-site copy ──
    const rt = await dp.withProtectionLock(() => dp.restoreTest({ actor: "test" }));
    t("the restore test downloads the off-site copy, restores it into a temporary database and every row matches", [rt.ok, rt.message.includes("off-site"), (await dp.catalogEntry(first.id))?.rehearsalOk], [true, true, true]);
    t("…and the temporary database and files are gone afterwards", [(await pool.query("SELECT count(*)::int AS n FROM pg_database WHERE datname LIKE 'specular_restoretest_%'")).rows[0].n, readdirSync(dir).some((f) => f.startsWith(".restoretest"))], [0, false]);

    // ── the vault: a redeploy wipes the container's disk; the vault database still has the backup ──
    t("each checked backup is also kept in the vault database", Boolean((await dp.catalogEntry(first.id))?.vaultAt), true);
    const hidden = join(dir, ".hidden");
    mkdirSync(hidden, { recursive: true });
    const { renameSync } = await import("node:fs");
    for (const f of [first.file, first.metaFile, first.inventoryFile]) renameSync(join(dir, f), join(hidden, f));
    process.env.BACKUP_S3_ENDPOINT = "";
    const fromVault = await dp.withProtectionLock(() => dp.restoreTest({ actor: "test", id: first.id }));
    process.env.BACKUP_S3_ENDPOINT = s3.url;
    t("with the local files gone (a redeploy) the restore test restores from the vault, row for row", [fromVault.ok, fromVault.message.includes("vault")], [true, true]);
    for (const f of [first.file, first.metaFile, first.inventoryFile]) renameSync(join(hidden, f), join(dir, f));

    // ── draining other writers (an older deployment that ignores the freeze) ──
    const pgm = (await import("pg")).default;
    const outsider = new pgm.Client({ connectionString: process.env.DATABASE_URL });
    await outsider.connect();
    outsider.on("error", () => undefined);
    await dp.withProtectionLock(async () => {
      await dp.drainWriters();
      let oldConn = "alive";
      try { await outsider.query("SELECT 1"); } catch { oldConn = "ended"; }
      // Another process (the old deployment) connecting now: psql, without this process's opt-out.
      const { execFileSync } = await import("node:child_process");
      const env = { ...process.env };
      delete env.PGOPTIONS;
      let lateWrite = "written";
      try { execFileSync("psql", [process.env.DATABASE_URL!, "-v", "ON_ERROR_STOP=1", "-qc", "INSERT INTO app_settings (key, value, secret) VALUES ('drain.test', 'x', false)"], { env, stdio: ["ignore", "ignore", "pipe"] }); } catch (err) { lateWrite = /read-only/.test(String((err as { stderr?: Buffer }).stderr ?? err)) ? "refused" : String(err); }
      await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('drain.own', 'x', false) ON CONFLICT (key) DO NOTHING");
      t("during a guarded migration other connections are ended and new ones can't write; the release's own can", [oldConn, lateWrite, (await pool.query("SELECT 1 FROM app_settings WHERE key = 'drain.own'")).rows.length], ["ended", "refused", 1]);
      await dp.undrainWriters();
    });
    const after2 = new pgm.Client({ connectionString: process.env.DATABASE_URL });
    await after2.connect();
    await after2.query("INSERT INTO app_settings (key, value, secret) VALUES ('drain.test', 'x', false) ON CONFLICT (key) DO NOTHING");
    await after2.end();
    t("…and afterwards everyone can write again", (await pool.query("SELECT 1 FROM app_settings WHERE key = 'drain.test'")).rows.length, 1);
    const dbName = String((await pool.query("SELECT current_database() AS d")).rows[0].d);
    await pool.query(`ALTER DATABASE "${dbName}" SET default_transaction_read_only = on`);
    t("a drain left behind by a release that died is undone at the next start", await dp.recoverDrain(), true);
    const after3 = new pgm.Client({ connectionString: process.env.DATABASE_URL });
    await after3.connect();
    await after3.query("DELETE FROM app_settings WHERE key LIKE 'drain.%'");
    await after3.end();

    // ── concurrency ──
    let busy = "";
    await dp.withProtectionLock(async () => { try { await dp.scheduledBackup({ actor: "test" }); } catch (err) { busy = (err as Error).name; } });
    t("a backup can't start while another backup, restore test or migration holds the lock", busy, "LockBusyError");

    // ── retention never removes the only verified copy or a pinned one ──
    mkdirSync(dir, { recursive: true });
    const fake = async (n: number, tier: string, daysAgo: number, extra = "") => {
      const file = `fake-${n}.dump.enc`;
      for (const f of [file, `fake-${n}.meta.json`, `fake-${n}.inventory.json`]) writeFileSync(join(dir, f), "x");
      return Number((await pool.query(`INSERT INTO backup_catalog (file, meta_file, inventory_file, tier, created_at, bytes, sha256, encrypted, check_ok ${extra ? `, ${extra.split("=")[0]}` : ""}) VALUES ($1, $2, $3, $4, now() - ($5 || ' days')::interval, 1, 'x', true, true ${extra ? `, ${extra.split("=")[1]}` : ""}) RETURNING id`, [file, `fake-${n}.meta.json`, `fake-${n}.inventory.json`, tier, String(daysAgo)])).rows[0].id);
    };
    await pool.query("UPDATE backup_catalog SET rehearsal_ok = NULL");
    const oldVerified = await fake(1, "daily", 60, "rehearsal_ok=true");
    const pinned = await fake(2, "pre-migration", 50, "pinned=true");
    const extras: number[] = [];
    for (let i = 0; i < 9; i++) extras.push(await fake(10 + i, "daily", 20 + i));
    await dp.setRetention({ daily: 3 }, "test");
    await dp.applyRetention("test");
    const after = await dp.catalog();
    const gone = (id: number) => Boolean(after.find((e) => e.id === id)?.removedAt);
    t("retention moves old dailies aside but keeps the only verified backup (60 days old) and the pinned pre-migration one", [gone(oldVerified), gone(pinned), extras.filter(gone).length >= 6, existsSync(join(dir, ".pruned", "fake-18.dump.enc")), existsSync(join(dir, "fake-1.dump.enc"))], [false, false, true, true, true]);
    for (const f of readdirSync(join(dir, ".pruned"))) utimesSync(join(dir, ".pruned", f), new Date(Date.now() - 8 * 86_400_000), new Date(Date.now() - 8 * 86_400_000));
    await dp.applyRetention("test");
    t("files moved aside over a week ago are deleted; catalogued ones still kept are never touched", [existsSync(join(dir, ".pruned", "fake-18.dump.enc")), existsSync(join(dir, "fake-1.dump.enc")), existsSync(join(dir, first.file))], [false, true, true]);
    await pool.query("DELETE FROM backup_catalog WHERE file LIKE 'fake-%'");
    await pool.query("DELETE FROM app_settings WHERE key = 'backup_retention'");

    // ── before a deploy serves traffic ──
    process.env.GIT_COMMIT = "dp-test-commit-2";
    const before = (await dp.catalog()).length;
    await dp.deployCheck();
    await dp.deployCheck();
    t("a new commit takes one checked pre-deploy backup; a restart of the same commit doesn't take another", [(await dp.catalog()).length - before, (await dp.catalog())[0]?.tier], [1, "pre-deploy"]);
    process.env.GIT_COMMIT = "dp-test-commit-3";
    process.env.PG_DUMP = "/bin/false";
    let blocked = "";
    try { await dp.deployCheck(); } catch (err) { blocked = (err as Error).name; }
    process.env.DEPLOY_BACKUP = "best-effort";
    let soft = "none";
    try { await dp.deployCheck(); } catch (err) { soft = (err as Error).name; }
    delete process.env.PG_DUMP;
    delete process.env.DEPLOY_BACKUP;
    t("a deploy whose backup fails doesn't start (Railway keeps the old one); best-effort only records it", [blocked, soft, (await pool.query("SELECT ok FROM protection_events WHERE kind = 'deploy_check' ORDER BY id DESC LIMIT 1")).rows[0].ok], ["SchemaNotReadyError", "none", false]);
    await pool.query("INSERT INTO protection_events (kind, ok, summary, app_commit) VALUES ('deploy_check', true, 'test', 'dp-test-commit-3')");

    // ── what changed since a backup (for a recovery that keeps later work) ──
    const latest = (await dp.catalog()).find((e) => !e.removedAt)!;
    await pool.query("INSERT INTO records (kind, category, channel, title, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'After the backup (synthetic)', 'open', 'test', 1, 'dp-since-1', '')");
    const changes = await dp.since(join(dir, latest.metaFile));
    t("since: the records added after the backup are listed by table (keys only)", changes.some((c) => c.table === "records" && c.added >= 1), true);

    // ── the owner-only dashboard ──
    const acc = await import("../src/db/accounts.js");
    const owner = await acc.ensureOwner();
    const ownerCookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
    const mk = async (email: string, role: string, grants: string[] = []) => {
      const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, grants) VALUES ($1, $1, $2, 'active', $3) RETURNING id", [email, role, grants]);
      return `${acc.SESSION_COOKIE}=${await acc.createSession(Number(rows[0].id))}`;
    };
    const admin = await mk("admin@dp.example.com", "administrator");
    const granted = await mk("granted@dp.example.com", "administrator", ["backups.manage"]);
    const editor = await mk("editor@dp.example.com", "editor");
    const get = (cookie: string) => app.inject({ method: "GET", url: "/settings/data", headers: { cookie } });
    const page = await get(ownerCookie);
    t("the owner sees Data protection: last and next backup, restore test, off-site copy, storage, deploy safety, history", [page.statusCode, ...["Last successful backup", "Next scheduled backup", "Last restore test", "Off-site copy", "Storage", "Deploy safety", "Protection history", "Retention and storage"].map((s) => page.body.includes(s))], [200, true, true, true, true, true, true, true, true]);
    t("…and never a connection string or storage secret", [page.body.includes("test-secret"), page.body.includes("postgres://")], [false, false]);
    const dl = (cookie: string) => app.inject({ method: "POST", url: `/settings/data/${first.id}/download`, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: "" });
    const ownerDl = await dl(ownerCookie);
    t("the owner can download a backup — the encrypted file, byte for byte", [ownerDl.statusCode, ownerDl.rawPayload.subarray(0, 6).toString(), createHash("sha256").update(ownerDl.rawPayload).digest("hex") === createHash("sha256").update(readFileSync(join(dir, first.file))).digest("hex")], [200, "SPBK1\n", true]);
    t("an administrator doesn't get backups automatically; a contractor never; an explicit backups.manage grant does", [(await get(admin)).statusCode, (await dl(admin)).statusCode, (await dl(editor)).statusCode, (await get(granted)).statusCode], [403, 403, 403, 200]);
    const audited = (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'backup.download'")).rows[0].n;
    t("every download is in the audit history", audited >= 1, true);

    // ── Inbox and bridge ──
    const { protectionItems } = await import("../src/web/inbox.js");
    process.env.BACKUP_DIR = join(tmpdir(), "specular-dp-nowhere");
    noKeys();
    const ownerItems = await protectionItems(new Set(["backups.manage"]));
    const noItems = await protectionItems(new Set(["production.view"]));
    process.env.BACKUP_DIR = dir;
    restoreKeys();
    t("backup problems reach the Inbox of whoever holds backups.manage, nobody else", [ownerItems.some((i) => i.title.includes("encrypted")), noItems.length], [true, 0]);
    const health = await dp.backupHealth();
    t("the bridge's backup health is times and pass/fail only (no records, files or names)", Object.keys(health).sort(), ["alerts", "lastBackupAt", "lastBackupChecked", "lastOffsiteAt", "lastRestoreTestAt", "lastRestoreTestOk", "offsiteConfigured"]);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    globalThis.fetch = isolatedFetch;
    await s3.close();
    await rm(dir, { recursive: true, force: true });
  }
}
