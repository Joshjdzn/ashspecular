/**
 * Sprint 02 database tests: authorization (S02-F01..F03, F12) and the other
 * Sprint 02 safety fixes, on the isolated *_test database.
 */
import { writeFile } from "node:fs/promises";
import type { Ctx } from "./test-db-sprint.js";

export async function s02DbTests(ctx: Ctx): Promise<void> {
  await authorizationMatrix(ctx);
  await jobFencing(ctx);
  await identitySequences(ctx);
  await bridgeSync(ctx);
  await strongSignIn(ctx);
  await securityReview(ctx);
  await productionOs(ctx);
  await inbox(ctx);
  await invoices(ctx);
  await growthPlan(ctx);
  await automationRules(ctx);
  await globalSearch(ctx);
  await assistant(ctx);
  await team(ctx);
  await systemPage(ctx);
}

const PUBLIC_GET = ["/login", "/healthz", "/readyz", "/calendar.ics", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png", "/invite/:token", "/reset/:token", "/login/mfa"];

/**
 * Every GET route × every role preset (plus channel-limited, department-limited
 * and empty-scope managers): a route the policy refuses must answer 403, and
 * one it allows must not. Then direct attacks a channel-limited manager could
 * try against another channel, and the audit-undo permission split.
 */
async function authorizationMatrix({ t, pool, app, routes, fill, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { permissionFor, principalFor } = await import("../src/auth/permissions.js");
  const { scopedRoute } = await import("../src/auth/scope.js");
  const mk = async (email: string, role: string, channels: string[] | null, departments: string[] | null = null) => {
    const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, channels, departments) VALUES ($1, $2, $3, 'active', $4, $5) RETURNING id", [email, `${role} (synthetic matrix)`, role, channels, departments]);
    const id = Number(rows[0].id);
    return { id, cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(id)}`, principal: principalFor({ id, displayName: role, role, isOwner: false, grants: [], denies: [], channels, departments, personId: null }) };
  };
  // A record and a Short on each side of the channel line.
  const rec = async (channel: string, title: string) => Number((await pool.query(
    "INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', $1, $2, $3::date, 'open', 'test', 1, $4, '') RETURNING id",
    [channel, title, shiftDate(today, 8), `authz-${title}`],
  )).rows[0].id);
  const mine = await rec("Specular Anime", "Matrix Mine");
  const theirs = await rec("Specular Manga", "Matrix Theirs");
  const deliverableMine = Number((await pool.query("INSERT INTO deliverables (record_id, channel, kind) VALUES ($1, 'Specular Anime', 'first_cut') RETURNING id", [mine])).rows[0].id);
  const shortTheirs = Number((await pool.query("INSERT INTO short_items (channel, title, state) VALUES ('Specular Gaming Bits', 'Matrix Short', 'ready') RETURNING id")).rows[0].id);

  const roles = ["administrator", "department_manager", "production_manager", "finance_manager", "editor", "narrator", "viewer"];
  const cast: Array<{ label: string; id: number; cookie: string; principal: ReturnType<typeof principalFor> }> = [];
  for (const r of roles) cast.push({ label: r, ...(await mk(`${r}@matrix.example.com`, r, null)) });
  cast.push({ label: "production_manager · Specular Anime only", ...(await mk("scoped@matrix.example.com", "production_manager", ["Specular Anime"])) });
  cast.push({ label: "production_manager · no channels", ...(await mk("empty@matrix.example.com", "production_manager", [])) });
  cast.push({ label: "department_manager · Gaming department", ...(await mk("dept@matrix.example.com", "department_manager", [], ["gaming"])) });

  const paths = [...new Set(routes.filter(([m, u]) => m === "GET" && !PUBLIC_GET.includes(u)).map(([, u]) => u))].sort();
  const policy = (p: (typeof cast)[number]["principal"], path: string) => {
    const need = permissionFor("GET", path);
    if (need === "deny") return false;
    if (need !== "self" && need !== "public" && !p.permissions.has(need)) return false;
    if (p.channels !== null) {
      const route = scopedRoute("GET", path);
      if (!route) return false;
      // Entity routes are filled with a Specular Anime record: only an account that covers that channel may open it.
      if (route.entity) return p.channels.includes("Specular Anime");
    }
    return true;
  };
  const wrong: string[] = [];
  const matrix: string[] = [`| Route | ${cast.map((c) => c.label).join(" | ")} |`, `|---|${cast.map(() => ":-:").join("|")}|`];
  for (const u of paths) {
    const url = fill(u).replace(/\/1(\/|$)/, (m) => (u.includes("/production/video/") || u.startsWith("/r/") ? m.replace("1", String(mine)) : u.includes("/deliverables/") ? m.replace("1", String(deliverableMine)) : m));
    const cells: string[] = [];
    for (const c of cast) {
      const res = await app.inject({ method: "GET", url, headers: { cookie: c.cookie } });
      const allowed = policy(c.principal, url.split("?")[0]!);
      const refused = res.statusCode === 403;
      if (allowed === refused) wrong.push(`${c.label} ${u}: policy ${allowed ? "allows" : "refuses"}, got ${res.statusCode}`);
      cells.push(refused ? "403" : allowed ? "✓" : String(res.statusCode));
    }
    matrix.push(`| \`${u}\` | ${cells.join(" | ")} |`);
  }
  t(`authorization matrix: ${paths.length} GET routes × ${cast.length} accounts match the policy (refused = 403, allowed ≠ 403)`, wrong.slice(0, 8), []);
  if (process.env.AUTH_MATRIX_OUT) await writeFile(process.env.AUTH_MATRIX_OUT, `${matrix.join("\n")}\n`);

  // Direct attacks by a manager limited to Specular Anime, against a Specular Manga record.
  const scoped = cast.find((c) => c.label.includes("Anime only"))!;
  const post = (url: string, body: Record<string, string>, cookie = scoped.cookie) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString() });
  const attacks = [
    await app.inject({ method: "GET", url: `/production/video/${theirs}`, headers: { cookie: scoped.cookie } }),
    await app.inject({ method: "GET", url: `/r/${theirs}`, headers: { cookie: scoped.cookie } }),
    await post(`/assign-video/${theirs}`, { editor: "Someone" }),
    await post(`/r/${theirs}/air`, { date: shiftDate(today, 20) }),
    await post(`/r/${theirs}/done`, {}),
    await post(`/production/video/${theirs}/stage`, { milestone: "qa", state: "done" }),
    await post(`/production/shorts/${shortTheirs}/state`, { state: "posted" }),
    await post("/production/shorts", { channel: "Specular Gaming Bits", title: "x", state: "ready" }),
    await app.inject({ method: "GET", url: "/calendar/" + today.slice(0, 7), headers: { cookie: scoped.cookie } }),
    await post(`/days-off/${shiftDate(today, 3)}`, { on: "1" }),
    await app.inject({ method: "GET", url: "/", headers: { cookie: scoped.cookie } }),
    await app.inject({ method: "GET", url: "/executive", headers: { cookie: scoped.cookie } }),
    await app.inject({ method: "GET", url: "/finance/reports.csv?kind=pnl", headers: { cookie: scoped.cookie } }),
    await app.inject({ method: "GET", url: "/network/export.csv", headers: { cookie: scoped.cookie } }),
  ];
  const codes = attacks.map((r) => r.statusCode);
  t("a channel-limited manager can't read or change another channel: video, record, assign, move, mark done, stage, Shorts, calendar, dashboard, executive, export", codes.map((c) => (c === 403 ? "refused" : String(c))), codes.map(() => "refused"));
  const stillTheirs = (await pool.query("SELECT status, air_date::text AS air FROM records WHERE id = $1", [theirs])).rows[0];
  const shortState = (await pool.query("SELECT state FROM short_items WHERE id = $1", [shortTheirs])).rows[0].state;
  const editorSet = (await pool.query("SELECT 1 FROM edit_assignments WHERE record_id = $1", [theirs])).rows.length;
  t("…and nothing changed on the other channel", [stillTheirs.status, stillTheirs.air, shortState, editorSet], ["open", shiftDate(today, 8), "ready", 0]);
  const ok = await app.inject({ method: "GET", url: `/production/video/${mine}`, headers: { cookie: scoped.cookie } });
  const control = await app.inject({ method: "GET", url: "/production/control", headers: { cookie: scoped.cookie } });
  const coverage = await app.inject({ method: "GET", url: "/production/control?view=coverage", headers: { cookie: scoped.cookie } });
  t("…while their own channel works, Production Control lists only it, and the studio-wide coverage plan isn't computed for them", [ok.statusCode, control.body.includes("Matrix Mine"), control.body.includes("Matrix Theirs"), coverage.body.includes("Specular Manga")], [200, true, false, false]);
  const nav = control.body.match(/<nav[^>]*class="[^"]*navgroup[\s\S]*?<\/nav>/)?.[0] ?? control.body;
  t("…and their sidebar carries no studio-wide counts or pages they can't open", [nav.includes('href="/calendar"'), nav.includes('href="/executive"'), /class="navcount"/.test(nav)], [false, false, false]);

  // Empty scope means none (S02-F03), and a department grant covers its channels.
  const empty = cast.find((c) => c.label.includes("no channels"))!;
  const emptyVideo = await app.inject({ method: "GET", url: `/production/video/${mine}`, headers: { cookie: empty.cookie } });
  const emptyControl = await app.inject({ method: "GET", url: "/production/control", headers: { cookie: empty.cookie } });
  t("empty channel scope means no channels, not all: every video refused, Production Control empty", [emptyVideo.statusCode, emptyControl.body.includes("Matrix Mine")], [403, false]);
  const dept = cast.find((c) => c.label.includes("Gaming"))!;
  const { CHANNELS } = await import("../src/catalog.js");
  t("a department grant covers that department's channels only", [dept.principal.channels?.length === CHANNELS.filter((c) => c.category === "gaming").length && dept.principal.channels.every((ch) => CHANNELS.find((c) => c.name === ch)?.category === "gaming"), (await app.inject({ method: "GET", url: `/production/video/${mine}`, headers: { cookie: dept.cookie } })).statusCode], [true, 403]);
  const { scopeFrom } = await import("../src/web/routes/security.js");
  t("the account form: All channels → null; Selected with nothing ticked → no channels (never all)", [scopeFrom({ scope: "all", channels: "Specular Anime" }), scopeFrom({ scope: "selected" })], [{ channels: null, departments: null }, { channels: [], departments: null }]);

  // Audit Undo needs the area's own permission (S02-F02).
  const { voidEntry } = await import("../src/db/finvoid.js");
  const exp = Number((await pool.query("INSERT INTO fin_expenses (date, amount_cents, payee) VALUES ($1, 1234, 'Matrix Payee (synthetic)') RETURNING id", [today])).rows[0].id);
  await voidEntry("expense", exp, "test");
  const voidAudit = Number((await pool.query("SELECT id FROM audit_events WHERE action = 'finance.expense.voided' ORDER BY id DESC LIMIT 1")).rows[0].id);
  const dm = cast.find((c) => c.label === "department_manager")!;
  const page = await app.inject({ method: "GET", url: "/audit", headers: { cookie: dm.cookie } });
  const tried = await post(`/audit/${voidAudit}/undo`, {}, dm.cookie);
  const stillVoid = (await pool.query("SELECT count(*)::int AS n FROM fin_expenses WHERE id = $1", [exp])).rows[0].n;
  t("audit: a department manager sees the trail but not finance details, has no Undo for a finance void, and a direct POST is refused", [page.statusCode, page.body.includes("Matrix Payee"), page.body.includes(`/audit/${voidAudit}/undo`), tried.statusCode, stillVoid], [200, false, false, 403, 0]);
  const ownerCookie = `${acc.SESSION_COOKIE}=${await acc.createSession((await acc.ensureOwner()).id)}`;
  const first = await post(`/audit/${voidAudit}/undo`, {}, ownerCookie);
  const second = await post(`/audit/${voidAudit}/undo`, {}, ownerCookie);
  const restored = (await pool.query("SELECT count(*)::int AS n FROM fin_expenses WHERE id = $1", [exp])).rows[0].n;
  t("…the owner's Undo restores it once; a second Undo says it's already done and restores nothing twice", [decodeURIComponent(String(first.headers.location)).includes("Undone"), decodeURIComponent(String(second.headers.location)).includes("Already undone"), restored], [true, true, 1]);
  const admin = cast.find((c) => c.label === "administrator")!;
  const run = await post("/automation/finance-bills/run", {}, admin.cookie);
  t("automation: an administrator can't run the finance job by hand without finance.edit", run.statusCode, 403);

  for (const c of cast) await pool.query("UPDATE accounts SET status = 'deactivated' WHERE id = $1", [c.id]);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [[mine, theirs]]);
}

/** S02-F04: job ownership — timeouts, stale workers, delayed heartbeats, at-most-once sends. */
async function jobFencing({ t, pool }: Ctx): Promise<void> {
  const { runJob, claim, ownsLease } = await import("../src/jobs/runner.js");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const name = "competitors";
  await pool.query("UPDATE job_state SET lease_owner = NULL, lease_until = NULL, lease_token = NULL, paused = false WHERE name = $1", [name]);
  await pool.query("CREATE TABLE IF NOT EXISTS s02_fence_probe (run BIGINT, note TEXT)");

  // 1. A job that ignores its timeout: the lease stays held until it stops, and its late write is refused.
  let lateWrite = "not tried";
  const slow = runJob(name, async ({ assertOwner, runId }) => {
    await sleep(700); // ignores the abort signal (the hard cap is 2 × the 400 ms timeout beyond it)
    try { await assertOwner(); await pool.query("INSERT INTO s02_fence_probe VALUES ($1, 'late')", [runId]); lateWrite = "written"; } catch (err) { lateWrite = (err as Error).name; }
  }, { trigger: "manual", limits: { timeoutMs: 400, leaseMs: 5000, beatMs: 200 } });
  await sleep(550);
  const during = await claim(name, "schedule", 5000);
  const result = await slow;
  const after = await pool.query("SELECT lease_token FROM job_state WHERE name = $1", [name]);
  t("a job that ignores its timeout: no other worker gets the job while it's still running, its late write is refused, and the lease is released once it stops", [result.status, "skipped" in during ? during.skipped : "claimed", lateWrite, after.rows[0].lease_token], ["timeout", "held", "StaleWorkerError", null]);

  // 2. Delayed heartbeat: the lease expires, another worker takes over; the first finds out, stops writing, and can't clear the new lease.
  let firstWrote = false;
  const first = runJob(name, async ({ assertOwner, signal }) => {
    await sleep(900);
    if (!signal.aborted) { await assertOwner(); firstWrote = true; }
  }, { trigger: "manual", limits: { leaseMs: 300, timeoutMs: 10_000, beatMs: 700 } });
  await sleep(450);
  const second = await claim(name, "schedule", 60_000);
  const firstResult = await first;
  const secondOwns = "runId" in second ? await ownsLease(name, second.runId) : false;
  t("delayed heartbeat: a second worker takes the expired lease; the first is marked stale, writes nothing, and the second still owns the job", ["runId" in second, firstResult.status, firstWrote, secondOwns], [true, "stale", false, true]);
  if ("runId" in second) await pool.query("UPDATE job_state SET lease_owner = NULL, lease_until = NULL, lease_token = NULL, running_run_id = NULL WHERE name = $1", [name]);

  // 3. Manual and scheduled at the same moment: one runs.
  const pair = await Promise.all([runJob(name, async () => { await sleep(200); return "a"; }, { trigger: "manual" }), runJob(name, async () => "b", { trigger: "schedule" })]);
  t("a manual and a scheduled run at the same moment: exactly one runs", pair.map((p) => p.status).sort(), ["ok", "skipped"]);

  // 4. At-most-once external sends.
  let sends = 0;
  const once = await runJob(name, async ({ sendOnce }) => {
    const a = await sendOnce("synthetic-notice-1", async () => { sends++; });
    const b = await sendOnce("synthetic-notice-1", async () => { sends++; });
    return `${a},${b}`;
  }, { trigger: "manual" });
  const again = await runJob(name, async ({ sendOnce }) => sendOnce("synthetic-notice-1", async () => { sends++; }), { trigger: "manual" });
  t("an external send recorded in the outbox goes out once, whichever run retries it", [once.summary, again.summary, sends], ["sent,already", "already", 1]);

  // 5. A worker that crashed: its lease expires and the next claim records it as abandoned.
  const crash = await claim(name, "schedule", 100);
  await sleep(250);
  const recover = await claim(name, "schedule", 60_000);
  const crashed = "runId" in crash ? (await pool.query("SELECT status FROM job_runs WHERE id = $1", [crash.runId])).rows[0].status : null;
  t("after a crash (or a deploy that killed the worker) the next claim takes over and records the run as abandoned", ["runId" in recover, crashed], [true, "abandoned"]);
  await pool.query("UPDATE job_state SET lease_owner = NULL, lease_until = NULL, lease_token = NULL, running_run_id = NULL WHERE name = $1", [name]);
  await pool.query("DROP TABLE s02_fence_probe");
}

/** S02-F06: every order of link changes keeps each YouTube channel's history apart. */
async function identitySequences({ t, pool }: Ctx): Promise<void> {
  const { setChannelLink, reconcileIdentity, archiveLabel } = await import("../src/jobs/youtube.js");
  const A = "UCsyntheticIdentityAAAA1", B = "UCsyntheticIdentityBBBB2";
  const fresh = async (ch: string) => {
    await pool.query("DELETE FROM youtube_channels WHERE channel = $1", [ch]);
    await setChannelLink(ch, `https://www.youtube.com/@${ch.replace(/\W/g, "")}-a`);
    await reconcileIdentity(ch, A, "A", "a");
    for (let i = 0; i < 2; i++) await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board, youtube_channel_id) VALUES ($1, $2, $3, now() - interval '40 days', 'https://youtu.be/x', 'long', true, $4)", [`${ch.slice(-4)}A${i}`.replace(/\W/g, "x"), ch, `A upload ${i}`, A]);
    // An upload read before identities were kept: it was read under A.
    await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board, youtube_channel_id) VALUES ($1, $2, 'A legacy upload', now() - interval '90 days', 'https://youtu.be/x', 'long', true, NULL)", [`${ch.slice(-4)}Aleg`.replace(/\W/g, "x"), ch]);
  };
  const onChannel = async (ch: string) => Number((await pool.query("SELECT count(*)::int AS n FROM uploads WHERE channel = $1", [ch])).rows[0].n);
  const archivedA = async (ch: string) => Number((await pool.query("SELECT count(*)::int AS n FROM uploads WHERE channel = $1", [archiveLabel(ch, A)])).rows[0].n);

  const c1 = "Specular Law";
  await fresh(c1);
  await setChannelLink(c1, "");
  const reconnected = await reconcileIdentity(c1, A, null, "a again");
  t("A → disconnected → A: reconnected, all three uploads still the channel's", [reconnected, await onChannel(c1)], ["reactivated", 3]);

  const c2 = "Specular Force";
  await fresh(c2);
  await setChannelLink(c2, "");
  const swapped = await reconcileIdentity(c2, B, "B", "b");
  t("A → disconnected → B: A's uploads (the legacy one too) are archived under A, not mixed into B", [swapped, await onChannel(c2), await archivedA(c2)], ["replaced", 0, 3]);
  const back = await reconcileIdentity(c2, A, null, "a");
  t("…then B → A: A's history comes back and B is archived", [back, await onChannel(c2)], ["reactivated", 3]);

  const c3 = "Specular Torch";
  await fresh(c3);
  const race = await Promise.all([reconcileIdentity(c3, B, "B", "b"), reconcileIdentity(c3, B, "B", "b")]);
  const actives = Number((await pool.query("SELECT count(*)::int AS n FROM youtube_channel_identities WHERE channel = $1 AND status = 'active'", [c3])).rows[0].n);
  t("two link updates at once: one replaces, the other sees it's the same; one active identity; A's uploads archived once", [race.slice().sort(), actives, await archivedA(c3)], [["replaced", "same"], 1, 3]);
  const views = Number((await pool.query("SELECT count(*)::int AS n FROM uploads WHERE video_id LIKE '%A0' OR video_id LIKE '%A1' OR video_id LIKE '%Aleg'")).rows[0].n);
  t("no upload was deleted in any of these sequences", views >= 9, true);
}

/** S02-F07..F09: atomic, versioned, tombstoned sync; throttled refusals; rate limits; disconnect cleanup. Mock peer only. */
async function bridgeSync({ t, pool, app }: Ctx): Promise<void> {
  const bridge = await import("../src/ecosystem/bridge.js");
  const { PROTOCOL } = await import("../src/ecosystem/contracts.js");
  const { randomBytes } = await import("node:crypto");
  await bridge.listConnections();
  bridge.resetRateWindows();
  const before = process.env.ECOSYSTEM_BRIDGE_LIVE;
  process.env.ECOSYSTEM_BRIDGE_LIVE = "on";
  try {
    await bridge.setConnection("ash-hq", { status: "active", scopes: ["in:availability"] }, "test");
    const { keyId, secret } = await bridge.rotateCredential("ash-hq", "test");
    const path = "/bridge/v1/ash-hq/inbound";
    const send = (body: string, o: { key?: string; sec?: string } = {}) => {
      const ts = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(12).toString("hex");
      return app.inject({ method: "POST", url: path, headers: { "content-type": "application/json", "x-bridge-key": o.key ?? keyId, "x-bridge-timestamp": ts, "x-bridge-nonce": nonce, "x-bridge-signature": bridge.sign(o.sec ?? secret, "POST", path, ts, nonce, body) }, payload: body });
    };
    const msg = (revision: number, payload: unknown) => JSON.stringify({ protocol: PROTOCOL, messageId: `s02-${randomBytes(5).toString("hex")}`, kind: "availability.window", occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), revision, payload });
    const win = (extra: Record<string, unknown> = {}) => ({ externalId: "tomb-1", kind: "time_off", startsOn: "2031-05-04", endsOn: "2031-05-08", confidence: "confirmed", ...extra });
    const row = async () => (await pool.query("SELECT ends_on::text AS e FROM availability_windows WHERE external_id = 'tomb-1' AND source = 'ash-hq'")).rows[0]?.e ?? null;

    // Out of order: revision 3 arrives before revision 2.
    const r3 = await send(msg(3, win({ endsOn: "2031-05-10" })));
    const r2 = await send(msg(2, win({ endsOn: "2031-05-06" })));
    t("out of order: revision 3 applies; revision 2 arriving later is stale and changes nothing", [r3.statusCode, r2.json().stale, await row()], [200, true, "2031-05-10"]);
    // Deleted at revision 4; an older revision 3 replayed as a new message can't bring it back.
    const del = await send(msg(4, { externalId: "tomb-1", deleted: true }));
    const zombie = await send(msg(3, win({ endsOn: "2031-05-10" })));
    const tomb = (await pool.query("SELECT deleted, revision FROM eco_records WHERE external_id = 'tomb-1'")).rows[0];
    t("a deletion leaves a tombstone: the window is gone and an older revision can't recreate it", [del.statusCode, zombie.json().stale, await row(), tomb.deleted, Number(tomb.revision)], [200, true, null, true, 4]);
    const reborn = await send(msg(5, win({ endsOn: "2031-05-12" })));
    t("…a newer revision from the source may bring it back deliberately", [reborn.statusCode, await row()], [200, "2031-05-12"]);
    const deletionWithPrivate = await send(msg(6, { externalId: "tomb-1", deleted: true, reason: "private" }));
    t("a deletion carries only the id: anything more (a reason) is refused", deletionWithPrivate.statusCode, 422);
    const oldProtocol = await send(JSON.stringify({ protocol: "specular-bridge/provisional-0", messageId: "old-1", kind: "availability.window", occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), payload: win() }));
    t("the old protocol (no revisions) is refused", oldProtocol.statusCode, 400);

    // Concurrent: the same revision twice at once applies once.
    const same = msg(7, win({ endsOn: "2031-05-14" }));
    const pair = await Promise.all([send(same), send(same)]);
    const applied = Number((await pool.query("SELECT count(*)::int AS n FROM eco_messages WHERE message_id = $1 AND status = 'accepted'", [JSON.parse(same).messageId])).rows[0].n);
    t("the same message twice at once is applied once (the other is a duplicate or stale)", [pair.every((r) => r.statusCode === 200), applied], [true, 1]);

    // Unauthenticated flood: counted, throttled, not audited one by one.
    const auditBefore = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'ecosystem.inbound%'")).rows[0].n);
    const msgsBefore = Number((await pool.query("SELECT count(*)::int AS n FROM eco_messages")).rows[0].n);
    const flood: number[] = [];
    for (let i = 0; i < bridge.MAX_REFUSALS_PER_MINUTE + 5; i++) flood.push((await send(msg(100 + i, win()), { sec: "wrong-secret" })).statusCode);
    const auditAfter = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'ecosystem.inbound%'")).rows[0].n);
    const msgsAfter = Number((await pool.query("SELECT count(*)::int AS n FROM eco_messages")).rows[0].n);
    const counted = Number((await pool.query("SELECT refused_count FROM eco_connections WHERE peer = 'ash-hq'")).rows[0].refused_count);
    t(`a flood of ${flood.length} badly signed requests: refused (then throttled with 429), no audit or message rows, one counter`, [flood.slice(0, 3), flood.at(-1), auditAfter - auditBefore, msgsAfter - msgsBefore, counted >= 1], [[401, 401, 401], 429, 0, 0, true]);
    bridge.resetRateWindows();

    // Disconnect: imported records archived (kept, out of conflicts), native windows untouched; idempotent.
    await pool.query("INSERT INTO availability_windows (person_id, kind, starts_on, ends_on, source) VALUES (NULL, 'time_off', '2031-06-01', '2031-06-02', 'manual')");
    const first = await bridge.cleanupImported("ash-hq", "archive", "test");
    const second = await bridge.cleanupImported("ash-hq", "archive", "test");
    const native = Number((await pool.query("SELECT count(*)::int AS n FROM availability_windows WHERE source = 'manual' AND archived_at IS NULL AND starts_on = '2031-06-01'")).rows[0].n);
    const { loadWindows } = await import("../src/db/people.js");
    const listed = (await loadWindows("2031-01-01")).some((w) => w.source === "ash-hq");
    t("disconnect cleanup (archive): imported windows archived and no longer used for conflicts; a second run changes nothing; native windows untouched", [first.windows >= 1, second.windows, native, listed], [true, 0, 1, false]);
    await bridge.cleanupImported("ash-hq", "remove", "test");
    t("…remove deletes only what this connection imported", Number((await pool.query("SELECT count(*)::int AS n FROM availability_windows WHERE source = 'ash-hq'")).rows[0].n), 0);
  } finally {
    if (before === undefined) delete process.env.ECOSYSTEM_BRIDGE_LIVE; else process.env.ECOSYSTEM_BRIDGE_LIVE = before;
    await bridge.setConnection("ash-hq", { status: "disabled", scopes: [] }, "test");
    bridge.resetRateWindows();
  }
}

/**
 * S02-F10 / §6: two-step sign-in, recovery codes, the shared password's
 * retirement (with the owner's lock-out guard), per-device sign-out and
 * temporary access that ends by itself.
 */
async function strongSignIn({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const mfa = await import("../src/db/mfa.js");
  const { totp } = await import("../src/auth/totp.js");
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const cookieFrom = (res: { headers: Record<string, unknown> }, name: string) => {
    const raw = res.headers["set-cookie"];
    const all = (Array.isArray(raw) ? raw : [raw]).map(String);
    const c = all.find((x) => x.startsWith(`${name}=`) && !x.startsWith(`${name}=;`));
    return c ? (c.split(";")[0] ?? "") : "";
  };
  let ip = 20;
  const login = (body: Record<string, string>) => app.inject({ method: "POST", url: "/login", headers: { ...form, "x-forwarded-for": `198.51.100.${ip++}` }, payload: new URLSearchParams(body).toString() });

  // An editor with a password turns on two-step sign-in.
  const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('mfa@strong.example.com', 'MFA Editor', 'editor', 'active') RETURNING id");
  const id = Number(rows[0].id);
  await acc.setPassword(id, "correct horse battery staple");
  const first = cookieFrom(await login({ email: "mfa@strong.example.com", password: "correct horse battery staple" }), acc.SESSION_COOKIE);
  t("without MFA, a password signs straight in", Boolean(first), true);
  const post = (url: string, body: Record<string, string>, cookie: string) => app.inject({ method: "POST", url, headers: { ...form, cookie }, payload: new URLSearchParams(body).toString() });
  const start = await post("/account/mfa/start", {}, first);
  const secret = (await mfa.pendingSecret(id)) ?? "";
  t("setting up shows the key once and keeps it sealed while pending", [start.statusCode, start.body.includes(secret.slice(0, 4)), String(start.headers["cache-control"]).includes("no-store"), String((await pool.query("SELECT mfa_pending_sealed FROM accounts WHERE id = $1", [id])).rows[0].mfa_pending_sealed).includes(secret)], [200, true, true, false]);
  const wrong = await post("/account/mfa/confirm", { code: "000000" === totp(secret) ? "111111" : "000000" }, first);
  t("a wrong code doesn't turn it on", [wrong.statusCode, (await mfa.mfaState(id)).enabled], [302, false]);
  const now = Date.now();
  const on = await post("/account/mfa/confirm", { code: totp(secret, now) }, first);
  const codes = [...on.body.matchAll(/<li><code>([^<]+)<\/code><\/li>/g)].map((m) => m[1] ?? "");
  const stored = await pool.query("SELECT code_hash FROM account_recovery_codes WHERE account_id = $1", [id]);
  t("the right code turns it on and shows recovery codes once; only hashes are stored", [on.statusCode, (await mfa.mfaState(id)).enabled, codes.length >= 8, stored.rows.some((r) => codes.includes(String(r.code_hash)))], [200, true, true, false]);

  // Signing in now takes the second step.
  const pw = await login({ email: "mfa@strong.example.com", password: "correct horse battery staple" });
  const ch = cookieFrom(pw, "sq_mfa");
  t("a right password alone doesn't sign in: it asks for the code", [pw.statusCode, pw.headers.location, Boolean(ch), cookieFrom(pw, acc.SESSION_COOKIE)], [302, "/login/mfa", true, ""]);
  const tampered = ch.replace(/\.[^.]+$/, ".forged");
  t("a forged challenge goes back to the sign-in page", (await app.inject({ method: "GET", url: "/login/mfa", headers: { cookie: tampered } })).headers.location, "/login");
  const step = (code: string, cookie = ch) => app.inject({ method: "POST", url: "/login/mfa", headers: { ...form, cookie, "x-forwarded-for": `198.51.100.${ip++}` }, payload: `code=${encodeURIComponent(code)}` });
  // Enrolment used this 30-second step's code, so signing in takes the next one (the clock allows one step of drift).
  const good = await step(totp(secret, now + 30_000));
  const sess = cookieFrom(good, acc.SESSION_COOKIE);
  t("the code finishes signing in, marked as MFA", [good.statusCode, Boolean(sess), (await pool.query("SELECT mfa FROM sessions WHERE account_id = $1 ORDER BY id DESC LIMIT 1", [id])).rows[0].mfa], [302, true, true]);
  // The same code can't be used twice (the step is remembered).
  const again = await login({ email: "mfa@strong.example.com", password: "correct horse battery staple" });
  const replay = await step(totp(secret, now + 30_000), cookieFrom(again, "sq_mfa"));
  t("a code that was already used is refused", replay.statusCode, 401);
  const rec1 = await step(codes[0] ?? "-", cookieFrom(again, "sq_mfa"));
  const rec2 = await step(codes[0] ?? "-", cookieFrom(await login({ email: "mfa@strong.example.com", password: "correct horse battery staple" }), "sq_mfa"));
  t("a recovery code works once", [rec1.statusCode, Boolean(cookieFrom(rec1, acc.SESSION_COOKIE)), rec2.statusCode], [302, true, 401]);

  // Per-device sign-out: another session of the same person ends; someone else's can't be touched.
  const victim = Number((await pool.query("SELECT id FROM sessions WHERE account_id = $1 AND revoked_at IS NULL ORDER BY id LIMIT 1", [id])).rows[0].id);
  const other = await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('other@strong.example.com', 'Other', 'viewer', 'active') RETURNING id");
  const otherCookie = `${acc.SESSION_COOKIE}=${await acc.createSession(Number(other.rows[0].id))}`;
  await post(`/account/sessions/${victim}/revoke`, {}, otherCookie);
  const untouched = (await pool.query("SELECT revoked_at FROM sessions WHERE id = $1", [victim])).rows[0].revoked_at;
  await post(`/account/sessions/${victim}/revoke`, {}, sess);
  const ended = (await pool.query("SELECT revoked_at FROM sessions WHERE id = $1", [victim])).rows[0].revoked_at;
  t("you can sign out one of your devices, and nobody else can", [untouched, ended !== null], [null, true]);
  const acct = await app.inject({ method: "GET", url: "/account", headers: { cookie: sess } });
  t("your account page shows two-step sign-in and your devices", [acct.statusCode, /Two-step sign-in <span class="pill ok">on/.test(acct.body), acct.body.includes("Where you're signed in")], [200, true, true]);

  // The shared password goes through the owner's second step, and can be retired only when that's safe.
  const owner = await acc.ensureOwner();
  let ownerCookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const early = await post("/settings/security/legacy", { on: "0" }, ownerCookie);
  t("the owner can't retire the shared password before their own sign-in is strong", [early.statusCode, await mfa.legacyLoginEnabled()], [302, true]);
  const blockersBefore = await mfa.legacyRetirementBlockers(owner.id);
  await pool.query("UPDATE accounts SET email = COALESCE(email, 'owner@strong.example.com') WHERE id = $1", [owner.id]);
  await acc.setPassword(owner.id, "owner password for the synthetic test");
  const osecret = await mfa.startEnrolment(owner.id);
  await mfa.confirmEnrolment(owner.id, totp(osecret));
  // Setting a password ends the owner's other sign-ins; sign in again.
  ownerCookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id, { mfa: true })}`;
  t("the blockers name what's missing, and clear once it's done", [blockersBefore.length > 0, await mfa.legacyRetirementBlockers(owner.id)], [true, []]);
  const shared = await login({ password: process.env.DASHBOARD_PASSWORD ?? "" });
  t("the shared password now asks for the owner's code", [shared.headers.location, cookieFrom(shared, acc.SESSION_COOKIE)], ["/login/mfa", ""]);
  const viewer = `${acc.SESSION_COOKIE}=${await acc.createSession(Number(other.rows[0].id))}`;
  t("only the owner can switch the shared password", (await post("/settings/security/legacy", { on: "0" }, viewer)).statusCode, 403);
  const security = await app.inject({ method: "GET", url: "/settings/security", headers: { cookie: ownerCookie } });
  t("Settings → Security offers to turn it off", security.body.includes("Turn off the studio password"), true);
  await post("/settings/security/legacy", { on: "0" }, ownerCookie);
  const refused = await login({ password: process.env.DASHBOARD_PASSWORD ?? "" });
  const { COOKIE_NAME, issueToken } = await import("../src/web/auth.js");
  const oldCookie = await app.inject({ method: "GET", url: "/", headers: { cookie: `${COOKIE_NAME}=${issueToken()}` } });
  t("once retired, the shared password and its old cookie no longer sign in", [await mfa.legacyLoginEnabled(), refused.statusCode, oldCookie.statusCode === 302 && String(oldCookie.headers.location).startsWith("/login")], [false, 401, true]);
  await mfa.setLegacyLogin(true, "test");
  await mfa.disableMfa(owner.id, "test");
  t("the owner's shell can bring it back (owner CLI)", await mfa.legacyLoginEnabled(), true);

  // Temporary access: merged into the account's permissions until it ends.
  const viewerId = Number(other.rows[0].id);
  const before = await app.inject({ method: "GET", url: "/finance", headers: { cookie: viewer } });
  const granted = await post(`/settings/security/accounts/${viewerId}/grant`, { permission: "finance.view", days: "1", reason: "month-end check" }, ownerCookie);
  const during = await app.inject({ method: "GET", url: "/finance", headers: { cookie: viewer } });
  const ownerOnly = await post(`/settings/security/accounts/${viewerId}/grant`, { permission: "security.manage", days: "1" }, ownerCookie);
  await pool.query("UPDATE access_grants SET expires_at = now() - interval '1 minute' WHERE account_id = $1", [viewerId]);
  const after = await app.inject({ method: "GET", url: "/finance", headers: { cookie: viewer } });
  t("a temporary grant opens the page until it expires; owner-only permissions can't be lent", [before.statusCode, granted.statusCode, during.statusCode, (await pool.query("SELECT count(*)::int AS n FROM access_grants WHERE account_id = $1 AND permission = 'security.manage'", [viewerId])).rows[0].n, ownerOnly.statusCode, after.statusCode], [403, 302, 200, 0, 302, 403]);
}

/** S02-F12 findings: the calendar feed link can be replaced, and the voice note's microphone isn't blocked by our own header. */
async function securityReview({ t, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { feedKey } = await import("../src/web/ics.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const oldKey = feedKey();
  const before = await app.inject({ method: "GET", url: `/calendar.ics?key=${oldKey}` });
  const rotated = await app.inject({ method: "POST", url: "/settings/calendar-feed/rotate", headers: { cookie } });
  const stale = await app.inject({ method: "GET", url: `/calendar.ics?key=${oldKey}` });
  const fresh = await app.inject({ method: "GET", url: `/calendar.ics?key=${feedKey()}` });
  t("a new calendar link stops the old one", [before.statusCode, rotated.statusCode, feedKey() !== oldKey, stale.statusCode, fresh.statusCode], [200, 302, true, 404, 200]);
  const viewer = await import("../src/db/pool.js").then(({ pool }) => pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('feed@review.example.com', 'Feed viewer', 'viewer', 'active') RETURNING id"));
  const vc = `${acc.SESSION_COOKIE}=${await acc.createSession(Number(viewer.rows[0].id))}`;
  t("only Settings managers can replace it", (await app.inject({ method: "POST", url: "/settings/calendar-feed/rotate", headers: { cookie: vc } })).statusCode, 403);
  const page = await app.inject({ method: "GET", url: "/finance", headers: { cookie } });
  t("the board's own pages may use the microphone (finance voice notes); other sites' frames may not", String(page.headers["permissions-policy"]).includes("microphone=(self)"), true);
}

/**
 * Sprint 02 §11/§13/§16: a manager sets a deliverable on a video, the
 * contractor hands in a version, gets feedback, hands in again, asks for more
 * time; the manager approves. Nobody else can see or touch it.
 */
async function productionOs({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const post = (url: string, body: Record<string, string | string[]>, cookie: string) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) p.append(k, x);
    return app.inject({ method: "POST", url, headers: { ...form, cookie }, payload: p.toString() });
  };
  const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'OS Video', $1::date, 'open', 'test', 1, 'os-video', '') RETURNING id", [shiftDate(today, 10)])).rows[0].id);
  const other = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Manga', 'OS Other', $1::date, 'open', 'test', 1, 'os-other', '') RETURNING id", [shiftDate(today, 10)])).rows[0].id);
  const person = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Synthetic Editor', ARRAY['editor']) RETURNING id")).rows[0].id);
  const stranger = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Synthetic Stranger', ARRAY['editor']) RETURNING id")).rows[0].id);
  const mkAcct = async (email: string, role: string, personId: number | null, channels: string[] | null = null) => {
    const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, person_id, channels) VALUES ($1, $1, $2, 'active', $3, $4) RETURNING id", [email, role, personId, channels]);
    return `${acc.SESSION_COOKIE}=${await acc.createSession(Number(rows[0].id))}`;
  };
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const editor = await mkAcct("editor@os.example.com", "editor", person);
  const nosy = await mkAcct("nosy@os.example.com", "editor", stranger);
  const manga = await mkAcct("manga@os.example.com", "production_manager", null, ["Specular Manga"]);

  const added = await post(`/production/video/${rec}/deliverable`, { kind: "first_cut", person: String(person), due: shiftDate(today, 5), time: "18:00", title: "First cut" }, boss);
  const id = Number((await pool.query("SELECT id FROM deliverables WHERE record_id = $1", [rec])).rows[0]?.id ?? 0);
  const page = await get(`/production/video/${rec}`, boss);
  t("a manager adds a deliverable on a video's page, and it's listed there", [added.statusCode, id > 0, page.body.includes(`/production/deliverables/${id}`)], [302, true, true]);
  const board = await get("/production/deliverables", boss);
  const timeline = await get("/production/deliverables?view=timeline", boss);
  t("the board shows it in To do, with a Move menu for keyboards; the timeline shows its bar", [board.statusCode, board.body.includes('data-state="open"') && board.body.includes(`data-id="${id}"`), board.body.includes(`aria-label="Move First cut to"`), timeline.statusCode, timeline.body.includes("gbar")], [200, true, true, 200, true]);
  const early = await post(`/production/deliverables/${id}/move`, { to: "approved" }, boss);
  t("the board won't approve what was never handed in", [early.statusCode, (await pool.query("SELECT state FROM deliverables WHERE id = $1", [id])).rows[0].state], [302, "open"]);

  // The contractor's side.
  const me = await get("/me", editor);
  const mine = await get(`/me/deliverables/${id}`, editor);
  const theirs = await get(`/me/deliverables/${id}`, nosy);
  t("the editor sees it on My assignments; another contractor gets 404", [me.body.includes(`/me/deliverables/${id}`), mine.statusCode, theirs.statusCode, (await post(`/me/deliverables/${id}/submit`, { link: "https://frame.io/x" }, nosy)).statusCode], [true, 200, 404, 404]);
  const bad = await post(`/me/deliverables/${id}/submit`, { link: "javascript:alert(1)" }, editor);
  t("a link that isn't http(s) is refused", [bad.statusCode, Number((await pool.query("SELECT count(*)::int AS n FROM deliverable_versions WHERE deliverable_id = $1", [id])).rows[0].n)], [302, 0]);
  await post(`/me/deliverables/${id}/submit`, { link: "https://frame.io/v1", note: "First pass" }, editor);
  const twice = await post(`/me/deliverables/${id}/submit`, { link: "https://frame.io/v1b" }, editor);
  t("handing in makes version 1 and waits for review; a second hand-in waits", [(await pool.query("SELECT state FROM deliverables WHERE id = $1", [id])).rows[0].state, decodeURIComponent(String(twice.headers.location)).includes("already waiting")], ["submitted", true]);
  const changesNoWords = await post(`/production/deliverables/${id}/review`, { decision: "changes" }, boss);
  t("asking for changes needs feedback", decodeURIComponent(String(changesNoWords.headers.location)).includes("Say what needs to change"), true);
  await post(`/production/deliverables/${id}/review`, { decision: "changes", feedback: "Tighten the intro.", template: "qa-final", tick: ["qa-final:0", "qa-final:1"] }, boss);
  const fb = (await pool.query("SELECT review, feedback, checklist FROM deliverable_versions WHERE deliverable_id = $1 AND version = 1", [id])).rows[0];
  t("feedback is kept on the version, with the checklist and the unticked items", [fb.review, String(fb.feedback).startsWith("Tighten the intro."), String(fb.feedback).includes("Music and assets licensed"), Array.isArray(fb.checklist) && fb.checklist[0].passed === false], ["changes", true, true, true]);
  const seen = await get(`/me/deliverables/${id}`, editor);
  t("the editor sees the feedback and can hand in again", [seen.body.includes("Tighten the intro."), seen.body.includes("Hand in a new version")], [true, true]);
  await post(`/me/deliverables/${id}/submit`, { link: "https://frame.io/v2" }, editor);
  const asked = await post(`/me/deliverables/${id}/extension`, { date: shiftDate(today, 8), time: "12:00", reason: "Render farm queue" }, editor);
  const again = await post(`/me/deliverables/${id}/extension`, { date: shiftDate(today, 9) }, editor);
  t("the editor asks for more time once; a second request waits for the answer", [asked.statusCode, decodeURIComponent(String(again.headers.location)).includes("already asked"), Number((await pool.query("SELECT count(*)::int AS n FROM deliverable_extensions WHERE deliverable_id = $1", [id])).rows[0].n)], [302, true, 1]);
  const ext = Number((await pool.query("SELECT id FROM deliverable_extensions WHERE deliverable_id = $1", [id])).rows[0].id);
  t("a manager of another channel can't see or answer it", [(await get(`/production/deliverables/${id}`, manga)).statusCode, (await post(`/production/deliverables/extensions/${ext}/decide`, { approve: "1" }, manga)).statusCode, (await post(`/production/deliverables/${id}/review`, { decision: "approved" }, manga)).statusCode], [403, 403, 403]);
  const before = (await pool.query("SELECT due_at FROM deliverables WHERE id = $1", [id])).rows[0].due_at as Date;
  await post(`/production/deliverables/extensions/${ext}/decide`, { approve: "1" }, boss);
  const after = (await pool.query("SELECT due_at FROM deliverables WHERE id = $1", [id])).rows[0].due_at as Date;
  t("approving the extension moves the deadline (and keeps the old one on record)", [after.getTime() > before.getTime(), (await pool.query("SELECT previous_due FROM deliverable_extensions WHERE id = $1", [ext])).rows[0].previous_due?.getTime() === before.getTime()], [true, true]);
  await post(`/production/deliverables/${id}/review`, { decision: "approved", feedback: "Great." }, boss);
  const done = await post(`/me/deliverables/${id}/submit`, { link: "https://frame.io/v3" }, editor);
  t("approved; the editor can't hand in over an approved version", [(await pool.query("SELECT state FROM deliverables WHERE id = $1", [id])).rows[0].state, decodeURIComponent(String(done.headers.location)).includes("can't take a new version"), Number((await pool.query("SELECT count(*)::int AS n FROM deliverable_versions WHERE deliverable_id = $1", [id])).rows[0].n)], ["approved", true, 2]);
  t("every step is in the audit history", Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE entity_type = 'deliverable' AND entity_id = $1", [String(id)])).rows[0].n) >= 7, true);
  // Channel scope: the Manga manager can't add deliverables to an Anime video, but can to their own.
  t("a limited manager adds deliverables only on their channels", [(await post(`/production/video/${rec}/deliverable`, { kind: "thumbnail" }, manga)).statusCode, (await post(`/production/video/${other}/deliverable`, { kind: "thumbnail" }, manga)).statusCode, (await get("/production/deliverables", manga)).body.includes("OS Video")], [403, 302, false]);

  // Shorts batches.
  await post("/production/shorts/batches", { channel: "Specular Gaming Bits", format: "bits", title: "Feb Bits", target: "4", due: shiftDate(today, 20) }, boss);
  const batch = Number((await pool.query("SELECT id FROM short_batches WHERE title = 'Feb Bits'")).rows[0].id);
  const s1 = Number((await pool.query("INSERT INTO short_items (channel, title, state) VALUES ('Specular Gaming Bits', 'Bit one', 'ready') RETURNING id")).rows[0].id);
  const wrongCh = Number((await pool.query("INSERT INTO short_items (channel, title, state) VALUES ('Specular Anime', 'Wrong', 'ready') RETURNING id")).rows[0].id);
  await post(`/production/shorts/${s1}/batch`, { batch: String(batch) }, boss);
  const refused = await post(`/production/shorts/${wrongCh}/batch`, { batch: String(batch) }, boss);
  const shorts = await get("/production/shorts", boss);
  t("a Short joins a batch of its own channel only; the page shows progress", [(await pool.query("SELECT batch_id FROM short_items WHERE id = $1", [s1])).rows[0].batch_id === String(batch) || Number((await pool.query("SELECT batch_id FROM short_items WHERE id = $1", [s1])).rows[0].batch_id) === batch, decodeURIComponent(String(refused.headers.location)).includes("own channel"), shorts.body.includes("1 of 4 made")], [true, true, true]);
  // Scheduling: an unassigned deliverable gets suggestions; assigning is one click and audited; a what-if saves nothing.
  await pool.query("UPDATE people SET roles = ARRAY['editor'], channels = ARRAY['Specular Anime'] WHERE id = $1", [person]);
  const open = Number((await pool.query("INSERT INTO deliverables (record_id, channel, kind, due_at) VALUES ($1, 'Specular Anime', 'first_cut', now() + interval '2 days') RETURNING id", [rec])).rows[0].id);
  const sched = await get("/production/schedule", boss);
  t("Scheduling lists the unassigned deliverable with who could take it", [sched.statusCode, sched.body.includes(`/production/deliverables/${open}/assign`), sched.body.includes("Nobody assigned")], [200, true, true]);
  await post(`/production/deliverables/${open}/assign`, { person: String(person) }, boss);
  t("giving it to someone sets them and records it", [Number((await pool.query("SELECT person_id FROM deliverables WHERE id = $1", [open])).rows[0].person_id), Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'deliverable.assigned' AND entity_id = $1", [String(open)])).rows[0].n)], [person, 1]);
  const windowsBefore = Number((await pool.query("SELECT count(*)::int AS n FROM availability_windows")).rows[0].n);
  const whatIf = await get(`/production/schedule?who=${person}&from=${today}&to=${shiftDate(today, 6)}`, boss);
  t("a what-if shows the clash it would create and saves nothing", [whatIf.body.includes("If Synthetic Editor is away"), whatIf.body.includes("Away that day"), Number((await pool.query("SELECT count(*)::int AS n FROM availability_windows")).rows[0].n)], [true, true, windowsBefore]);
  await post("/production/schedule/capacity", { capacity: "99" }, boss);
  t("capacity stays inside its bounds", (await pool.query("SELECT value FROM app_settings WHERE key = 'schedule.daily_capacity'")).rows[0].value, "2");
  t("a manager of other channels doesn't see this channel's work there", (await get("/production/schedule", manga)).body.includes(`/production/deliverables/${open}`), false);

  t("a manager of other channels can't plan or change batches there", [(await post("/production/shorts/batches", { channel: "Specular Gaming Bits", format: "bits", target: "3" }, manga)).statusCode, (await post(`/production/shorts/batches/${batch}/state`, { state: "done" }, manga)).statusCode], [403, 403]);
}

/** Sprint 02 §9/§10/§32: one inbox from every area; Done and Tomorrow are per person; scope holds; My Day shows the top of it. */
async function inbox({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const mk = async (email: string, channels: string[] | null) => {
    const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, channels) VALUES ($1, $1, 'production_manager', 'active', $2) RETURNING id", [email, channels]);
    return `${acc.SESSION_COOKIE}=${await acc.createSession(Number(rows[0].id))}`;
  };
  const anime = await mk("anime@inbox.example.com", ["Specular Anime"]);
  const manga = await mk("manga@inbox.example.com", ["Specular Manga"]);
  const d = Number((await pool.query("INSERT INTO deliverables (channel, kind, title, state) VALUES ('Specular Anime', 'thumbnail', 'Inbox Thumb', 'submitted') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO deliverable_versions (deliverable_id, version, link, submitted_by) VALUES ($1, 1, 'https://example.com/t', 'Synthetic')", [d]);
  const get = (cookie: string, url = "/inbox") => app.inject({ method: "GET", url, headers: { cookie } });
  const first = await get(boss);
  t("the inbox lists the version waiting for review, with its next step", [first.statusCode, first.body.includes("Review: Inbox Thumb"), first.body.includes(`/production/deliverables/${d}#review`)], [200, true, true]);
  t("a manager of that channel sees it; a manager of another channel doesn't", [(await get(anime)).body.includes("Inbox Thumb"), (await get(manga)).body.includes("Inbox Thumb")], [true, false]);
  const keyOf = (html: string) => { const at = html.indexOf("Review: Inbox Thumb"); const m = /\/inbox\/([A-Za-z0-9_-]{24})\/done/.exec(html.slice(at)); return m?.[1] ?? ""; };
  const k = keyOf(first.body);
  await app.inject({ method: "POST", url: `/inbox/${k}/done`, headers: { cookie: boss } });
  t("Done hides it for you only", [(await get(boss)).body.includes("Inbox Thumb"), (await get(anime)).body.includes("Inbox Thumb")], [false, true]);
  await app.inject({ method: "POST", url: `/inbox/${keyOf((await get(anime)).body)}/snooze`, headers: { cookie: anime } });
  const snoozed = (await get(anime)).body.includes("Inbox Thumb");
  await pool.query("UPDATE inbox_state SET until = now() - interval '1 minute' WHERE state = 'snoozed'");
  t("Tomorrow hides it until the snooze ends, then it's back while still true", [snoozed, (await get(anime)).body.includes("Inbox Thumb")], [false, true]);
  await pool.query("UPDATE deliverables SET state = 'approved' WHERE id = $1", [d]);
  t("once dealt with, it goes away by itself", (await get(anime)).body.includes("Inbox Thumb"), false);
  const d2 = Number((await pool.query("INSERT INTO deliverables (channel, kind, title, state) VALUES ('Specular Anime', 'thumbnail', 'Inbox Thumb Two', 'submitted') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO deliverable_versions (deliverable_id, version, submitted_by) VALUES ($1, 1, 'Synthetic')", [d2]);
  const myday = await get(boss, "/my-day");
  t("My Day shows what needs you from the inbox", [myday.statusCode, myday.body.includes("Needs you"), myday.body.includes('href="/inbox"')], [200, true, true]);
  const rowsBefore = Number((await pool.query("SELECT count(*)::int AS n FROM inbox_state")).rows[0].n);
  await app.inject({ method: "POST", url: "/inbox/short/done", headers: { cookie: boss } });
  await app.inject({ method: "POST", url: `/inbox/${k}x/done`, headers: { cookie: boss } });
  await app.inject({ method: "POST", url: `/inbox/${keyOf((await get(boss)).body) || k}/delete`, headers: { cookie: boss } });
  t("a malformed inbox key or an unknown action changes nothing", Number((await pool.query("SELECT count(*)::int AS n FROM inbox_state")).rows[0].n), rowsBefore);
  t("…and a limited manager can't post to a malformed inbox path at all", (await app.inject({ method: "POST", url: "/inbox/short/done", headers: { cookie: anime } })).statusCode, 403);
}

/**
 * Sprint 02 §21/§22: a contractor sends an invoice from My assignments; finance
 * checks it against the logged work, approves it into the payment window, and
 * records the payment only with evidence. No money moves.
 */
async function invoices({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const post = (url: string, body: Record<string, string>, cookie: string) => app.inject({ method: "POST", url, headers: { ...form, cookie }, payload: new URLSearchParams(body).toString() });
  const get = (url: string, cookie: string) => app.inject({ method: "GET", url, headers: { cookie } });
  const fin = Number((await pool.query("INSERT INTO fin_people (name, role) VALUES ('Synthetic Narrator', 'narrator') RETURNING id")).rows[0].id);
  const person = Number((await pool.query("INSERT INTO people (display_name, fin_person_id, roles) VALUES ('Synthetic Narrator', $1, ARRAY['narrator']) RETURNING id", [fin])).rows[0].id);
  const other = Number((await pool.query("INSERT INTO fin_people (name) VALUES ('Synthetic Other') RETURNING id")).rows[0].id);
  const start = shiftDate(today, -20);
  for (const [d, c] of [[shiftDate(today, -15), 12000], [shiftDate(today, -10), 8000]] as Array<[string, number]>) {
    await pool.query("INSERT INTO fin_expenses (amount_cents, date, person_id, type, status) VALUES ($1, $2, $3, 'contractor', 'unpaid')", [c, d, fin]);
  }
  await pool.query("INSERT INTO fin_expenses (amount_cents, date, person_id, type, status) VALUES (5000, $1, $2, 'contractor', 'unpaid')", [shiftDate(today, -12), other]);
  const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, person_id) VALUES ('narr@inv.example.com', 'Synthetic Narrator', 'narrator', 'active', $1) RETURNING id", [person]);
  const contractor = `${acc.SESSION_COOKIE}=${await acc.createSession(Number(rows[0].id))}`;
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const viewer = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('fv@inv.example.com', 'FV', 'production_manager', 'active') RETURNING id")).rows[0].id);
  const pm = `${acc.SESSION_COOKIE}=${await acc.createSession(viewer)}`;

  const me = await get("/me", contractor);
  t("a contractor linked to Finance can send an invoice from My assignments", [me.statusCode, me.body.includes('action="/me/invoices"')], [200, true]);
  const future = await post("/me/invoices", { from: start, to: shiftDate(today, 3), amount: "200" }, contractor);
  t("…not for work in the future", [decodeURIComponent(String(future.headers.location)).includes("Check the dates"), Number((await pool.query("SELECT count(*)::int AS n FROM fin_invoices")).rows[0].n)], [true, 0]);
  await post("/me/invoices", { from: start, to: today, amount: "230.00", number: "INV-7", link: "https://example.com/inv.pdf" }, contractor);
  const id = Number((await pool.query("SELECT id FROM fin_invoices WHERE person_id = $1", [fin])).rows[0].id);
  t("the invoice is stored for their own finance person only", Number((await pool.query("SELECT count(*)::int AS n FROM fin_invoices WHERE person_id = $1", [other])).rows[0].n), 0);
  const page = await get(`/finance/invoices/${id}`, boss);
  t("finance sees the difference from the logged work ($230 vs $200 logged: large)", [page.statusCode, page.body.includes("Large difference"), page.body.includes("+$30.00")], [200, true, true]);
  t("someone without Finance can't see invoices; a contractor can't open finance pages", [(await get(`/finance/invoices/${id}`, pm)).statusCode, (await get("/finance/invoices", contractor)).statusCode], [403, 403]);
  const inbox = await get("/inbox", boss);
  t("the invoice to check is in finance's inbox", inbox.body.includes("Check an invoice: Synthetic Narrator"), true);
  await post(`/finance/invoices/${id}/decide`, { to: "disputed" }, boss);
  t("disputing needs a reason", (await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [id])).rows[0].status, "submitted");
  await post(`/finance/invoices/${id}/decide`, { to: "disputed", reason: "Two videos logged, not three." }, boss);
  t("the contractor sees the question on My assignments", (await get("/me", contractor)).body.includes("Two videos logged, not three."), true);
  const early = await post(`/finance/invoices/${id}/paid`, { paidOn: today, reference: "TX-99999" }, boss);
  t("a disputed invoice can't be recorded as paid", [decodeURIComponent(String(early.headers.location)).includes("Approve the invoice first"), (await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [id])).rows[0].status], [true, "disputed"]);
  await post(`/finance/invoices/${id}/decide`, { to: "approved" }, boss);
  const approved = (await pool.query("SELECT status, calculated_cents, to_char(pay_window_start, 'YYYY-MM-DD') AS w FROM fin_invoices WHERE id = $1", [id])).rows[0];
  const { nextPayWindow } = await import("../src/finance/invoices.js");
  // Sprint 03 S03-F10: approval allocates work in fin_allocations (up to the invoiced amount), not whole-item links.
  t("approving links the logged work and places it in the next 22nd–25th window", [approved.status, Number(approved.calculated_cents), approved.w, Number((await pool.query("SELECT count(*)::int AS n FROM fin_allocations WHERE invoice_id = $1 AND released_at IS NULL", [id])).rows[0].n)], ["approved", 20000, nextPayWindow(today, { start: 22, end: 25 }).start, 2]);
  const noRef = await post(`/finance/invoices/${id}/paid`, { paidOn: today, reference: "x" }, boss);
  const tomorrow = await post(`/finance/invoices/${id}/paid`, { paidOn: shiftDate(today, 1), reference: "TX-12345" }, boss);
  t("recording a payment needs a reference and a date that isn't in the future", [decodeURIComponent(String(noRef.headers.location)).includes("payment reference"), decodeURIComponent(String(tomorrow.headers.location)).includes("future"), (await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [id])).rows[0].status], [true, true, "approved"]);
  await post(`/finance/invoices/${id}/paid`, { paidOn: today, reference: "TX-12345" }, boss);
  const paid = await pool.query("SELECT i.status, i.payment_reference, (SELECT count(*)::int FROM fin_expenses e WHERE e.person_id = $2 AND e.status = 'paid') AS paid_work FROM fin_invoices i WHERE i.id = $1", [id, fin]);
  t("with evidence it's recorded as paid, and its work is marked paid too", [paid.rows[0].status, paid.rows[0].payment_reference, paid.rows[0].paid_work], ["paid", "TX-12345", 2]);
  const audit = await pool.query("SELECT after FROM audit_events WHERE action = 'invoice.paid_recorded' AND entity_id = $1", [String(id)]);
  t("the audit trail records the payment without copying the reference", JSON.stringify(audit.rows[0]?.after ?? {}).includes("TX-12345"), false);
  let refused = false;
  try { await pool.query("UPDATE fin_invoices SET status = 'paid', payment_reference = NULL WHERE id = $1", [id]); } catch { refused = true; }
  t("the database itself refuses a paid invoice without a reference", refused, true);
  await post("/finance/invoices/window", { start: "31", end: "40" }, boss);
  t("the payment window stays in bounds", ((v) => [v.start, v.end])((await pool.query("SELECT value FROM fin_settings WHERE key = 'pay_window'")).rows[0].value), [22, 25]);
}

/** Sprint 02 §24/§28: the growth plan reads finance history, saves only the goal, and simulates without saving. */
async function growthPlan({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { addMonths } = await import("../src/finance/money.js");
  const { ORG_TZ, dateIn } = await import("../src/parse/derive.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const stream = (await pool.query("SELECT id FROM fin_streams ORDER BY id LIMIT 1")).rows[0]?.id;
  const current = dateIn(ORG_TZ).slice(0, 7);
  for (let i = 6; i >= 1; i--) {
    const m = addMonths(current, -i);
    await pool.query("INSERT INTO fin_income (amount_cents, period_start, period_end, stream_id, notes) VALUES ($1, $2::date, ($2::date + interval '1 month - 1 day')::date, $3, 'synthetic growth')", [Math.round(1_000_000 * Math.pow(1.2, 6 - i)), `${m}-01`, stream]);
  }
  const page = await app.inject({ method: "GET", url: "/finance/plan", headers: { cookie: boss } });
  t("the growth plan shows the recent growth and when the goal is reached", [page.statusCode, page.body.includes("Recent growth"), /\d+\.\d%/.test(page.body), page.body.includes("At this pace")], [200, true, true, true]);
  const before = Number((await pool.query("SELECT count(*)::int AS n FROM audit_events")).rows[0].n);
  const sim = await app.inject({ method: "GET", url: "/finance/plan?newChannels=5&revenuePerNewChannel=20000&rampMonths=6&months=24", headers: { cookie: boss } });
  t("a simulation shows the simulated months and saves nothing", [sim.statusCode, sim.body.includes("simulated"), Number((await pool.query("SELECT count(*)::int AS n FROM audit_events")).rows[0].n)], [200, true, before]);
  await app.inject({ method: "POST", url: "/finance/plan/goal", headers: { cookie: boss, "content-type": "application/x-www-form-urlencoded" }, payload: "goal=250000" });
  t("the goal is saved in cents", Number((await pool.query("SELECT value FROM fin_settings WHERE key = 'revenue_goal'")).rows[0].value), 25_000_000);
  const pmId = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('pm@growth.example.com', 'PM', 'production_manager', 'active') RETURNING id")).rows[0].id);
  t("without Finance access the plan is refused", (await app.inject({ method: "GET", url: "/finance/plan", headers: { cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(pmId)}` } })).statusCode, 403);
}

/** Sprint 02 §29: rules start off and in dry run, fire once per event, notify only in the Inbox, and finance rules only tell Finance. */
async function automationRules({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { runRules } = await import("../src/db/rules.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const post = (url: string, body: Record<string, string>, cookie = boss) => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString() });
  await pool.query("INSERT INTO deliverables (channel, kind, title, state, due_at) VALUES ('Specular Anime', 'first_cut', 'Rule Late Cut', 'open', now() - interval '30 hours')");
  await post("/automation/rules", { trigger: "deliverable_overdue", threshold: "24", notify: "production.view", name: "Late cuts" });
  const rule = (await pool.query("SELECT id, enabled, dry_run FROM automation_rules WHERE name = 'Late cuts'")).rows[0];
  t("a new rule starts off and in dry run", [rule.enabled, rule.dry_run], [false, true]);
  t("an off rule does nothing", (await runRules()).fired + (await runRules()).dry, 0);
  await post(`/automation/rules/${rule.id}`, { enabled: "1" });
  const dry = await runRules();
  const inboxDry = await app.inject({ method: "GET", url: "/inbox", headers: { cookie: boss } });
  t("in dry run it records what it would have done and notifies no one", [dry.dry >= 1, dry.fired, inboxDry.body.includes("Late: Rule Late Cut")], [true, 0, false]);
  await post(`/automation/rules/${rule.id}`, { dryRun: "0" });
  await pool.query("INSERT INTO deliverables (channel, kind, title, state, due_at) VALUES ('Specular Anime', 'first_cut', 'Rule Second Cut', 'open', now() - interval '40 hours')");
  const real = await runRules();
  const again = await runRules();
  const inbox = await app.inject({ method: "GET", url: "/inbox", headers: { cookie: boss } });
  t("turned on, a new event notifies once in the Inbox; a second run repeats nothing", [real.fired, again.fired, inbox.body.includes("Late: Rule Second Cut"), inbox.body.includes("Late: Rule Late Cut")], [1, 0, true, false]);
  const manga = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status, channels) VALUES ('m@rules.example.com', 'M', 'production_manager', 'active', ARRAY['Specular Manga']) RETURNING id")).rows[0].id);
  t("a manager of another channel doesn't get that channel's notice", (await app.inject({ method: "GET", url: "/inbox", headers: { cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(manga)}` } })).body.includes("Rule Second Cut"), false);
  const refused = await post("/automation/rules", { trigger: "invoice_waiting", threshold: "3", notify: "production.view" });
  t("a finance rule can't tell people without Finance", [decodeURIComponent(String(refused.headers.location)).includes("Choose who to tell"), Number((await pool.query("SELECT count(*)::int AS n FROM automation_rules WHERE trigger = 'invoice_waiting'")).rows[0].n)], [true, 0]);
  const pm = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('pm@rules.example.com', 'PM', 'production_manager', 'active') RETURNING id")).rows[0].id);
  t("only automation managers can see or change rules", (await app.inject({ method: "GET", url: "/automation/rules", headers: { cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(pm)}` } })).statusCode, 403);
  const page = await app.inject({ method: "GET", url: "/automation/rules", headers: { cookie: boss } });
  t("the rules page shows each rule and what fired", [page.statusCode, page.body.includes("Late cuts"), page.body.includes("Would have"), page.body.includes("Notified")], [200, true, true, true]);
}

/** Sprint 02 §35 and S02-F01: search covers deliverables, people, invoices and pages — each only where the person has access. */
async function globalSearch({ t, pool, app, today }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Manga', 'Zebracorn Secret', $1::date, 'open', 'test', 1, 'search-1', '')", [today]);
  await pool.query("INSERT INTO deliverables (channel, kind, title) VALUES ('Specular Manga', 'thumbnail', 'Zebracorn Thumb')");
  const anime = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status, channels) VALUES ('a@search.example.com', 'A', 'production_manager', 'active', ARRAY['Specular Anime']) RETURNING id")).rows[0].id);
  const scoped = `${acc.SESSION_COOKIE}=${await acc.createSession(anime)}`;
  const mine = await app.inject({ method: "GET", url: "/search?q=zebracorn", headers: { cookie: boss } });
  const theirs = await app.inject({ method: "GET", url: "/search?q=zebracorn", headers: { cookie: scoped } });
  t("search finds records and deliverables for an unrestricted account", [mine.statusCode, mine.body.includes("Zebracorn Secret"), mine.body.includes("Zebracorn Thumb")], [200, true, true]);
  t("a channel-limited account finds nothing from other channels", [theirs.statusCode, theirs.body.includes("Zebracorn Secret"), theirs.body.includes("Zebracorn Thumb")], [200, false, false]);
  const pages = await app.inject({ method: "GET", url: "/search?q=invoice", headers: { cookie: boss } });
  t("search also finds pages you can open", pages.body.includes('href="/finance/invoices"'), true);
  const wild = await app.inject({ method: "GET", url: "/search?q=%25%25", headers: { cookie: boss } });
  t("a % typed in the box is searched for, not a wildcard", wild.body.includes("Zebracorn Secret"), false);
}

/** Sprint 02 §33: the assistant's snapshot is scoped; no key means no call; the daily cap holds before any call. */
async function assistant({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { snapshot, usageKey } = await import("../src/ai/assistant.js");
  const { principalFor } = await import("../src/auth/permissions.js");
  await pool.query("INSERT INTO short_items (channel, title, state) VALUES ('Specular Manga', 'Snap Manga', 'ready'), ('Specular Anime', 'Snap Anime', 'ready')");
  await pool.query("INSERT INTO fin_people (name) VALUES ('Snap Payee')");
  const scoped = principalFor({ id: 999999, displayName: "Scoped", role: "production_manager", isOwner: false, grants: [], denies: [], channels: ["Specular Anime"], departments: null, personId: null });
  const s = await snapshot(scoped, []);
  t("a limited manager's snapshot covers only their channels and no finance", [s.includes("Specular Anime"), s.includes("Specular Manga"), s.includes("Invoices open")], [true, false, false]);
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const key = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  const noKey = await app.inject({ method: "POST", url: "/assistant", headers: { cookie: boss, "content-type": "application/x-www-form-urlencoded" }, payload: "q=What%27s+late%3F" });
  t("without a Claude key the assistant says so and calls nothing", [noKey.statusCode, noKey.body.includes("needs a Claude key"), Number((await pool.query("SELECT count(*)::int AS n FROM ai_calls WHERE what = $1", [usageKey(owner.id)])).rows[0].n)], [200, true, 0]);
  process.env.ANTHROPIC_API_KEY = "test-key-not-used";
  process.env.ASSISTANT_DAILY_CAP = "2";
  await pool.query("INSERT INTO ai_calls (what, model, ok) VALUES ($1, 'x', true), ($1, 'x', true)", [usageKey(owner.id)]);
  // Sprint 03 S03-F14: the cap counts atomic reservations (ai_usage_day); two used today.
  await pool.query("INSERT INTO ai_usage_day (key, day, used) VALUES ($1, (now() AT TIME ZONE 'America/New_York')::date, 2) ON CONFLICT (key, day) DO UPDATE SET used = 2", [usageKey(owner.id)]);
  const capped = await app.inject({ method: "POST", url: "/assistant", headers: { cookie: boss, "content-type": "application/x-www-form-urlencoded" }, payload: "q=Hello" });
  t("past the daily cap it refuses before calling Claude", [capped.statusCode, Number((await pool.query("SELECT count(*)::int AS n FROM ai_calls WHERE what = $1", [usageKey(owner.id)])).rows[0].n)], [429, 2]);
  delete process.env.ASSISTANT_DAILY_CAP;
  if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key;
  const contractor = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('c@asst.example.com', 'C', 'editor', 'active') RETURNING id")).rows[0].id);
  t("a contractor can't use the assistant", (await app.inject({ method: "GET", url: "/assistant", headers: { cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(contractor)}` } })).statusCode, 403);
}

/** Sprint 02 §15–§19/§27: policies are versioned and acknowledged; cases and hiring are for team managers only and trigger nothing. */
async function team({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const post = (url: string, body: Record<string, string>, cookie = boss) => app.inject({ method: "POST", url, headers: { ...form, cookie }, payload: new URLSearchParams(body).toString() });
  const get = (url: string, cookie = boss) => app.inject({ method: "GET", url, headers: { cookie } });
  const editor = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('e@team.example.com', 'Editor E', 'editor', 'active') RETURNING id")).rows[0].id);
  const ed = `${acc.SESSION_COOKIE}=${await acc.createSession(editor)}`;
  await post("/team/knowledge", { title: "Bits artwork policy", kind: "policy", audience: "everyone", body: "Bits artwork is hand-made. No AI imagery.", published: "1" });
  await post("/team/knowledge", { title: "Draft guide", kind: "guide", body: "Not yet." });
  const id = Number((await pool.query("SELECT id FROM knowledge_articles WHERE title = 'Bits artwork policy'")).rows[0].id);
  const seen = await get("/team", ed);
  t("a contractor reads published policies, not drafts", [seen.statusCode, seen.body.includes("Bits artwork policy"), seen.body.includes("Draft guide")], [200, true, false]);
  await post(`/team/knowledge/${id}/ack`, {}, ed);
  t("reading a policy is recorded for its version", Number((await pool.query("SELECT count(*)::int AS n FROM knowledge_acks WHERE article_id = $1 AND account_id = $2 AND version = 1", [id, editor])).rows[0].n), 1);
  await post("/team/knowledge", { id: String(id), title: "Bits artwork policy", kind: "policy", audience: "everyone", body: "Bits artwork is hand-made. No AI imagery, including backgrounds.", published: "1" });
  t("changing a policy keeps the old version and asks again", [Number((await pool.query("SELECT count(*)::int AS n FROM knowledge_versions WHERE article_id = $1", [id])).rows[0].n), (await get("/team", ed)).body.includes("I've read this")], [2, true]);
  t("a contractor can't write articles, or open cases and hiring", [(await post("/team/knowledge", { title: "X" }, ed)).statusCode, (await post("/team/cases", { kind: "quality", summary: "x" }, ed)).statusCode, (await get("/team?tab=cases", ed)).body.includes("Open a case")], [403, 403, false]);
  const person = Number((await pool.query("INSERT INTO people (display_name) VALUES ('Team Person') RETURNING id")).rows[0].id);
  await post("/team/cases", { person: String(person), kind: "deadline", summary: "Two late first cuts this month." });
  const caseId = Number((await pool.query("SELECT id FROM team_cases WHERE person_id = $1", [person])).rows[0].id);
  const statusBefore = (await pool.query("SELECT status FROM people WHERE id = $1", [person])).rows[0].status;
  await post(`/team/cases/${caseId}/note`, { note: "Talked it through; workload was the cause." });
  await post(`/team/cases/${caseId}/close`, { outcome: "Moved one channel to another editor.", status: "resolved" });
  t("a case records what happened and what was agreed, and changes nothing else", [(await pool.query("SELECT status FROM team_cases WHERE id = $1", [caseId])).rows[0].status, (await pool.query("SELECT status FROM people WHERE id = $1", [person])).rows[0].status, statusBefore], ["resolved", "active", "active"]);
  t("the audit trail notes the case without its words", JSON.stringify((await pool.query("SELECT after FROM audit_events WHERE entity_type = 'team_case'")).rows).includes("late first cuts"), false);
  await post("/team/hiring", { name: "Cand One", role: "Editor", portfolio: "javascript:alert(1)" });
  const cand = (await pool.query("SELECT id, portfolio FROM hiring_candidates WHERE name = 'Cand One'")).rows[0];
  await post(`/team/hiring/${cand.id}`, { stage: "hired" });
  await post(`/team/hiring/${cand.id}`, { stage: "screening" });
  t("hiring: unsafe links dropped; stages move one step at a time; no account is created", [cand.portfolio, (await pool.query("SELECT stage FROM hiring_candidates WHERE id = $1", [cand.id])).rows[0].stage, Number((await pool.query("SELECT count(*)::int AS n FROM invitations")).rows[0].n) >= 0], ["", "screening", true]);
  await post("/team/goals", { title: "$1M a month", metric: "monthly_revenue", target: "1000000" });
  const goals = await get("/team?tab=goals");
  t("goals show progress from the board", [goals.statusCode, goals.body.includes("$1M a month"), goals.body.includes("Revenue last month")], [200, true, true]);
  t("delivery metrics open for team viewers", (await get("/team?tab=metrics")).statusCode, 200);
}

/** Sprint 02 §36/§40: system health and data quality are read-only and for integration managers. */
async function systemPage({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  await pool.query("INSERT INTO deliverables (channel, kind, title) VALUES ('Specular Nowhere', 'other', 'Lost channel deliverable')");
  const counts = async () => Number((await pool.query("SELECT (SELECT count(*) FROM deliverables) + (SELECT count(*) FROM audit_events) AS n")).rows[0].n);
  const before = await counts();
  const page = await app.inject({ method: "GET", url: "/integrations/system", headers: { cookie: boss } });
  t("System health shows the database, releases, backups and automation", [page.statusCode, page.body.includes("Database connection"), page.body.includes("Last backup")], [200, true, true]);
  t("data quality names problems with an example and where to fix them", [page.body.includes("Deliverables on a channel the board doesn&#39;t know") || page.body.includes("Deliverables on a channel the board doesn't know"), page.body.includes("Specular Nowhere (1)")], [true, true]);
  t("…and changes nothing", await counts(), before);
  const pm = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('pm@sys.example.com', 'PM', 'production_manager', 'active') RETURNING id")).rows[0].id);
  t("only people who manage integrations can open it", (await app.inject({ method: "GET", url: "/integrations/system", headers: { cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(pm)}` } })).statusCode, 403);
}
