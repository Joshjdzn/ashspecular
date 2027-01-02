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
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { compareInventories, takeInventory, type ExpectedChange, type Inventory } from "../src/ops/inventory.js";
import { expectedProblems, historySha, manifestProblems, sealManifest, type PreservationManifest } from "../src/ops/manifest.js";
import { TRANSFORMS, type TransformName } from "../src/ops/inventory.js";
import { appCommit, appliedHistory, backup, canUnseal, client, evidenceProblems, operator, outsideRepo, prune, readMeta, record, rehearse, restore, verify } from "../src/ops/backup.js";
export { backup, decryptFile, encryptFile, encryptionKey, keyId, prune, rehearse, restore, safeTarget, splitUrl, verify, type BackupMeta } from "../src/ops/backup.js";
const require = createRequire(import.meta.url);

// ── helpers ────────────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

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
      // The data-protection lock: no scheduled backup, restore test or guarded migration runs alongside a release.
      const { withProtectionLock } = await import("../src/ops/protection.js");
      return withProtectionLock(() => release(arg("manifest") ?? "", arg("expect")), { waitMs: 10 * 60_000 });
    }
    case "since": {
      // What was recorded after a backup (keys only): the records to bring across after a recovery.
      const { since } = await import("../src/ops/protection.js");
      const rows = await since(pos ?? "", url);
      if (!rows.length) console.log("Nothing changed since this backup.");
      for (const r of rows) console.log(`${r.table}: ${r.rowsBefore} → ${r.rowsNow} rows; +${r.added} added, ${r.changed.length} changed${r.changed.length ? ` (${r.changed.slice(0, 10).join(", ")}${r.changed.length > 10 ? "…" : ""})` : ""}, ${r.removed.length} removed${r.removed.length ? ` (${r.removed.slice(0, 10).join(", ")}${r.removed.length > 10 ? "…" : ""})` : ""}`);
      return 0;
    }
    case "protect": {
      // The board's automatic protection, by hand: backup (checked, catalogued, copied off-site), restore-test, retention, status.
      const p = await import("../src/ops/protection.js");
      if (pos === "backup") console.log(await p.scheduledBackup({ actor: `ops by ${operator()}`, tier: "manual" }));
      else if (pos === "restore-test") { const r = await p.withProtectionLock(() => p.restoreTest({ actor: `ops by ${operator()}` })); console.log(r.message); return r.ok ? 0 : 1; }
      else if (pos === "offsite-test") { const r = await p.testOffsite(`ops by ${operator()}`); console.log(r.ok ? `OK: ${r.message}` : `FAILED: ${r.message}`); return r.ok ? 0 : 1; }
      else if (pos === "retention") console.log(await p.withProtectionLock(() => p.applyRetention(`ops by ${operator()}`)));
      else {
        const s = await p.protectionStatus();
        console.log(JSON.stringify({ active: s.active, lastBackup: s.lastBackup, nextBackup: s.nextBackup, lastRestoreTest: s.lastRestoreTest, external: { configured: s.external.configured, last: s.external.last, lastError: s.external.lastError }, local: { where: s.local.where, persistent: s.local.persistent, count: s.local.count, bytes: s.local.bytes }, alerts: p.protectionAlerts(s).map((a) => a.title) }, null, 2));
      }
      return 0;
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
      console.log("npm run ops -- backup | verify | rehearse | restore | inventory | check | prune | status | since | protect [backup|restore-test|retention]   (see scripts/ops.ts)");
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
