/**
 * Sprint 03 database tests, on the isolated *_test database. Each section
 * names the finding or requirement it covers.
 */
import type { Ctx } from "./test-db-sprint.js";

export async function s03DbTests(ctx: Ctx): Promise<void> {
  await writeFreeze(ctx);
  await routePolicies(ctx);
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
