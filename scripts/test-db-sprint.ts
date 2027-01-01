/**
 * Sprint 01's database tests, run by test-db.ts on its isolated *_test
 * database after the baseline tests: release safety (migrations, locks),
 * publication reconciliation, channel identity, and the later sections as
 * they're added. Each block cleans up after itself (soft-removing records,
 * as the baseline tests do).
 */
import type { FastifyInstance } from "fastify";
import type pg from "pg";

export type Check = (label: string, got: unknown, want: unknown) => void;

export interface Ctx {
  t: Check;
  pool: pg.Pool;
  app: FastifyInstance;
  cookie: string;
  today: string;
  shiftDate: (d: string, n: number) => string;
}

export async function sprintDbTests(ctx: Ctx): Promise<void> {
  await releaseSafety(ctx);
  await publicationScenarios(ctx);
  await channelIdentityScenario(ctx);
  await credentialRotation(ctx);
}

async function releaseSafety({ t, pool }: Ctx): Promise<void> {
  const { migrate, migrationStatus, MIGRATION_LOCK } = await import("../src/db/migrate.js");
  const { mkdtemp, writeFile, readdir, copyFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const status = await migrationStatus();
  t("migrations: every file applied, each with its checksum, no drift or unknown", [status.pending, status.drift, status.unknown, status.unchecked], [[], [], [], []]);
  // Two migrators at once: the second waits on the advisory lock, then finds nothing to do.
  const runs = await Promise.all([migrate({ log: () => undefined }), migrate({ log: () => undefined })]);
  t("two migrators started together: one waits for the other's lock, nothing is applied twice", runs.map((r) => r.length), [0, 0]);
  const locked = await pool.connect();
  await locked.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK.toString()]);
  let finished = false;
  const waiting = migrate({ log: () => undefined }).then(() => (finished = true));
  await new Promise((r) => setTimeout(r, 300));
  const whileLocked = finished;
  await locked.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK.toString()]);
  locked.release();
  await waiting;
  t("…a migrator really waits while another holds the lock", [whileLocked, finished], [false, true]);
  // A failing migration rolls back entirely; an edited applied file stops the next run.
  const dir = await mkdtemp(join(tmpdir(), "mig-"));
  const src = new URL("../src/db/migrations/", import.meta.url);
  for (const f of await readdir(src)) await copyFile(new URL(f, src), join(dir, f));
  await writeFile(join(dir, "900_test_fails.sql"), "CREATE TABLE sprint_mig_probe (id int);\nSELECT 1/0;");
  const failed = await migrate({ dir, log: () => undefined }).then(() => "applied", (e: Error) => e.message);
  const probe = (await pool.query("SELECT to_regclass('public.sprint_mig_probe') AS t")).rows[0].t;
  t("a migration that fails part-way is rolled back whole: its table isn't left behind, and it isn't recorded", [failed.includes("rolled back"), probe, (await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE name = '900_test_fails.sql'")).rows[0].n], [true, null, 0]);
  await writeFile(join(dir, "900_test_fails.sql"), "-- migrate: no-transaction\nCREATE TABLE IF NOT EXISTS sprint_mig_probe (id int);");
  await migrate({ dir, log: () => undefined });
  await writeFile(join(dir, "900_test_fails.sql"), "-- migrate: no-transaction\nCREATE TABLE IF NOT EXISTS sprint_mig_probe (id int, changed int);");
  const drift = await migrate({ dir, log: () => undefined }).then(() => "ran", (e: Error) => e.message);
  t("a no-transaction migration applies and is recorded; editing it afterwards stops the next run as drift", drift.includes("edited after they ran"), true);
  // Tidy: this probe isn't one of the real migrations.
  await pool.query("DROP TABLE IF EXISTS sprint_mig_probe");
  await pool.query("DELETE FROM schema_migrations WHERE name = '900_test_fails.sql'");
  // The audit trail refuses to be rewritten.
  const { audit } = await import("../src/db/audit.js");
  const id = await audit({ action: "test.append-only", entityType: "test", entityId: 1, after: { api_key: "sk-secret", ok: true } });
  const stored = (await pool.query("SELECT after FROM audit_events WHERE id = $1", [id])).rows[0].after;
  const upd = await pool.query("UPDATE audit_events SET action = 'x' WHERE id = $1", [id]).then(() => "updated", (e: Error) => e.message);
  const del = await pool.query("DELETE FROM audit_events WHERE id = $1", [id]).then(() => "deleted", (e: Error) => e.message);
  t("audit events are stored redacted and can't be updated or deleted", [stored.api_key, stored.ok, upd.includes("append-only"), del.includes("append-only")], ["[redacted]", true, true, true]);
}

async function publicationScenarios({ t, pool, app, cookie, today, shiftDate }: Ctx): Promise<void> {
  const { reconcilePosts } = await import("../src/jobs/postcheck.js");
  const { restoreMoves } = await import("../src/db/records.js");
  const { undoMatch, confirmReview, rejectReview, listReviewQueue } = await import("../src/db/publications.js");
  const ch = "Specular Comics";
  await pool.query("INSERT INTO youtube_channels (channel, input) VALUES ($1, 'x') ON CONFLICT (channel) DO NOTHING", [ch]);
  const mk = async (code: string, title: string, air: string, createdDaysAgo = 20) => Number((await pool.query(
    `INSERT INTO records (kind, category, channel, code, title, air_date, status, parsed_by, confidence, source_message_id, raw_content, created_at)
     VALUES ('assignment', 'stories', $1, $2, $3, $4::date, 'open', 'test', 1, $5, '', now() - make_interval(days => $6)) RETURNING id`,
    [ch, code, title, air, `sc-${code}`, createdDaysAgo],
  )).rows[0].id);
  const up = (id: string, title: string, daysAgo: number) =>
    pool.query(`INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ($1, $2, $3, now() - make_interval(days => $4), 'https://youtu.be/' || $1, 'long', true)`, [id, ch, title, daysAgo]);
  const st = async (id: number) => (await pool.query("SELECT uploaded_at IS NOT NULL AS up, posted_video_id AS v, status FROM records WHERE id = $1", [id])).rows[0];

  // Scenario C: a future assignment and an OLD upload with the same title.
  const future = await mk("SC-1", "What If Kaiju No 8 Joined The Avengers?", shiftDate(today, 6));
  await up("scOldSame01", "What If Kaiju No 8 Joined The Avengers?", 200);
  // …and an unrelated upload near its day.
  await up("scUnrelat01", "Every Minecraft Boss Ranked", 0);
  await reconcilePosts(restoreMoves, today);
  t("Scenario C: a future video stays open when only an old upload has its title, and an unrelated upload doesn't complete it", await st(future), { up: false, v: null, status: "open" });
  // A legitimate early upload with the same title, after it was on the board.
  await up("scEarlyOk01", "What If Kaiju No 8 Joined The Avengers?", 1);
  const found = await reconcilePosts(restoreMoves, today);
  t("…then a real early upload (same title, published after it was entered, inside the window) is confirmed", [found.map((f) => f.videoId), await st(future)], [["scEarlyOk01"], { up: true, v: "scEarlyOk01", status: "done" }]);
  const hist = (await pool.query("SELECT confidence, status, source FROM publication_matches WHERE record_id = $1 AND status = 'applied'", [future])).rows;
  t("…recorded in the reconciliation history as confirmed, posted after all", hist, [{ confidence: "confirmed", status: "applied", source: "posted-after-all" }]);
  const mid = Number((await pool.query("SELECT id FROM publication_matches WHERE record_id = $1 AND status = 'applied'", [future])).rows[0].id);
  await undoMatch(mid, "test");
  t("Undo puts the video back exactly as it was (open, not uploaded, no video)", await st(future), { up: false, v: null, status: "open" });
  const audits = (await pool.query("SELECT action FROM audit_events WHERE entity_type = 'record' AND entity_id = $1 ORDER BY id", [String(future)])).rows.map((r) => r.action);
  t("…both the match and its undo are in the audit trail", audits, ["publication.matched", "publication.undone"]);

  // Ambiguous: two uploads with its title → queued, confirmed by the owner; and one rejected.
  const amb = await mk("SC-2", "Could Saitama Beat Every Hashira?", shiftDate(today, -1));
  await up("scAmbA00001", "Could Saitama Beat Every Hashira?", 1);
  await up("scAmbB00001", "Could Saitama Beat Every Hashira?", 0);
  await reconcilePosts(restoreMoves, today);
  const q = (await listReviewQueue()).filter((m) => m.recordId === amb);
  t("two uploads fit one video: nothing applied, one review item with both candidates", [await st(amb), q.length, q[0]?.evidence.candidates?.length], [{ up: false, v: null, status: "open" }, 1, 2]);
  const queuePage = await app.inject({ method: "GET", url: "/publications", headers: { cookie } });
  t("the review queue page lists it with its evidence", [queuePage.statusCode, queuePage.body.includes("Could Saitama Beat Every Hashira?"), queuePage.body.includes(`/publications/${q[0]!.id}/confirm`)], [200, true, true]);
  await confirmReview(q[0]!.id, "test", "scAmbB00001");
  t("the owner confirms one candidate: applied as a manual match", [await st(amb), (await pool.query("SELECT confidence FROM publication_matches WHERE record_id = $1 AND status = 'applied'", [amb])).rows[0]?.confidence], [{ up: true, v: "scAmbB00001", status: "done" }, "manual"]);
  const rej = await mk("SC-3", "What If Denji Was In Bleach?", shiftDate(today, -1));
  await up("scRejA00001", "What If Denji Was In Bleach?", 0);
  await up("scRejB00001", "What If Denji Was In Bleach?", 1);
  await reconcilePosts(restoreMoves, today);
  const q2 = (await listReviewQueue()).find((m) => m.recordId === rej)!;
  await rejectReview(q2.id, "test");
  await reconcilePosts(restoreMoves, today);
  t("a rejected pair isn't asked about again, and the video stays open", [(await listReviewQueue()).filter((m) => m.recordId === rej).length, await st(rej)], [0, { up: false, v: null, status: "open" }]);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [[future, amb, rej]]);
}

async function channelIdentityScenario({ t, pool }: Ctx): Promise<void> {
  const { setChannelLink, reconcileIdentity, channelIdentities, archiveLabel } = await import("../src/jobs/youtube.js");
  const ch = "Specular Sleep";
  await pool.query("DELETE FROM youtube_channels WHERE channel = $1", [ch]);
  await setChannelLink(ch, "https://www.youtube.com/@fictional-sleep");
  await pool.query("UPDATE youtube_channels SET youtube_id = 'UCfictionalSleep0000001' WHERE channel = $1", [ch]);
  t("Scenario B: linking a fictional channel records its identity", await reconcileIdentity(ch, "UCfictionalSleep0000001", "Fictional Sleep", "https://www.youtube.com/@fictional-sleep"), "first");
  for (let i = 0; i < 3; i++) {
    await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board, youtube_channel_id) VALUES ($1, $2, $3, now() - make_interval(days => $4), 'https://youtu.be/x', 'long', true, 'UCfictionalSleep0000001')", [`sleepHist0${i}`, ch, `Sleep History ${i}`, 30 + i]);
    await pool.query("INSERT INTO video_views (video_id, at, views) VALUES ($1, now() - interval '1 day', 1000)", [`sleepHist0${i}`]);
  }
  const count = async () => Number((await pool.query("SELECT count(*)::int AS n FROM uploads WHERE channel = $1", [ch])).rows[0].n);
  const views = async () => Number((await pool.query("SELECT count(*)::int AS n FROM video_views WHERE video_id LIKE 'sleepHist0%'")).rows[0].n);
  // A corrected URL for the same channel.
  await setChannelLink(ch, "youtube.com/@Fictional-Sleep ");
  const reset = (await pool.query("SELECT youtube_id FROM youtube_channels WHERE channel = $1", [ch])).rows[0].youtube_id;
  t("…changing its URL keeps every upload and view snapshot (it used to delete them all)", [reset, await count(), await views()], [null, 3, 3]);
  t("…and when the new URL resolves to the same YouTube channel, history stays put", [await reconcileIdentity(ch, "UCfictionalSleep0000001", null, "youtube.com/@Fictional-Sleep"), await count()], ["same", 3]);
  // A genuinely different channel.
  await setChannelLink(ch, "https://www.youtube.com/@another-sleep");
  t("…a genuinely different channel: the old one's uploads are archived under their own label, not counted as the new channel's", [await reconcileIdentity(ch, "UCanotherSleep000000002", "Another", "https://www.youtube.com/@another-sleep"), await count(), Number((await pool.query("SELECT count(*)::int AS n FROM uploads WHERE channel = $1", [archiveLabel(ch, "UCfictionalSleep0000001")])).rows[0].n), await views()], ["replaced", 0, 3, 3]);
  const ids = await channelIdentities(ch);
  t("…both identities stay distinguishable, the old one archived with its uploads", ids.map((i) => [i.youtubeId, i.status, i.uploads]), [["UCanotherSleep000000002", "active", 0], ["UCfictionalSleep0000001", "archived", 3]]);
  await setChannelLink(ch, "https://www.youtube.com/@fictional-sleep");
  t("…linking back to the original brings its history back", [await reconcileIdentity(ch, "UCfictionalSleep0000001", null, "https://www.youtube.com/@fictional-sleep"), await count()], ["reactivated", 3]);
  await setChannelLink(ch, "");
  t("…clearing the link disconnects it and keeps everything", [await count(), await views(), (await channelIdentities(ch)).find((i) => i.youtubeId === "UCfictionalSleep0000001")?.status], [3, 3, "disconnected"]);
}

async function credentialRotation({ t, pool }: Ctx): Promise<void> {
  const { sealValue, openValue } = await import("../src/db/crypto.js");
  const { rotate, readSealed, summarise } = await import("./keys.js");
  // Synthetic credentials sealed the legacy way (as production's are today).
  await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('anthropic', $1, true) ON CONFLICT (key) DO UPDATE SET value = $1, secret = true", [sealValue("sk-ant-SYNTHETIC-test-key")]);
  await pool.query("INSERT INTO network_analytics_links (youtube_id, title, refresh_token, scopes) VALUES ('UCsyntheticAnalytics01', 'Synthetic', $1, 'x') ON CONFLICT (youtube_id) DO UPDATE SET refresh_token = $1", [sealValue("1//synthetic-refresh-token")]);
  const before = summarise(await readSealed());
  process.env.DATA_ENCRYPTION_KEY = "ab".repeat(32);
  const dry = await rotate(false);
  const stillLegacy = summarise(await readSealed()).byFormat.legacy;
  const done = await rotate(true);
  const after = summarise(await readSealed());
  const values = await readSealed();
  t("key rotation: a dry run changes nothing; applied, every stored credential is re-encrypted under the new key and still opens", [
    dry.changed >= 2, stillLegacy === before.byFormat.legacy, done.changed, after.unreadable, after.stale,
    openValue(values.find((v) => v.id === "anthropic")!.sealed), openValue(values.find((v) => v.id === "UCsyntheticAnalytics01")!.sealed),
  ], [true, true, dry.changed, [], 0, "sk-ant-SYNTHETIC-test-key", "1//synthetic-refresh-token"]);
  // A value nobody can open stops rotation before anything is written.
  await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('tumblr', 'bm90LWEtcmVhbC1zZWFsZWQtdmFsdWUtYXQtYWxsLXRoaXMtaXMtbG9uZw==', true) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value");
  process.env.DATA_ENCRYPTION_KEY = "cd".repeat(32);
  process.env.DATA_ENCRYPTION_KEY_PREVIOUS = "ab".repeat(32);
  const refused = await rotate(true).then(() => "rotated", (e: Error) => e.message);
  const untouched = (await readSealed()).find((v) => v.id === "anthropic")!.sealed.startsWith(`v2:`);
  t("…an unreadable stored value stops the rotation with nothing changed (never blanked)", [refused.includes("can't be opened"), untouched, (await pool.query("SELECT value FROM app_settings WHERE key = 'tumblr'")).rows[0].value.length > 10], [true, true, true]);
  const rollbackAudit = (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'secrets.rotated'")).rows[0].n;
  t("…and the successful rotation is in the audit trail once", rollbackAudit, 1);
  await pool.query("DELETE FROM app_settings WHERE key IN ('anthropic', 'tumblr')");
  await pool.query("DELETE FROM network_analytics_links WHERE youtube_id = 'UCsyntheticAnalytics01'");
  delete process.env.DATA_ENCRYPTION_KEY;
  delete process.env.DATA_ENCRYPTION_KEY_PREVIOUS;
}
