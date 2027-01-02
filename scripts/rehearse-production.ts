/**
 * The production rehearsal: proves the release against a real copy of
 * production, on your own machine, without changing production.
 *
 *   railway run --service <board service> npm run rehearse:production
 *
 * Railway injects the board's variables (DATABASE_URL, SESSION_SECRET,
 * DATA_ENCRYPTION_KEY, DASHBOARD_PASSWORD, BACKUP_ENCRYPTION_KEY) into this
 * process only; nothing is typed into a chat. Then:
 *
 *  1. Production, READ ONLY (default_transaction_read_only=on, one
 *     REPEATABLE READ snapshot, nothing recorded there): an encrypted dump
 *     and an inventory of every table, row hash, identifier and sealed value.
 *  2. From here on no connection leaves this machine (sockets to anything but
 *     localhost are refused; fetch is refused).
 *  3. Restored into a NEW local database and compared exactly: the copy is
 *     production, row for row.
 *  4. The copy migrated with this code (the same child process the release
 *     uses) and checked against the approved transformations for this step
 *     (release/expected.json): every existing record kept, nothing changed
 *     beyond what's approved, the pending migrations exactly as shipped.
 *  5. Authentication: production's sign-in works on the migrated copy, and the
 *     stored password record is unchanged.
 *  6. Integrations: every stored credential (API keys, YouTube connections)
 *     still decrypts with production's keys, before and after.
 *  7. Every page of the board opens on the migrated copy without an error.
 *  8. Database TLS: whether production's certificate verifies (report only).
 *
 * The report (counts and pass/fail only, no records) is written next to the
 * encrypted dump in REHEARSAL_DIR (default ~/specular-rehearsal). The local
 * copy is dropped afterwards unless --keep. The dump stays: it is a verified
 * production backup from before the release, encrypted with your key.
 *
 * Needs: a local Postgres (LOCAL_DATABASE_URL, default
 * postgres://postgres@localhost:5432/postgres) and pg_dump/pg_restore of
 * production's major version or newer.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const say = (s: string) => console.log(s);

// ── 0. where things are (captured before any app module reads the environment) ──
function sourceUrl(): string {
  const given = process.env.SOURCE_DATABASE_URL?.trim() || process.env.DATABASE_PUBLIC_URL?.trim() || process.env.DATABASE_URL?.trim() || "";
  if (!given) throw new Error("No production database URL. Run this with `railway run --service <board service> npm run rehearse:production`.");
  if (!/\.railway\.internal(:|\/|$)/.test(new URL(given).host)) return given;
  // The board's DATABASE_URL is Railway's private network, unreachable from here: ask the Railway CLI for the Postgres service's public URL.
  const service = process.env.RAILWAY_POSTGRES_SERVICE?.trim() || "Postgres";
  try {
    const vars = JSON.parse(execFileSync("railway", ["variables", "--service", service, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) as Record<string, string>;
    if (vars.DATABASE_PUBLIC_URL) return vars.DATABASE_PUBLIC_URL;
  } catch { /* fall through */ }
  throw new Error(`The board's DATABASE_URL is on Railway's private network. Set RAILWAY_POSTGRES_SERVICE to your Postgres service's name (default "Postgres"), or enable its public networking (TCP proxy) in Railway.`);
}

const SOURCE = sourceUrl();
const LOCAL = process.env.LOCAL_DATABASE_URL?.trim() || "postgres://postgres@localhost:5432/postgres";
const DIR = resolve(process.env.REHEARSAL_DIR?.trim() || join(homedir(), "specular-rehearsal"));
const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14);
const COPY_NAME = `specular_prodcopy_${stamp}`;
const copyUrl = (() => { const u = new URL(LOCAL); u.pathname = `/${COPY_NAME}`; return u.toString(); })();
const sourceHost = new URL(SOURCE).hostname;
const isLocal = (h: string) => ["localhost", "127.0.0.1", "::1", ""].includes(h) || h.startsWith("/");
if (!isLocal(new URL(LOCAL).hostname)) throw new Error("LOCAL_DATABASE_URL must be a Postgres on this machine.");
if (new URL(SOURCE).hostname === new URL(LOCAL).hostname && new URL(SOURCE).port === new URL(LOCAL).port && isLocal(sourceHost)) say("note: the source is on this machine (a rehearsal of a local copy).");

// App modules read DATABASE_URL when imported: point them at the local copy, never production.
const secrets = { dashboardPassword: process.env.REHEARSAL_PASSWORD?.trim() || process.env.DASHBOARD_PASSWORD?.trim() || "" };
Object.assign(process.env, {
  DATABASE_URL: copyUrl, APP_ENV: "test", DATA_PROTECTION: "off", AUTO_RELEASE: "", MIGRATE_ON_START: "false", CONFIRM_PRODUCTION: "",
  // Nothing from the board may call out during the rehearsal.
  DISCORD_TOKEN: "", ANTHROPIC_API_KEY: "", YOUTUBE_API_KEY: "", TUMBLR_API_KEY: "", FRAMEIO_TOKEN: "", BREAKOUT_WEBHOOK_URL: "", SCRIPTS_TOKEN: "", SCRIPTS_URL: "",
  BACKUP_S3_ENDPOINT: "", ECOSYSTEM_BRIDGE_LIVE: "",
});
for (const k of Object.keys(process.env)) if (k.startsWith("RAILWAY_ENVIRONMENT")) delete process.env[k];

interface Check { name: string; ok: boolean; detail: string }
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail: string) => { checks.push({ name, ok, detail }); say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`); };

/** After the copy is taken: no socket leaves this machine (pg, undici, SDKs all go through Socket#connect), no fetch at all. */
function sealOff(): void {
  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const raw = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const first = raw as { host?: string; path?: string } | number | string | undefined;
    let host = "localhost";
    if (typeof first === "object" && first !== null) host = first.path ? "localhost" : first.host ?? "localhost";
    else if (typeof first === "number") host = typeof args[1] === "string" ? (args[1] as string) : "localhost";
    if (!isLocal(host.toLowerCase())) {
      const err = new Error(`[rehearsal] outbound connection to ${host} refused`);
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
  const origTls = tls.connect;
  (tls as { connect: typeof tls.connect }).connect = ((...args: unknown[]) => {
    const o = args[0] as { host?: string; servername?: string } | undefined;
    const host = typeof o === "object" && o ? o.host ?? o.servername ?? "localhost" : "localhost";
    if (!isLocal(host.toLowerCase())) throw new Error(`[rehearsal] outbound connection to ${host} refused`);
    return (origTls as (...a: unknown[]) => tls.TLSSocket)(...args);
  }) as typeof tls.connect;
  globalThis.fetch = (async (input: unknown) => { throw new Error(`[rehearsal] fetch refused: ${String(input).slice(0, 80)}`); }) as typeof fetch;
}

async function main(): Promise<number> {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const { backup, client, encryptionKey, rehearse } = await import("../src/ops/backup.js");
  if (!encryptionKey()) throw new Error("BACKUP_ENCRYPTION_KEY isn't set: the copy of production would sit on this machine unencrypted. Add it to the board's Railway variables first (it's step 1 of the Backblaze setup).");
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), tool: "npm run rehearse:production", copyDropped: !keep };

  // 8 (first, while production is still reachable). TLS: does production's certificate verify? Report only.
  const pg = (await import("pg")).default;
  let tlsResult = "";
  {
    const c = new pg.Client({ connectionString: SOURCE.replace(/[?&]sslmode=[^&]*/, ""), ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 15_000 });
    try {
      await c.connect();
      const enc = (await c.query("SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()")).rows[0]?.ssl;
      tlsResult = enc ? "encrypted and verified with the system's certificate authorities (DATABASE_SSL=verify will work)" : "reachable without encryption (no TLS on this connection)";
    }
    catch (err) { tlsResult = `not verifiable with the system's certificate authorities (${String((err as Error).message).slice(0, 120)})`; }
    finally { await c.end().catch(() => undefined); }
  }
  report.tls = { host: sourceHost.replace(/^[^.]+/, "…"), result: tlsResult };
  say(`TLS  production's certificate is ${tlsResult}`);

  // 1. Production, read only.
  say(`Taking a read-only copy of production into ${DIR} …`);
  process.env.PGOPTIONS = "-c default_transaction_read_only=on";
  let meta;
  try {
    meta = await backup(SOURCE, DIR, "prod-rehearsal", true, { record: false });
  } finally {
    delete process.env.PGOPTIONS;
  }
  const metaPath = join(DIR, meta.file.replace(/\.dump(\.enc)?$/, ".meta.json"));
  check("read-only copy of production taken and encrypted", meta.encrypted, `${meta.tables} tables, ${meta.rows} rows, schema at ${meta.schemaLast}`);
  report.source = { identity: meta.sourceIdentity?.split("|").map((p, i) => (i === 0 ? "…" : p.slice(0, 8))).join("|"), schemaLast: meta.schemaLast, migrations: meta.migrations, tables: meta.tables, rows: meta.rows, serverVersion: meta.serverVersion };

  // 2. Sealed off.
  sealOff();

  // 3. Restore into a new local database, exactly.
  const admin = client(LOCAL);
  await admin.connect();
  await admin.query(`CREATE DATABASE "${COPY_NAME}"`);
  await admin.end();
  // The board's own pool points at the copy (so pages and sign-in run on it); the restore itself only refuses its own DATABASE_URL, so step it aside.
  process.env.DATABASE_URL = "";
  const restored = await rehearse(metaPath, copyUrl);
  process.env.DATABASE_URL = copyUrl;
  check("restored into a new local database: identical to production, row for row", restored.ok, restored.ok ? "every table, identifier, attachment and sealed value matches" : restored.problems.slice(0, 5).join("; "));
  if (!restored.ok) return finish(report);

  // 4. Migrate the copy with this code, against the approved transformations.
  const { readMigrationFiles, compareHistory } = await import("../src/db/migrate.js");
  const { appliedHistory } = await import("../src/ops/backup.js");
  const { expectedFor, migrateCopy } = await import("../src/ops/protection.js");
  const { takeInventory, compareInventories } = await import("../src/ops/inventory.js");
  const { canUnseal } = await import("../src/ops/backup.js");
  const files = await readMigrationFiles();
  const c = client(copyUrl);
  await c.connect();
  const before = await appliedHistory(c);
  const status = compareHistory(files, before.map((b) => ({ name: b.name, appliedAt: new Date(), checksum: b.checksum })));
  const lastApplied = before.at(-1)?.name ?? null;
  report.migrations = { from: lastApplied, to: files.at(-1)?.name, pending: status.pending.length, drift: status.drift };
  check("production's migration history matches the shipped files (no edited or unknown migrations)", !status.drift.length && !status.unknown.length, status.drift.length || status.unknown.length ? `drift: ${status.drift.join(", ")} unknown: ${status.unknown.join(", ")}` : `${before.length} applied, ${status.pending.length} to apply`);
  let exp: Awaited<ReturnType<typeof expectedFor>> | null = null;
  try { exp = await expectedFor(lastApplied, files.at(-1)!.name); } catch (err) { check("an approved-transformations entry covers this step", false, (err as Error).message); }
  if (!exp) { await c.end(); return finish(report); }
  check("an approved-transformations entry covers this step", true, `${lastApplied} → ${files.at(-1)!.name} (${exp.file}, ${exp.expect.changes.length} approved change(s))`);
  const sealed = async (db: InstanceType<typeof pg.Client>) => {
    const { SEALED_LOCATIONS, openValue } = await import("../src/db/crypto.js");
    let n = 0; let bad = 0;
    for (const loc of SEALED_LOCATIONS) {
      if (!(await db.query("SELECT 1 FROM information_schema.columns WHERE table_name = $1 AND column_name = $2", [loc.table, loc.column])).rows.length) continue;
      for (const r of (await db.query(`SELECT ${loc.column} AS v FROM ${loc.table} WHERE ${loc.where}`)).rows) { n++; if (openValue(String(r.v)) === null) bad++; }
    }
    return { n, bad };
  };
  const sealedBefore = await sealed(c);
  const pre = await takeInventory(c, { canUnseal, transforms: exp.transforms });
  const pwBefore = (await c.query("SELECT hash, salt, generation FROM board_password").catch(() => ({ rows: [] }))).rows.map((r) => `${r.hash}:${r.salt}:${r.generation}`).join("|");
  await c.end();
  say(`Migrating the copy (${status.pending.length} migration(s)) …`);
  let migratedOk = true;
  try { await migrateCopy(copyUrl); } catch (err) { migratedOk = false; check("the copy migrates with this code", false, (err as Error).message); }
  if (!migratedOk) return finish(report);
  const c2 = client(copyUrl);
  await c2.connect();
  const post = await takeInventory(c2, { canUnseal, columnsFrom: pre });
  const ran = (await appliedHistory(c2)).filter((h) => !before.some((b) => b.name === h.name));
  const sealedAfter = await sealed(c2);
  const pwAfter = (await c2.query("SELECT hash, salt, generation FROM board_password").catch(() => ({ rows: [] }))).rows.map((r) => `${r.hash}:${r.salt}:${r.generation}`).join("|");
  await c2.end();
  const shipped = status.pending.map((n) => `${n}:${files.find((f) => f.name === n)!.checksum}`).join(",");
  check("the copy ran exactly the shipped migrations", ran.map((r) => `${r.name}:${r.checksum}`).join(",") === shipped, `${ran.length} applied`);
  const cmp = compareInventories(pre, post, exp.expect);
  check("every existing record preserved: identifiers, relationships, timestamps and amounts unchanged beyond the approved transformations", cmp.ok, cmp.ok ? `${Object.keys(pre.tables).length} tables compared row by row; ${cmp.notes.length} note(s)` : cmp.problems.slice(0, 8).join("; "));
  report.preservation = { ok: cmp.ok, problems: cmp.problems.slice(0, 40), notes: cmp.notes.length };

  // 6. Integrations: stored credentials still open with production's keys.
  check("stored credentials (API keys, YouTube connections) all decrypt with production's keys, before and after", sealedBefore.bad === 0 && sealedAfter.bad === 0 && sealedAfter.n >= sealedBefore.n, `${sealedBefore.n} before (${sealedBefore.bad} unreadable), ${sealedAfter.n} after (${sealedAfter.bad} unreadable)`);
  report.integrations = { sealedBefore, sealedAfter };

  // 5 and 7. Boot the new board on the migrated copy (no jobs, no bot, nothing outbound).
  const { buildApp } = await import("../src/web/server.js");
  const { loadKeys } = await import("../src/db/keys.js");
  await loadKeys().catch(() => undefined);
  const { loadBoardPassword } = await import("../src/db/password.js");
  await loadBoardPassword().catch(() => undefined);
  const routes: Array<[string, string]> = [];
  const app = await buildApp({ onRoute: (m, u) => routes.push([m, u]) });
  await app.ready();
  check("production's stored sign-in password record is unchanged by the migration", pwBefore === pwAfter, pwBefore ? "a password set in Settings is kept" : "none stored: DASHBOARD_PASSWORD is the sign-in");
  if (secrets.dashboardPassword) {
    const res = await app.inject({ method: "POST", url: "/login", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "127.0.0.1" }, payload: `password=${encodeURIComponent(secrets.dashboardPassword)}` });
    const inOk = res.statusCode === 302 && res.headers.location !== "/login" && String(res.headers["set-cookie"] ?? "").length > 0;
    check("signing in with production's password works on the upgraded board", inOk, `HTTP ${res.statusCode} → ${String(res.headers.location ?? "")}`);
  } else check("signing in with production's password works on the upgraded board", false, "no DASHBOARD_PASSWORD in the environment (set REHEARSAL_PASSWORD to the password you sign in with)");
  const { COOKIE_NAME, issueToken } = await import("../src/web/auth.js");
  const cookie = `${COOKIE_NAME}=${issueToken()}`;
  const fill = (u: string) => u.replace(/:(\w+)\??/g, (_, p: string) => (p === "date" ? new Date().toISOString().slice(0, 10) : p === "ym" ? new Date().toISOString().slice(0, 7) : p === "name" ? encodeURIComponent("Specular Anime") : "1"));
  const pages = [...new Set(routes.filter(([m, u]) => m === "GET" && !["/calendar.ics", "/healthz", "/login/mfa"].includes(u)).map(([, u]) => fill(u)))];
  const broken: string[] = [];
  for (const url of pages) {
    const r = await app.inject({ method: "GET", url, headers: { cookie } });
    if (r.statusCode >= 500) broken.push(`${url} → ${r.statusCode}`);
  }
  check("every page of the upgraded board opens on production's data", !broken.length, broken.length ? broken.slice(0, 10).join(", ") : `${pages.length} pages`);
  await app.close();
  return finish(report);
}

async function finish(report: Record<string, unknown>): Promise<number> {
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  Object.assign(report, { finishedAt: new Date().toISOString(), result: ok ? "READY" : "NOT READY", checks });
  if (!keep) {
    // The board's pool is connected to the copy: close it before the copy is dropped.
    await (await import("../src/db/pool.js")).pool.end().catch(() => undefined);
    const { client } = await import("../src/ops/backup.js");
    const admin = client(LOCAL);
    await admin.connect().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${COPY_NAME}" WITH (FORCE)`).catch(() => admin.query(`DROP DATABASE IF EXISTS "${COPY_NAME}"`).catch(() => undefined));
    await admin.end().catch(() => undefined);
  }
  const base = join(DIR, `rehearsal-${stamp}`);
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2), { mode: 0o600 });
  writeFileSync(`${base}.md`, [`# Production rehearsal: ${report.result}`, "", `${report.startedAt} → ${report.finishedAt}`, "", ...checks.map((c) => `- ${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? ` — ${c.detail}` : ""}`), "", `Database TLS: ${(report.tls as { result?: string } | undefined)?.result ?? "not checked"}`, "", "Counts and pass/fail only: no records, names or credentials."].join("\n"), { mode: 0o600 });
  say(`\n${ok ? "READY" : "NOT READY"}. Report: ${base}.md (safe to paste back: counts and pass/fail only).`);
  return ok ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(`[rehearsal] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
