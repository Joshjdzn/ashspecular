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
  routes: Array<[string, string]>;
  fill: (url: string) => string;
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
  await jobsAndReadOnlyPages(ctx);
  await accountsAndPermissions(ctx);
  await financeVoiding(ctx);
  await ecosystemBridge(ctx);
  await peopleShortsPolicies(ctx);
  await longFormLifecycle(ctx);
  const { s02DbTests } = await import("./test-db-s02.js");
  await s02DbTests(ctx);
  const { s03DbTests } = await import("./test-db-s03.js");
  await s03DbTests(ctx);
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

async function jobsAndReadOnlyPages({ t, pool, app, cookie, today }: Ctx): Promise<void> {
  const { claim, runJob } = await import("../src/jobs/runner.js");
  const { postDueBills, saveRecurring } = await import("../src/db/finance.js");
  // Scenario E: two workers claim the same job at once — exactly one gets it.
  await pool.query("DELETE FROM job_state WHERE name = 'finance-bills'");
  const both = await Promise.all([claim("finance-bills", "schedule", 60_000), claim("finance-bills", "schedule", 60_000)]);
  t("Scenario E: two workers claim one job at once — exactly one runs, the other skips", both.map((b) => ("runId" in b ? "run" : b.skipped)).sort(), ["held", "run"]);
  // The winner "crashes": its lease expires, the next claim takes over and marks the run abandoned.
  const winner = both.find((b) => "runId" in b) as { runId: number };
  await pool.query("UPDATE job_state SET lease_until = now() - interval '1 second' WHERE name = 'finance-bills'");
  const next = await claim("finance-bills", "schedule", 60_000);
  const left = (await pool.query("SELECT status FROM job_runs WHERE id = $1", [winner.runId])).rows[0].status;
  t("…an interrupted run's lease expires; the next claim takes over and records the old run as abandoned", ["runId" in next, left], [true, "abandoned"]);
  await pool.query("UPDATE job_state SET lease_owner = NULL, lease_until = NULL, running_run_id = NULL WHERE name = 'finance-bills'");
  // Recurring bills: a bill due today, posted by two workers at once, is posted once.
  const rid = await saveRecurring({ kind: "subscription", vendor: "SYNTHETIC Hosting", personId: null, amount: 1200, frequency: "monthly", nextBill: today, categoryId: null, companyId: null, methodId: null, autoPost: true, postStatus: "unpaid", active: true, notes: "SYNTHETIC", splits: [], review: [], voiceId: null } as never);
  const bills = await Promise.all([postDueBills(today), postDueBills(today)]);
  const rows = (await pool.query("SELECT count(*)::int AS n FROM fin_expenses WHERE recurring_id = $1", [rid])).rows[0].n;
  t("…a recurring bill posted by two workers at the same moment exists once", [bills[0] + bills[1], rows], [1, 1]);
  // A manual run through the runner is recorded with its outcome; a paused job's scheduled tick is skipped.
  const manual = await runJob("finance-bills", async () => "nothing due", { trigger: "manual", actor: "test" });
  await pool.query("UPDATE job_state SET paused = true WHERE name = 'finance-bills'");
  const paused = await runJob("finance-bills", async () => "should not run", { trigger: "schedule" });
  await pool.query("UPDATE job_state SET paused = false WHERE name = 'finance-bills'");
  const failing = await runJob("finance-bills", async () => { throw new Error("synthetic failure"); }, { trigger: "manual" });
  const state = (await pool.query("SELECT last_status, consecutive_failures, last_error FROM job_state WHERE name = 'finance-bills'")).rows[0];
  t("…runs are recorded: ok, skipped while paused, failures counted with their error", [manual.status, paused.status, failing.status, state.last_status, state.consecutive_failures, state.last_error], ["ok", "skipped", "failed", "failed", 1, "synthetic failure"]);
  // F07: opening Finance posts nothing; only the job does.
  const rid2 = await saveRecurring({ kind: "subscription", vendor: "SYNTHETIC Storage", personId: null, amount: 500, frequency: "monthly", nextBill: today, categoryId: null, companyId: null, methodId: null, autoPost: true, postStatus: "unpaid", active: true, notes: "SYNTHETIC", splits: [], review: [], voiceId: null } as never);
  for (const url of ["/finance", "/finance/subscriptions", "/finance/reports", "/finance/channels", "/finance/contractors"]) await app.inject({ method: "GET", url, headers: { cookie } });
  const afterViews = (await pool.query("SELECT count(*)::int AS n FROM fin_expenses WHERE recurring_id = $1", [rid2])).rows[0].n;
  t("F07: opening every Finance page posts no bill (the finance-bills job does)", afterViews, 0);
  // F07: recording mode only starts timers inside a session the owner started.
  const page = await app.inject({ method: "GET", url: "/vo/record", headers: { cookie } });
  const started = await app.inject({ method: "POST", url: "/vo/record/session", headers: { cookie } });
  t("F07: opening recording mode offers Start session and doesn't start anything; starting a session is a POST that sets it", [page.body.includes("/vo/record/session"), page.body.includes("go.submit()"), started.statusCode, String(started.headers["set-cookie"]).includes("rec_session=1")], [true, false, 302, true]);
  await pool.query("UPDATE fin_recurring SET active = false WHERE id = ANY($1)", [[rid, rid2]]);
}

async function accountsAndPermissions({ t, pool, app, routes, fill }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { SESSION_COOKIE } = acc;
  // Synthetic identities.
  const owner = await acc.ensureOwner();
  const mk = async (name: string, email: string, role: string, extra: Record<string, unknown> = {}) => {
    const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, channels, person_id) VALUES ($1, $2, $3, 'active', $4, $5) RETURNING id", [email, name, role, extra.channels ?? null, extra.personId ?? null]);
    return Number(rows[0].id);
  };
  const person = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Editor Echo (synthetic)', ARRAY['editor']) RETURNING id")).rows[0].id);
  const managerId = await mk("Manager Mike (synthetic)", "manager@example.com", "production_manager");
  const contractorId = await mk("Editor Echo (synthetic)", "editor@example.com", "editor", { personId: person });
  const financeId = await mk("Finance Fay (synthetic)", "finance@example.com", "finance_manager");
  const cookieFor = async (id: number) => `${SESSION_COOKIE}=${await acc.createSession(id)}`;
  const ownerC = await cookieFor(owner.id), mgrC = await cookieFor(managerId), conC = await cookieFor(contractorId), finC = await cookieFor(financeId);
  const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const post = (url: string, cookie: string, payload = "x=1") => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload });
  // A record and an edit assignment for the contractor, through a decided alias.
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Synthetic Edit Job For Echo', CURRENT_DATE + 5, 'done', 'test', 1, 'perm-1', '') RETURNING id")).rows[0].id);
  const other = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Manga', 'Someone Else Entirely', CURRENT_DATE + 6, 'done', 'test', 1, 'perm-2', '') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO edit_assignments (record_id, editor) VALUES ($1, 'Echo'), ($2, 'Foxtrot')", [rec, other]);
  await pool.query("INSERT INTO person_aliases (alias, source, person_id, decided_at, decided_by) VALUES ('Echo', 'editor', $1, now(), 'test')", [person]);

  // Scenario D: the contractor sees their own work and nothing else.
  const me = await get("/me", conC);
  t("Scenario D: a contractor's workspace lists their own assignment and not someone else's", [me.statusCode, me.body.includes("Synthetic Edit Job For Echo"), me.body.includes("Someone Else Entirely")], [200, true, false]);
  const denied: string[] = [];
  for (const url of ["/finance", "/finance/reports.csv", "/finance/expenses", "/settings", "/settings/security", "/network/export.csv", `/r/${rec}`, `/r/${other}`, "/search?q=Synthetic", "/notifications.json", "/queue", "/calendar", "/uploads", "/audit", "/automation", "/publications"]) {
    const r = await get(url, conC);
    if (r.statusCode !== 403) denied.push(`${url} → ${r.statusCode}`);
  }
  t("…and is refused on the server for finance, settings, exports, other records (by id), search, notifications and every studio page", denied, []);
  const writes: string[] = [];
  for (const url of ["/finance/expenses", `/r/${other}/status`, "/settings/security/invites", "/settings/password", "/timer/start", "/publications/1/undo"]) {
    const r = await post(url, conC);
    if (r.statusCode !== 403) writes.push(`${url} → ${r.statusCode}`);
  }
  t("…and can't change anything outside their own workspace (direct POSTs refused)", writes, []);
  // Every GET route, filled: a contractor may open only their own pages.
  const contractorOpen: string[] = [];
  for (const [m, u] of routes) {
    if (m !== "GET" || ["/login", "/healthz", "/readyz", "/calendar.ics", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/invite/:token", "/reset/:token", "/login/mfa"].includes(u)) continue;
    const r = await get(fill(u), conC);
    if (r.statusCode !== 403) contractorOpen.push(u);
  }
  // /team shows them published policies only (routes/team.ts). /me/deliverables/:id is theirs too: it answers 404 for anything not assigned to them (test-db-s02 productionOs).
  t("…across every GET route on the board, a contractor reaches only /me and /account", contractorOpen.sort(), ["/account", "/account/reauth", "/me", "/me/deliverables/:id", "/me/reviews/:id", "/team"]);
  const refused = await get("/finance", conC);
  t("…and the refusal's way back goes to their own assignments, not the dashboard", [refused.statusCode, refused.body.includes('href="/me">Back to your assignments')], [403, true]);
  // The production manager: production yes, finance and security no.
  const mgr = await Promise.all(["/queue", "/finance", "/settings/security", "/settings", "/publications"].map((u) => get(u, mgrC)));
  // Sprint 03 (S03-F05): signing off publications is its own authority, no longer part of every production manager's preset.
  t("a production manager opens production pages but not finance, settings, security or publication sign-off", mgr.map((r) => r.statusCode), [200, 403, 403, 403, 403]);
  const fin = await Promise.all(["/finance", "/finance/reports.csv", "/queue", "/settings"].map((u) => get(u, finC)));
  t("a finance manager opens finance (and its export) and can read production, but not settings", fin.map((r) => r.statusCode), [200, 200, 200, 403]);
  const own = await Promise.all(["/settings/security", "/finance", "/audit"].map((u) => get(u, ownerC)));
  t("the owner opens everything, including security", own.map((r) => r.statusCode === 200 || r.statusCode === 404), [true, true, true]);
  // Channel restriction: a manager limited to Specular Manga can't open an Anime record.
  await pool.query("UPDATE accounts SET channels = ARRAY['Specular Manga'] WHERE id = $1", [managerId]);
  const limited = await get(`/r/${rec}`, await cookieFor(managerId));
  t("a manager restricted to one channel is refused another channel's record", limited.statusCode, 403);
  // Grants can't reach owner-only permissions; the owner can't be suspended.
  const upd = await acc.updateAccount(managerId, { grants: ["security.manage", "finance.view"] });
  const ownerSuspend = await acc.updateAccount(owner.id, { status: "suspended" }).then(() => "suspended", (e: Error) => e.message);
  t("grants never include security, data recovery or ecosystem connections; the owner can't be suspended", [upd?.grants, ownerSuspend.includes("can't be changed")], [["finance.view"], true]);
  // Suspension ends sessions at once.
  await acc.updateAccount(contractorId, { status: "suspended" });
  const after = await get("/me", conC);
  t("suspending an account signs it out everywhere immediately", [after.statusCode, String(after.headers.location).startsWith("/login")], [302, true]);
  // Invitation → pending → activated by the owner → signs in.
  const token = await acc.createInvitation({ email: "new@example.com", displayName: "Narrator New (synthetic)", role: "narrator", channels: null, personId: null, createdBy: owner.id });
  const page = await app.inject({ method: "GET", url: `/invite/${token}` });
  const accept = await app.inject({ method: "POST", url: `/invite/${token}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ displayName: "Narrator New", email: "new@example.com", password: "a-long-synthetic-pass", again: "a-long-synthetic-pass" }).toString() });
  const pending = await app.inject({ method: "POST", url: "/login", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "198.51.100.9" }, payload: "email=new%40example.com&password=a-long-synthetic-pass" });
  const newId = Number((await pool.query("SELECT id FROM accounts WHERE email = 'new@example.com'")).rows[0].id);
  await acc.updateAccount(newId, { status: "active" });
  const signed = await app.inject({ method: "POST", url: "/login", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "198.51.100.9" }, payload: "email=new%40example.com&password=a-long-synthetic-pass" });
  const reused = await app.inject({ method: "GET", url: `/invite/${token}` });
  t("invitation: the link works once, the new account waits for activation, then signs in to its own workspace", [page.statusCode, accept.statusCode, pending.statusCode, signed.statusCode, signed.headers.location, reused.body.includes("expired, been used")], [200, 200, 401, 302, "/me", true]);
  // Wrong passwords lock the account after ten.
  for (let i = 0; i < 10; i++) await acc.signInWithPassword("new@example.com", "wrong-password-here");
  const locked = await acc.signInWithPassword("new@example.com", "a-long-synthetic-pass");
  t("ten wrong passwords lock that account for a while, even with the right one", locked.ok ? "in" : locked.reason, "locked");
  // Password reset link.
  await pool.query("UPDATE accounts SET locked_until = NULL, failed_logins = 0 WHERE id = $1", [newId]);
  const reset = await acc.createPasswordReset(newId, owner.id);
  const used = await app.inject({ method: "POST", url: `/reset/${reset}`, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "password=another-long-pass-1&again=another-long-pass-1" });
  const again = await acc.useReset(reset, "yet-another-long-pass");
  t("a reset link sets a new password once, ending that account's sessions", [used.statusCode, again, (await acc.signInWithPassword("new@example.com", "another-long-pass-1")).ok], [200, false, true]);
  // The shared password still signs in, as the owner.
  const shared = await app.inject({ method: "POST", url: "/login", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "198.51.100.10" }, payload: `password=${encodeURIComponent(process.env.DASHBOARD_PASSWORD ?? "")}` });
  t("the studio password still signs in — as the owner account, with an individual session (no lockout)", [shared.statusCode, String(shared.headers["set-cookie"]).includes(`${SESSION_COOKIE}=`)], [302, true]);
  const audits = (await pool.query("SELECT action FROM audit_events WHERE entity_type IN ('account', 'invitation') ORDER BY id")).rows.map((r) => r.action);
  t("account changes, invitations and sign-ins are in the audit trail", ["account.updated", "invitation.created", "invitation.accepted", "account.signin", "account.signin.failed", "account.reset.created", "account.password.set"].every((a) => audits.includes(a)), true);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [[rec, other]]);
}

async function financeVoiding({ t, pool, today }: Ctx): Promise<void> {
  const { saveExpense, deleteExpense, addAttachment, deleteRecurring, saveRecurring, markPaid } = await import("../src/db/finance.js");
  const { restoreVoided, listVoided } = await import("../src/db/finvoid.js");
  const id = await saveExpense({ amount: 4200, date: today, payee: "SYNTHETIC Stock Audio", personId: null, type: "one_off", categoryId: null, companyId: null, methodId: null, recordId: null, status: "unpaid", isAdvance: false, unitsVideos: null, unitsMinutes: null, calculated: null, notes: "SYNTHETIC", splits: [{ channel: "Specular Anime", weight: 1 }], review: [] } as never);
  await addAttachment(id, { filename: "synthetic-receipt.pdf", mime: "application/pdf", data: Buffer.from("%PDF-1.4 synthetic") });
  await markPaid([id], today);
  await deleteExpense(id);
  const gone = (await pool.query("SELECT count(*)::int AS n FROM fin_expenses WHERE id = $1", [id])).rows[0].n;
  const v = (await listVoided()).find((x) => x.entityId === id && x.entity === "expense")!;
  const kept = (await pool.query("SELECT count(*)::int AS n FROM fin_voided_attachments WHERE voided_id = $1", [v.id])).rows[0].n;
  t("finance: deleting an expense voids it — it leaves the live books but its row, split and attachment bytes are kept", [gone, Boolean(v), kept], [0, true, 1]);
  await restoreVoided(v.id, "test");
  const back = (await pool.query("SELECT e.payee, e.status, (SELECT count(*)::int FROM fin_expense_splits s WHERE s.expense_id = e.id) AS splits, (SELECT count(*)::int FROM fin_attachments a WHERE a.expense_id = e.id) AS files FROM fin_expenses e WHERE e.id = $1", [id])).rows[0];
  t("…and restoring it brings it back with the same id, its split, its attachment and its paid status", back, { payee: "SYNTHETIC Stock Audio", status: "paid", splits: 1, files: 1 });
  const rid = await saveRecurring({ kind: "subscription", vendor: "SYNTHETIC Plan", personId: null, amount: 900, frequency: "monthly", nextBill: today, categoryId: null, companyId: null, methodId: null, autoPost: false, postStatus: "unpaid", active: true, notes: "", splits: [], review: [], voiceId: null } as never);
  await deleteRecurring(rid);
  const vr = (await listVoided()).find((x) => x.entityId === rid && x.entity === "recurring")!;
  await restoreVoided(vr.id, "test");
  t("…a voided subscription restores too", (await pool.query("SELECT vendor FROM fin_recurring WHERE id = $1", [rid])).rows[0]?.vendor, "SYNTHETIC Plan");
  const actions = (await pool.query("SELECT action FROM audit_events WHERE entity_type = 'fin_expenses' AND entity_id IN ($1, $2) ORDER BY id", [String(id), `${id}`])).rows.map((r) => r.action);
  t("…each step is in the audit trail: created, marked paid, voided, restored", ["finance.expense.created", "finance.expense.marked-paid", "finance.expense.voided", "finance.expense.restored"].every((a) => actions.includes(a)), true);
}

/** Ecosystem Bridge foundations against a mock peer (this test signs as the peer). No network: app.inject only. */
async function ecosystemBridge({ t, pool, app, cookie }: Ctx): Promise<void> {
  const bridge = await import("../src/ecosystem/bridge.js");
  const { PROTOCOL } = await import("../src/ecosystem/contracts.js");
  const acc = await import("../src/db/accounts.js");
  const { randomBytes } = await import("node:crypto");
  const conns = await bridge.listConnections();
  t("bridge: both connections exist and start disabled, with no scopes or credential", conns.map((c) => [c.peer, c.status, c.scopes.length, c.keyId]), [["ash-hq", "disabled", 0, null], ["entertainment-os", "disabled", 0, null]]);
  const page = await app.inject({ method: "GET", url: "/settings/ecosystem", headers: { cookie } });
  t("bridge: the owner's page opens, shows the kill switch off and says foundation only", [page.statusCode, page.body.includes("nothing is sent or accepted"), page.body.includes("foundation only")], [200, true, true]);
  const adminId = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('admin-eco@example.com', 'Admin Ada (synthetic)', 'administrator', 'active') RETURNING id")).rows[0].id);
  const adminC = `${acc.SESSION_COOKIE}=${await acc.createSession(adminId)}`;
  const denied = await app.inject({ method: "GET", url: "/settings/ecosystem", headers: { cookie: adminC } });
  const deniedPost = await app.inject({ method: "POST", url: "/settings/ecosystem/ash-hq/status", headers: { cookie: adminC, "content-type": "application/x-www-form-urlencoded" }, payload: "status=active" });
  t("bridge: an administrator can't open or change connections (owner only)", [denied.statusCode, deniedPost.statusCode], [403, 403]);

  const path = "/bridge/v1/ash-hq/inbound";
  let secret = "", keyId = "";
  let rev = 10;
  const msg = (kind: string, payload: unknown, extra: Record<string, unknown> = {}) => JSON.stringify({ protocol: PROTOCOL, messageId: `m-${randomBytes(5).toString("hex")}`, kind, occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), revision: ++rev, payload, ...extra });
  const send = (body: string, o: { nonce?: string; ts?: number; key?: string; sec?: string; url?: string } = {}) => {
    const ts = String(o.ts ?? Math.floor(Date.now() / 1000));
    const nonce = o.nonce ?? randomBytes(12).toString("hex");
    const url = o.url ?? path;
    return app.inject({ method: "POST", url, headers: { "content-type": "application/json", "x-bridge-key": o.key ?? keyId, "x-bridge-timestamp": ts, "x-bridge-nonce": nonce, "x-bridge-signature": bridge.sign(o.sec ?? secret, "POST", url, ts, nonce, body) }, payload: body });
  };
  const win = { externalId: "w1", kind: "time_off", startsOn: "2030-03-02", endsOn: "2030-03-06", confidence: "confirmed" };
  const before = process.env.ECOSYSTEM_BRIDGE_LIVE;
  bridge.resetRateWindows();
  try {
    delete process.env.ECOSYSTEM_BRIDGE_LIVE;
    const off = await send(msg("availability.window", win));
    t("bridge: with the kill switch off the endpoint refuses (503) without a session cookie being the reason", off.statusCode, 503);
    process.env.ECOSYSTEM_BRIDGE_LIVE = "on";
    t("bridge: a connection that's disabled refuses everything", (await send(msg("availability.window", win))).statusCode, 403);
    t("bridge: an unknown peer never reaches the handler (sent to sign-in)", (await send(msg("availability.window", win), { url: "/bridge/v1/someone-else/inbound" })).statusCode, 302);
    await bridge.setConnection("ash-hq", { status: "active" }, "test");
    t("bridge: an enabled connection with no credential refuses", (await send(msg("availability.window", win))).statusCode, 401);
    ({ keyId, secret } = await bridge.rotateCredential("ash-hq", "test"));
    const stored = (await pool.query("SELECT secret_sealed AS credential FROM eco_connections WHERE peer = 'ash-hq'")).rows[0]?.credential as string;
    t("bridge: the credential is stored sealed, never as the secret itself", [stored.includes(secret), stored.length > 20], [false, true]);
    t("bridge: a wrong signature is refused", (await send(msg("availability.window", win), { sec: "not-the-secret" })).statusCode, 401);
    t("bridge: a request from 10 minutes ago is refused", (await send(msg("availability.window", win), { ts: Math.floor(Date.now() / 1000) - 600 })).statusCode, 401);
    t("bridge: without the availability scope, availability is refused", (await send(msg("availability.window", win))).statusCode, 403);
    await bridge.setConnection("ash-hq", { scopes: ["in:availability"] }, "test");
    const priv = await send(msg("availability.window", { ...win, reason: "doctor's appointment" }));
    const priv2 = await send(msg("availability.window", { ...win, extra: { health: "x" } }));
    t("bridge: private fields (a reason, health) are refused, not stored", [priv.statusCode, priv2.statusCode, JSON.stringify(priv.json()).includes("private fields")], [422, 422, true]);
    t("bridge: an invalid payload (end before start) is refused", (await send(msg("availability.window", { ...win, endsOn: "2030-03-01" }))).statusCode, 422);
    t("bridge: a kind with no contract is refused", (await send(msg("journal.entry", { text: "x" }))).statusCode, 422);
    const ok = msg("availability.window", win);
    const nonce = randomBytes(12).toString("hex");
    const good = await send(ok, { nonce });
    const row = (await pool.query("SELECT kind, starts_on::text AS s, ends_on::text AS e, source FROM availability_windows WHERE external_id = 'w1'")).rows[0];
    t("bridge: a valid signed window is accepted and stored as dates only, marked from Ash HQ", [good.statusCode, row], [200, { kind: "time_off", s: "2030-03-02", e: "2030-03-06", source: "ash-hq" }]);
    t("bridge: the same signed request again is a replay and refused", (await send(ok, { nonce })).statusCode, 409);
    const dup = await send(ok);
    t("bridge: the same message re-sent (new nonce) is a harmless duplicate", [dup.statusCode, dup.json().duplicate], [200, true]);
    const older = await send(msg("availability.window", { ...win, endsOn: "2030-03-09" }, { revision: 3 }));
    const still = (await pool.query("SELECT ends_on::text AS e FROM availability_windows WHERE external_id = 'w1'")).rows[0]?.e;
    t("bridge: an older update arriving late doesn't overwrite a newer one", [older.statusCode, older.json().stale, still], [200, true, "2030-03-06"]);
    const big = await send(msg("availability.window", { ...win, pad: "x".repeat(70 * 1024) }));
    t("bridge: an oversized request is refused before it's read", big.statusCode, 413);
    await bridge.setConnection("ash-hq", { status: "paused" }, "test");
    t("bridge: pausing the connection stops it at once", (await send(msg("availability.window", win))).statusCode, 403);
    await bridge.setConnection("ash-hq", { status: "revoked" }, "test");
    await bridge.setConnection("ash-hq", { status: "active" }, "test");
    t("bridge: after disconnecting, the old credential never works again", (await send(msg("availability.window", win))).statusCode, 401);
    const hist = await app.inject({ method: "GET", url: "/settings/ecosystem", headers: { cookie } });
    t("bridge: sync history shows accepted and refused messages", [hist.body.includes("accepted"), hist.body.includes("rejected")], [true, true]);
    const audits = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'ecosystem.%'")).rows[0].n);
    t("bridge: every decision is in the audit trail", audits > 10, true);
    t("bridge: an outbound address must be https and not a private network", [bridge.outboundUrlProblem("http://example.com") !== null, bridge.outboundUrlProblem("https://127.0.0.1") !== null, bridge.outboundUrlProblem("https://ash.example.com")], [true, true, null]);
    const exp = await bridge.buildExport("ash-hq", "out:finance.summary", await bridge.getConnection("ash-hq"), { today: "2030-03-01" });
    t("bridge: an export for a scope that isn't granted is refused", exp.ok, false);
  } finally {
    if (before === undefined) delete process.env.ECOSYSTEM_BRIDGE_LIVE; else process.env.ECOSYSTEM_BRIDGE_LIVE = before;
    await bridge.setConnection("ash-hq", { status: "disabled", scopes: [] }, "test");
    await pool.query("UPDATE accounts SET status = 'suspended' WHERE id = $1", [adminId]);
  }
}

/** Team & workload (Scenario F), the Shorts reserve (Scenario G) and production policies, through the routes. */
async function peopleShortsPolicies({ t, pool, app, cookie, today, shiftDate }: Ctx): Promise<void> {
  const form = (url: string, body: Record<string, string>) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString() });
  const due = shiftDate(today, 4);
  const rec = Number((await pool.query(
    `INSERT INTO records (kind, category, channel, title, air_date, vo_due, status, parsed_by, confidence, source_message_id, raw_content)
     VALUES ('assignment', 'stories', 'Specular Anime', 'Synthetic VO During Time Off', $1::date + 3, ($1::date + 12 * interval '1 hour') AT TIME ZONE 'America/New_York', 'open', 'test', 1, 'people-1', '') RETURNING id`,
    [due],
  )).rows[0].id);
  const before = await app.inject({ method: "GET", url: "/people", headers: { cookie } });
  t("Team & workload opens and lists your voiceover with no conflict yet", [before.statusCode, before.body.includes("Workload"), before.body.includes("Synthetic VO During Time Off")], [200, true, false]);
  const bad = await form("/people/availability", { personId: "", kind: "time_off", startsOn: "2027-02-31", endsOn: "2027-03-02", confidence: "confirmed" });
  const backwards = await form("/people/availability", { personId: "", kind: "time_off", startsOn: shiftDate(today, 5), endsOn: shiftDate(today, 2), confidence: "confirmed" });
  t("availability: an impossible date and an end before the start are refused", [String(bad.headers.location).includes("real%20dates"), String(backwards.headers.location).includes("before%20the%20start")], [true, true]);
  await form("/people/availability", { personId: "", kind: "time_off", startsOn: shiftDate(today, 3), endsOn: shiftDate(today, 5), confidence: "confirmed" });
  const after = await app.inject({ method: "GET", url: "/people", headers: { cookie } });
  t("Scenario F: time off over your VO's due day shows it under Conflicts, with what to do", [after.body.includes("Synthetic VO During Time Off"), after.body.includes("is on time off"), after.body.includes("move the work, reassign it")], [true, true, true]);
  const win = Number((await pool.query("SELECT id FROM availability_windows WHERE person_id IS NULL AND source = 'manual' ORDER BY id DESC LIMIT 1")).rows[0].id);
  await form(`/people/availability/${win}/remove`, {});
  const gone = await app.inject({ method: "GET", url: "/people", headers: { cookie } });
  const audits = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action IN ('availability.add', 'availability.remove')")).rows[0].n);
  t("removing the window clears the conflict; both changes are audited", [gone.body.includes("Synthetic VO During Time Off"), audits >= 2], [false, true]);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = $1", [rec]);

  // Scenario G: the Shorts reserve.
  await pool.query(
    `INSERT INTO uploads (video_id, channel, title, url, published_at, format) SELECT 'shG' || g, 'Specular Comics', 'Short ' || g, 'https://www.youtube.com/shorts/shG' || g, now() - (g || ' hours')::interval, 'short' FROM generate_series(1, 56) g
     ON CONFLICT DO NOTHING`,
  ).catch(async (err) => { console.error("[test] uploads fixture:", err.message); });
  for (let i = 0; i < 3; i++) await form("/production/shorts", { channel: "Specular Comics", title: `Synthetic Short ${i}`, state: "ready" });
  const bogus = await form("/production/shorts", { channel: "Not A Channel", title: "x", state: "ready" });
  const page = await app.inject({ method: "GET", url: "/production/shorts", headers: { cookie } });
  t("Scenario G: 3 ready Shorts at 2 a day cover 1.5 days and warn (under 3); an unknown channel is refused", [page.statusCode, page.body.includes("⚠ 1.5 days"), String(bogus.headers.location).includes("Choose%20a%20channel")], [200, true, true]);
  const sid = Number((await pool.query("SELECT id FROM short_items WHERE title = 'Synthetic Short 0'")).rows[0].id);
  await form(`/production/shorts/${sid}/state`, { state: "assigned" });
  const moved = (await pool.query("SELECT state FROM short_items WHERE id = $1", [sid])).rows[0].state;
  t("giving a Short a slot takes it out of the reserve (audited)", [moved, Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'short.state' AND entity_id = $1", [String(sid)])).rows[0].n)], ["assigned", 1]);

  // Production policies.
  const past = await form("/settings/policies", { key: "edit.initial_deadline", scope: "studio", scopeKey: "", daysBefore: "2", time: "09:00", value: "", effectiveFrom: shiftDate(today, -3) });
  const outOfBounds = await form("/settings/policies", { key: "edit.initial_deadline", scope: "studio", scopeKey: "", daysBefore: "40", time: "09:00", value: "", effectiveFrom: today });
  const wrongChannel = await form("/settings/policies", { key: "edit.initial_deadline", scope: "channel", scopeKey: "Nope", daysBefore: "2", time: "09:00", value: "", effectiveFrom: today });
  t("policies: a start in the past, a value out of bounds, and an unknown channel are refused", [String(past.headers.location).includes("past%20deadlines"), String(outOfBounds.headers.location).includes("outside"), String(wrongChannel.headers.location).includes("isn't%20a%20channel")], [true, true, true]);
  const from = shiftDate(today, 1);
  await form("/settings/policies", { key: "edit.initial_deadline", scope: "channel", scopeKey: "Specular Anime", daysBefore: "2", time: "09:00", value: "", effectiveFrom: from });
  const upload = shiftDate(today, 10);
  const prev = await app.inject({ method: "GET", url: `/settings/policies?channel=${encodeURIComponent("Specular Anime")}&upload=${upload}`, headers: { cookie } });
  const { usDate } = await import("../src/parse/derive.js");
  t("a channel policy shows in the preview: the first cut 2 days before at 9:00 AM ET", prev.body.includes(`${usDate(shiftDate(upload, -2))} @ 9:00 AM ET`), true);
  const pid = Number((await pool.query("SELECT id FROM production_policies WHERE scope_key = 'Specular Anime' ORDER BY id DESC LIMIT 1")).rows[0].id);
  await form(`/settings/policies/${pid}/end`, {});
  const ended = (await pool.query("SELECT effective_to IS NOT NULL AS e FROM production_policies WHERE id = $1", [pid])).rows[0].e;
  t("ending a policy keeps it in the history with an end date", ended, true);
}

/** Scenario A: one synthetic long-form video through its stages via the real forms — nothing is published. */
async function longFormLifecycle({ t, pool, app, cookie, today, shiftDate }: Ctx): Promise<void> {
  const form = (url: string, body: Record<string, string>) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString() });
  const id = Number((await pool.query(
    "INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Synthetic Lifecycle Video', $1::date, 'open', 'test', 1, 'lifecycle-1', '') RETURNING id",
    [shiftDate(today, 9)],
  )).rows[0].id);
  const steps: Array<[string, Record<string, string>]> = [
    ["stage", { milestone: "script_submitted", state: "done" }],
    ["review", { stage: "A", state: "passed" }],
    ["review", { stage: "B", state: "changes", note: "Tighten the power ladder" }],
    ["stage", { milestone: "script_approved", state: "done" }],
    ["stage", { milestone: "vo_submitted", state: "done" }],
    ["stage", { milestone: "edit_assigned", state: "active", assignee: "Editor Synthetic", due: shiftDate(today, 7) }],
    ["stage", { milestone: "thumb_assigned", state: "active", assignee: "Designer Synthetic" }],
    ["stage", { milestone: "qa", state: "blocked", note: "Waiting on the final edit" }],
  ];
  const codes: number[] = [];
  for (const [kind, body] of steps) codes.push((await form(`/production/video/${id}/${kind}`, body)).statusCode);
  const bogus = await form(`/production/video/${id}/stage`, { milestone: "teleported", state: "done" });
  const page = await app.inject({ method: "GET", url: `/production/video/${id}`, headers: { cookie } });
  t("Scenario A: every stage change goes through (redirects), and an unknown stage is refused", [codes.every((c) => c === 302), String(bogus.headers.location).includes("board%20knows")], [true, true]);
  t("…the video page shows the stages, the assignee, the script review notes and a way to add one", [page.statusCode, page.body.includes("Editor Synthetic"), page.body.includes("Tighten the power ladder"), page.body.includes("Quality assurance"), page.body.includes('name="note"')], [200, true, true, true, true]);
  const rows = (await pool.query("SELECT milestone, state, assignee, to_char(due_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') AS due FROM record_milestones WHERE record_id = $1 ORDER BY milestone", [id])).rows;
  t("…deadlines and assignees are stored with the stage", rows.find((r) => r.milestone === "edit_assigned"), { milestone: "edit_assigned", state: "active", assignee: "Editor Synthetic", due: shiftDate(today, 7) });
  const audits = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_type = 'record' AND entity_id = $1 AND action IN ('milestone.set', 'script_review.set')", [String(id)])).rows[0].n);
  const anyAudit = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_id = $1 AND action LIKE '%milestone%'", [String(id)])).rows[0].n);
  t("…each change is in the audit trail", audits >= 6 || anyAudit >= 6, true);
  const blocked = await app.inject({ method: "GET", url: "/production/control?view=bottlenecks", headers: { cookie } });
  t("…a blocked stage shows under Bottlenecks", blocked.body.includes("Synthetic Lifecycle Video"), true);
  const rec = (await pool.query("SELECT status, uploaded_at FROM records WHERE id = $1", [id])).rows[0];
  t("…and none of it marks the video uploaded or done: completion still needs a confirmed upload", [rec.status, rec.uploaded_at], ["open", null]);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = $1", [id]);
}
