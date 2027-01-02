/**
 * Sprint 03 database tests, on the isolated *_test database. Each section
 * names the finding or requirement it covers.
 */
import type { Ctx } from "./test-db-sprint.js";

export async function s03DbTests(ctx: Ctx): Promise<void> {
  await writeFreeze(ctx);
  await routePolicies(ctx);
  await workforceScope(ctx);
  await identity(ctx);
  await historyIntegrity(ctx);
  await passkeys(ctx);
  await reconciliation(ctx);
  await transitions(ctx);
  await canonicalSchedule(ctx);
  await bitsHandIn(ctx);
  await assignmentExceptions(ctx);
  await scriptReview(ctx);
  await generation(ctx);
  await settlement(ctx);
  await scenarios(ctx);
  await bridgeIntegrity(ctx);
  await aiControls(ctx);
  await jobFencing(ctx);
  const { dataProtectionTests } = await import("./test-db-dp.js");
  await dataProtectionTests(ctx);
  const { voiceTests } = await import("./test-db-voice.js");
  await voiceTests(ctx);
  const { hq4Tests } = await import("./test-db-hq4.js");
  await hq4Tests(ctx);
}

/** S03-F02: the release write freeze — changes refused plainly, sign-in still works, jobs skip, the bot leaves messages for the catch-up. */
async function writeFreeze({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { setMaintenance, forgetMaintenance } = await import("../src/db/maintenance.js");
  const { runJob } = await import("../src/jobs/runner.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const post = (url: string, body = "") => app.inject({ method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: body });
  await setMaintenance(pool, true, "test", "rehearsal");
  forgetMaintenance();
  const refused = await post("/inbox/aaaaaaaaaaaaaaaaaaaaaaaa/done");
  const page = await app.inject({ method: "GET", url: "/inbox", headers: { cookie } });
  const login = await app.inject({ method: "POST", url: "/login", headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "198.51.100.77" }, payload: `password=${encodeURIComponent(process.env.DASHBOARD_PASSWORD ?? "")}` });
  const bridge = await app.inject({ method: "POST", url: "/bridge/v1/ash-hq/inbound", headers: { "content-type": "application/json" }, payload: "{}" });
  let ran = false;
  const job = await runJob("automation-rules", async () => { ran = true; return "x"; });
  t("frozen: a change answers 503 with a plain page and Retry-After; reading still works", [refused.statusCode, refused.body.includes("Nothing you just sent was saved"), refused.headers["retry-after"], page.statusCode], [503, true, "300", 200]);
  t("…signing in still works, the bridge answers 503 (peers retry), and jobs skip without running", [login.statusCode, bridge.statusCode, job.status, ran], [302, 503, "skipped", false]);
  await setMaintenance(pool, false, "test", "");
  forgetMaintenance();
  const after = await post("/inbox/aaaaaaaaaaaaaaaaaaaaaaaa/done");
  t("lifted: changes go through again", after.statusCode, 302);
  const { toCatchUp } = await import("../src/bot/catchup.js");
  t("catch-up: messages not yet handled, oldest first (snowflake order), never the bot's own or other bots'", toCatchUp([{ id: "1100000000000000002", bot: false }, { id: "1100000000000000001", bot: false }, { id: "1100000000000000003", bot: true }, { id: "1100000000000000004", bot: false }], new Set(["1100000000000000004"]), "9"), ["1100000000000000001", "1100000000000000002"]);
  const { markSeen, alreadySeen } = await import("../src/bot/catchup.js");
  await markSeen("1100000000000000009", "c1", "record");
  await markSeen("1100000000000000009", "c1", "record");
  t("a handled message is recorded once and recognised after", [await alreadySeen("1100000000000000009"), await alreadySeen("1100000000000000010"), Number((await pool.query("SELECT count(*)::int AS n FROM intake_seen WHERE message_id = '1100000000000000009'")).rows[0].n)], [true, false, 1]);
}

/** S03-F05 / scenario 43: every registered route has an explicit policy; nothing falls through to a default. */
async function routePolicies({ t, routes }: Ctx): Promise<void> {
  const { ROUTE_RULES, permissionFor } = await import("../src/auth/permissions.js");
  const concrete = (u: string) => u.replace(/:(\w+)\?/g, "x").replace(/:(\w+)/g, (_, n: string) => (/id$/i.test(n) ? "1" : "x"));
  const missing = routes.filter(([m]) => m === "GET" || m === "POST").filter(([m, u]) => permissionFor(m, concrete(u)) === "deny").map(([m, u]) => `${m} ${u}`);
  t("every registered GET/POST route has an explicit authorization policy (a new route without one fails this test)", missing, []);
  t("an unknown route is denied, not given a default permission", [permissionFor("GET", "/no-such-route"), permissionFor("POST", "/production-ish")], ["deny", "deny"]);
  t("the policy table has no rule without a GET or POST policy", ROUTE_RULES.every((r) => r.get !== undefined || r.post !== undefined), true);
}

/** S03-F06: limited managers see only their people, windows and batches; each inbox item needs its module's permission; the /me entity check applies. */
async function workforceScope({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const mk = async (email: string, role: string, channels: string[] | null, personId: number | null = null) => {
    const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status, channels, person_id) VALUES ($1, $1, $2, 'active', $3, $4) RETURNING id", [email, role, channels, personId]);
    return `${acc.SESSION_COOKIE}=${await acc.createSession(Number(rows[0].id))}`;
  };
  const p = async (name: string, channels: string[]) => Number((await pool.query("INSERT INTO people (display_name, roles, channels) VALUES ($1, ARRAY['editor'], $2) RETURNING id", [name, channels])).rows[0].id);
  const anime = await p("Scope Anime Editor", ["Specular Anime"]);
  const manga = await p("Scope Manga Editor", ["Specular Manga"]);
  await pool.query("INSERT INTO availability_windows (person_id, kind, starts_on, ends_on) VALUES ($1, 'time_off', $2, $3), ($4, 'time_off', $2, $3)", [anime, shiftDate(today, 1), shiftDate(today, 2), manga]);
  // The Anime editor also has Manga work: the Anime manager sees them as busy, not what it is.
  await pool.query("INSERT INTO deliverables (channel, kind, title, person_id, due_at) VALUES ('Specular Manga', 'first_cut', 'Secret Manga Cut', $1, now() + interval '2 days')", [anime]);
  const am = await mk("am@scope3.example.com", "production_manager", ["Specular Anime"]);
  const sched = await app.inject({ method: "GET", url: "/production/schedule", headers: { cookie: am } });
  const board = await app.inject({ method: "GET", url: "/production/deliverables", headers: { cookie: am } });
  t("a limited manager's scheduling and board list only their people, never the whole directory", [sched.body.includes("Scope Anime Editor"), sched.body.includes("Scope Manga Editor"), board.body.includes("Scope Manga Editor")], [true, false, false]);
  t("…their people's work elsewhere counts as busy without saying what it is", [sched.body.includes("Secret Manga Cut"), sched.body.includes("Specular Manga")], [false, false]);
  const { scheduleFacts, listBatches } = await import("../src/db/deliverables.js");
  const facts = await scheduleFacts({ kind: "some", channels: new Set(["Specular Anime"]) }, today);
  t("…and only their people's availability windows are loaded", [facts.windows.every((w) => w.personId === anime), facts.items.some((i) => i.title === "Work for another department" && i.personId === anime)], [true, true]);
  await pool.query("INSERT INTO short_batches (channel, format, title, target, state) VALUES ('Specular Manga', 'bits', 'Manga Active Batch', 5, 'active')");
  t("listBatches keeps its channel limit for active batches (the OR/AND precedence fix)", (await listBatches({ kind: "some", channels: new Set(["Specular Anime"]) })).some((b) => b.title === "Manga Active Batch"), false);
  // /me/deliverables: a contractor limited to Anime can't open a Manga deliverable even if assigned (entity check applies before the broad /me rule).
  const person = await p("Scope Contractor", []);
  const d = Number((await pool.query("INSERT INTO deliverables (channel, kind, person_id) VALUES ('Specular Manga', 'thumbnail', $1) RETURNING id", [person])).rows[0].id);
  const contractor = await mk("c@scope3.example.com", "editor", ["Specular Anime"], person);
  t("the contractor-deliverable entity check isn't shadowed by the broad /me rule", (await app.inject({ method: "GET", url: `/me/deliverables/${d}`, headers: { cookie: contractor } })).statusCode, 403);
  // Inbox: a publication review needs publications.review; a production manager no longer has it.
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Scope Pub Video', $1::date, 'open', 'test', 1, 'scope-pub', '') RETURNING id", [today])).rows[0].id);
  await pool.query("INSERT INTO publication_matches (record_id, video_id, channel, status, confidence, evidence, source) VALUES ($1, 'synscope1', 'Specular Anime', 'review', 'ambiguous', '{}', 'test')", [rec]).catch(() => undefined);
  const pmAll = await mk("pm@scope3.example.com", "production_manager", null);
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const inOwner = (await app.inject({ method: "GET", url: "/inbox", headers: { cookie: boss } })).body.includes("Check an upload match");
  const inPm = (await app.inject({ method: "GET", url: "/inbox", headers: { cookie: pmAll } })).body.includes("Check an upload match");
  t("an inbox item needs its module's permission: the owner sees the upload-match review, a production manager without publication sign-off doesn't", [inOwner, inPm], [true, false]);
  const { visibleTo } = await import("../src/web/executive.js");
  t("…the same filter applies to the Executive Overview and everything built on the inbox (assistant)", [visibleTo({ permissions: new Set(["production.view"]) })({ source: "Narration" }), visibleTo({ permissions: new Set(["narration.manage"]) })({ source: "Narration" })], [false, true]);
}

/** §7: MFA closes other sign-ins, retiring the shared password ends its sessions, re-authentication, offboarding, custom roles, events. */
async function identity({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const mfa = await import("../src/db/mfa.js");
  const { totp } = await import("../src/auth/totp.js");
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const { rows } = await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('id3@x.example.com', 'Identity Three', 'production_manager', 'active') RETURNING id");
  const id = Number(rows[0].id);
  await acc.setPassword(id, "a long synthetic password 3");
  const s1 = await acc.createSession(id);
  const s2 = await acc.createSession(id);
  const sid = async (tok: string) => Number((await pool.query("SELECT id FROM sessions WHERE token_hash = $1", [acc.tokenHash(tok)])).rows[0].id);
  const secret = await mfa.startEnrolment(id);
  await mfa.confirmEnrolment(id, totp(secret), Date.now(), await sid(s1));
  const live = async (tok: string) => (await pool.query("SELECT revoked_at IS NULL AS live, mfa FROM sessions WHERE token_hash = $1", [acc.tokenHash(tok)])).rows[0];
  t("turning MFA on ends this account's other sign-ins made without a code, and keeps the one that set it up (now two-step)", [await live(s1), (await live(s2)).live], [{ live: true, mfa: true }, false]);

  // Retiring the shared password ends every session it started — with or without a code — and old 'unknown' ones without a code.
  const owner = await acc.ensureOwner();
  const shared = await acc.createSession(owner.id, { origin: "shared" });
  const sharedMfa = await acc.createSession(owner.id, { origin: "shared", mfa: true });
  const own = await acc.createSession(owner.id, { origin: "mfa", mfa: true });
  const old = await acc.createSession(owner.id);
  await pool.query("UPDATE sessions SET origin = 'unknown' WHERE token_hash = $1", [acc.tokenHash(old)]);
  await mfa.setLegacyLogin(false, "test");
  t("retiring the studio password ends shared-password sessions (even after a code) and old unmarked ones; the owner's own two-step session stays", [(await live(shared)).live, (await live(sharedMfa)).live, (await live(old)).live, (await live(own)).live], [false, false, false, true]);
  await mfa.setLegacyLogin(true, "test");

  // Re-authentication for sensitive actions.
  const boss = `${acc.SESSION_COOKIE}=${own}`;
  const target = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('off3@x.example.com', 'Offboard Three', 'editor', 'active') RETURNING id")).rows[0].id);
  await pool.query("UPDATE sessions SET reauth_at = now() - interval '1 hour' WHERE token_hash = $1", [acc.tokenHash(own)]);
  const stale = await app.inject({ method: "POST", url: `/settings/security/accounts/${target}/grant`, headers: { ...form, cookie: boss }, payload: "permission=finance.view&days=1" });
  t("a sensitive change with an old sign-in asks to confirm it's you and changes nothing", [stale.statusCode, stale.body.includes("/account/reauth"), Number((await pool.query("SELECT count(*)::int AS n FROM access_grants WHERE account_id = $1", [target])).rows[0].n)], [403, true, 0]);
  await pool.query("UPDATE accounts SET email = COALESCE(email, 'owner3@x.example.com') WHERE id = $1", [owner.id]);
  await acc.setPassword(owner.id, "owner synthetic password three");
  const own2 = await acc.createSession(owner.id, { origin: "mfa", mfa: true });
  const boss2 = `${acc.SESSION_COOKIE}=${own2}`;
  await pool.query("UPDATE sessions SET reauth_at = now() - interval '1 hour' WHERE token_hash = $1", [acc.tokenHash(own2)]);
  const bad = await app.inject({ method: "POST", url: "/account/reauth", headers: { ...form, cookie: boss2 }, payload: "password=wrong&next=/settings/security" });
  const good = await app.inject({ method: "POST", url: "/account/reauth", headers: { ...form, cookie: boss2 }, payload: `password=${encodeURIComponent("owner synthetic password three")}&next=/settings/security` });
  const after = await app.inject({ method: "POST", url: `/settings/security/accounts/${target}/grant`, headers: { ...form, cookie: boss2 }, payload: "permission=finance.view&days=1" });
  t("a wrong password doesn't confirm; the right one does, and the change then goes through", [String(bad.headers.location).includes("err="), good.headers.location, after.statusCode, Number((await pool.query("SELECT count(*)::int AS n FROM access_grants WHERE account_id = $1", [target])).rows[0].n)], [true, "/settings/security", 302, 1]);

  // Offboarding.
  const person = Number((await pool.query("INSERT INTO people (display_name) VALUES ('Offboard Person') RETURNING id")).rows[0].id);
  await pool.query("UPDATE accounts SET person_id = $2 WHERE id = $1", [target, person]);
  const targetSession = await acc.createSession(target);
  const work = Number((await pool.query("INSERT INTO deliverables (channel, kind, person_id) VALUES ('Specular Anime', 'first_cut', $1) RETURNING id", [person])).rows[0].id);
  const done = Number((await pool.query("INSERT INTO deliverables (channel, kind, person_id, state) VALUES ('Specular Anime', 'first_cut', $1, 'approved') RETURNING id", [person])).rows[0].id);
  await app.inject({ method: "POST", url: `/settings/security/accounts/${target}/offboard`, headers: { ...form, cookie: boss2 }, payload: "reason=contract+ended" });
  const w = async (i: number) => (await pool.query("SELECT person_id FROM deliverables WHERE id = $1", [i])).rows[0].person_id;
  t("offboarding deactivates the account, ends its sign-ins and temporary access, returns open work to scheduling and keeps finished work theirs", [
    (await pool.query("SELECT status FROM accounts WHERE id = $1", [target])).rows[0].status, (await live(targetSession)).live,
    Number((await pool.query("SELECT count(*)::int AS n FROM access_grants WHERE account_id = $1 AND revoked_at IS NULL", [target])).rows[0].n), await w(work), Number(await w(done)),
  ], ["deactivated", false, 0, null, person]);
  t("…and who had the work stays in the audit history", (await pool.query("SELECT before FROM audit_events WHERE action = 'deliverable.unassigned' AND entity_id = $1", [String(work)])).rows[0]?.before?.personId, person);

  // Custom roles.
  await app.inject({ method: "POST", url: "/settings/security/roles", headers: { ...form, cookie: boss2 }, payload: "label=QA+lead&perm=review.approve&perm=production.view&perm=security.manage" });
  const role = (await pool.query("SELECT id, permissions FROM custom_roles WHERE label = 'QA lead'")).rows[0];
  const qa = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('qa3@x.example.com', 'QA Three', 'viewer', 'active') RETURNING id")).rows[0].id);
  await app.inject({ method: "POST", url: `/settings/security/accounts/${qa}/role`, headers: { ...form, cookie: boss2 }, payload: `role=${role.id}` });
  const qaAcc = await acc.getAccount(qa);
  t("a custom role can't include owner-only permissions, and applying it gives the account exactly its permissions", [role.permissions, qaAcc?.role, qaAcc?.grants], [["review.approve", "production.view"], "custom", ["review.approve", "production.view"]]);
  const review = await app.inject({ method: "POST", url: `/settings/security/accounts/${qa}/reviewed`, headers: { cookie: boss2 } });
  const access = await app.inject({ method: "GET", url: "/settings/security/access", headers: { cookie: boss2 } });
  const events = await app.inject({ method: "GET", url: "/settings/security/events", headers: { cookie: boss2 } });
  t("access review records reviews and lists every account; the security history lists sign-in and access events", [review.statusCode, access.statusCode, access.body.includes("QA Three"), events.statusCode, events.body.includes("account.offboarded")], [302, 200, true, 200, true]);
}

/** §8: history is never erased by a cascade or a cleanup — renames keep every old name, finished work and invoiced pay can't vanish. */
async function historyIntegrity({ t, pool, today }: Ctx): Promise<void> {
  const { renameChannel, currentChannelName } = await import("../src/db/channelsettings.js");
  const { CHANNELS } = await import("../src/catalog.js");
  const ch = CHANNELS.find((c) => c.name === "Specular Anime")!;
  await renameChannel(ch.id, "Specular Anime Stories");
  const hist = (await pool.query("SELECT old_name, new_name FROM channel_name_history WHERE channel_id = $1 ORDER BY id DESC LIMIT 1", [ch.id])).rows[0];
  t("a rename is kept against the channel's stable id, and the old name still finds the channel", [hist, await currentChannelName("specular anime"), await currentChannelName("Nobody Channel")], [{ old_name: "Specular Anime", new_name: "Specular Anime Stories" }, "Specular Anime Stories", null]);
  await renameChannel(ch.id, "Specular Anime");

  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'History integrity (synthetic)', 'open', 'test', 1, 'hist-1', '') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO deliverables (channel, kind, record_id, state) VALUES ('Specular Anime', 'first_cut', $1, 'approved')", [rec]);
  const del = await pool.query("DELETE FROM records WHERE id = $1", [rec]).then(() => "deleted", (e: { code?: string }) => e.code);
  t("a video with deliverables can't be deleted out from under them (the database refuses)", del, "23503");

  const { closeBatchesOn } = await import("../src/db/records.js");
  const day = "2031-03-04";
  const batch = Number((await pool.query("INSERT INTO records (kind, category, channel, title, status, batch_no, air_date, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Batch with work (synthetic)', 'open', 1, $1::date, 'test', 1, 'hist-2', '') RETURNING id", [day])).rows[0].id);
  await pool.query("INSERT INTO deliverables (channel, kind, record_id) VALUES ('Specular Anime', 'first_cut', $1)", [batch]);
  await closeBatchesOn(day);
  t("closing a day's empty batches keeps one that has deliverables", Number((await pool.query("SELECT count(*)::int AS n FROM records WHERE id = $1", [batch])).rows[0].n), 1);

  const { voidEntry } = await import("../src/db/finvoid.js");
  const person = Number((await pool.query("INSERT INTO fin_people (name) VALUES ('Invoice History (synthetic)') RETURNING id")).rows[0].id);
  const exp = Number((await pool.query("INSERT INTO fin_expenses (date, amount_cents, payee, person_id, type, status) VALUES ($1, 5000, 'Invoice History', $2, 'contractor', 'unpaid') RETURNING id", [today, person])).rows[0].id);
  const inv = Number((await pool.query("INSERT INTO fin_invoices (person_id, number, period_start, period_end, amount_cents, submitted_via, submitted_by) VALUES ($1, 'H-1', $2, $2, 5000, 'manual', 'test') RETURNING id", [person, today])).rows[0].id);
  await pool.query("INSERT INTO fin_invoice_expenses (invoice_id, expense_id) VALUES ($1, $2)", [inv, exp]);
  const refused = await voidEntry("expense", exp, "test").then(() => "voided", (e: Error & { statusCode?: number }) => [e.statusCode, e.message.includes("invoice")]);
  t("an expense on an invoice can't be voided on its own: it's corrected through the invoice, and stays", [refused, Number((await pool.query("SELECT count(*)::int AS n FROM fin_expenses WHERE id = $1", [exp])).rows[0].n)], [[409, true], 1]);
}

/** §7 passkeys: the refusal paths (the browser round trip is checked with a virtual authenticator in the E2E run). */
async function passkeys({ t, pool, app }: Ctx): Promise<void> {
  const json = { "content-type": "application/json" };
  const opts = await app.inject({ method: "POST", url: "/login/passkey/options", headers: { ...json, host: "board.test" }, payload: "{}" });
  const body = opts.json() as { ok: boolean; options?: { challenge?: string; rpId?: string; userVerification?: string } };
  t("signed out, the sign-in page can ask for a passkey challenge: single-use, for this board's address, device lock required", [opts.statusCode, body.ok, typeof body.options?.challenge, body.options?.userVerification, String(opts.headers["set-cookie"]).includes("sq_wa=")], [200, true, "string", "required", true]);
  const forged = { id: "AAAA", rawId: "AAAA", type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: "e30", authenticatorData: "AA", signature: "AA" } };
  const noCookie = await app.inject({ method: "POST", url: "/login/passkey", headers: { ...json, host: "board.test", "x-forwarded-for": "198.51.100.91" }, payload: JSON.stringify({ response: forged }) });
  const cookie = String(opts.headers["set-cookie"]).split(";")[0];
  const unknown = await app.inject({ method: "POST", url: "/login/passkey", headers: { ...json, host: "board.test", cookie, "x-forwarded-for": "198.51.100.91" }, payload: JSON.stringify({ response: forged }) });
  const replay = await app.inject({ method: "POST", url: "/login/passkey", headers: { ...json, host: "board.test", cookie, "x-forwarded-for": "198.51.100.91" }, payload: JSON.stringify({ response: forged }) });
  const left = Number((await pool.query("SELECT count(*)::int AS n FROM webauthn_challenges")).rows[0].n);
  t("no challenge, an unknown passkey, or a challenge used twice: refused, no sign-in, and the challenge is gone after one try", [noCookie.statusCode, unknown.statusCode, replay.statusCode, String(unknown.headers["set-cookie"] ?? "").includes("sq_session"), left], [401, 401, 401, false, 0]);

  const acc = await import("../src/db/accounts.js");
  const id = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('pk3@x.example.com', 'Passkey Three', 'editor', 'active') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO account_passkeys (account_id, credential_id, public_key, label) VALUES ($1, 'cred-pk3', '\\x00', 'Old phone')", [id]);
  const tok = await acc.createSession(id);
  await pool.query("UPDATE sessions SET reauth_at = now() - interval '1 hour' WHERE token_hash = $1", [acc.tokenHash(tok)]);
  const key = Number((await pool.query("SELECT id FROM account_passkeys WHERE account_id = $1", [id])).rows[0].id);
  const stale = await app.inject({ method: "POST", url: `/account/passkeys/${key}/remove`, headers: { cookie: `${acc.SESSION_COOKIE}=${tok}` } });
  const addStale = await app.inject({ method: "POST", url: "/account/passkeys/options", headers: { ...json, cookie: `${acc.SESSION_COOKIE}=${tok}` }, payload: "{}" });
  await pool.query("UPDATE sessions SET reauth_at = now() WHERE token_hash = $1", [acc.tokenHash(tok)]);
  const other = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status) VALUES ('pk4@x.example.com', 'Passkey Four', 'editor', 'active') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO account_passkeys (account_id, credential_id, public_key, label) VALUES ($1, 'cred-pk4', '\\x00', 'Theirs')", [other]);
  const theirs = Number((await pool.query("SELECT id FROM account_passkeys WHERE account_id = $1", [other])).rows[0].id);
  await app.inject({ method: "POST", url: `/account/passkeys/${theirs}/remove`, headers: { cookie: `${acc.SESSION_COOKIE}=${tok}` } });
  const mine = await app.inject({ method: "POST", url: `/account/passkeys/${key}/remove`, headers: { cookie: `${acc.SESSION_COOKIE}=${tok}` } });
  const live = async (k: number) => (await pool.query("SELECT revoked_at IS NULL AS live FROM account_passkeys WHERE id = $1", [k])).rows[0].live;
  t("adding or removing a passkey needs a recent sign-in; you can remove only your own, and removal is recorded", [stale.statusCode, addStale.statusCode, await live(theirs), mine.statusCode, await live(key), Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'account.passkey.removed' AND entity_id = $1", [String(id)])).rows[0].n)], [403, 403, true, 302, false, 1]);
}

/** §8 reconciliation: a name links to a person only when someone decides; ambiguous names stay open; undo puts it back. */
async function reconciliation({ t, pool, app, today }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const form = { "content-type": "application/x-www-form-urlencoded", cookie };
  const a = Number((await pool.query("INSERT INTO people (display_name) VALUES ('Rec Sam Rivera') RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO people (display_name) VALUES ('Rec Sam Okafor')");
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Rec video (synthetic)', $1::date, 'open', 'test', 1, 'rec-1', '') RETURNING id", [today])).rows[0].id);
  await pool.query("INSERT INTO edit_assignments (record_id, editor) VALUES ($1, 'Rec Sam')", [rec]);
  const page = await app.inject({ method: "GET", url: "/people/reconcile", headers: { cookie } });
  const linked = async () => (await pool.query("SELECT person_id, decided_at IS NOT NULL AS decided FROM person_aliases WHERE alias = 'Rec Sam'")).rows[0] ?? null;
  t("an ambiguous editor name is listed with both candidates and left unlinked until someone decides", [page.statusCode, page.body.includes("more than one match"), page.body.includes("Rec Sam Okafor"), await linked()], [200, true, true, null]);
  await app.inject({ method: "POST", url: "/people/reconcile/decide", headers: form, payload: `alias=Rec+Sam&person=${a}` });
  const after = await linked();
  await app.inject({ method: "POST", url: "/people/reconcile/reopen", headers: form, payload: "alias=Rec+Sam" });
  t("deciding links it (audited); Undo puts it back in the list", [after, await linked(), Number((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action LIKE 'identity.alias.%' AND entity_id = 'editor:Rec Sam'")).rows[0].n)], [{ person_id: String(a), decided: true }, { person_id: null, decided: false }, 2]);
  const bogus = await app.inject({ method: "POST", url: "/people/reconcile/decide", headers: form, payload: "alias=Rec+Sam&person=999999" });
  t("a person who isn't on the team list is refused", [bogus.statusCode, String(bogus.headers.location).includes("isn"), (await linked())?.decided], [302, true, false]);
  const scoped = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status, channels) VALUES ('rec3@x.example.com', 'Rec Manager', 'department_manager', 'active', ARRAY['Specular Anime']) RETURNING id")).rows[0].id);
  const sc = `${acc.SESSION_COOKIE}=${await acc.createSession(scoped)}`;
  const mgr = await app.inject({ method: "GET", url: "/people/reconcile", headers: { cookie: sc } });
  t("a channel-limited manager can't open the studio-wide list of names", mgr.statusCode, 403);
}

/** S03-F07/F08: every state change goes through one service and is recorded; a stale form never overwrites. */
async function transitions({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const dl = await import("../src/db/deliverables.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const form = { "content-type": "application/x-www-form-urlencoded", cookie };
  const id = Number((await pool.query("INSERT INTO deliverables (channel, kind, title) VALUES ('Specular Anime', 'first_cut', 'Transition test (synthetic)') RETURNING id")).rows[0].id);
  await dl.submitVersion(id, { link: "https://example.com/v1", note: "", by: "Editor" });
  const v = (await dl.getDeliverable(id))!.rowVersion;
  // Two managers open the card at the same version; the first approves, the second tries to cancel with the old version.
  const first = await app.inject({ method: "POST", url: `/production/deliverables/${id}/move`, headers: form, payload: `to=approved&v=${v}` });
  const second = await app.inject({ method: "POST", url: `/production/deliverables/${id}/move`, headers: form, payload: `to=cancelled&v=${v}` });
  const d = (await dl.getDeliverable(id))!;
  t("two people at once: the first change wins, the second is told it changed and overwrites nothing", [first.statusCode, d.state, decodeURIComponent(String(second.headers.location)).includes("Someone else changed this"), d.rowVersion], [302, "approved", true, v + 1]);
  const noReason = await app.inject({ method: "POST", url: `/production/deliverables/${id}/move`, headers: form, payload: `to=open&v=${d.rowVersion}` });
  const withReason = await app.inject({ method: "POST", url: `/production/deliverables/${id}/move`, headers: form, payload: `to=open&v=${d.rowVersion}&reason=${encodeURIComponent("Client asked for a new ending")}` });
  const board = await app.inject({ method: "POST", url: `/production/deliverables/${id}/move`, headers: form, payload: "to=changes" });
  const hist = await dl.transitionsOf(id);
  t("reopening approved work needs a reason; the board can't send work back without feedback", [decodeURIComponent(String(noReason.headers.location)).includes("Say why"), withReason.statusCode, (await dl.getDeliverable(id))!.state, decodeURIComponent(String(board.headers.location)).includes("review page")], [true, 302, "open", true]);
  t("every change is recorded with who and why, in order", hist.map((h) => [h.from, h.to, h.action, h.reason.slice(0, 6)]), [["open", "submitted", "submit", ""], ["submitted", "approved", "review", "Approv"], ["approved", "open", "reopen", "Client"]]);
  const page = await app.inject({ method: "GET", url: `/production/deliverables/${id}`, headers: { cookie } });
  t("the card shows its history and carries its version in every form", [page.body.includes("Client asked for a new ending"), (page.body.match(/name="v" value="\d+"/g) ?? []).length >= 1], [true, true]);
  const stale = await dl.assignDeliverable(id, null, "test", 1);
  t("assigning with a stale version is refused too", stale, "stale");
  // A race: two transactions both try to approve at once; exactly one wins.
  const id2 = Number((await pool.query("INSERT INTO deliverables (channel, kind) VALUES ('Specular Anime', 'first_cut') RETURNING id")).rows[0].id);
  await dl.submitVersion(id2, { link: "https://example.com/v1", note: "", by: "Editor" });
  const v2 = (await dl.getDeliverable(id2))!.rowVersion;
  const race = await Promise.all([1, 2].map(() => dl.moveDeliverable(id2, "approved", "review", { by: "race", canApprove: true, expectedVersion: v2 })));
  t("two approvals at the same moment: one goes through, one is told it's stale; one transition recorded", [race.filter((r) => r.ok).length, (await dl.transitionsOf(id2)).filter((h) => h.action === "review").length], [1, 1]);
}

/** S03-F09: scheduling sees legacy VO and editing work and the owner's VOs, deduplicated against deliverables. */
async function canonicalSchedule({ t, pool, today, shiftDate }: Ctx): Promise<void> {
  const { scheduleFacts } = await import("../src/db/deliverables.js");
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Canonical video (synthetic)', $1::date, 'open', 'test', 1, 'canon-1', '') RETURNING id", [shiftDate(today, 6)])).rows[0].id);
  await pool.query("INSERT INTO edit_assignments (record_id, editor) VALUES ($1, 'Canon Editor')", [rec]);
  const before = (await scheduleFacts({ kind: "all" }, today)).items.filter((i) => i.recordId === rec);
  await pool.query("INSERT INTO deliverables (channel, kind, record_id, due_at) VALUES ('Specular Anime', 'first_cut', $1, $2::date)", [rec, shiftDate(today, 5)]);
  const after = (await scheduleFacts({ kind: "all" }, today)).items.filter((i) => i.recordId === rec);
  t("an editing assignment shows in scheduling until the video gets a first-cut deliverable; then it's counted once", [before.map((i) => [i.source, i.holder]), after.map((i) => i.source)], [[["edit", "Canon Editor"]], ["deliverable"]]);
  const limited = await scheduleFacts({ kind: "some", channels: new Set(["Specular Manga"]) } as never, today);
  t("a manager limited to other channels doesn't see that work or the owner's row", [limited.items.some((i) => i.recordId === rec), limited.people.some((p) => p.id === 0)], [false, false]);
}

/** Bits: the format is checked as work is handed in; AI imagery can't be handed in; the reviewer sees the check. */
async function bitsHandIn({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const { CHANNELS } = await import("../src/catalog.js");
  const bits = CHANNELS.find((c) => c.category === "bits")!.name;
  const person = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Bits Artist (synthetic)', ARRAY['artist']) RETURNING id")).rows[0].id);
  const account = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status, person_id) VALUES ('bits3@x.example.com', 'Bits Artist', 'editor', 'active', $1) RETURNING id", [person])).rows[0].id);
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(account)}`;
  const id = Number((await pool.query("INSERT INTO deliverables (channel, kind, person_id) VALUES ($1, 'script', $2) RETURNING id", [bits, person])).rows[0].id);
  const form = { "content-type": "application/x-www-form-urlencoded", cookie };
  const page = await app.inject({ method: "GET", url: `/me/deliverables/${id}`, headers: { cookie } });
  const ai = await app.inject({ method: "POST", url: `/me/deliverables/${id}/submit`, headers: form, payload: `link=${encodeURIComponent("https://example.com/b")}&panels=14&ai=1&script=${encodeURIComponent("word ".repeat(110))}` });
  const state = async () => (await pool.query("SELECT state FROM deliverables WHERE id = $1", [id])).rows[0].state;
  t("a Bits hand-in asks for the script and panels; with AI artwork it's refused and nothing is handed in", [page.body.includes("Bits format"), decodeURIComponent(String(ai.headers.location)).includes("company policy"), await state()], [true, true, "open"]);
  const off = await app.inject({ method: "POST", url: `/me/deliverables/${id}/submit`, headers: form, payload: `link=${encodeURIComponent("https://example.com/b")}&panels=14&script=${encodeURIComponent("word ".repeat(112))}` });
  const checks = (await pool.query("SELECT checks FROM deliverable_versions WHERE deliverable_id = $1", [id])).rows[0]?.checks;
  t("112 words is handed in but flagged, and the check is kept with the version", [decodeURIComponent(String(off.headers.location)).includes("2 over"), await state(), checks?.bits?.words], [true, "submitted", 112]);
  const owner = await acc.ensureOwner();
  const review = await app.inject({ method: "GET", url: `/production/deliverables/${id}`, headers: { cookie: `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}` } });
  t("the reviewer sees the format check", review.body.includes("112 spoken words"), true);
}

/** S03 §14: someone who can't take the work gets it only by a stated exception; capacity and "not taking work" are saved per person. */
async function assignmentExceptions({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const form = { "content-type": "application/x-www-form-urlencoded", cookie };
  const narrator = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Exception Narrator', ARRAY['narrator']) RETURNING id")).rows[0].id);
  const id = Number((await pool.query("INSERT INTO deliverables (channel, kind, due_at) VALUES ('Specular Anime', 'first_cut', $1::date) RETURNING id", [shiftDate(today, 4)])).rows[0].id);
  const who = async () => (await pool.query("SELECT person_id FROM deliverables WHERE id = $1", [id])).rows[0].person_id;
  const plain = await app.inject({ method: "POST", url: `/production/deliverables/${id}/assign`, headers: form, payload: `person=${narrator}` });
  t("giving a first cut to a narrator without a reason is refused, saying why", [decodeURIComponent(String(plain.headers.location)).includes("doesn't do first cut work"), await who()], [true, null]);
  await app.inject({ method: "POST", url: `/production/deliverables/${id}/assign`, headers: form, payload: `person=${narrator}&exception=1&reason=${encodeURIComponent("cross-training")}` });
  t("…with a reason it goes through, and the exception is recorded", [Number(await who()), (await pool.query("SELECT reason FROM audit_events WHERE action = 'deliverable.assignment_exception' AND entity_id = $1", [String(id)])).rows[0]?.reason], [narrator, "cross-training"]);
  const bad = await app.inject({ method: "POST", url: `/people/${narrator}/capacity`, headers: form, payload: "capacity=2.3&accepting=1" });
  await app.inject({ method: "POST", url: `/people/${narrator}/capacity`, headers: form, payload: "capacity=3.5" });
  const row = (await pool.query("SELECT daily_capacity, accepting_work FROM people WHERE id = $1", [narrator])).rows[0];
  t("a person's capacity is checked against its bounds and saved with 'not taking new work'", [decodeURIComponent(String(bad.headers.location)).includes("halves"), Number(row.daily_capacity), row.accepting_work], [true, 3.5, false]);
  const page = await app.inject({ method: "GET", url: "/people", headers: { cookie } });
  t("Team & workload shows each person's capacity", [page.statusCode, page.body.includes("not taking new work")], [200, true]);
}

/** S03 §10 / F07: a script reviewed pass by pass; approval waits for every pass and every blocking finding; reviewers work from their own page. */
async function scriptReview({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const dl = await import("../src/db/deliverables.js");
  const owner = await acc.ensureOwner();
  const boss = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const form = (cookie: string) => ({ "content-type": "application/x-www-form-urlencoded", cookie });
  const writer = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Script Writer (synthetic)', ARRAY['writer']) RETURNING id")).rows[0].id);
  const reviewer = Number((await pool.query("INSERT INTO people (display_name, roles) VALUES ('Lore Reviewer (synthetic)', ARRAY['reviewer']) RETURNING id")).rows[0].id);
  const rAcc = Number((await pool.query("INSERT INTO accounts (email, display_name, role, status, person_id) VALUES ('rev3@x.example.com', 'Lore Reviewer', 'qa_reviewer', 'active', $1) RETURNING id", [reviewer])).rows[0].id);
  const rc = `${acc.SESSION_COOKIE}=${await acc.createSession(rAcc)}`;
  const id = Number((await pool.query("INSERT INTO deliverables (channel, kind, person_id, title) VALUES ('Specular Anime', 'script', $1, 'Crossover script (synthetic)') RETURNING id", [writer])).rows[0].id);
  await dl.submitVersion(id, { link: "https://docs.example.com/v1", note: "", by: "Writer", body: "The two heroes meet at the old tower and trade blows." });
  await app.inject({ method: "POST", url: `/production/deliverables/${id}/review/start`, headers: form(boss) });
  await app.inject({ method: "POST", url: `/production/deliverables/${id}/review/start`, headers: form(boss) });
  t("setting up the review twice makes nine passes, not eighteen", Number((await pool.query("SELECT count(*)::int AS n FROM review_passes WHERE deliverable_id = $1", [id])).rows[0].n), 9);
  await app.inject({ method: "POST", url: `/production/deliverables/${id}/review/pass/D`, headers: form(boss), payload: `reviewer=${reviewer}` });
  const early = await app.inject({ method: "POST", url: `/production/deliverables/${id}/review/pass/F/done`, headers: form(boss), payload: "notes=x" });
  t("a later stage can't be finished before the earlier one", decodeURIComponent(String(early.headers.location)).includes("waits for A, B, C, D, E"), true);
  const mePage = await app.inject({ method: "GET", url: "/me", headers: { cookie: rc } });
  const revPage = await app.inject({ method: "GET", url: `/me/reviews/${id}`, headers: { cookie: rc } });
  const notMine = await app.inject({ method: "POST", url: `/me/reviews/${id}/A/done`, headers: form(rc), payload: "notes=x" });
  await app.inject({ method: "POST", url: `/me/reviews/${id}/findings`, headers: form(rc), payload: `pass=D&blocking=1&body=${encodeURIComponent("Wrong power level in act 2")}` });
  await app.inject({ method: "POST", url: `/me/reviews/${id}/D/done`, headers: form(rc), payload: "notes=lore+checked" });
  t("the reviewer sees their pass on My assignments, finishes only their own pass, and can raise a blocking finding", [mePage.body.includes("Reviews for you"), revPage.statusCode, revPage.body.includes("Lore accuracy"), decodeURIComponent(String(notMine.headers.location)).includes("someone else's"), (await pool.query("SELECT state FROM review_passes WHERE deliverable_id = $1 AND code = 'D'", [id])).rows[0].state], [true, 200, true, true, "done"]);
  for (const c of ["A", "B", "C", "E", "F", "G", "H", "I"]) await app.inject({ method: "POST", url: `/production/deliverables/${id}/review/pass/${c}/done`, headers: form(boss), payload: "notes=ok" });
  const v = (await dl.getDeliverable(id))!;
  const blocked = await app.inject({ method: "POST", url: `/production/deliverables/${id}/review`, headers: form(boss), payload: `decision=approved&v=${v.rowVersion}&version=1` });
  t("with a blocking finding open, approval is refused and says why", [decodeURIComponent(String(blocked.headers.location)).includes("blocking finding"), (await dl.getDeliverable(id))!.state], [true, "submitted"]);
  // Changes, a new version, then a stale approval of version 1.
  await app.inject({ method: "POST", url: `/production/deliverables/${id}/review`, headers: form(boss), payload: `decision=changes&feedback=${encodeURIComponent("Fix the power level")}&v=${v.rowVersion}&version=1` });
  await dl.submitVersion(id, { link: "https://docs.example.com/v2", note: "", by: "Writer", body: "The two heroes meet at the tower at dawn and trade blows." });
  const v2 = (await dl.getDeliverable(id))!;
  const staleApprove = await app.inject({ method: "POST", url: `/production/deliverables/${id}/review`, headers: form(boss), payload: `decision=approved&v=${v2.rowVersion}&version=1&override_ok=1&override=rush` });
  t("approving the version you looked at when a newer one exists is refused, even with an override", decodeURIComponent(String(staleApprove.headers.location)).includes("version 2 has been handed in"), true);
  const page = await app.inject({ method: "GET", url: `/production/deliverables/${id}`, headers: { cookie: boss } });
  t("the card compares v1 and v2 word by word", [page.body.includes("What changed: v1 → v2"), page.body.includes("<ins>at dawn</ins>")], [true, true]);
  const f = Number((await pool.query("SELECT id FROM review_findings WHERE deliverable_id = $1", [id])).rows[0].id);
  await app.inject({ method: "POST", url: `/production/deliverables/${id}/review/findings/${f}/resolve`, headers: form(boss), payload: "resolution=fixed+in+v2" });
  const board = await app.inject({ method: "POST", url: `/production/deliverables/${id}/move`, headers: form(boss), payload: `to=approved&v=${v2.rowVersion}` });
  const ok = await app.inject({ method: "POST", url: `/production/deliverables/${id}/review`, headers: form(boss), payload: `decision=approved&v=${v2.rowVersion}&version=2` });
  t("the board can't approve a script under review; once resolved, the review page approves it", [decodeURIComponent(String(board.headers.location)).includes("review passes"), ok.statusCode, (await dl.getDeliverable(id))!.state], [true, 302, "approved"]);
}

/** S03 §9: setting up a video's deliverables is idempotent, skips work recorded elsewhere, and invents no dates. */
async function generation({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Generation video (synthetic)', $1::date, 'open', 'test', 1, 'gen-1', '') RETURNING id", [shiftDate(today, 20)])).rows[0].id);
  await pool.query("INSERT INTO edit_assignments (record_id, editor) VALUES ($1, 'Gen Editor')", [rec]);
  const page = await app.inject({ method: "GET", url: `/production/video/${rec}`, headers: { cookie } });
  t("a video's page shows its seventeen stages and what setting up would do", [page.body.includes("Post-publication analytics"), page.body.includes("tracked as the editing assignment")], [true, true]);
  const post = () => app.inject({ method: "POST", url: `/production/video/${rec}/deliverables/setup`, headers: { cookie, "content-type": "application/x-www-form-urlencoded" } });
  await post(); await post();
  const rows = (await pool.query("SELECT kind, due_at, idem_key FROM deliverables WHERE record_id = $1 ORDER BY kind", [rec])).rows;
  t("set up twice: each kind once, with its key and no invented deadline; the edit stays on the editing assignment; the owner's VO isn't duplicated", [rows.map((r) => r.kind), rows.every((r) => r.due_at === null), rows.every((r) => r.idem_key === `record:${rec}:${r.kind}`)], [["final", "script", "thumbnail"], true, true]);
}

/** S03-F10/F11 acceptance: $1,000 logged, a $100 invoice approved and paid — $900 stays outstanding; partial payments, reversals, duplicates. */
async function settlement({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const form = { "content-type": "application/x-www-form-urlencoded", cookie };
  const fin = Number((await pool.query("INSERT INTO fin_people (name) VALUES ('Settlement Contractor (synthetic)') RETURNING id")).rows[0].id);
  const day = shiftDate(today, -10);
  const ids: number[] = [];
  for (const c of [60000, 40000]) ids.push(Number((await pool.query("INSERT INTO fin_expenses (amount_cents, date, person_id, type, status, payee) VALUES ($1, $2, $3, 'contractor', 'unpaid', 'Settlement') RETURNING id", [c, day, fin])).rows[0].id));
  const add = (payload: string) => app.inject({ method: "POST", url: "/finance/invoices", headers: form, payload });
  const created = await add(`person=${fin}&number=S-1&from=${day}&to=${day}&amount=100.00`);
  const inv = Number(String(created.headers.location).split("/").pop());
  await app.inject({ method: "POST", url: `/finance/invoices/${inv}/decide`, headers: form, payload: "to=approved" });
  await app.inject({ method: "POST", url: `/finance/invoices/${inv}/paid`, headers: form, payload: `paidOn=${today}&reference=TRX-0001` });
  const owed = async () => (await pool.query("SELECT COALESCE(sum(amount_cents), 0)::int AS n FROM fin_expenses WHERE person_id = $1 AND status <> 'paid'", [fin])).rows[0].n;
  const amounts = (await pool.query("SELECT amount_cents FROM fin_expenses WHERE id = ANY($1) ORDER BY id", [ids])).rows.map((r) => Number(r.amount_cents));
  t("acceptance: $1,000 logged, $100 invoiced, approved and paid — the invoice is paid, $1,000 of work is still unpaid ($900 owed beyond the $100 settled), and no expense amount changed", [(await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [inv])).rows[0].status, await owed(), amounts], ["paid", 100000, [60000, 40000]]);
  const page = await app.inject({ method: "GET", url: `/finance/invoices/${inv}`, headers: { cookie } });
  t("the invoice shows it covers $100 of a $600 item, with the rest owed", [page.body.includes("part of $600"), page.body.includes("the rest stays owed")], [true, true]);
  // A second invoice for the rest, paid in two parts; a duplicate reference is refused; a reversal reopens.
  const dupNumber = await add(`person=${fin}&number=S-1&from=${day}&to=${day}&amount=900.00`);
  t("the same invoice number again is refused", decodeURIComponent(String(dupNumber.headers.location)).includes("already on the board"), true);
  const similar = await add(`person=${fin}&number=S-2&from=${day}&to=${day}&amount=101.00`);
  t("an overlapping period with a similar amount asks to confirm", decodeURIComponent(String(similar.headers.location)).includes("separate invoice"), true);
  const c2 = await add(`person=${fin}&number=S-2&from=${day}&to=${day}&amount=900.00`);
  const inv2 = Number(String(c2.headers.location).split("/").pop());
  await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/decide`, headers: form, payload: "to=approved" });
  await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/paid`, headers: form, payload: `paidOn=${today}&reference=TRX-0002&amount=500.00` });
  const partial = [(await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [inv2])).rows[0].status, await owed()];
  const again = await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/paid`, headers: form, payload: `paidOn=${today}&reference=TRX-0002&amount=400.00` });
  const reused = await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/paid`, headers: form, payload: `paidOn=${today}&reference=TRX-0001&amount=400.00` });
  t("a $500 part payment: still approved, the $600 item is now fully settled ($100 + $500), $400 owed; the same reference twice is refused; a reference from another invoice needs confirming", [partial, decodeURIComponent(String(again.headers.location)).includes("already recorded on this invoice"), decodeURIComponent(String(reused.headers.location)).includes("several invoices")], [["approved", 40000], true, true]);
  await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/paid`, headers: form, payload: `paidOn=${today}&reference=TRX-0003&amount=400.00` });
  const paidAll = [(await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [inv2])).rows[0].status, await owed()];
  const pay = Number((await pool.query("SELECT id FROM fin_payments WHERE invoice_id = $1 AND reference = 'TRX-0003'", [inv2])).rows[0].id);
  await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/payments/${pay}/reverse`, headers: form, payload: "note=bounced+transfer" });
  t("the rest paid: everything settled; reversing the last payment reopens the invoice and the $400 of work, keeping both entries", [paidAll, (await pool.query("SELECT status FROM fin_invoices WHERE id = $1", [inv2])).rows[0].status, await owed(), Number((await pool.query("SELECT count(*)::int AS n FROM fin_payments WHERE invoice_id = $1", [inv2])).rows[0].n)], [["paid", 0], "approved", 40000, 3]);
  const disputed = await app.inject({ method: "POST", url: `/finance/invoices/${inv2}/decide`, headers: form, payload: "to=disputed&reason=check" });
  t("an invoice with payments can't be disputed until they're reversed", decodeURIComponent(String(disputed.headers.location)).includes("reverse them first"), true);
}

/** S03-F12: named scenarios keep only the simulation's inputs; the plan shows its models. */
async function scenarios({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = await acc.ensureOwner();
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  const before = Number((await pool.query("SELECT count(*)::int AS n FROM fin_income")).rows[0].n);
  const r = await app.inject({ method: "POST", url: "/finance/plan/scenarios", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: "name=Five+channels&newChannels=5&revenuePerNewChannel=200000&months=999" });
  const row = (await pool.query("SELECT inputs FROM fin_scenarios WHERE name = 'Five channels'")).rows[0];
  const page = await app.inject({ method: "GET", url: "/finance/plan", headers: { cookie } });
  t("a saved scenario keeps its bounded inputs, changes no records, and is listed on the plan", [r.statusCode, row?.inputs?.newChannels, row?.inputs?.months, Number((await pool.query("SELECT count(*)::int AS n FROM fin_income")).rows[0].n) === before, page.body.includes("Five channels")], [302, 5, 36, true, true]);
}

/** S03-F15: an accepted message can't be overwritten or reused for another payload; removing a scope applies the retention policy; the rate limit is in the database. */
async function bridgeIntegrity({ t, pool, app }: Ctx): Promise<void> {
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
    const send = (body: string) => {
      const ts = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(12).toString("hex");
      return app.inject({ method: "POST", url: path, headers: { "content-type": "application/json", "x-bridge-key": keyId, "x-bridge-timestamp": ts, "x-bridge-nonce": nonce, "x-bridge-signature": bridge.sign(secret, "POST", path, ts, nonce, body) }, payload: body });
    };
    const id = `s03-${randomBytes(5).toString("hex")}`;
    const env = (payload: unknown, revision = 1) => JSON.stringify({ protocol: PROTOCOL, messageId: id, kind: "availability.window", occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), revision, payload });
    const win = { externalId: "f15-1", kind: "time_off", startsOn: "2031-06-01", endsOn: "2031-06-03", confidence: "confirmed" };
    const ok = await send(env(win));
    const retry = await send(env(win));
    const malformed = await send(env({ externalId: "f15-1", kind: "time_off" }));
    const conflict = await send(env({ ...win, endsOn: "2031-06-30" }, 2));
    const status = (await pool.query("SELECT status FROM eco_messages WHERE message_id = $1", [id])).rows[0].status;
    const ends = (await pool.query("SELECT ends_on::text AS e FROM availability_windows WHERE external_id = 'f15-1' AND source = 'ash-hq'")).rows[0]?.e;
    t("accepted, then: the same message is a harmless duplicate, a malformed one with the same ID or a different payload is refused, and the accepted outcome stays", [ok.statusCode, retry.json().duplicate, malformed.statusCode, conflict.statusCode, status, ends], [200, true, 409, 409, "accepted", "2031-06-03"]);
    await bridge.setConnection("ash-hq", { scopes: [] }, "test");
    const archived = (await pool.query("SELECT archived_at IS NOT NULL AS a FROM availability_windows WHERE external_id = 'f15-1' AND source = 'ash-hq'")).rows[0]?.a;
    t("taking away the availability scope archives what it imported (the default retention)", archived, true);
    // The rate limit counts in the database: rows received this minute count, whichever process took them.
    await bridge.setConnection("ash-hq", { scopes: ["in:availability"] }, "test");
    const connId = Number((await pool.query("SELECT id FROM eco_connections WHERE peer = 'ash-hq'")).rows[0].id);
    await pool.query("INSERT INTO eco_messages (connection_id, direction, message_id, kind, status) SELECT $1, 'in', 'bulk-' || g, 'availability.window', 'accepted' FROM generate_series(1, $2) g", [connId, bridge.MAX_MESSAGES_PER_MINUTE]);
    bridge.resetRateWindows();
    const limited = await send(JSON.stringify({ protocol: PROTOCOL, messageId: `s03-${randomBytes(5).toString("hex")}`, kind: "availability.window", occurredAt: new Date().toISOString(), sentAt: new Date().toISOString(), revision: 9, payload: { ...win, externalId: "f15-2" } }));
    t("a sender over the limit is refused even when this process has seen none of its messages", limited.statusCode, 429);
    await pool.query("DELETE FROM eco_messages WHERE message_id LIKE 'bulk-%'");
  } finally {
    if (before === undefined) delete process.env.ECOSYSTEM_BRIDGE_LIVE; else process.env.ECOSYSTEM_BRIDGE_LIVE = before;
    bridge.resetRateWindows();
  }
}

/** S03-F14: reservations are atomic (per person and studio-wide), the assistant can be switched off, and money isn't shared with the provider by default. */
async function aiControls({ t, pool, app }: Ctx): Promise<void> {
  const ai = await import("../src/ai/controls.js");
  const { snapshot } = await import("../src/ai/assistant.js");
  const acc = await import("../src/db/accounts.js");
  await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('ai.global_daily_cap', '7', false) ON CONFLICT (key) DO UPDATE SET value = '7'");
  const s = await ai.aiSettings();
  // Twenty requests at once for one person with a cap of 5: exactly 5 get a place.
  const burst = await Promise.all(Array.from({ length: 20 }, () => ai.reserve("assistant:9001", 5, s)));
  t("twenty questions at once against a cap of five: exactly five are let through", [burst.filter((r) => r === null).length, await ai.usedTodayOf("assistant:9001")], [5, 5]);
  const other = await Promise.all(Array.from({ length: 5 }, () => ai.reserve("assistant:9002", 5, s)));
  t("…and the studio-wide cap (7) holds across people", [other.filter((r) => r === null).length, await ai.usedTodayOf("global"), other.find((r) => r)?.includes("studio")], [2, 7, true]);
  await ai.release("assistant:9001");
  t("a failed call gives its place back", await ai.usedTodayOf("assistant:9001"), 4);
  const owner = await acc.ensureOwner();
  const p = acc.principalOf(owner);
  await pool.query("INSERT INTO fin_people (name) VALUES ('AI Share Test') ON CONFLICT DO NOTHING");
  const closed = await snapshot(p, [], { shareConfidential: false });
  const open = await snapshot(p, [], { shareConfidential: true });
  t("invoice figures go to the provider only when the owner allows it, even for someone who can see them", [closed.includes("Invoices open"), open.includes("Invoices open")], [false, true]);
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession(owner.id)}`;
  await app.inject({ method: "POST", url: "/settings/ai", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: "globalDailyCap=99999&maxTokens=1500&budget=0&priceIn=0&priceOut=0" });
  const after = await ai.aiSettings();
  const page = await app.inject({ method: "GET", url: "/assistant", headers: { cookie } });
  t("settings are clamped to their bounds; unticking the assistant switches it off", [after.globalDailyCap, ai.featureOn(after, "assistant"), page.body.includes("switched off")], [5000, false, true]);
  await pool.query("DELETE FROM app_settings WHERE key LIKE 'ai.%'");
}

/** S03-F13: a worker that loses its lease mid-run writes nothing (every transaction is fenced) and sends nothing twice. */
async function jobFencing({ t, pool }: Ctx): Promise<void> {
  const { runJob, StaleWorkerError } = await import("../src/jobs/runner.js");
  const { inTransaction } = await import("../src/db/pool.js");
  await pool.query("UPDATE job_state SET lease_until = NULL, paused = false WHERE name = 'automation-rules'");
  let wrote = "not tried";
  const r = await runJob("automation-rules", async () => {
    // Another worker takes the job over while this one is still running.
    await pool.query("UPDATE job_state SET lease_token = lease_token + 1000 WHERE name = 'automation-rules'");
    try {
      await inTransaction(async (c) => { await c.query("INSERT INTO app_settings (key, value, secret) VALUES ('fence.test', 'stale', false)"); });
      wrote = "written";
    } catch (err) {
      wrote = err instanceof StaleWorkerError ? "refused" : String(err);
    }
    return "x";
  }, { trigger: "manual" });
  const row = (await pool.query("SELECT 1 FROM app_settings WHERE key = 'fence.test'")).rows.length;
  t("a stale worker's transaction is refused and rolled back: nothing it tried to write exists", [wrote, row, typeof r.status], ["refused", 0, "string"]);
  await pool.query("UPDATE job_state SET lease_until = NULL WHERE name = 'automation-rules'");
  // Outside a job, transactions aren't fenced.
  await inTransaction(async (c) => { await c.query("INSERT INTO app_settings (key, value, secret) VALUES ('fence.test2', 'ok', false) ON CONFLICT (key) DO NOTHING"); });
  t("…and outside a job nothing changes", (await pool.query("SELECT 1 FROM app_settings WHERE key = 'fence.test2'")).rows.length, 1);
  await pool.query("DELETE FROM app_settings WHERE key LIKE 'fence.%'");
  // The nudge: marked first, sent at most once for the same records, whichever worker runs it.
  const { postNudge } = await import("../src/jobs/nudge.js");
  const rec = Number((await pool.query("INSERT INTO records (kind, category, channel, title, status, deadline, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', 'Fence nudge (synthetic)', 'open', now() - interval '2 days', 'test', 1, 'fence-1', '') RETURNING id")).rows[0].id);
  let sends = 0;
  const channel = { send: async () => { sends++; } } as never;
  const keys = new Set<string>();
  const once = async (key: string, send: () => Promise<void>) => { if (keys.has(key)) return "already" as const; keys.add(key); await send(); return "sent" as const; };
  const direct = async (_k: string, send: () => Promise<void>) => { await send(); return "sent" as const; };
  await pool.query("INSERT INTO nudges (record_id) SELECT id FROM records WHERE id <> $1 ON CONFLICT DO NOTHING", [rec]);
  const both = await Promise.all([postNudge(channel, direct), postNudge(channel, direct)]);
  t("two workers finding the same late work at once announce it once", [sends, both.sort(), (await pool.query("SELECT 1 FROM nudges WHERE record_id = $1", [rec])).rows.length], [1, [0, 1], 1]);
  void once;
}
