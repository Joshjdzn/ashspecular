/**
 * Sprint 03 database tests, on the isolated *_test database. Each section
 * names the finding or requirement it covers.
 */
import type { Ctx } from "./test-db-sprint.js";

export async function s03DbTests(ctx: Ctx): Promise<void> {
  await writeFreeze(ctx);
  await routePolicies(ctx);
  await workforceScope(ctx);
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
