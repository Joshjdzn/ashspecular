/**
 * Data protection and business continuity (Sprint 03).
 *
 * The board protects its own database without anyone remembering to:
 *  - a scheduled backup every night (daily; the first of an ISO week is kept
 *    as weekly, the first of a month as monthly), each checked (checksum and
 *    archive read-back) and catalogued;
 *  - weekly and monthly backups, and every pre-migration backup, copied
 *    off Railway to S3-compatible storage — only ever encrypted;
 *  - a weekly restore test: the newest backup (the off-site copy when there
 *    is one) restored into a temporary database on the same server, compared
 *    table by table, row by row, then dropped;
 *  - a backup before each new deploy starts serving, and — when AUTO_RELEASE
 *    is on — a guarded migration: freeze, pinned backup, rehearsal on a
 *    temporary copy, exact live-versus-backup check, migrate, check again.
 *    Any failure stops the new deploy from starting, so Railway keeps the
 *    old one;
 *  - retention that never removes a pinned backup, the newest verified one
 *    or the only verified one, and moves files aside before deleting them.
 *
 * Only names, checksums, counts and outcomes are recorded (backup_catalog,
 * protection_events): never a backup's contents or a credential. Everything
 * here runs under one advisory lock, so a backup, a restore test and a
 * migration never overlap.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statfsSync } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { appCommit, appliedHistory, backup, canUnseal, client, decryptFile, encryptFile, encryptionKey, evidenceProblems, keyId, readMeta, rehearse, sha256File, verify, type BackupMeta } from "./backup.js";
import { compareInventories, rowDiff, takeInventory, TRANSFORMS, type ExpectedChange, type Inventory, type TransformName } from "./inventory.js";
import { expectedProblems, historySha, sealManifest } from "./manifest.js";
import { deleteObject, getToFile, headObject, listObjects, putFile, s3Config, type S3Config } from "./s3.js";
import { APP_NAME, pool } from "../db/pool.js";
import { ORG_TZ, dateIn } from "../parse/derive.js";
import { onShutdown } from "../process.js";

// ── tiers and retention (pure) ─────────────────────────────────────────────

export const TIERS = ["daily", "weekly", "monthly", "pre-migration", "pre-deploy", "manual"] as const;
export type Tier = (typeof TIERS)[number];

/** How many of each kind are kept, and the local storage limit. One table, used by every form that sets them. */
export const RETENTION_BOUNDS = {
  daily: { min: 3, max: 60, def: 7, label: "Daily backups kept" },
  weekly: { min: 2, max: 52, def: 5, label: "Weekly backups kept" },
  monthly: { min: 3, max: 60, def: 12, label: "Monthly backups kept" },
  preDeploy: { min: 2, max: 50, def: 10, label: "Pre-deploy backups kept" },
  manual: { min: 1, max: 50, def: 10, label: "Manual backups kept" },
  maxGb: { min: 1, max: 500, def: 20, label: "Local storage limit (GB)" },
  externalWeekly: { min: 2, max: 104, def: 8, label: "Off-site weekly copies kept" },
  externalMonthly: { min: 3, max: 120, def: 12, label: "Off-site monthly copies kept" },
} as const;
export type Retention = { -readonly [K in keyof typeof RETENTION_BOUNDS]: number };

export function clampRetention(raw: Partial<Record<keyof Retention, unknown>> = {}): Retention {
  const out = {} as Retention;
  for (const [k, b] of Object.entries(RETENTION_BOUNDS) as Array<[keyof Retention, (typeof RETENTION_BOUNDS)[keyof Retention]]>) {
    const n = Math.round(Number(raw[k]));
    out[k] = Number.isFinite(n) && raw[k] !== "" && raw[k] !== null && raw[k] !== undefined ? Math.min(b.max, Math.max(b.min, n)) : b.def;
  }
  return out;
}

export async function retention(db: Pick<pg.Pool, "query"> = pool): Promise<Retention> {
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'backup_retention'").catch(() => ({ rows: [] as Array<{ value: string }> }));
  try { return clampRetention(rows[0] ? JSON.parse(String(rows[0].value)) : {}); } catch { return clampRetention(); }
}

export async function setRetention(raw: Partial<Record<keyof Retention, unknown>>, by: string): Promise<Retention> {
  const r = clampRetention(raw);
  await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('backup_retention', $1, false) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(r)]);
  await event("config", true, "retention changed", { actor: by, detail: r });
  return r;
}

/** The ISO week (YYYY-Www) of a calendar day. */
export function isoWeek(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // Monday 0
  d.setUTCDate(d.getUTCDate() - dow + 3); // the week's Thursday
  const year = d.getUTCFullYear();
  const first = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d.getTime() - first.getTime()) / 86_400_000 - 3 + ((first.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** The scheduled backup's tier: monthly if none yet this month, weekly if none yet this ISO week, otherwise daily (studio time). */
export function chooseTier(now: Date, existing: Array<{ tier: string; createdAt: Date }>, zone = ORG_TZ): Tier {
  const today = dateIn(zone, now);
  const days = existing.map((e) => ({ tier: e.tier, day: dateIn(zone, e.createdAt) }));
  if (!days.some((e) => e.tier === "monthly" && e.day.slice(0, 7) === today.slice(0, 7))) return "monthly";
  if (!days.some((e) => (e.tier === "weekly" || e.tier === "monthly") && isoWeek(e.day) === isoWeek(today))) return "weekly";
  return "daily";
}

export interface CatalogEntry {
  id: number;
  file: string;
  tier: Tier;
  createdAt: Date;
  bytes: number;
  pinned: boolean;
  checkOk: boolean | null;
  rehearsalOk: boolean | null;
  externalKey: string | null;
  externalAt: Date | null;
  externalRemovedAt: Date | null;
  removedAt: Date | null;
  vaultAt?: Date | null;
}

const RETENTION_KEY: Record<Tier, keyof Retention | null> = { daily: "daily", weekly: "weekly", monthly: "monthly", "pre-deploy": "preDeploy", manual: "manual", "pre-migration": null };
/** A copy counts as a recovery copy once it has been checked; verified once a restore test proved it. */
const usable = (e: CatalogEntry) => e.checkOk === true || e.rehearsalOk === true;

/**
 * Which local backups to move aside. Never: a pinned one (pre-migration
 * backups are pinned), the newest verified one, the newest usable one, the
 * newest three overall. Then the newest N of each tier. Past the storage
 * limit, the oldest unprotected ones go first; if that isn't enough the
 * plan says so and removes nothing protected.
 */
export function retentionPlan(entries: CatalogEntry[], r: Retention): { remove: Array<{ id: number; reason: string }>; protectedIds: number[]; overLimit: boolean; keptBytes: number } {
  const live = entries.filter((e) => !e.removedAt).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const protectedIds = new Set<number>();
  for (const e of live) if (e.pinned) protectedIds.add(e.id);
  const newestVerified = live.find((e) => e.rehearsalOk === true);
  if (newestVerified) protectedIds.add(newestVerified.id);
  const newestUsable = live.find(usable);
  if (newestUsable) protectedIds.add(newestUsable.id);
  for (const e of live.slice(0, 3)) protectedIds.add(e.id);
  const keep = new Set(protectedIds);
  const seen: Partial<Record<Tier, number>> = {};
  for (const e of live) {
    const k = RETENTION_KEY[e.tier];
    if (!k) continue;
    seen[e.tier] = (seen[e.tier] ?? 0) + 1;
    if (seen[e.tier]! <= r[k]) keep.add(e.id);
  }
  const remove = live.filter((e) => !keep.has(e.id)).map((e) => ({ id: e.id, reason: `beyond the ${e.tier} retention (${r[RETENTION_KEY[e.tier]!]})` }));
  const limit = r.maxGb * 1024 ** 3;
  let keptBytes = live.filter((e) => keep.has(e.id)).reduce((n, e) => n + e.bytes, 0);
  for (const e of [...live].reverse()) {
    if (keptBytes <= limit) break;
    if (!keep.has(e.id) || protectedIds.has(e.id)) continue;
    keep.delete(e.id);
    keptBytes -= e.bytes;
    remove.push({ id: e.id, reason: `over the ${r.maxGb} GB storage limit` });
  }
  return { remove, protectedIds: [...protectedIds], overLimit: keptBytes > limit, keptBytes };
}

/** Which off-site copies to delete: weekly and monthly beyond their counts. Pinned ones, and the newest verified off-site copy, stay. */
export function externalPlan(entries: CatalogEntry[], r: Retention): Array<{ id: number; reason: string }> {
  const off = entries.filter((e) => e.externalAt && !e.externalRemovedAt).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const keep = new Set<number>(off.filter((e) => e.pinned).map((e) => e.id));
  const newestVerified = off.find((e) => e.rehearsalOk === true) ?? off.find(usable);
  if (newestVerified) keep.add(newestVerified.id);
  if (off[0]) keep.add(off[0].id);
  const counts: Record<string, number> = {};
  const limit = (t: Tier) => (t === "monthly" ? r.externalMonthly : r.externalWeekly);
  for (const e of off) {
    counts[e.tier] = (counts[e.tier] ?? 0) + 1;
    if (counts[e.tier]! <= limit(e.tier)) keep.add(e.id);
  }
  return off.filter((e) => !keep.has(e.id)).map((e) => ({ id: e.id, reason: `beyond the off-site ${e.tier} retention (${limit(e.tier)})` }));
}

/** Files moved aside are deleted after this long (the operator can still take them back before). */
export const PRUNED_GRACE_DAYS = 7;

// ── where backups live ─────────────────────────────────────────────────────

/**
 * BACKUP_DIR, or /data/backups on a Railway volume mounted at /data.
 * Anything else is the container's own disk, which a redeploy wipes: the
 * dashboard says so, and the off-site copy is then the only lasting one.
 */
export function backupDir(env: NodeJS.ProcessEnv = process.env): { dir: string; persistent: boolean; why: string } {
  const set = env.BACKUP_DIR?.trim();
  const volume = env.RAILWAY_VOLUME_MOUNT_PATH?.trim();
  if (set) return { dir: resolve(set), persistent: Boolean(volume && resolve(set).startsWith(resolve(volume))) || !env.RAILWAY_ENVIRONMENT_NAME, why: "BACKUP_DIR" };
  if (volume) return { dir: join(volume, "backups"), persistent: true, why: "the Railway volume" };
  if (existsSync("/data")) return { dir: "/data/backups", persistent: true, why: "/data" };
  return { dir: join(tmpdir(), "specular-backups"), persistent: false, why: "the container's temporary disk (lost on redeploy)" };
}

/** On by DATA_PROTECTION=on, or in production/staging, or on a database marked production/staging. */
export async function protectionActive(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const v = env.DATA_PROTECTION?.trim().toLowerCase();
  if (v === "off") return false;
  if (v === "on") return true;
  const { appEnv, isProtectedEnv, markedRole } = await import("../db/release.js");
  if (isProtectedEnv(appEnv(env))) return true;
  const role = await markedRole().catch(() => null);
  return role === "production" || role === "staging";
}

// ── the lock ───────────────────────────────────────────────────────────────

/** Held by every backup, restore test and guarded migration (a session-level advisory lock). */
export const PROTECTION_LOCK = 7_305_224_410_202n;

export class LockBusyError extends Error { override name = "LockBusyError"; }
/** The backend holding the protection lock (this process), kept out of the drain below. */
let lockPid: number | null = null;

export async function withProtectionLock<T>(work: () => Promise<T>, opts: { waitMs?: number } = {}): Promise<T> {
  const c = await pool.connect();
  try {
    const until = Date.now() + (opts.waitMs ?? 0);
    for (;;) {
      if ((await c.query("SELECT pg_try_advisory_lock($1) AS ok", [PROTECTION_LOCK.toString()])).rows[0]?.ok) { lockPid = Number((await c.query("SELECT pg_backend_pid() AS p")).rows[0].p); break; }
      if (Date.now() >= until) throw new LockBusyError("another backup, restore test or migration is running");
      await new Promise((r) => setTimeout(r, 2_000));
    }
    try {
      return await work();
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [PROTECTION_LOCK.toString()]).catch(() => undefined);
    }
  } finally {
    c.release();
  }
}

// ── the journal and the catalog ────────────────────────────────────────────

const hasTable = async (name: string) => Boolean((await pool.query("SELECT to_regclass($1) AS t", [`public.${name}`])).rows[0]?.t);

export type EventKind = "backup" | "check" | "external" | "restore_test" | "prune" | "deploy_check" | "migration" | "recovery" | "alert" | "config" | "vault";

/** Recorded; failures also go to the log with [protection]. Never throws. */
export async function event(kind: EventKind, ok: boolean, summary: string, extra: { catalogId?: number | null; actor?: string; detail?: unknown } = {}): Promise<void> {
  if (!ok) console.error(`[protection] ${kind} failed: ${summary}`);
  try {
    if (!(await hasTable("protection_events"))) return;
    await pool.query("INSERT INTO protection_events (kind, ok, summary, catalog_id, app_commit, actor, detail) VALUES ($1, $2, $3, $4, $5, $6, $7)", [kind, ok, summary.slice(0, 500), extra.catalogId ?? null, appCommit(), extra.actor ?? "system", JSON.stringify(extra.detail ?? {})]);
  } catch (err) {
    console.error("[protection] couldn't record an event:", err instanceof Error ? err.message : err);
  }
}

const rowToEntry = (r: Record<string, unknown>): CatalogEntry => ({
  id: Number(r.id), file: String(r.file), tier: r.tier as Tier, createdAt: r.created_at as Date, bytes: Number(r.bytes ?? 0), pinned: Boolean(r.pinned),
  checkOk: (r.check_ok as boolean | null) ?? null, rehearsalOk: (r.rehearsal_ok as boolean | null) ?? null, externalKey: (r.external_key as string | null) ?? null,
  externalAt: (r.external_at as Date | null) ?? null, externalRemovedAt: (r.external_removed_at as Date | null) ?? null, removedAt: (r.removed_at as Date | null) ?? null,
  vaultAt: (r.vault_at as Date | null) ?? null,
});

export async function catalog(limit = 500): Promise<Array<CatalogEntry & { metaFile: string; inventoryFile: string; encrypted: boolean; schemaLast: string | null; rows: number | null; pinReason: string; checkedAt: Date | null; rehearsedAt: Date | null; externalError: string | null; removedReason: string | null; appCommit: string | null }>> {
  if (!(await hasTable("backup_catalog"))) return [];
  const { rows } = await pool.query("SELECT * FROM backup_catalog ORDER BY created_at DESC LIMIT $1", [limit]);
  return rows.map((r) => ({ ...rowToEntry(r), metaFile: String(r.meta_file), inventoryFile: String(r.inventory_file), encrypted: Boolean(r.encrypted), schemaLast: r.schema_last ?? null, rows: r.row_count === null ? null : Number(r.row_count), pinReason: String(r.pin_reason ?? ""), checkedAt: r.checked_at ?? null, rehearsedAt: r.rehearsed_at ?? null, externalError: r.external_error ?? null, removedReason: r.removed_reason ?? null, appCommit: r.app_commit ?? null }));
}

export async function catalogEntry(id: number): Promise<(Awaited<ReturnType<typeof catalog>>[number]) | null> {
  if (!(await hasTable("backup_catalog"))) return null;
  const { rows } = await pool.query("SELECT * FROM backup_catalog WHERE id = $1", [id]);
  if (!rows[0]) return null;
  const r = rows[0];
  return { ...rowToEntry(r), metaFile: String(r.meta_file), inventoryFile: String(r.inventory_file), encrypted: Boolean(r.encrypted), schemaLast: r.schema_last ?? null, rows: r.row_count === null ? null : Number(r.row_count), pinReason: String(r.pin_reason ?? ""), checkedAt: r.checked_at ?? null, rehearsedAt: r.rehearsed_at ?? null, externalError: r.external_error ?? null, removedReason: r.removed_reason ?? null, appCommit: r.app_commit ?? null };
}

const metaName = (file: string) => file.replace(/\.dump(\.enc)?$/, ".meta.json");

async function addToCatalog(meta: BackupMeta, tier: Tier, pinReason: string): Promise<number | null> {
  if (!(await hasTable("backup_catalog"))) return null;
  const { rows } = await pool.query(
    `INSERT INTO backup_catalog (file, meta_file, inventory_file, tier, created_at, bytes, sha256, encrypted, key_id, schema_last, migrations, app_commit, tables, row_count, pinned, pin_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (file) DO UPDATE SET tier = EXCLUDED.tier RETURNING id`,
    [meta.file, metaName(meta.file), meta.inventoryFile, tier, meta.createdAt, meta.bytes, meta.sha256, meta.encrypted, meta.keyId, meta.schemaLast, meta.migrations, meta.appCommit, meta.tables, meta.rows, meta.pinned, pinReason],
  );
  return Number(rows[0].id);
}

// ── taking and checking a backup ───────────────────────────────────────────

export interface TakenBackup { id: number | null; meta: BackupMeta; metaPath: string; dir: string; checkOk: boolean; lines: string[]; vaulted: boolean }

/** A backup of DATABASE_URL into the backup folder, checked, catalogued and journalled. Call under the lock. */
export async function takeBackup(tier: Tier, opts: { actor?: string; pinReason?: string } = {}): Promise<TakenBackup> {
  const url = process.env.DATABASE_URL?.trim() ?? "";
  if (!url) throw new Error("DATABASE_URL is not set");
  const { dir } = backupDir();
  const pin = tier === "pre-migration" || Boolean(opts.pinReason);
  let meta: BackupMeta;
  try {
    meta = await backup(url, dir, tier, pin);
  } catch (err) {
    await event("backup", false, `${tier} backup failed: ${errText(err)}`, { actor: opts.actor });
    throw err;
  }
  const metaPath = join(dir, metaName(meta.file));
  const id = await addToCatalog(meta, tier, opts.pinReason ?? (tier === "pre-migration" ? "before a migration" : ""));
  await event("backup", true, `${tier} backup taken: ${meta.tables} tables, ${meta.rows} rows, ${meta.encrypted ? "encrypted" : "not encrypted"}`, { catalogId: id, actor: opts.actor, detail: { bytes: meta.bytes, schemaLast: meta.schemaLast } });
  let checkOk = false;
  let lines: string[] = [];
  try {
    const v = await verify(metaPath);
    const evidence = await evidenceProblems(meta, dir);
    checkOk = v.ok && !evidence.length;
    lines = [...v.lines, ...evidence];
  } catch (err) {
    lines = [errText(err)];
  }
  if (id !== null) await pool.query("UPDATE backup_catalog SET checked_at = now(), check_ok = $2 WHERE id = $1", [id, checkOk]);
  await event("check", checkOk, checkOk ? "checksum and archive read back" : `check failed: ${lines.join("; ").slice(0, 300)}`, { catalogId: id, actor: opts.actor });
  let vaulted = false;
  if (checkOk) {
    try {
      await vaultPut(dir, [meta.file, metaName(meta.file), meta.inventoryFile]);
      vaulted = true;
      if (id !== null) await pool.query("UPDATE backup_catalog SET vault_at = now() WHERE id = $1", [id]);
      await event("vault", true, "kept in the backup vault database (survives a redeploy)", { catalogId: id, actor: opts.actor });
    } catch (err) {
      await event("vault", false, `couldn't keep a copy in the vault database: ${errText(err)}`, { catalogId: id, actor: opts.actor });
    }
  }
  return { id, meta, metaPath, dir, checkOk, lines, vaulted };
}

export const errText = (err: unknown) => String(err instanceof Error ? err.message : err).replace(/postgres(ql)?:\/\/[^\s"']+/gi, "<database url>").slice(0, 400);

// ── off-site copies ────────────────────────────────────────────────────────

/** Copy one catalogued backup off Railway: the encrypted dump, and its metadata and inventory encrypted too. Each upload is read back by size. */
export async function copyOffsite(id: number, c: S3Config | null = s3Config()): Promise<{ ok: boolean; message: string }> {
  const e = await catalogEntry(id);
  if (!e) return { ok: false, message: "no such backup" };
  if (!c) return { ok: false, message: "off-site storage isn't configured (BACKUP_S3_*)" };
  const key = encryptionKey();
  if (!key) return record(id, false, "BACKUP_ENCRYPTION_KEY is not set: nothing leaves Railway unencrypted");
  if (!e.encrypted) return record(id, false, "this backup isn't encrypted, so it isn't copied off-site");
  const work = join(tmpdir(), `specular-offsite-${process.pid}-${Date.now()}`);
  const sealed: string[] = [];
  try {
    const metaPath = await materialize(e, work);
    if (!metaPath) return record(id, false, "the backup's files aren't on this server or in the vault any more; the next backup will be copied");
    const dir = dirname(metaPath);
    if ((await sha256File(join(dir, e.file))) !== (await pool.query("SELECT sha256 FROM backup_catalog WHERE id = $1", [id])).rows[0].sha256) return record(id, false, "the file's checksum doesn't match: not copying a damaged backup");
    const objectKey = await putFile(c, e.file, join(dir, e.file), await sha256File(join(dir, e.file)));
    let bytes = (await stat(join(dir, e.file))).size;
    for (const f of [e.metaFile, e.inventoryFile]) {
      const out = join(tmpdir(), `.${f}.${process.pid}.enc`);
      sealed.push(out);
      await encryptFile(join(dir, f), out, key);
      await putFile(c, `${f}.enc`, out, await sha256File(out));
      bytes += (await stat(out)).size;
    }
    const head = await headObject(c, objectKey);
    if (!head || head.bytes !== (await stat(join(dir, e.file))).size) return record(id, false, "the off-site copy's size doesn't match after upload");
    await pool.query("UPDATE backup_catalog SET external_key = $2, external_at = now(), external_bytes = $3, external_error = NULL, external_removed_at = NULL WHERE id = $1", [id, objectKey, bytes]);
    await event("external", true, `copied off-site (${Math.round(bytes / 1024)} KB, encrypted, key ${keyId(key)})`, { catalogId: id });
    return { ok: true, message: "copied" };
  } catch (err) {
    return record(id, false, errText(err));
  } finally {
    for (const f of sealed) await unlink(f).catch(() => undefined);
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
  async function record(catalogId: number, ok: boolean, message: string) {
    await pool.query("UPDATE backup_catalog SET external_error = $2 WHERE id = $1", [catalogId, message]).catch(() => undefined);
    await event("external", ok, message, { catalogId });
    return { ok, message };
  }
}

/**
 * Check the off-site storage works end to end: upload a small encrypted test
 * object, list it, read it back, compare, delete it. Recorded; the object
 * holds nothing from the database.
 */
export async function testOffsite(actor = "system", c: S3Config | null = s3Config()): Promise<{ ok: boolean; message: string }> {
  const done = async (ok: boolean, message: string) => { await event("external", ok, `storage test: ${message}`, { actor }); return { ok, message }; };
  if (!c) return done(false, "off-site storage isn't configured (BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY; the endpoint must be https)");
  let key: Buffer | null;
  try { key = encryptionKey(); } catch (err) { return done(false, errText(err)); }
  if (!key) return done(false, "BACKUP_ENCRYPTION_KEY is not set: nothing is sent off-site unencrypted");
  const work = join(tmpdir(), `specular-offsite-test-${process.pid}-${Date.now()}`);
  const name = `_storage-test-${Date.now()}.enc`;
  try {
    await mkdir(work, { recursive: true, mode: 0o700 });
    await writeFile(join(work, "plain"), `specular storage test ${new Date().toISOString()}`);
    await encryptFile(join(work, "plain"), join(work, "sealed"), key);
    const objectKey = await putFile(c, name, join(work, "sealed"), await sha256File(join(work, "sealed")));
    const listed = (await listObjects(c)).some((o) => o.key === objectKey);
    await getToFile(c, objectKey, join(work, "back"));
    await decryptFile(join(work, "back"), join(work, "opened"), key);
    const same = (await readFile(join(work, "opened"), "utf8")) === (await readFile(join(work, "plain"), "utf8"));
    await deleteObject(c, objectKey);
    if (!listed) return done(false, "uploaded, but the object didn't appear in the bucket listing (check the key may list files)");
    if (!same) return done(false, "the object read back differently");
    return done(true, `upload, list, download, decrypt and delete all work (${c.endpoint.replace(/^https?:\/\//, "")}, bucket ${c.bucket}, region ${c.region})`);
  } catch (err) {
    return done(false, errText(err));
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Download an off-site copy into a new private folder and decrypt its metadata and inventory; returns the metadata path. */
export async function fetchOffsite(e: { file: string; metaFile: string; inventoryFile: string; externalKey: string | null }, into: string, c: S3Config): Promise<string> {
  const key = encryptionKey();
  if (!key) throw new Error("BACKUP_ENCRYPTION_KEY is not set");
  if (!e.externalKey) throw new Error("this backup has no off-site copy");
  await mkdir(into, { recursive: true, mode: 0o700 });
  const prefix = e.externalKey.slice(0, e.externalKey.length - e.file.length);
  await getToFile(c, e.externalKey, join(into, e.file));
  for (const f of [e.metaFile, e.inventoryFile]) {
    await getToFile(c, `${prefix}${f}.enc`, join(into, `${f}.enc`));
    await decryptFile(join(into, `${f}.enc`), join(into, f), key);
    await unlink(join(into, `${f}.enc`));
  }
  return join(into, e.metaFile);
}

// ── the vault: backups kept in Postgres, outliving a redeploy ──────────────

/**
 * The board's container disk is wiped by every redeploy unless a volume is
 * attached. So each checked backup (dump, metadata, inventory — the dump
 * already encrypted) is also kept in a separate database on the same server,
 * specular_backup_vault, in 8 MB parts with its checksum. It's not off-site
 * (that's B2), and it's never inside the app's own database or its backups.
 */
export const VAULT_DB = "specular_backup_vault";
const PART = 8 * 1024 * 1024;

async function vaultClient(): Promise<pg.Client> {
  const exists = (await pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [VAULT_DB])).rows.length;
  if (!exists) await pool.query(`CREATE DATABASE "${VAULT_DB}"`).catch((err) => { if (!/already exists/.test(String(err))) throw err; });
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${VAULT_DB}`;
  const c = client(u.toString());
  await c.connect();
  await c.query("CREATE TABLE IF NOT EXISTS vault_files (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BIGINT NOT NULL, parts INTEGER NOT NULL, stored_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  await c.query("CREATE TABLE IF NOT EXISTS vault_parts (name TEXT NOT NULL, part INTEGER NOT NULL, data BYTEA NOT NULL, PRIMARY KEY (name, part))");
  return c;
}

export async function vaultPut(dir: string, names: string[]): Promise<void> {
  const c = await vaultClient();
  try {
    for (const name of names) {
      const path = join(dir, name);
      const sha = await sha256File(path);
      const { size } = await stat(path);
      const fh = await open(path, "r");
      await c.query("BEGIN");
      try {
        await c.query("DELETE FROM vault_parts WHERE name = $1", [name]);
        let part = 0;
        for (let off = 0; off < size || part === 0; off += PART, part++) {
          const buf = Buffer.alloc(Math.min(PART, size - off));
          await fh.read(buf, 0, buf.length, off);
          await c.query("INSERT INTO vault_parts (name, part, data) VALUES ($1, $2, $3)", [name, part, buf]);
          if (size === 0) { part++; break; }
        }
        await c.query("INSERT INTO vault_files (name, sha256, bytes, parts) VALUES ($1, $2, $3, $4) ON CONFLICT (name) DO UPDATE SET sha256 = $2, bytes = $3, parts = $4, stored_at = now()", [name, sha, size, part]);
        await c.query("COMMIT");
      } catch (err) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        await fh.close();
      }
    }
  } finally {
    await c.end().catch(() => undefined);
  }
}

/** Write a vaulted file to `dest`, checking its checksum. False when the vault doesn't have it. */
export async function vaultGet(name: string, dest: string): Promise<boolean> {
  const c = await vaultClient();
  try {
    const f = (await c.query("SELECT sha256, parts FROM vault_files WHERE name = $1", [name])).rows[0];
    if (!f) return false;
    const fh = await open(dest, "w", 0o600);
    try {
      for (let p = 0; p < Number(f.parts); p++) {
        const row = (await c.query("SELECT data FROM vault_parts WHERE name = $1 AND part = $2", [name, p])).rows[0];
        if (!row) throw new Error(`vault copy of ${name} is missing part ${p}`);
        await fh.write(row.data as Buffer);
      }
    } finally {
      await fh.close();
    }
    if ((await sha256File(dest)) !== f.sha256) throw new Error(`vault copy of ${name} doesn't match its checksum`);
    return true;
  } finally {
    await c.end().catch(() => undefined);
  }
}

export async function vaultDelete(names: string[]): Promise<void> {
  const c = await vaultClient();
  try {
    await c.query("DELETE FROM vault_parts WHERE name = ANY ($1)", [names]);
    await c.query("DELETE FROM vault_files WHERE name = ANY ($1)", [names]);
  } finally {
    await c.end().catch(() => undefined);
  }
}

/**
 * A catalogued backup's files in one folder, for a check, restore or copy:
 * the backup folder when they're there, else fetched from the vault into
 * `work`. Null when neither has them.
 */
export async function materialize(e: { file: string; metaFile: string; inventoryFile: string }, work: string): Promise<string | null> {
  const { dir } = backupDir();
  if ([e.file, e.metaFile, e.inventoryFile].every((f) => existsSync(join(dir, f)))) return join(dir, e.metaFile);
  try {
    await mkdir(work, { recursive: true, mode: 0o700 });
    for (const f of [e.file, e.metaFile, e.inventoryFile]) if (!(await vaultGet(f, join(work, f)))) return null;
    return join(work, e.metaFile);
  } catch (err) {
    console.error("[protection] couldn't read the vault:", errText(err));
    return null;
  }
}

// ── temporary databases (restore tests and rehearsals) ─────────────────────

const TEMP_PREFIXES = ["specular_restoretest_", "specular_releasetest_"] as const;

/** A new database on DATABASE_URL's server, named by this code only ([a-z0-9_]), and its URL. */
async function createTempDatabase(prefix: (typeof TEMP_PREFIXES)[number] | "specular_recovery_"): Promise<{ name: string; url: string }> {
  const name = `${prefix}${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}_${process.pid}`;
  if (!/^[a-z0-9_]{1,63}$/.test(name)) throw new Error("bad temporary database name");
  await pool.query(`CREATE DATABASE "${name}"`);
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${name}`;
  return { name, url: u.toString() };
}

async function dropTempDatabase(name: string): Promise<void> {
  if (!TEMP_PREFIXES.some((p) => name.startsWith(p)) || !/^[a-z0-9_]{1,63}$/.test(name)) throw new Error(`refusing to drop ${name}: not a temporary database`);
  await pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => pool.query(`DROP DATABASE IF EXISTS "${name}"`));
}

/** Temporary databases left by a run that crashed (older than a day), dropped by name. Recovery copies are never touched. */
async function sweepTempDatabases(): Promise<void> {
  const { rows } = await pool.query("SELECT datname FROM pg_database WHERE datname LIKE 'specular\\_restoretest\\_%' OR datname LIKE 'specular\\_releasetest\\_%'");
  for (const r of rows) {
    const stamp = /_(\d{14})_/.exec(String(r.datname))?.[1];
    if (!stamp) continue;
    const at = Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8), +stamp.slice(8, 10), +stamp.slice(10, 12));
    if (Date.now() - at > 86_400_000) await dropTempDatabase(String(r.datname)).catch((err) => console.error("[protection] couldn't drop a leftover temporary database:", errText(err)));
  }
}

// ── the restore test ───────────────────────────────────────────────────────

/**
 * Restore the newest usable backup into a temporary database and compare
 * every table, identifier and row with its inventory; the off-site copy is
 * downloaded and used when there is one (that proves the copy outside
 * Railway restores). The temporary database and files are removed after.
 */
export async function restoreTest(opts: { actor?: string; id?: number } = {}): Promise<{ ok: boolean; message: string; id: number | null }> {
  const entries = await catalog(200);
  const c = s3Config();
  const pick = opts.id ? entries.find((e) => e.id === opts.id) : entries.find((e) => !e.removedAt && e.checkOk && (!c || e.externalAt)) ?? entries.find((e) => !e.removedAt && e.checkOk);
  if (!pick) {
    await event("restore_test", false, "no checked backup to test", { actor: opts.actor });
    return { ok: false, message: "no checked backup to test", id: null };
  }
  const { dir } = backupDir();
  const work = join(dir, `.restoretest-${process.pid}-${Date.now()}`);
  let temp: { name: string; url: string } | null = null;
  let source = "local";
  try {
    await sweepTempDatabases();
    let metaPath: string | null;
    if (c && pick.externalKey && !pick.externalRemovedAt) {
      metaPath = await fetchOffsite(pick, work, c);
      source = "off-site";
    } else {
      metaPath = await materialize(pick, work);
      if (metaPath?.startsWith(work)) source = "vault";
      if (!metaPath) throw new Error("the backup's files aren't on this server, in the vault, or off-site");
    }
    const { meta, dir: from } = await readMeta(metaPath);
    const evidence = await evidenceProblems(meta, from);
    if (evidence.length) throw new Error(evidence.join("; "));
    temp = await createTempDatabase("specular_restoretest_");
    const r = await rehearse(metaPath, temp.url);
    const message = r.ok ? `restored the ${source} copy into a temporary database: every table, identifier and row matches` : `restore test found problems: ${r.problems.slice(0, 5).join("; ")}`;
    await pool.query("UPDATE backup_catalog SET rehearsed_at = now(), rehearsal_ok = $2 WHERE id = $1", [pick.id, r.ok]);
    await event("restore_test", r.ok, message, { catalogId: pick.id, actor: opts.actor, detail: { source, problems: r.problems.length, notes: r.notes.length } });
    return { ok: r.ok, message, id: pick.id };
  } catch (err) {
    const message = `restore test failed (${source}): ${errText(err)}`;
    await pool.query("UPDATE backup_catalog SET rehearsed_at = now(), rehearsal_ok = false WHERE id = $1", [pick.id]).catch(() => undefined);
    await event("restore_test", false, message, { catalogId: pick.id, actor: opts.actor });
    return { ok: false, message, id: pick.id };
  } finally {
    if (temp) await dropTempDatabase(temp.name).catch((err) => console.error("[protection] couldn't drop the restore-test database:", errText(err)));
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ── retention ──────────────────────────────────────────────────────────────

/** Move local files beyond retention aside, delete ones moved aside over a week ago, and trim off-site copies. */
export async function applyRetention(actor = "system"): Promise<string> {
  const r = await retention();
  const entries = await catalog(2000);
  const { dir } = backupDir();
  const plan = retentionPlan(entries, r);
  const moved: string[] = [];
  for (const p of plan.remove) {
    const e = entries.find((x) => x.id === p.id)!;
    await mkdir(join(dir, ".pruned"), { recursive: true, mode: 0o700 });
    for (const f of [e.file, e.metaFile, e.inventoryFile, e.metaFile.replace(/\.meta\.json$/, ".pin")]) {
      if (existsSync(join(dir, f))) await import("node:fs/promises").then((m) => m.rename(join(dir, f), join(dir, ".pruned", f)));
    }
    await pool.query("UPDATE backup_catalog SET removed_at = now(), removed_reason = $2 WHERE id = $1", [e.id, p.reason]);
    await vaultDelete([e.file, e.metaFile, e.inventoryFile]).catch((err) => console.error("[protection] couldn't remove a vault copy:", errText(err)));
    moved.push(e.file);
  }
  // Delete what was moved aside more than PRUNED_GRACE_DAYS ago (never a catalogued entry still kept).
  let deleted = 0;
  if (existsSync(join(dir, ".pruned"))) {
    const keptFiles = new Set(entries.filter((e) => !e.removedAt && !plan.remove.some((p) => p.id === e.id)).flatMap((e) => [e.file, e.metaFile, e.inventoryFile]));
    for (const f of await readdir(join(dir, ".pruned"))) {
      const st = await stat(join(dir, ".pruned", f));
      if (keptFiles.has(f) || Date.now() - st.mtimeMs < PRUNED_GRACE_DAYS * 86_400_000) continue;
      await unlink(join(dir, ".pruned", f));
      deleted++;
    }
  }
  let offsite = 0;
  const c = s3Config();
  if (c) {
    for (const p of externalPlan(entries, r)) {
      const e = entries.find((x) => x.id === p.id)!;
      try {
        const prefix = e.externalKey!.slice(0, e.externalKey!.length - e.file.length);
        for (const k of [e.externalKey!, `${prefix}${e.metaFile}.enc`, `${prefix}${e.inventoryFile}.enc`]) await deleteObject(c, k);
        await pool.query("UPDATE backup_catalog SET external_removed_at = now() WHERE id = $1", [e.id]);
        offsite++;
      } catch (err) {
        await event("prune", false, `couldn't remove an off-site copy: ${errText(err)}`, { catalogId: e.id });
      }
    }
  }
  const summary = `${moved.length} moved aside, ${deleted} old file(s) deleted, ${offsite} off-site cop${offsite === 1 ? "y" : "ies"} removed${plan.overLimit ? "; still over the storage limit (pinned and verified backups are never removed)" : ""}`;
  await event("prune", !plan.overLimit, summary, { actor, detail: { moved, keptBytes: plan.keptBytes } });
  return summary;
}

// ── the scheduled backup ───────────────────────────────────────────────────

/** The nightly job: tiered backup, check, off-site copy (weekly/monthly, or when the last copy is over a week old), retention. */
export async function scheduledBackup(opts: { actor?: string; tier?: Tier; assertOwner?: () => Promise<void> } = {}): Promise<string> {
  return withProtectionLock(async () => {
    const entries = await catalog(400);
    const tier = opts.tier ?? chooseTier(new Date(), entries.filter((e) => !e.removedAt || e.tier !== "daily"));
    await opts.assertOwner?.();
    const b = await takeBackup(tier, { actor: opts.actor });
    const parts = [`${tier} backup ${b.checkOk ? "taken and checked" : "taken but its check FAILED"}`];
    const lastOff = entries.find((e) => e.externalAt && !e.externalRemovedAt);
    const due = tier === "weekly" || tier === "monthly" || tier === "manual" || !lastOff || Date.now() - lastOff.externalAt!.getTime() > 7 * 86_400_000;
    if (b.id !== null && b.checkOk && due && s3Config()) {
      const off = await copyOffsite(b.id);
      parts.push(off.ok ? "copied off-site" : `off-site copy failed: ${off.message}`);
    }
    parts.push(await applyRetention(opts.actor));
    if (!b.checkOk) throw new Error(parts.join("; "));
    return parts.join("; ");
  });
}

// ── before a deploy serves traffic ─────────────────────────────────────────

export class DeployBlockedError extends Error { override name = "SchemaNotReadyError"; }

/**
 * Once per new commit on a protected database: a backup, checked, before
 * the new code serves anything. DEPLOY_BACKUP=required (the default when
 * protection is on) stops the start if it fails, so Railway keeps the old
 * deployment; best-effort only records the failure.
 */
export async function deployCheck(): Promise<void> {
  if (!(await protectionActive())) return;
  const mode = (process.env.DEPLOY_BACKUP?.trim().toLowerCase() || "required") as "required" | "best-effort" | "off";
  if (mode === "off") return;
  const commit = appCommit();
  if (!(await hasTable("protection_events"))) return;
  const last = (await pool.query("SELECT app_commit FROM protection_events WHERE kind = 'deploy_check' AND ok ORDER BY at DESC LIMIT 1")).rows[0]?.app_commit ?? null;
  if (commit && last === commit) return;
  // A guarded migration for this commit already took (and rehearsed) a backup.
  const released = (await pool.query("SELECT 1 FROM protection_events WHERE kind = 'migration' AND ok AND app_commit = $1 LIMIT 1", [commit])).rows.length > 0;
  try {
    const summary = released ? "the guarded migration's backup covers this deploy" : await withProtectionLock(async () => {
      const b = await takeBackup("pre-deploy", { actor: `deploy ${commit?.slice(0, 7) ?? "unknown"}` });
      if (!b.checkOk) throw new Error(`the pre-deploy backup's check failed: ${b.lines.join("; ").slice(0, 300)}`);
      return `pre-deploy backup taken and checked (${b.meta.tables} tables, ${b.meta.rows} rows)`;
    }, { waitMs: 10 * 60_000 });
    await event("deploy_check", true, summary);
    console.log(`[protection] ${summary}`);
  } catch (err) {
    await event("deploy_check", false, `deploy protection failed: ${errText(err)}`);
    if (mode === "required") throw new DeployBlockedError(`the pre-deploy backup failed, so this deploy won't start (Railway keeps the previous one): ${errText(err)}. See DATA_PROTECTION.md.`);
  }
}

// ── the guarded migration (AUTO_RELEASE) ───────────────────────────────────

/**
 * The guarded migration: on in production and staging, or on a database
 * marked so, unless AUTO_RELEASE=off; anywhere else only with AUTO_RELEASE=on.
 * A protected database is never migrated any other way (release.ts).
 */
export function autoReleaseEnabled(env: NodeJS.ProcessEnv = process.env, marked: string | null = null): boolean {
  const v = env.AUTO_RELEASE?.trim().toLowerCase();
  if (v === "on") return true;
  if (v === "off") return false;
  const e = (env.APP_ENV?.trim().toLowerCase() || env.RAILWAY_ENVIRONMENT_NAME?.trim().toLowerCase() || (env.NODE_ENV === "production" ? "production" : "")) as string;
  return e === "production" || e === "staging" || marked === "production" || marked === "staging";
}

// ── draining every other writer during a migration ────────────────────────

/**
 * The freeze (app_settings 'maintenance') stops this code's own writes, but
 * an older deployment that doesn't know it (Phase 00) keeps writing until
 * Railway stops it. So during a guarded migration the database itself
 * refuses writes from every other connection: new sessions default to read
 * only, existing ones are ended (their transactions roll back; the bot
 * catches up Discord messages it missed). This process's own connections opt
 * out. Always undone afterwards, and at the next start if the process died.
 */
/** Ends every other process's sessions on this database; this process's (named APP_NAME) are left alone. */
const ENDS_OTHERS = "SELECT count(*)::int AS n FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid() AND pid <> $1 AND application_name IS DISTINCT FROM $2) t";
const setWritable = (c: { query: (sql: string) => Promise<unknown> }) => c.query("SET default_transaction_read_only = off");
/**
 * This process's own new connections (the pool's and the backup tools', and
 * the child processes it starts) opt out of read only through PGOPTIONS,
 * which node-postgres and libpq read for every new connection.
 */
const WRITABLE = "-c default_transaction_read_only=off";
let savedPgOptions: string | undefined;
const optOut = () => { savedPgOptions = process.env.PGOPTIONS; process.env.PGOPTIONS = [savedPgOptions, WRITABLE].filter(Boolean).join(" "); };
const optBackIn = () => { if (savedPgOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = savedPgOptions; };

export async function drainWriters(): Promise<string> {
  const db = String((await pool.query("SELECT current_database() AS d")).rows[0].d);
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(db)) throw new Error("unexpected database name");
  optOut();
  const c = await pool.connect();
  try {
    await setWritable(c);
    await c.query(`ALTER DATABASE "${db}" SET default_transaction_read_only = on`);
    const { rows } = await c.query(ENDS_OTHERS, [lockPid ?? 0, APP_NAME]);
    return `${rows[0].n} other connection(s) ended; new ones are read only`;
  } finally {
    c.release(true);
  }
}

export async function undrainWriters(): Promise<void> {
  const c = await pool.connect();
  try {
    await setWritable(c);
    const db = String((await c.query("SELECT current_database() AS d")).rows[0].d);
    if (/^[A-Za-z0-9_-]{1,63}$/.test(db)) await c.query(`ALTER DATABASE "${db}" RESET default_transaction_read_only`);
    // Sessions opened during the drain keep read only for their lifetime: end them so everyone reconnects writable.
    await c.query(ENDS_OTHERS, [lockPid ?? 0, APP_NAME]);
  } finally {
    c.release(true);
    optBackIn();
  }
}

/** At start: a drain left behind by a release that died (no one holds the lock) is undone. */
export async function recoverDrain(): Promise<boolean> {
  const c = await pool.connect();
  try {
    await setWritable(c);
    const { rows } = await c.query("SELECT 1 FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = current_database() AND s.setrole = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)");
    if (!rows.length) return false;
    const free = (await c.query("SELECT pg_try_advisory_lock($1) AS ok", [PROTECTION_LOCK.toString()])).rows[0]?.ok;
    if (!free) return false;
    try {
      const db = String((await c.query("SELECT current_database() AS d")).rows[0].d);
      if (/^[A-Za-z0-9_-]{1,63}$/.test(db)) await c.query(`ALTER DATABASE "${db}" RESET default_transaction_read_only`);
      await c.query(ENDS_OTHERS, [0, APP_NAME]);
      console.error("[protection] a release that stopped part-way left the database read only: writes are allowed again");
      return true;
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [PROTECTION_LOCK.toString()]).catch(() => undefined);
    }
  } finally {
    c.release(true);
  }
}

const REPO = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..", import.meta.url.endsWith(".ts") ? "" : "..");

/** release/expected.json: for the last applied migration, the approved-transformations file and the migration it takes the database to. */
export async function expectedFor(lastApplied: string | null, lastPending: string): Promise<{ file: string; expect: { changes: ExpectedChange[] }; sha: string; transforms: Record<string, Record<string, TransformName>> }> {
  const index = JSON.parse(await readFile(join(REPO, "release", "expected.json"), "utf8")) as { releases: Array<{ from: string; to: string; expect: string }> };
  const entry = index.releases.find((r) => r.from === lastApplied && r.to === lastPending);
  if (!entry) throw new ReleaseBlockedError(`release/expected.json has no approved transformations from ${lastApplied ?? "an empty database"} to ${lastPending}: add and review one (DATA_PROTECTION.md)`);
  if (!/^[a-z0-9._-]+\.json$/i.test(entry.expect)) throw new ReleaseBlockedError("release/expected.json names a file outside release/");
  const raw = await readFile(join(REPO, "release", entry.expect));
  const parsed = JSON.parse(raw.toString("utf8")) as { changes: ExpectedChange[] };
  const problems = expectedProblems(parsed, Object.keys(TRANSFORMS));
  if (problems.length) throw new ReleaseBlockedError(`${entry.expect} isn't valid: ${problems.join("; ")}`);
  const transforms: Record<string, Record<string, TransformName>> = {};
  for (const ch of parsed.changes) if (ch.transforms) transforms[ch.table] = ch.transforms;
  return { file: entry.expect, expect: parsed, sha: createHash("sha256").update(raw).digest("hex"), transforms };
}

/** Migrate a rehearsal copy with this code, in a child process pointed at it (never at DATABASE_URL). */
export function migrateCopy(url: string): Promise<void> {
  const ts = import.meta.url.endsWith(".ts");
  const script = fileURLToPath(new URL(`../db/migrate.${ts ? "ts" : "js"}`, import.meta.url));
  return new Promise((ok, fail) => {
    const p = spawn(process.execPath, [...(ts ? ["--import", "tsx"] : []), script], { env: { ...process.env, DATABASE_URL: url, APP_ENV: "test", ALLOW_REMOTE_DATABASE: "1", CONFIRM_PRODUCTION: "", DATA_PROTECTION: "off", AUTO_RELEASE: "" }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr?.on("data", (d) => (err += String(d)));
    p.on("error", fail);
    p.on("close", (code) => (code === 0 ? ok() : fail(new Error(`migrating the rehearsal copy failed: ${errText(err.trim())}`))));
  });
}

export class ReleaseBlockedError extends Error { override name = "SchemaNotReadyError"; }

/**
 * Migrate a protected database automatically, only with full evidence, in
 * the new deploy before it serves. Steps: lock; re-read what's pending;
 * the approved transformations for exactly this step; freeze the board and
 * wait for running jobs; a pinned backup of the live database, checked;
 * restore it into a temporary database (exact compare), migrate that copy
 * with this code and check it against the approved transformations; check
 * the live database is still exactly the backup; migrate; check again.
 * Nothing is changed unless every step before the migration passed; then
 * the freeze is lifted. If the migrated database shows problems, it stays
 * frozen (the owner decides) and the deploy stops.
 */
export async function guardedRelease(): Promise<string[]> {
  const url = process.env.DATABASE_URL?.trim() ?? "";
  const commit = appCommit();
  const by = `auto-release ${commit?.slice(0, 7) ?? "unknown"}`;
  return withProtectionLock(async () => {
    const { migrationStatus, historyProblem, readMigrationFiles, migrate } = await import("../db/migrate.js");
    const { databaseIdentity } = await import("../db/release.js");
    const { maintenance, setMaintenance } = await import("../db/maintenance.js");
    const status = await migrationStatus();
    const drift = historyProblem(status);
    if (drift) throw new ReleaseBlockedError(drift);
    if (!status.pending.length) return [];
    const files = await readMigrationFiles();
    const lastApplied = status.applied.at(-1)?.name ?? null;
    const { expect, sha: expSha, transforms, file: expFile } = await expectedFor(lastApplied, status.pending.at(-1)!);
    const m0 = await maintenance(pool, true);
    // A freeze left by an earlier auto-release of this kind (one that stopped part-way) is this release's to lift.
    const wasFrozen = m0.on && !m0.by.startsWith("auto-release");
    const problems: string[] = [];
    let frozeHere = false;
    let drained = false;
    const undrainOnStop = async () => { if (drained) await undrainWriters().catch(() => undefined); };
    onShutdown("release drain", undrainOnStop, 5);
    try {
    const fail = async (why: string[]) => {
      if (drained) { await undrainWriters().catch((err) => console.error("[protection] couldn't allow writes again:", err)); drained = false; }
      if (frozeHere) await setMaintenance(pool, false, by, "auto-release refused: nothing changed").catch((err) => console.error("[protection] couldn't lift the freeze:", err));
      await event("migration", false, `guarded migration refused before any change: ${why.slice(0, 4).join("; ")}`, { actor: by, detail: { problems: why.slice(0, 40), pending: status.pending } });
      return new ReleaseBlockedError(`the guarded migration was refused and nothing was changed (Railway keeps the previous deploy): ${why.slice(0, 4).join("; ")}`);
    };
    if (!wasFrozen) { await setMaintenance(pool, true, by, `migrating ${status.pending.length} change(s)`); frozeHere = true; }
    // Jobs already running finish first (the freeze stops new ones).
    const until = Date.now() + 10 * 60_000;
    while ((await pool.query("SELECT name FROM job_state WHERE lease_until > now()").catch(() => ({ rows: [] }))).rows.length) {
      if (Date.now() > until) throw await fail(["background jobs were still running after 10 minutes"]);
      await new Promise((r) => setTimeout(r, 3_000));
    }
    // Nothing else may write from here until the migration is checked (an older deployment ignores the freeze).
    try {
      const drainedWhat = await drainWriters();
      drained = true;
      console.log(`[protection] writers drained: ${drainedWhat}`);
      await new Promise((r) => setTimeout(r, 1_500));
    } catch (err) {
      throw await fail([`couldn't drain other writers: ${errText(err)}`]);
    }
    let b: TakenBackup;
    try {
      b = await takeBackup("pre-migration", { actor: by, pinReason: `before ${status.pending.join(", ")}` });
    } catch (err) {
      throw await fail([`the pre-migration backup failed: ${errText(err)}`]);
    }
    if (!b.checkOk) throw await fail([`the pre-migration backup's check failed: ${b.lines.join("; ")}`]);
    const identity = await databaseIdentity();
    if (b.meta.sourceIdentity !== identity) problems.push("the backup's source identity isn't this database");
    const history = await (async () => { const c = client(url); await c.connect(); try { return await appliedHistory(c); } finally { await c.end(); } })();
    if (b.meta.historySha256 !== historySha(history)) problems.push("the migration history changed during the backup");
    // Rehearse on a temporary copy.
    let temp: { name: string; url: string } | null = null;
    let restored = false;
    let migrated: { ok: boolean; problems: string[]; notes: string[] } = { ok: false, problems: [], notes: [] };
    let pendingMatched = false;
    if (!problems.length) {
      try {
        temp = await createTempDatabase("specular_releasetest_");
        const r = await rehearse(b.metaPath, temp.url);
        restored = r.ok;
        if (!r.ok) problems.push(...r.problems.map((p) => `restore: ${p}`));
        if (b.id !== null) await pool.query("UPDATE backup_catalog SET rehearsed_at = now(), rehearsal_ok = $2 WHERE id = $1", [b.id, r.ok]);
        if (r.ok) {
          const c = client(temp.url);
          await c.connect();
          await c.query("DO $$ BEGIN IF to_regclass('public.db_identity') IS NOT NULL THEN UPDATE db_identity SET role = 'rehearsal', id = gen_random_uuid(); END IF; END $$");
          const pre = await takeInventory(c, { canUnseal, transforms });
          const before = await appliedHistory(c);
          await c.end();
          await migrateCopy(temp.url);
          const c2 = client(temp.url);
          await c2.connect();
          const post = await takeInventory(c2, { canUnseal, columnsFrom: pre });
          const ran = (await appliedHistory(c2)).filter((h) => !before.some((x) => x.name === h.name));
          await c2.end();
          const pendingSigs = status.pending.map((n) => `${n}:${files.find((f) => f.name === n)!.checksum}`).join(",");
          pendingMatched = ran.map((x) => `${x.name}:${x.checksum}`).join(",") === pendingSigs;
          if (!pendingMatched) problems.push(`the copy ran ${ran.map((x) => x.name).join(", ") || "nothing"}, the database has pending ${status.pending.join(", ")}`);
          migrated = compareInventories(pre, post, expect);
          problems.push(...migrated.problems.map((p) => `migrated copy: ${p}`));
        }
      } catch (err) {
        problems.push(`rehearsal: ${errText(err)}`);
      } finally {
        if (temp) await dropTempDatabase(temp.name).catch((err) => console.error("[protection] couldn't drop the rehearsal database:", errText(err)));
      }
    }
    // The live database must still be exactly the backup (the ops journals may only gain rows).
    if (!problems.length) {
      const backed = JSON.parse(await readFile(join(b.dir, b.meta.inventoryFile), "utf8")) as Inventory;
      const c = client(url);
      await c.connect();
      try {
        const now = await takeInventory(c, { canUnseal, columnsFrom: backed });
        const same = compareInventories(backed, now, {}, { mode: "exact" });
        if (!same.ok) problems.push(...same.problems.map((p) => `changed since the backup: ${p}`));
      } finally {
        await c.end();
      }
    }
    const manifest = sealManifest({
      createdAt: new Date().toISOString(), operator: by,
      database: { identity, name: b.meta.database }, targetCommit: commit,
      pending: status.pending.map((name) => ({ name, checksum: files.find((f) => f.name === name)!.checksum })),
      backup: { file: b.meta.file, sha256: b.meta.sha256, inventorySha256: b.meta.inventorySha256 ?? "", schemaLast: b.meta.schemaLast, sourceIdentity: b.meta.sourceIdentity ?? "", historySha256: b.meta.historySha256 ?? "" },
      rehearsal: { restoredVerified: restored, migratedPreserved: migrated.ok && !problems.length, at: new Date().toISOString(), problems: problems.slice(0, 40), notes: migrated.notes.length, pendingMatched },
      expected: { sha256: expSha, changes: expect.changes.length },
    });
    await writeFile(join(b.dir, `${basename(b.metaPath, ".meta.json")}.release.json`), JSON.stringify(manifest, null, 1), { mode: 0o600 });
    if (problems.length) throw await fail(problems);
    // Migrate, then check every earlier row against the frozen state.
    const c = client(url);
    await c.connect();
    await setWritable(c);
    try {
      const pre = await takeInventory(c, { canUnseal, transforms });
      const applied = await migrate({ by: `${by} (manifest ${manifest.sha256.slice(0, 12)})` });
      const post = await takeInventory(c, { canUnseal, columnsFrom: pre });
      const r = compareInventories(pre, post, expect);
      await c.query("INSERT INTO release_runs (manifest_sha, target_commit, migrations, result, detail, operator, finished_at) VALUES ($1, $2, $3, $4, $5, $6, now())", [manifest.sha256, commit, applied, r.ok ? "preserved" : "problems", JSON.stringify({ problems: r.problems.slice(0, 40), notes: r.notes.length, expected: expFile }), by]).catch((err) => console.error("[protection] couldn't record the release run:", err));
      // Writes are allowed again either way: the old deployment keeps serving on the (additive) new schema until Railway switches.
      await undrainWriters().catch((err) => console.error("[protection] couldn't allow writes again:", err));
      drained = false;
      if (!r.ok) {
        await event("migration", false, `migrated, but the check found problems: the board stays frozen until the owner reviews (${r.problems.slice(0, 3).join("; ")})`, { catalogId: b.id, actor: by, detail: { applied, problems: r.problems.slice(0, 40) } });
        throw new ReleaseBlockedError(`migrated ${applied.length} change(s) but the preservation check found problems; the board stays frozen. Restore from backup ${b.meta.file} if needed (DATA_PROTECTION.md).`);
      }
      if (frozeHere) await setMaintenance(pool, false, by, "auto-release done");
      // A backup taken before the catalog existed (the release that adds it) is catalogued now, with its results.
      if (b.id === null) {
        b.id = await addToCatalog(b.meta, "pre-migration", `before ${status.pending.join(", ")}`);
        if (b.id !== null) {
          await pool.query("UPDATE backup_catalog SET checked_at = now(), check_ok = true, rehearsed_at = now(), rehearsal_ok = true, vault_at = CASE WHEN $2 THEN now() END WHERE id = $1", [b.id, b.vaulted]);
          await event("backup", true, `pre-migration backup taken: ${b.meta.tables} tables, ${b.meta.rows} rows, ${b.meta.encrypted ? "encrypted" : "not encrypted"}`, { catalogId: b.id, actor: by });
          await event("check", true, "checksum and archive read back", { catalogId: b.id, actor: by });
        }
      }
      await event("migration", true, `migrated ${applied.length} change(s) with a verified, rehearsed backup; every existing record preserved`, { catalogId: b.id, actor: by, detail: { applied, manifest: manifest.sha256.slice(0, 12) } });
      // Off-site copy of the pre-migration backup, best effort.
      if (b.id !== null && s3Config()) await copyOffsite(b.id).catch(() => undefined);
      return applied;
    } finally {
      await c.end().catch(() => undefined);
    }
    } finally {
      if (drained) await undrainWriters().catch((err) => console.error("[protection] couldn't allow writes again:", err));
    }
  }, { waitMs: 15 * 60_000 });
}

// ── recovery ───────────────────────────────────────────────────────────────

/**
 * An emergency recovery copy: the backup restored into a NEW database on
 * the same server (never over the live one) and compared. The owner then
 * points DATABASE_URL at it in Railway, and brings across anything recorded
 * after the backup (`npm run ops -- since`).
 */
export async function recoveryCopy(id: number, actor: string): Promise<{ ok: boolean; message: string; database?: string }> {
  return withProtectionLock(async () => {
    const e = await catalogEntry(id);
    if (!e) return { ok: false, message: "no such backup" };
    const { dir } = backupDir();
    const work = join(dir, `.recovery-${process.pid}-${Date.now()}`);
    try {
      const c = s3Config();
      let metaPath = await materialize(e, work);
      if (!metaPath) {
        if (!c || !e.externalKey || e.externalRemovedAt) return { ok: false, message: "the backup's files aren't on this server, in the vault, or off-site" };
        metaPath = await fetchOffsite(e, work, c);
      }
      const t = await createTempDatabase("specular_recovery_");
      const r = await rehearse(metaPath, t.url);
      const message = r.ok ? `restored into a new database "${t.name}" on the same server and verified. Nothing live was changed.` : `restored into "${t.name}" but the comparison found problems: ${r.problems.slice(0, 3).join("; ")}`;
      await event("recovery", r.ok, message, { catalogId: id, actor, detail: { database: t.name } });
      return { ok: r.ok, message, database: t.name };
    } catch (err) {
      await event("recovery", false, `recovery copy failed: ${errText(err)}`, { catalogId: id, actor });
      return { ok: false, message: errText(err) };
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}

/** What changed in a database since a backup: per table, the primary keys added, changed and removed (keys only, never values). */
export async function since(metaPath: string, url = process.env.DATABASE_URL ?? ""): Promise<Array<{ table: string; added: number; changed: string[]; removed: string[]; rowsBefore: number; rowsNow: number }>> {
  const { meta, dir } = await readMeta(metaPath);
  const backed = JSON.parse(await readFile(join(dir, meta.inventoryFile), "utf8")) as Inventory;
  const c = client(url);
  await c.connect();
  let now: Inventory;
  try { now = await takeInventory(c, { canUnseal, columnsFrom: backed }); } finally { await c.end(); }
  const out: Array<{ table: string; added: number; changed: string[]; removed: string[]; rowsBefore: number; rowsNow: number }> = [];
  for (const [table, b] of Object.entries(backed.tables)) {
    const a = now.tables[table];
    if (!a) { out.push({ table, added: 0, changed: [], removed: ["(table gone)"], rowsBefore: b.rows, rowsNow: 0 }); continue; }
    if (b.rowHashes && a.rowHashes) {
      const d = rowDiff(b.rowHashes, a.rowHashes);
      if (d.extra || d.changed.length || d.missing.length) out.push({ table, added: d.extra, changed: d.changed, removed: d.missing, rowsBefore: b.rows, rowsNow: a.rows });
    } else if (a.rows !== b.rows) out.push({ table, added: Math.max(0, a.rows - b.rows), changed: [], removed: [], rowsBefore: b.rows, rowsNow: a.rows });
  }
  for (const table of Object.keys(now.tables).filter((t) => !backed.tables[t])) out.push({ table, added: now.tables[table]!.rows, changed: [], removed: [], rowsBefore: 0, rowsNow: now.tables[table]!.rows });
  return out;
}

// ── status (dashboard, Inbox, bridge) ──────────────────────────────────────

export interface ProtectionStatus {
  active: boolean;
  lastBackup: { at: Date; tier: string; checkOk: boolean | null } | null;
  lastFailure: { at: Date; kind: string; summary: string } | null;
  nextBackup: Date;
  nextRestoreTest: Date;
  lastRestoreTest: { at: Date; ok: boolean; summary: string } | null;
  lastVerifiedRestore: Date | null;
  external: { configured: boolean; last: Date | null; lastError: string | null; bytes: number };
  local: { dir: string; persistent: boolean; where: string; bytes: number; count: number; freeBytes: number | null; vaulted: number };
  encrypted: boolean;
  deploy: { at: Date; ok: boolean; summary: string; commit: string | null } | null;
  migration: { at: Date; ok: boolean; summary: string } | null;
  autoRelease: boolean;
  frozen: boolean;
  railwayVolumeBackups: { confirmedAt: string; by: string } | null;
  retention: Retention;
  events: Array<{ at: Date; kind: string; ok: boolean; summary: string; actor: string }>;
}

/** The next time a daily cron at hh:mm (studio time) fires after `now`, as an instant. */
export function nextAt(now: Date, hh: number, mm: number, weekday: number | null = null, zone = ORG_TZ): Date {
  for (let i = 0; i <= 8 * 24 * 60; i += 15) {
    const t = new Date(Math.floor(now.getTime() / 900_000) * 900_000 + (i + 15) * 60_000);
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(t).map((p) => [p.type, p.value]));
    const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(String(parts.weekday));
    if (Number(parts.hour) === hh && Number(parts.minute) === mm - (mm % 15) && (weekday === null || wd === weekday)) return new Date(t.getTime() + (mm % 15) * 60_000);
  }
  return new Date(now.getTime() + 86_400_000);
}

export const BACKUP_CRON = { hh: 3, mm: 20, cron: "20 3 * * *" } as const;
export const RESTORE_TEST_CRON = { hh: 4, mm: 40, weekday: 0, cron: "40 4 * * 0" } as const;

export async function protectionStatus(now = new Date()): Promise<ProtectionStatus> {
  const entries = await catalog(2000);
  const live = entries.filter((e) => !e.removedAt);
  const events = (await hasTable("protection_events")) ? (await pool.query("SELECT at, kind, ok, summary, actor, app_commit FROM protection_events ORDER BY at DESC LIMIT 200")).rows : [];
  const ev = (kind: string) => events.find((e) => e.kind === kind);
  const lastRt = ev("restore_test");
  const deploy = ev("deploy_check");
  const mig = ev("migration");
  const fail = events.find((e) => !e.ok);
  const bd = backupDir();
  let freeBytes: number | null = null;
  try { const s = statfsSync(existsSync(bd.dir) ? bd.dir : tmpdir()); freeBytes = Number(s.bavail) * Number(s.bsize); } catch { freeBytes = null; }
  const off = entries.filter((e) => e.externalAt && !e.externalRemovedAt);
  const { rows: settings } = await pool.query("SELECT key, value FROM app_settings WHERE key IN ('maintenance', 'railway_volume_backups')").catch(() => ({ rows: [] as Array<{ key: string; value: string }> }));
  const setting = (k: string) => { try { const v = settings.find((s) => s.key === k)?.value; return v ? JSON.parse(String(v)) : null; } catch { return null; } };
  const errEntry = entries.find((e) => e.externalError);
  const lastExtError = errEntry && (!off[0] || errEntry.createdAt >= off[0].createdAt) ? errEntry.externalError : null;
  return {
    active: await protectionActive().catch(() => false),
    lastBackup: live[0] ? { at: live[0].createdAt, tier: live[0].tier, checkOk: live[0].checkOk } : null,
    lastFailure: fail ? { at: fail.at, kind: fail.kind, summary: fail.summary } : null,
    nextBackup: nextAt(now, BACKUP_CRON.hh, BACKUP_CRON.mm),
    nextRestoreTest: nextAt(now, RESTORE_TEST_CRON.hh, RESTORE_TEST_CRON.mm, RESTORE_TEST_CRON.weekday),
    lastRestoreTest: lastRt ? { at: lastRt.at, ok: lastRt.ok, summary: lastRt.summary } : null,
    lastVerifiedRestore: events.find((e) => e.kind === "restore_test" && e.ok)?.at ?? null,
    external: { configured: Boolean(s3Config()), last: off[0]?.externalAt ?? null, lastError: lastExtError, bytes: off.reduce((n, e) => n + e.bytes, 0) },
    local: { dir: bd.dir, persistent: bd.persistent, where: bd.why, bytes: live.reduce((n, e) => n + e.bytes, 0), count: live.length, freeBytes, vaulted: live.filter((e) => e.vaultAt).length },
    encrypted: (() => { try { return Boolean(encryptionKey()); } catch { return false; } })(),
    deploy: deploy ? { at: deploy.at, ok: deploy.ok, summary: deploy.summary, commit: deploy.app_commit ?? null } : null,
    migration: mig ? { at: mig.at, ok: mig.ok, summary: mig.summary } : null,
    autoRelease: autoReleaseEnabled(),
    frozen: Boolean(setting("maintenance")?.on),
    railwayVolumeBackups: setting("railway_volume_backups"),
    retention: await retention(),
    events: events.slice(0, 40).map((e) => ({ at: e.at, kind: e.kind, ok: e.ok, summary: e.summary, actor: e.actor })),
  };
}

/** What needs the owner's attention, most serious first. Thresholds: a day and a half for backups, nine days off-site, five weeks for a restore test. */
export function protectionAlerts(s: ProtectionStatus, now = new Date()): Array<{ key: string; title: string; why: string; tone: "danger" | "warn" }> {
  const out: Array<{ key: string; title: string; why: string; tone: "danger" | "warn" }> = [];
  const hours = (d: Date) => (now.getTime() - d.getTime()) / 3_600_000;
  if (!s.active) return out;
  if (!s.lastBackup) out.push({ key: "none", title: "No automatic backup yet", why: "The first runs tonight; take one now from Data protection.", tone: "danger" });
  else if (hours(s.lastBackup.at) > 36) out.push({ key: "stale", title: "The last backup is over a day and a half old", why: "Check the data-backup job in the Automation Centre.", tone: "danger" });
  if (s.lastBackup && s.lastBackup.checkOk === false) out.push({ key: "check", title: "The latest backup failed its check", why: "Its checksum or archive didn't read back. Take a new one.", tone: "danger" });
  if (s.deploy && !s.deploy.ok) out.push({ key: "deploy", title: "A deploy was blocked by data protection", why: s.deploy.summary.slice(0, 160), tone: "danger" });
  if (s.migration && !s.migration.ok) out.push({ key: "migration", title: "A guarded migration was refused or found problems", why: s.migration.summary.slice(0, 160), tone: "danger" });
  if (!s.encrypted) out.push({ key: "key", title: "Backups aren't encrypted", why: "Set BACKUP_ENCRYPTION_KEY in Railway; without it nothing is copied off-site.", tone: "warn" });
  if (!s.external.configured) out.push({ key: "offsite", title: "No off-site backup storage", why: "Every copy is on Railway. Add BACKUP_S3_* (see DATA_PROTECTION.md).", tone: "warn" });
  else if (!s.external.last || hours(s.external.last) > 9 * 24) out.push({ key: "offsite-stale", title: "The off-site copy is over 9 days old", why: s.external.lastError ?? "The weekly copy hasn't gone out.", tone: "danger" });
  if (!s.lastVerifiedRestore || hours(s.lastVerifiedRestore) > 35 * 24) out.push({ key: "restore", title: s.lastVerifiedRestore ? "No successful restore test in five weeks" : "No successful restore test yet", why: s.lastRestoreTest && !s.lastRestoreTest.ok ? s.lastRestoreTest.summary.slice(0, 160) : "Run one from Data protection.", tone: s.lastRestoreTest && !s.lastRestoreTest.ok ? "danger" : "warn" });
  if (!s.local.persistent && !s.local.vaulted) out.push({ key: "disk", title: "Backups are only on temporary disk", why: "A redeploy wipes them and the vault database couldn't be used. Add a Railway volume at /data, or rely on the off-site copy.", tone: "warn" });
  return out;
}

/** The bridge's backup-health indicator: times and outcomes only, nothing from the database. */
export async function backupHealth(): Promise<Record<string, unknown>> {
  const s = await protectionStatus();
  return {
    lastBackupAt: s.lastBackup?.at.toISOString() ?? null,
    lastBackupChecked: s.lastBackup?.checkOk ?? null,
    offsiteConfigured: s.external.configured,
    lastOffsiteAt: s.external.last?.toISOString() ?? null,
    lastRestoreTestAt: s.lastRestoreTest?.at.toISOString() ?? null,
    lastRestoreTestOk: s.lastRestoreTest?.ok ?? null,
    alerts: protectionAlerts(s).length,
  };
}
