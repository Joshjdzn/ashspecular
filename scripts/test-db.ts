/**
 * The board against a real Postgres: every migration on an empty database
 * (and again, to show they're safe to re-run), then every page signed in and
 * the main form actions — on an empty board, and again once there's a little
 * of everything in it. Nothing may answer 500.
 *
 * It writes to the database it's given, so it only runs on a local one whose
 * name ends in _test (scripts/isolation.ts checks, and blocks the network). CI starts one for it:
 *
 *   DATABASE_URL=postgres://…/specular_test npm run test:db
 */
import { isolate } from "./isolation.js";

// A local database named *_test, no outbound connections, test-only credentials (scripts/isolation.ts).
isolate({ needsDatabase: true });

const { migrate } = await import("../src/db/migrate.js");
const { prepareDatabase } = await import("../src/db/prepare.js");
const { pool } = await import("../src/db/pool.js");
const { buildApp } = await import("../src/web/server.js");
const { COOKIE_NAME, issueToken } = await import("../src/web/auth.js");
const { saveRecord } = await import("../src/db/records.js");
const { derive } = await import("../src/parse/derive.js");
const { dateIn, ORG_TZ, shiftDate } = await import("../src/parse/derive.js");
// S03-F04: a database marked production or staging is never a test database, whatever its name says.
{
  const { markedRole } = await import("../src/db/release.js");
  const role = await markedRole(pool).catch(() => null);
  if (role === "production" || role === "staging") {
    console.error(`[isolation] refusing to run: this database is marked ${role}.`);
    process.exit(1);
  }
}

let pass = 0;
let fail = 0;
function t(label: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "\x1b[32mPASS\x1b[0m" : "\x1b[31mFAIL\x1b[0m"}  ${label}`);
  if (!ok) console.log(`        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`);
}

// ── the schema ──────────────────────────────────────────────────────────────
await migrate();
await migrate();
await prepareDatabase();
const { rows: applied } = await pool.query("SELECT count(*)::int AS n FROM schema_migrations");
const { readdirSync } = await import("node:fs");
const files = readdirSync(new URL("../src/db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql"));
t("every migration applies to an empty database, and running them again changes nothing", applied[0]?.n, files.length);

// ── every page, and the main actions ────────────────────────────────────────
const routes: Array<[string, string]> = [];
const app = await buildApp({ onRoute: (m, u) => routes.push([m, u]) });
await app.ready();
let cookie = `${COOKIE_NAME}=${issueToken()}`;
const today = dateIn(ORG_TZ);
const daysBetweenTest = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
const fill = (url: string) =>
  url.replace(/:(\w+)\??/g, (_, p: string) => (p === "date" ? today : p === "ym" ? today.slice(0, 7) : p === "name" ? encodeURIComponent("Specular Anime") : p === "cid" || p === "gid" ? "1" : "1"));
const pages = routes.filter(([m, u]) => m === "GET" && !["/calendar.ics", "/healthz", "/login/mfa"].includes(u)).map(([, u]) => fill(u));

async function crawl(): Promise<string[]> {
  const failed: string[] = [];
  for (const url of [...new Set(pages)]) {
    const res = await app.inject({ method: "GET", url, headers: { cookie } });
    if (res.statusCode >= 500) failed.push(`GET ${url} → ${res.statusCode}`);
    // Sent to sign in means the page was never looked at: as good as a failure here.
    if (res.headers.location === "/login") failed.push(`GET ${url} → signed out`);
  }
  return failed;
}

async function post(url: string, body: Record<string, string>): Promise<{ status: number; location?: string }> {
  const res = await app.inject({
    method: "POST", url, headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams(body).toString(),
  });
  return { status: res.statusCode, location: res.headers.location as string | undefined };
}

t(`every page opens on an empty board (${new Set(pages).size} pages)`, await crawl(), []);

// A little of everything: videos from Discord, a task, money in and out, a script, a niche, a day off.
const filed = new Date();
for (const [i, title] of ["What If Goku Was In The Boys?", "What If Batman Was In Naruto?", "Undertale Bits #12"].entries()) {
  const record = derive({
    kind: "assignment", code: `video-${100 + i}`, title, category: i === 2 ? "bits" : "stories", channel: i === 2 ? "Undertale Bits" : "Specular Anime", tag: null,
    air_date: shiftDate(today, 3 + i), stage: "script", word_count: 4000, assignee: "@ash", script_due: null, vo_due: null, deadline: null, version: null,
    links: [], brief: "A brief.", note: null, confidence: 0.9,
  } as never, title, filed);
  await saveRecord(record, { messageId: `m${i}`, channelId: "c", guildId: null, author: "ash", url: `https://discord.com/channels/1/2/${i}`, raw: title, parsedBy: "pattern" });
}
const { rows: recs } = await pool.query("SELECT id FROM records ORDER BY id");
const firstId = String(recs[0]?.id ?? 1);

const actions: Array<[string, Record<string, string>]> = [
  ["/tasks", { text: "Email the editor about the thumbnail tomorrow", notes: "n" }],
  ["/finance/expenses", { date: today, amount: "120.50", payee: "=cmd", type: "production", ch: "Specular Anime", notes: "editing" }],
  ["/finance/income", { month: today.slice(0, 7), stream: "adsense", channel: "Specular Anime", amount: "800" }],
  ["/story-lab/scripts", { title: "What If Superman Was In One Piece?", text: "INTRO\nSuperman meets Luffy." }],
  [`/r/${firstId}/scripts`, { text: "A pasted script." }],
  [`/r/${firstId}/pin`, {}],
  [`/r/${firstId}/air`, { air: shiftDate(today, 9), rest: "1" }],
  [`/r/${firstId}/move`, { date: shiftDate(today, 10), mode: "posting" }],
  ["/timer/start", { id: firstId, kind: "record", back: "/vo/record" }],
  ["/timer/stop", { back: "/my-day" }],
  ["/days-off", { date: shiftDate(today, 5) }],
  ["/gaps/dismiss", { channel: "Specular Anime", days: shiftDate(today, 6) }],
  ["/channels/pause", { channel: "Specular Law" }],
  ["/settings/estimates", { "e:type:vo": "40" }],
  ["/settings/channels/add", { name: "Test Bits", category: "bits", units: "3", colour: "#334455" }],
  ["/competitors/groups", { name: "Anime what-ifs" }],
  ["/story-lab/focus", { channel: "Specular Comics", focus: "any", note: "keep it dark" }],
  ["/recurring/progress", { channel: "Specular DC", date: today, done: "2" }],
];
const broken: string[] = [];
for (const [url, body] of actions) {
  const res = await post(url, body);
  if (res.status >= 500) broken.push(`POST ${url} → ${res.status}`);
}
t("the main actions go through", broken, []);
// Last, as it signs this cookie out: the old one stops working, the one handed back works.
const ended = await app.inject({ method: "POST", url: "/settings/sessions/end", headers: { cookie } });
const oldCookie = await app.inject({ method: "GET", url: "/", headers: { cookie } });
cookie = String(ended.headers["set-cookie"]).split(";")[0]!;
const newCookie = await app.inject({ method: "GET", url: "/", headers: { cookie } });
t("Sign out everywhere else: the other sign-ins end, this browser stays in", [ended.statusCode, oldCookie.headers.location, newCookie.statusCode], [302, "/login", 200]);
const { rows: counts } = await pool.query(
  `SELECT (SELECT count(*) FROM tasks)::int AS tasks, (SELECT count(*) FROM fin_expenses)::int AS expenses, (SELECT count(*) FROM scripts)::int AS scripts,
          (SELECT count(*) FROM comp_groups)::int AS niches, (SELECT count(*) FROM days_off)::int AS days_off`,
);
t("…and what they saved is there", counts[0], { tasks: 1, expenses: 1, scripts: 2, niches: 1, days_off: 1 });
t("every page opens with a little of everything in it", await crawl(), []);

// ── a pushed video takes its channel's deadlines with it ────────────────────
// Three Specular Comics videos in 2030 (always ahead of today): the first two
// with VO times stated in their posts and script dues, the third with a VO
// worked out from its air date. Pushing the first three days pushes every
// deadline three days, at the same time of day, across the November clock change.
{
  const { moveWithRest, takeUndo } = await import("../src/web/moves.js");
  const { getRecord, restoreMoves } = await import("../src/db/records.js");
  const ids: number[] = [];
  for (const [i, air] of ["2030-10-30", "2030-11-02", "2030-11-05"].entries()) {
    const record = derive({
      kind: "assignment", code: `push-${i}`, title: `Pushed video ${i}`, category: "stories", channel: "Specular Comics", tag: null,
      air_date: air, stage: "script", word_count: 4000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null,
      links: [], brief: null, note: null, confidence: 0.9,
    } as never, "", new Date());
    ids.push(Number(await saveRecord(record, { messageId: `push${i}`, channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" })));
  }
  const at = (day: string, hhmm: string) => `${day} ${hhmm}`;
  await pool.query(
    `UPDATE records SET vo_due = ($2 || ':00')::timestamp AT TIME ZONE $4, vo_source = 'stated', script_due = ($3 || ':00')::timestamp AT TIME ZONE $4 WHERE id = $1`,
    [ids[0], at("2030-10-28", "14:00"), at("2030-10-26", "23:59"), ORG_TZ],
  );
  await pool.query(
    `UPDATE records SET vo_due = ($2 || ':00')::timestamp AT TIME ZONE $4, vo_source = 'stated', script_due = ($3 || ':00')::timestamp AT TIME ZONE $4 WHERE id = $1`,
    [ids[1], at("2030-10-31", "14:00"), at("2030-10-29", "23:59"), ORG_TZ],
  );
  const state = async () =>
    (await pool.query(
      `SELECT to_char(air_date, 'YYYY-MM-DD') AS air, to_char(vo_due AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS vo, vo_source AS src,
              to_char(script_due AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS script
       FROM records WHERE id = ANY($1::bigint[]) ORDER BY air_date`,
      [ids, ORG_TZ],
    )).rows;
  const before = await state();
  const moved = await moveWithRest((await getRecord(ids[0]!))!, "2030-11-02", "posting", false);
  const after = await state();
  t("pushed 3 days: its stated VO and script due go 3 days later, same time of day", after[0], { air: "2030-11-02", vo: "2030-10-31 14:00", src: "stated", script: "2030-10-29 23:59" });
  t("…and so do the channel's next videos' (one across the clock change, still 2 PM)", after[1], { air: "2030-11-05", vo: "2030-11-03 14:00", src: "stated", script: "2030-11-01 23:59" });
  t("…a VO worked out from the air date is worked out again", [after[2]!.air, after[2]!.src, after[2]!.vo?.slice(0, 10) < after[2]!.air], ["2030-11-08", "calculated", true]);
  const kept = moved.undo ? takeUndo(moved.undo) : undefined;
  if (kept) await restoreMoves(kept.snaps);
  t("…the note says the deadlines went too", moved.text.endsWith("Their VO and script deadlines moved with them."), true);
  t("…and Undo puts every date back", await state(), before);
}

// ── the posting check: yesterday, and days it couldn't read, never history ──
{
  const { checkPosts, repairCatchUpPushes } = await import("../src/jobs/postcheck.js");
  const { moveWithRest, voFor } = await import("../src/web/moves.js");
  const { instantIn } = await import("../src/parse/derive.js");
  const { getRecord, restoreMoves, snapshotMoves } = await import("../src/db/records.js");
  const day = (n: number) => shiftDate(today, n);
  const make = async (channel: string, code: string, title: string, air: string) => {
    const record = derive({
      kind: "assignment", code, title, category: "stories", channel, tag: null, air_date: air, stage: "script",
      word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
    } as never, "", new Date());
    const id = Number(await saveRecord(record, { messageId: `pc-${code}`, channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
    // Assignments are entered weeks before they air; the posting check won't take an upload older than the entry.
    await pool.query("UPDATE records SET created_at = now() - interval '30 days' WHERE id = $1", [id]);
    return id;
  };
  const link = (channel: string, readAt: Date) =>
    pool.query(
      `INSERT INTO youtube_channels (channel, input, youtube_id, checked_at) VALUES ($1, $1, $2, $3)
       ON CONFLICT (channel) DO UPDATE SET youtube_id = $2, error = NULL, checked_at = $3`,
      [channel, `UC-${channel}`, readAt],
    );
  const airs = async (ids: number[]) =>
    (await pool.query("SELECT to_char(air_date, 'YYYY-MM-DD') AS air FROM records WHERE id = ANY($1::bigint[]) ORDER BY id", [ids])).rows.map((r) => r.air);
  const now = instantIn(today, "12:00", ORG_TZ)!;
  const readToday = instantIn(today, "01:30", ORG_TZ)!;
  const push = async (record: Parameters<typeof moveWithRest>[0], to: string, alone: boolean, from: string) => {
    const m = await moveWithRest(record, to, "posting", alone, from);
    return { ok: m.ok, moved: m.plan.moves.length };
  };

  // The first catch-up's damage, put back once at start: a push of days that
  // nothing has touched since is restored; one changed since is left alone.
  const pushLikeBefore = async (channel: string, ids: number[], from: string) => {
    const snaps = await snapshotMoves(ids);
    await moveWithRest((await getRecord(ids[0]!))!, today, "posting", false, from);
    await pool.query(
      `INSERT INTO missed_posts (record_id, channel, day, pushed_to, moved, snapshot, at) VALUES ($1, $2, $3, $4, $5, $6, now() + interval '1 second')`,
      [ids[0], channel, from, today, ids.length - 1, JSON.stringify(snaps)],
    );
  };
  const v = [await make("Specular Documentaries", "rv-1", "An Old One That Went Up Retitled", day(-5)), await make("Specular Documentaries", "rv-2", "Next Week's", day(4)), await make("Specular Documentaries", "rv-3", "The One After", day(8))];
  await pushLikeBefore("Specular Documentaries", v, day(-5));
  const w = [await make("Specular YOU", "rw-1", "Old Miss", day(-6)), await make("Specular YOU", "rw-2", "Soon", day(2))];
  await pushLikeBefore("Specular YOU", w, day(-6));
  t("(the old catch-up pushed a channel five days on)", await airs(v), [today, day(9), day(13)]);
  await pool.query("UPDATE records SET updated_at = now() + interval '1 minute' WHERE id = $1", [w[1]]);
  const repaired = await repairCatchUpPushes(restoreMoves);
  t("repair: an untouched catch-up push is put back exactly", await airs(v), [day(-5), day(4), day(8)]);
  t("…one changed since is left for It was posted, and it's said which", [await airs(w), repaired?.restored.length, repaired?.left.length], [[today, day(8)], 1, 1]);
  t("…and it only ever runs once", await repairCatchUpPushes(restoreMoves), null);

  // The Verse case: an old video never judged (it had gone up under another
  // title, been dropped or been paused) is history now — nothing is pushed.
  const old = [await make("Specular Verse", "vv-1", "Could The Death Note Kill Deadpool?", day(-5)), await make("Specular Verse", "vv-2", "Next Verse", day(4)), await make("Specular Verse", "vv-3", "Verse After", day(8))];
  await link("Specular Verse", readToday);
  const first = await checkPosts(push, now);
  t("an old day the check never tried isn't judged after the fact: the channel stays put", [await airs(old), first.missed.length], [[day(-5), day(4), day(8)], 0]);

  // Uploaded early: yesterday's video went up five days before its day, under the same title. It's posted, not missed.
  const early = await make("Specular Studios", "se-1", "Could Iron Man Outsmart Dr. Doom?", day(-1));
  await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ('earlyUpld01', 'Specular Studios', 'Could Iron Man Outsmart Dr Doom?', now() - interval '6 days', 'https://youtu.be/earlyUpld01', 'long', true)");
  await link("Specular Studios", readToday);
  const judgedEarly = await checkPosts(push, now);
  t("a video that went up days before its day, under the same title, counts as posted", [judgedEarly.posted.some((p) => p.recordId === early && p.videoId === "earlyUpld01"), judgedEarly.missed.some((m) => m.recordId === early)], [true, false]);

  // A day it couldn't read the channel on is remembered, and caught up later.
  const sleep = await make("Specular Sleep", "ss-1", "Yesterday's Sleep Video", day(-1));
  await link("Specular Sleep", instantIn(day(-2), "12:00", ORG_TZ)!);
  const blocked = await checkPosts(push, now);
  const waits = (await pool.query("SELECT to_char(day, 'YYYY-MM-DD') AS d FROM post_check_waits WHERE channel = 'Specular Sleep'")).rows.map((r) => r.d);
  t("a channel it can't read yet: left alone, and yesterday kept to judge later", [await airs([sleep]), blocked.waiting.includes("Specular Sleep"), waits], [[day(-1)], true, [day(-1)]]);

  // Specular Horror couldn't be read four and two days ago; now it can. The
  // video missed four days ago goes to today, the one that went up two days
  // ago is cleared and stays, yesterday's and next week's move four days.
  const a = await make("Specular Horror", "h-a", "The Backrooms Level 0 Explained", day(-4));
  const b = await make("Specular Horror", "h-b", "Every SCP Keter Ranked", day(-2));
  const c = await make("Specular Horror", "h-c", "The Mimic Is Watching", day(-1));
  const d = await make("Specular Horror", "h-d", "Skinwalker Ranch Files", day(3));
  await link("Specular Horror", readToday);
  await pool.query("INSERT INTO post_check_waits (channel, day) VALUES ('Specular Horror', $1), ('Specular Horror', $2)", [day(-4), day(-2)]);
  await pool.query(
    `INSERT INTO uploads (video_id, channel, title, published_at, url) VALUES ('vid-scp', 'Specular Horror', 'Every SCP Keter Ranked (Part 1)', $1, 'https://www.youtube.com/watch?v=vid-scp')`,
    [instantIn(day(-2), "15:00", ORG_TZ)],
  );
  const result = await checkPosts(push, now);
  const rows = async () =>
    (await pool.query(
      `SELECT code, to_char(air_date, 'YYYY-MM-DD') AS air, to_char(vo_due AT TIME ZONE $2, 'YYYY-MM-DD') AS vo, uploaded_at IS NOT NULL AS up
         FROM records WHERE id = ANY($1::bigint[]) ORDER BY id`,
      [[a, b, c, d], ORG_TZ],
    )).rows;
  const after = await rows();
  const vo = (air: string) => dateIn(ORG_TZ, voFor(air)!);
  t("catch-up of days it couldn't read: the video missed four days ago goes to today, its VO with it", after[0], { code: "H-A", air: today, vo: vo(today), up: false });
  t("…the one that went up two days ago is cleared and stays put", after[1], { code: "H-B", air: day(-2), vo: vo(day(-2)), up: true });
  t("…the one missed yesterday moves the same four days, in order behind it", after[2], { code: "H-C", air: day(3), vo: vo(day(3)), up: false });
  t("…and next week's moves four days too", after[3], { code: "H-D", air: day(7), vo: vo(day(7)), up: false });
  t("…told once: one push, three days judged", [result.missed.filter((m) => m.channel === "Specular Horror").length, result.missed.find((m) => m.channel === "Specular Horror")?.moved,
    Number((await pool.query("SELECT count(*) FROM post_checks WHERE channel = 'Specular Horror'")).rows[0].count)], [1, 2, 3]);
  const again = await checkPosts(push, now);
  t("…and running it again changes nothing", [again.missed.length, await rows(), await airs(old)], [0, after, [day(-5), day(4), day(8)]]);
}

// ── A channel's upload frequency, set in Settings ───────────────────────────
{
  const { CHANNELS } = await import("../src/catalog.js");
  const { everyFor } = await import("../src/web/targets.js");
  const fnaf = CHANNELS.find((c) => c.name === "Specular FNAF")!;
  const page = await app.inject({ method: "GET", url: "/settings", headers: { cookie } });
  const saved = await post("/settings/colours", { [`e_${fnaf.id}`]: "7" });
  const row = (await pool.query("SELECT every_days FROM channel_settings WHERE id = $1", [fnaf.id])).rows[0]?.every_days;
  const after = await app.inject({ method: "GET", url: "/settings", headers: { cookie } });
  t("Settings: a long-form channel's Uploads frequency is offered, saved, and used straight away", [
    page.body.includes(`name="e_${fnaf.id}"`), page.body.includes("Default: every 4 days"), saved.status, row, everyFor("Specular FNAF"), after.body.includes('<option value="7" selected>'),
  ], [true, true, 302, 7, 7, true]);
  await post("/settings/colours", { [`e_${fnaf.id}`]: "" });
  t("…and back to its category's", [everyFor("Specular FNAF"), (await pool.query("SELECT every_days FROM channel_settings WHERE id = $1", [fnaf.id])).rows[0]?.every_days], [4, null]);
}

// ── A new upload frequency respaces the channel's upcoming uploads, deadlines too, with Undo ──
{
  const { CHANNELS } = await import("../src/catalog.js");
  const { saveRecord } = await import("../src/db/records.js");
  const { derive } = await import("../src/parse/derive.js");
  const force = CHANNELS.find((c) => c.name === "Specular Force")!;
  const mk = async (code: string, air: string) => {
    const record = derive({
      kind: "assignment", code, title: `Pace ${code}`, category: "stories", channel: force.name, tag: null, air_date: air, stage: "script",
      word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
    } as never, "", new Date());
    return Number(await saveRecord(record, { messageId: `pace-${code}`, channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
  };
  const ids = [await mk("PC-1", shiftDate(today, 10)), await mk("PC-2", shiftDate(today, 12)), await mk("PC-3", shiftDate(today, 14))];
  const state = async () => (await pool.query(
    `SELECT to_char(air_date, 'YYYY-MM-DD') AS air, to_char(vo_due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD') AS vo FROM records WHERE id = ANY($1::bigint[]) ORDER BY id`, [ids],
  )).rows as Array<{ air: string; vo: string }>;
  const before = await state();
  const saved = await post("/settings/colours", { [`e_${force.id}`]: "7" });
  const after = await state();
  const page = await app.inject({ method: "GET", url: saved.location ?? "/settings", headers: { cookie } });
  const token = new URL(saved.location ?? "/", "http://x").searchParams.get("undo") ?? "";
  t("Settings: a new upload frequency moves the channel's upcoming uploads to it, each VO six days before, and says so with Undo", [
    after.map((r) => r.air), after.map((r) => r.vo), page.body.includes("Respaced 2 upcoming videos on Specular Force to every 7 days"), page.body.includes(`name="token" value="${token}"`), token.length,
  ], [[shiftDate(today, 10), shiftDate(today, 17), shiftDate(today, 24)], [shiftDate(today, 4), shiftDate(today, 11), shiftDate(today, 18)], true, true, 36]);
  await post("/moves/undo", { token });
  t("…Undo puts the uploads and deadlines back", JSON.stringify(await state()), JSON.stringify(before));
  await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1::bigint[])", [ids]);
  await post("/settings/colours", { [`e_${force.id}`]: "" });
}

// ── Moving a channel to another category in Settings ──
{
  const { CHANNELS } = await import("../src/catalog.js");
  const { saveRecord } = await import("../src/db/records.js");
  const { derive } = await import("../src/parse/derive.js");
  const game = CHANNELS.find((c) => c.category === "gaming" && !c.recurring)!;
  const bits = CHANNELS.find((c) => c.category === "bits" && c.recurring)!;
  const rec = Number(await saveRecord(derive({
    kind: "assignment", code: "CAT-1", title: "Every GTA 6 Leak, Explained", category: "gaming", channel: game.name, tag: null, air_date: shiftDate(today, 5), stage: "script",
    word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
  } as never, "", new Date()), { messageId: "cat-move-1", channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
  const page = await app.inject({ method: "GET", url: "/settings", headers: { cookie } });
  const saved = await post("/settings/colours", { [`k_${game.id}`]: "stories", [`k_${bits.id}`]: "stories" });
  const after = { channel: CHANNELS.find((c) => c.id === game.id)!.category, record: (await pool.query("SELECT category FROM records WHERE id = $1", [rec])).rows[0].category, bits: CHANNELS.find((c) => c.id === bits.id)!.category };
  const said = decodeURIComponent((saved.location ?? "").replace(/\+/g, " "));
  t("Settings: a channel moves to another category, its videos with it; a daily-batch channel can't become long-form", [
    page.body.includes(`name="k_${game.id}"`), after.channel, after.record, after.bits, said.includes(`${game.name} is now in Stories`), said.includes("can't move to that category"),
  ], [true, "stories", "stories", "bits", true, true]);
  await post("/settings/colours", { [`k_${game.id}`]: "gaming" });
  t("…and back", [CHANNELS.find((c) => c.id === game.id)!.category, (await pool.query("SELECT category FROM records WHERE id = $1", [rec])).rows[0].category], ["gaming", "gaming"]);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = $1", [rec]);
}

// ── A Shorts channel's uploads a day, and × on a daily batch in My Day ──────
{
  const { CHANNELS } = await import("../src/catalog.js");
  const { openBatchesFor } = await import("../src/jobs/batches.js");
  const { shortsDay } = await import("../src/parse/derive.js");
  const bits = CHANNELS.find((c) => c.category === "bits" && c.recurring && (c.recurring.units ?? 1) > 1)!;
  const before = bits.recurring!.units;
  const day = shortsDay();
  await openBatchesFor(day, (c) => c.id === bits.id);
  const page = await app.inject({ method: "GET", url: "/settings", headers: { cookie } });
  await post("/settings/colours", { [`u_${bits.id}`]: "3" });
  const batch = (await pool.query("SELECT id, batch_target FROM records WHERE channel = $1 AND batch_no IS NOT NULL AND air_date = $2", [bits.name, day])).rows[0];
  t("Settings: a Shorts channel's uploads a day is offered, saved, and today's batch takes the new size", [
    page.body.includes(`name="u_${bits.id}"`), bits.recurring!.units, Number(batch?.batch_target), (await pool.query("SELECT units FROM channel_settings WHERE id = $1", [bits.id])).rows[0]?.units,
  ], [true, 3, 3, 3]);
  await post("/settings/colours", { [`u_${bits.id}`]: String(before) });
  t("…and back", bits.recurring!.units, before);

  // ×: the batch leaves the day (to Removed), and Undo puts it back; a video can't be removed this way.
  await pool.query("UPDATE records SET status = 'open' WHERE id = $1", [batch.id]);
  // The day before ended, so My Day is on the batch's day even before noon (else it's still carrying the day before).
  const { setDayEnd } = await import("../src/db/timers.js");
  await setDayEnd({ day: shiftDate(day, -1), at: new Date(), prev: null });
  const myDay = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  const gone = await post("/my-day/remove", { id: String(batch.id), back: "/my-day" });
  const status = (await pool.query("SELECT status FROM records WHERE id = $1", [batch.id])).rows[0]?.status;
  const note = await app.inject({ method: "GET", url: gone.location ?? "/my-day", headers: { cookie } });
  const video = (await pool.query("SELECT id FROM records WHERE batch_no IS NULL AND status = 'open' LIMIT 1")).rows[0]?.id;
  if (video) await post("/my-day/remove", { id: String(video), back: "/my-day" });
  const videoStatus = video ? (await pool.query("SELECT status FROM records WHERE id = $1", [video])).rows[0]?.status : "open";
  await post("/my-day/restore", { ids: String(batch.id) });
  t("My Day: × takes a daily batch off the day with a note and Undo; Undo puts it back; videos have no ×", [
    myDay.body.includes('action="/my-day/remove"'), status, note.body.includes(`name="ids" value="${batch.id}"`), videoStatus, (await pool.query("SELECT status FROM records WHERE id = $1", [batch.id])).rows[0]?.status,
  ], [true, "removed", true, "open", "open"]);
  // × on a whole group: every batch in it at once, one Undo for them all.
  await openBatchesFor(day);
  const group = (await pool.query("SELECT id FROM records WHERE batch_no IS NOT NULL AND air_date = $1 AND category = 'bits' AND status = 'open' ORDER BY id", [day])).rows.map((r) => Number(r.id));
  const grouped = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  const allGone = await post("/my-day/remove", { id: group.join(","), back: "/my-day" });
  const statuses = (await pool.query("SELECT DISTINCT status FROM records WHERE id = ANY($1::bigint[])", [group])).rows.map((r) => r.status);
  const groupNote = await app.inject({ method: "GET", url: allGone.location ?? "/my-day", headers: { cookie } });
  await post("/my-day/restore", { ids: group.join(",") });
  const back = (await pool.query("SELECT DISTINCT status FROM records WHERE id = ANY($1::bigint[])", [group])).rows.map((r) => r.status);
  t("…× on a batch group removes every batch in it, says how many, and one Undo puts them all back", [
    group.length > 1, grouped.body.includes(`name="id" value="${group.join(",")}"`), statuses, groupNote.body.includes(`Removed <b>${group.length} batches</b>`), back,
  ], [true, true, ["removed"], true, ["open"]]);
  await setDayEnd(null);
}

// ── End my day: My Day moves on when Ash says ───────────────────────────────
{
  const { workdayOf } = await import("../src/web/work.js");
  const before = workdayOf(new Date(), null);
  const ended = await post("/my-day/end", {});
  const saved = (await pool.query("SELECT value FROM app_settings WHERE key = 'myday_ended'")).rows[0]?.value as string | undefined;
  const page = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("End my day: the day My Day was on is ended, and the page offers Undo", [ended.status, saved ? JSON.parse(saved).day : null, page.statusCode, page.body.includes('action="/my-day/end/undo"')], [302, before.day, 200, true]);
  // The day My Day moved on to has its daily batches now, not at their opening time (12:05 AM / 6 AM).
  const { getDayEnd } = await import("../src/db/timers.js");
  const { recurringChannels } = await import("../src/jobs/batches.js");
  const next = workdayOf(new Date(), await getDayEnd()).day;
  const open = (await pool.query("SELECT channel FROM records WHERE batch_no IS NOT NULL AND air_date = $1 AND status <> 'removed'", [next])).rows.map((r) => r.channel as string);
  t("…and the day it moved on to has every daily batch, so My Day shows them", recurringChannels().every((c) => open.includes(c.name)) && page.body.includes(recurringChannels()[0]!.name), true);
  await post("/my-day/end/undo", {});
  t("…Undo puts it back", (await pool.query("SELECT count(*)::int AS n FROM app_settings WHERE key = 'myday_ended'")).rows[0].n, 0);
  // The day before's unfinished batch stays in My Day: it's cleared or taken off with ×, never dropped.
  const { openBatchesFor } = await import("../src/jobs/batches.js");
  const { loadWork } = await import("../src/web/shell.js");
  const yesterday = shiftDate(today, -1);
  await openBatchesFor(yesterday, (c) => c.id === "main");
  const late = (await pool.query("SELECT id FROM records WHERE channel = 'Specular' AND batch_no IS NOT NULL AND air_date = $1", [yesterday])).rows[0]?.id as number;
  await pool.query("UPDATE records SET status = 'open' WHERE id = $1", [late]);
  const carried = await loadWork(new Date(), { today: yesterday, since: new Date(Date.now() - 3_600_000) });
  const afterEnd = await loadWork(new Date(), { today, since: new Date() });
  // Recurring's Today is the day My Day is on: today ended early, its ticks go on tomorrow's batches.
  const { setDayEnd } = await import("../src/db/timers.js");
  const tomorrowDay = shiftDate(today, 1);
  await setDayEnd({ day: today, at: new Date(), prev: null });
  await openBatchesFor(tomorrowDay);
  const rec = await app.inject({ method: "GET", url: "/recurring", headers: { cookie } });
  const todaySection = rec.body.slice(rec.body.indexOf("<h2>Today"), rec.body.indexOf("<h2>Today") + 6000);
  t("Recurring: with today ended in My Day, Today is tomorrow's batches, says so, and ticks go on tomorrow's", [
    rec.statusCode, rec.body.includes("You&#39;ve ended today in My Day") || rec.body.includes("You've ended today in My Day"), todaySection.includes(`value="${tomorrowDay}"`), todaySection.includes(`name="date" value="${today}"`),
  ], [200, true, true, false]);
  await setDayEnd(null);
  const myDayPage = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("My Day: the day before's unfinished batch stays, while that day is on and after it's ended, late like a one-off, until cleared", [
    carried.items.some((i) => i.id === Number(late)), afterEnd.items.some((i) => i.id === Number(late)), myDayPage.body.includes(`name="id" value="${late}"`),
  ], [true, true, true]);
}

// ── Future reset: late VOs spread out, uploads moved, and Undo ──────────────
{
  const { saveRecord } = await import("../src/db/records.js");
  const { derive } = await import("../src/parse/derive.js");
  const { workdayOf } = await import("../src/web/work.js");
  const mk = async (channel: string, code: string, air: string) => {
    const record = derive({
      kind: "assignment", code, title: `Reset ${code}`, category: "stories", channel, tag: null, air_date: air, stage: "script",
      word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
    } as never, "", new Date());
    return Number(await saveRecord(record, { messageId: `rs-${code}`, channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
  };
  // Battles: one late (VO 4 days ago) and the next, not late; Survives: one late.
  const ids = [await mk("Specular Battles", "RS-1", shiftDate(today, 2)), await mk("Specular Battles", "RS-2", shiftDate(today, 9)), await mk("Specular Survives", "RS-3", shiftDate(today, 3))];
  const state = async () => (await pool.query(
    `SELECT id, to_char(air_date, 'YYYY-MM-DD') AS air, to_char(vo_due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD') AS vo FROM records WHERE id = ANY($1::bigint[]) ORDER BY id`, [ids],
  )).rows as Array<{ id: number; air: string; vo: string }>;
  const before = await state();
  const preview = await app.inject({ method: "GET", url: "/calendar/reset?per=1", headers: { cookie } });
  const unconfirmed = await post("/calendar/reset", { per: "1" });
  t("Future reset: the preview lists the late VOs (and the ones that move to make room) and changes nothing; without the box ticked, nothing happens", [preview.statusCode, preview.body.includes("Reset RS-1"), preview.body.includes("Reset RS-3"), unconfirmed.status, JSON.stringify(await state()) === JSON.stringify(before)], [200, true, true, 302, true]);
  await post("/calendar/reset", { per: "1", confirm: "1" });
  const after = await state();
  const w = workdayOf(new Date(), null);
  const start = w.ahead ? w.day : shiftDate(w.day, 1);
  const [a1, a2, a3] = after;
  t("…applied: each late VO on a day from tomorrow on, its upload six days after or later", [a1!.vo >= start, a3!.vo >= start, a1!.vo !== a3!.vo, a1!.air >= shiftDate(a1!.vo, 6), a3!.air >= shiftDate(a3!.vo, 6)], [true, true, true, true, true]);
  const battlesEvery = (await import("../src/web/targets.js")).everyFor("Specular Battles") ?? daysBetweenTest(before[0]!.air, before[1]!.air);
  t("…the channel's next upload moves too, kept its upload frequency after the one before, never earlier", [daysBetweenTest(a1!.air, a2!.air) >= battlesEvery, a2!.vo >= before[1]!.vo, a2!.air >= shiftDate(a2!.vo, 6)], [true, true, true]);
  const page = await app.inject({ method: "GET", url: "/calendar/reset", headers: { cookie } });
  t("…and Undo is offered", page.body.includes('action="/calendar/reset/undo"'), true);
  await post("/calendar/reset/undo", {});
  t("…Undo puts every upload and VO day back", JSON.stringify(await state()), JSON.stringify(before));
  // Start today instead: a fresh day's worth now, the first VO due today.
  const todayStart = w.carried ? w.calendar : w.day;
  const choose = await app.inject({ method: "GET", url: "/calendar/reset?per=1&from=today", headers: { cookie } });
  await post("/calendar/reset", { per: "1", from: "today", confirm: "1" });
  const fresh = await state();
  t("…Start today: the first late VO is due today, its upload six days on", [choose.body.includes('<option value="today" selected'), fresh.some((r) => r.vo === todayStart), fresh.every((r, i) => i === 1 || r.air >= shiftDate(r.vo, 6))], [true, true, true]);
  await post("/calendar/reset/undo", {});
  t("…and Undo puts that back too", JSON.stringify(await state()), JSON.stringify(before));
}

// ── A planned Movie names that day's Specular batch ─────────────────────────
{
  const { openBatchesFor } = await import("../src/jobs/batches.js");
  const day = shiftDate(today, 20);
  await pool.query("INSERT INTO compilations (kind, title, concept, slot_date, status) VALUES ('movie', 'Every Spider-Man Theory, Explained', 'spider-man', $1, 'planned')", [day]);
  await openBatchesFor(day, (c) => c.id === "main");
  const title = (await pool.query("SELECT title FROM records WHERE channel = 'Specular' AND batch_no IS NOT NULL AND air_date = $1", [day])).rows[0]?.title;
  const other = (await pool.query("SELECT title FROM records WHERE channel = 'Specular' AND batch_no IS NOT NULL AND air_date <> $1 LIMIT 1", [day])).rows[0]?.title;
  t("Specular's batch on a day with a planned Movie opens with the Movie's title; other days keep the channel's", [title, other ?? "Specular"], ["Every Spider-Man Theory, Explained", "Specular"]);
}

// ── Moving a channel's last video moves its Nothing-assigned slots, straight away ──
{
  const { saveRecord } = await import("../src/db/records.js");
  const { derive } = await import("../src/parse/derive.js");
  const { shell } = await import("../src/web/shell.js");
  const { everyFor } = await import("../src/web/targets.js");
  const ch = "Specular Animation";
  const id = Number(await saveRecord(derive({
    kind: "assignment", code: "GAP-1", title: "Gap test", category: "stories", channel: ch, tag: null, air_date: shiftDate(today, 1), stage: "script",
    word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
  } as never, "", new Date()), { messageId: "gap-move-1", channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
  const every = everyFor(ch)!;
  const slots = async () => ((await shell("calendar")).gaps ?? []).filter((g) => g.channel === ch).map((g) => g.date);
  const before = await slots();
  const moved = await app.inject({ method: "POST", url: `/r/${id}/move`, headers: { cookie, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, payload: `date=${shiftDate(today, 2)}&mode=posting` });
  const after = await slots();
  t("Moving a channel's last video a day later moves its Nothing-assigned slots a day too, straight away", [moved.statusCode, before[0], after[0]], [200, shiftDate(today, 1 + every), shiftDate(today, 2 + every)]);
  await pool.query("UPDATE records SET status = 'removed' WHERE id = $1", [id]);
}

// ── A compilation's thumbnail: its most-viewed source's, each once, ever ──
{
  const { planCompilation, listCompilations } = await import("../src/db/compilations.js");
  const vids = [["thumbAAAAA1", 900_000], ["thumbBBBBB2", 500_000], ["thumbCCCCC3", 100_000]] as const;
  for (const [id, views] of vids) {
    await pool.query(`INSERT INTO uploads (video_id, channel, title, published_at, url, views) VALUES ($1, 'Specular Verse', $2, now() - interval '30 days', $3, $4) ON CONFLICT DO NOTHING`, [id, `Thumb test ${id}`, `https://www.youtube.com/watch?v=${id}`, views]);
  }
  const pick = (n: number) => ({ kind: "movie", title: `Thumb Movie ${n}`, concept: `thumb:${n}`, sources: vids.map(([id, views]) => ({ id, title: `Thumb test ${id}`, views })) }) as never;
  const one = await planCompilation(pick(1), shiftDate(today, 40));
  const two = await planCompilation(pick(2), shiftDate(today, 41));
  await post("/story-lab/specular/thumbs", { ids: "https://youtu.be/thumbCCCCC3", note: "Movie 001" });
  const three = await planCompilation(pick(3), shiftDate(today, 42));
  const steal = await post(`/story-lab/specular/${two}/thumb`, { video: "thumbAAAAA1" });
  const thumbOf = async (id: number) => (await listCompilations({ id }))[0]!.thumb;
  const page = await app.inject({ method: "GET", url: `/story-lab/specular/${three}`, headers: { cookie } });
  const list = await app.inject({ method: "GET", url: "/story-lab/specular", headers: { cookie } });
  t("Compilations: each reuses its most-viewed source's thumbnail not used before; one listed by hand counts; none is used twice", [
    await thumbOf(one), await thumbOf(two), await thumbOf(three), steal.status, page.body.includes("Every source&#39;s thumbnail has been used") || page.body.includes("Every source's thumbnail has been used"),
    list.body.includes("thumbCCCCC3/mqdefault.jpg"), list.body.includes("Movie 001"),
  ], ["thumbAAAAA1", "thumbBBBBB2", null, 302, true, true, true]);
  await post(`/story-lab/specular/${two}/thumb`, { video: "" });
  await post(`/story-lab/specular/${three}/thumb`, { video: "thumbBBBBB2" });
  t("…one set free can be used by another", [await thumbOf(two), await thumbOf(three)], [null, "thumbBBBBB2"]);
  // A source with no script is linked from the compilation's own page, and you land back there.
  const linkTitle = "Thumb test thumbBBBBB2";
  const before = (await app.inject({ method: "GET", url: `/story-lab/specular/${one}`, headers: { cookie } })).body;
  const linked = await post("/story-lab/scripts", { from: "compilation", comp: String(one), title: linkTitle, text: `INTRO\n${"The second thumb test story goes on. ".repeat(30)}\nPART 1\n${"It keeps going for a while. ".repeat(20)}\nOUTRO\nBye.` });
  const bad = await post("/story-lab/scripts", { from: "compilation", comp: String(one), title: "Thumb test thumbCCCCC3", text: "" });
  const after = (await app.inject({ method: "GET", url: linked.location ?? "", headers: { cookie } })).body;
  t("Compilations: a missing script is linked from the compilation itself, and you land back on it with the rest still to link", [
    before.includes(`value="${linkTitle}"`), linked.status, linked.location?.startsWith(`/story-lab/specular/${one}?linked=`), linked.location?.endsWith("#package"),
    bad.location?.startsWith(`/story-lab/specular/${one}?linkerr=`), after.includes("Linked the script for"), after.includes(`value="${linkTitle}"`), after.includes('value="Thumb test thumbAAAAA1"'),
  ], [true, 302, true, true, true, true, false, true]);
  // A day missed: every planned compilation from a day on moves a day later, calendar and all, and back.
  {
    const { compilationChannel, discardCompilation } = await import("../src/db/compilations.js");
    const m1 = await planCompilation(pick(61), shiftDate(today, 60));
    const m2 = await planCompilation(pick(62), shiftDate(today, 61));
    const sl = await planCompilation({ ...(pick(63) as object), kind: "sleep" } as never, shiftDate(today, 62));
    const dayOf = async (id: number) => (await listCompilations({ id }))[0]!.slotDate;
    const batchTitle = async (day: string) => (await pool.query("SELECT title FROM records WHERE channel = $1 AND batch_no IS NOT NULL AND air_date = $2::date", [compilationChannel("movie"), day])).rows[0]?.title ?? null;
    const sleepDay = async () => (await pool.query("SELECT to_char(air_date, 'YYYY-MM-DD') AS d FROM records WHERE source_message_id = $1", [`compilation:${sl}`])).rows[0]?.d;
    const later = await post("/story-lab/specular/shift", { kind: "all", from: shiftDate(today, 60), days: "1" });
    t("Compilations: A day later moves every planned one from that day on, its batch title and its Sleep video with it", [
      later.location?.startsWith("/story-lab?spmsg=Moved%203"), await dayOf(m1), await dayOf(m2), await dayOf(sl), await sleepDay(),
      await batchTitle(shiftDate(today, 60)), await batchTitle(shiftDate(today, 61)), await batchTitle(shiftDate(today, 62)),
    ], [true, shiftDate(today, 61), shiftDate(today, 62), shiftDate(today, 63), shiftDate(today, 63), compilationChannel("movie"), "Thumb Movie 61", "Thumb Movie 62"]);
    await post("/story-lab/specular/shift", { kind: "all", from: shiftDate(today, 61), days: "-1" });
    t("…and A day earlier undoes it", [await dayOf(m1), await dayOf(m2), await dayOf(sl), await batchTitle(shiftDate(today, 60)), await batchTitle(shiftDate(today, 62))], [shiftDate(today, 60), shiftDate(today, 61), shiftDate(today, 62), "Thumb Movie 61", compilationChannel("movie")]);
    const blocker = await planCompilation(pick(64), shiftDate(today, 59));
    const taken = await post("/story-lab/specular/shift", { kind: "movie", from: shiftDate(today, 60), days: "-1" });
    const now = await planCompilation(pick(65), today);
    const past = await post("/story-lab/specular/shift", { kind: "movie", from: today, days: "-1" });
    t("…nothing moves onto a day holding one that isn't moving, or onto a day that has passed", [
      decodeURIComponent(taken.location ?? "").includes("already has a Movie"), decodeURIComponent(past.location ?? "").includes("has passed"), await dayOf(m1), await dayOf(now),
    ], [true, true, shiftDate(today, 60), today]);
    for (const id of [m1, m2, sl, blocker, now]) await discardCompilation(id);
  }
  // Use, on a day picked on the card: a past day or one already holding a Movie is refused; a free one is used.
  const { specularState } = await import("../src/web/specular.js");
  // Five Stories videos one Movie can be made of: five heroes who joined The Avengers, twenty minutes each.
  for (const [i, hero] of ["Goku", "Batman", "Naruto", "Saitama", "Deadpool"].entries()) {
    await pool.query(
      `INSERT INTO uploads (video_id, channel, title, published_at, url, views, duration_s, board) VALUES ($1, 'Specular Studios', $2, now() - make_interval(days => $3), $4, 100000, 1200, true) ON CONFLICT DO NOTHING`,
      [`avengers${i}xxx`, `What If ${hero} Joined The Avengers?`, 60 + i * 9, `https://www.youtube.com/watch?v=avengers${i}xxx`],
    );
  }
  const st = await specularState();
  const card = await app.inject({ method: "GET", url: "/story-lab", headers: { cookie } });
  t("Story Lab: Use has a day to pick, starting at the next free slot", card.body.includes(`name="slot" value="${st.movie.slot}"`) || !st.movie.pick, true);
  t("…(there's a Movie to use, from the five)", Boolean(st.movie.pick), true);
  if (st.movie.pick) {
    const combo = st.movie.pick.combo;
    const past = await post("/story-lab/specular/use", { kind: "movie", combo, slot: shiftDate(today, -2) });
    const clash = await post("/story-lab/specular/use", { kind: "movie", combo, slot: shiftDate(today, 40) });
    const free = shiftDate(today, 55);
    const used = await post("/story-lab/specular/use", { kind: "movie", combo, slot: free });
    const made = Number((used.location ?? "").split("/").pop());
    t("…a past day and a day that has a Movie are refused, saying why; a free day is used", [
      decodeURIComponent(past.location ?? "").includes("has passed"), decodeURIComponent(clash.location ?? "").includes("already has a Movie"), (await listCompilations({ id: made }))[0]?.slotDate,
    ], [true, true, free]);
    // The thumbnail rules the title: it starts with the source whose thumbnail it reuses; choose another and the title follows.
    const [mc] = await listCompilations({ id: made });
    const heroOf = (t: string) => t.replace(/^What If (.+) Joined The Avengers\?$/, "$1");
    const firstNamed = (title: string) => title.replace(/^What If ([^,]+),.*$/, "$1");
    const startsRight = firstNamed(mc!.title) === heroOf(mc!.sources.find((x) => x.id === mc!.thumb)?.title ?? "");
    const otherSrc = mc!.sources.find((x) => x.id !== mc!.thumb)!;
    await post(`/story-lab/specular/${made}/thumb`, { video: otherSrc.id });
    const [after] = await listCompilations({ id: made });
    t("…its title names its thumbnail's source first; choosing another thumbnail renames it to lead with that one", [startsRight, firstNamed(after!.title), after!.thumb], [true, heroOf(otherSrc.title), otherSrc.id]);
  }
}

// ── Network Overview: readings in, figures out ──────────────────────────────
{
  const { recordViewReadings, saveChannelDay, listNetChannels } = await import("../src/db/network.js");
  const { listUploads } = await import("../src/jobs/youtube.js");
  const yesterdayNoon = new Date(Date.now() - 86_400_000);
  // Specular Anime: one long-form video (the board's format) and one Short (Network Overview's only).
  await pool.query("INSERT INTO youtube_channels (channel, input, youtube_id, checked_at) VALUES ('Specular Anime', '@specularanime', 'UCanime0000000000000000', now()) ON CONFLICT (channel) DO UPDATE SET youtube_id = 'UCanime0000000000000000'");
  await pool.query(
    `INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES
       ('netlong0001', 'Specular Anime', 'What If Naruto Was In Bleach?', now() - interval '20 days', 'https://www.youtube.com/watch?v=netlong0001', 'long', true),
       ('netshort001', 'Specular Anime', 'Naruto vs Ichigo #shorts', now() - interval '20 days', 'https://www.youtube.com/shorts/netshort001', 'short', false)`,
  );
  t("the board's own pages never see a channel's other format", (await listUploads(new Date(Date.now() - 30 * 86_400_000))).filter((u) => u.channel === "Specular Anime").map((u) => u.videoId), ["netlong0001"]);
  // Yesterday's readings, then today's: 10,000 → 13,000 total; the long-form video +2,000, the Short +600.
  await saveChannelDay("Specular Anime", { views: 10_000, subscribers: 5_000, subsHidden: false, videos: 2 }, yesterdayNoon);
  await recordViewReadings([{ videoId: "netlong0001", views: 50_000 }, { videoId: "netshort001", views: 9_000 }], { now: new Date(Date.now() - 3_600_000) });
  await saveChannelDay("Specular Anime", { views: 13_000, subscribers: 5_100, subsHidden: false, videos: 2 });
  await recordViewReadings([{ videoId: "netlong0001", views: 52_000 }, { videoId: "netshort001", views: 9_600 }]);
  const gains = (await pool.query("SELECT format, gained FROM network_format_days WHERE channel = 'Specular Anime' ORDER BY format")).rows.map((r) => `${r.format}:${r.gained}`);
  t("view gains are counted by format, once each (the first reading only sets a baseline)", gains, ["long:2000", "short:600"]);

  // An RPM through Settings: $4 long-form, $0.10 Shorts, $2 blended.
  const anime = (await listNetChannels()).find((c) => c.name === "Specular Anime")!;
  const saved = await post("/settings/network/rpm", { channel: anime.id, from: shiftDate(today, -30), long: "4", short: "0.10", blended: "2", currency: "USD", notes: "test" });
  const bad = await post("/settings/network/rpm", { channel: anime.id, from: shiftDate(today, -30), long: "abc", short: "", blended: "" });
  t("RPM settings: saved from a date; a non-number is refused with a reason", [saved.status, /saved=/.test(saved.location ?? ""), /error=/.test(bad.location ?? "")], [302, true, true]);
  const page = await app.inject({ method: "GET", url: `/network?ch=${anime.id}&range=today`, headers: { cookie } });
  // 2,000 × $4 + 600 × $0.10 + (3,000 − 2,600) × $2, per 1,000 = $8 + $0.06 + $0.80 = $8.86.
  t("the page: today's views, and the estimate worked out by hand ($8.86), marked ESTIMATED", [page.statusCode, page.body.includes("3,000"), page.body.includes("$8.86"), page.body.includes("ESTIMATED")], [200, true, true, true]);
  // A channel first read today, twice: it counts from its first reading, and the page opens on everything since.
  await pool.query("INSERT INTO youtube_channels (channel, input, youtube_id, checked_at) VALUES ('Specular Comics', '@specularcomics', 'UCcomics000000000000000', now()) ON CONFLICT (channel) DO UPDATE SET youtube_id = 'UCcomics000000000000000'");
  await saveChannelDay("Specular Comics", { views: 70_000, subscribers: 900, subsHidden: false, videos: 10 }, new Date(Date.now() - 1_000));
  await saveChannelDay("Specular Comics", { views: 71_234, subscribers: 912, subsHidden: false, videos: 10 });
  const kept = (await pool.query("SELECT first_views, views FROM network_channel_days WHERE channel = 'Specular Comics'")).rows.map((r) => [Number(r.first_views), Number(r.views)]);
  const comics = (await listNetChannels()).find((c) => c.name === "Specular Comics")!;
  const opened = await app.inject({ method: "GET", url: `/network?ch=${comics.id}`, headers: { cookie } });
  t("first day of readings: the first reading is kept, and the page opens on Since the first reading with its views", [kept, opened.body.includes("Since the first reading"), opened.body.includes("1,234"), opened.body.includes("+12"), opened.body.includes("count from the first reading")], [[[70_000, 71_234]], true, true, true, true]);
  const short = await app.inject({ method: "GET", url: `/network?ch=${anime.id}&range=today&fmt=short`, headers: { cookie } });
  t("…Shorts only: the Short's 600 views at $0.10 ($0.06), and subscribers marked as not format-specific", [short.body.includes("$0.06"), short.body.includes("not format-specific")], [true, true]);

  // YouTube Analytics, end to end against a stand-in Google: set the client, connect Comics, read its history.
  const setupPage = await app.inject({ method: "GET", url: "/settings/network", headers: { cookie } });
  t("Analytics: before setup, Settings shows the steps and the exact redirect address", [setupPage.body.includes("YouTube Analytics API"), setupPage.body.includes("/settings/network/analytics/callback")], [true, true]);
  const badClient = await post("/settings/network/analytics/client", { id: "not-a-client", secret: "x" });
  const goodClient = await post("/settings/network/analytics/client", { id: "123-abc.apps.googleusercontent.com", secret: "GOCSPX-test-secret" });
  t("…a client ID that isn't one is refused; a real-looking one is saved", [/error=/.test(badClient.location ?? ""), /saved=/.test(goodClient.location ?? "")], [true, true]);
  const sealedSecret = (await pool.query("SELECT value FROM app_settings WHERE key = 'google:client_secret'")).rows[0]?.value as string;
  t("…the secret is stored sealed, never as typed", [Boolean(sealedSecret), sealedSecret?.includes("GOCSPX")], [true, false]);
  const connect = await app.inject({ method: "POST", url: "/settings/network/analytics/connect", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: `channel=${comics.id}` });
  const to = new URL(String(connect.headers.location));
  const stateCookie = String(connect.headers["set-cookie"] ?? "").match(/nt_oauth=([^;]+)/)?.[1] ?? "";
  t("…Connect sends you to Google's sign-in with a state only this browser holds", [connect.statusCode, to.host, Boolean(to.searchParams.get("state")), stateCookie.startsWith(`${to.searchParams.get("state")}.`)], [302, "accounts.google.com", true, true]);
  const forged = await app.inject({ method: "GET", url: `/settings/network/analytics/callback?code=x&state=forged`, headers: { cookie: `${cookie}; nt_oauth=${stateCookie}` } });
  t("…an answer that didn't start here is refused", [/error=/.test(String(forged.headers.location)), (await pool.query("SELECT count(*)::int AS n FROM network_analytics_links")).rows[0].n], [true, 0]);

  const day4 = shiftDate(today, -4), day5 = shiftDate(today, -5);
  const realFetch = globalThis.fetch;
  const googleCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    googleCalls.push(`${u.host}${u.pathname}`);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (u.host === "oauth2.googleapis.com") {
      const form = new URLSearchParams(String(init?.body ?? ""));
      return json(form.get("grant_type") === "authorization_code" ? { access_token: "a1", refresh_token: "r1-secret", scope: "yt-analytics" } : { access_token: "a2" });
    }
    if (u.pathname.endsWith("/channels")) return json({ items: [{ id: "UCcomics000000000000000", snippet: { title: "Specular Comics" } }] });
    if (u.host === "youtubeanalytics.googleapis.com") {
      const inRange = (d: string) => d >= u.searchParams.get("startDate")! && d <= u.searchParams.get("endDate")!;
      const metrics = u.searchParams.get("metrics")!.split(",");
      if (u.searchParams.get("dimensions") === "day") {
        const rows = [[day5, 5_000, 40, 4, 12.5], [day4, 6_000, 50, 5, 15]].filter((r) => inRange(String(r[0]))).map((r) => r.slice(0, 1 + metrics.length));
        return json({ columnHeaders: [{ name: "day" }, ...metrics.map((name) => ({ name }))], rows });
      }
      const rows = [[day5, "VIDEO_ON_DEMAND", 3_000, 11], [day5, "SHORTS", 2_000, 1.5], [day4, "VIDEO_ON_DEMAND", 4_000, 13.5], [day4, "SHORTS", 2_000, 1.5]].filter((r) => inRange(String(r[0])));
      return json({ columnHeaders: [{ name: "day" }, { name: "creatorContentType" }, ...metrics.map((name) => ({ name }))], rows });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  try {
    const answer = await app.inject({ method: "GET", url: `/settings/network/analytics/callback?code=good&state=${encodeURIComponent(to.searchParams.get("state")!)}`, headers: { cookie: `${cookie}; nt_oauth=${stateCookie}` } });
    t("…Google's answer: the channel is connected", [/saved=/.test(String(answer.headers.location)), (new URL(String(answer.headers.location), "http://x").searchParams.get("saved") ?? "").includes("Connected Specular Comics")], [true, true]);
    for (let i = 0; i < 100 && !(await pool.query("SELECT synced_at FROM network_analytics_links WHERE synced_at IS NOT NULL")).rows.length; i++) await new Promise((r) => setTimeout(r, 50));
  } finally {
    globalThis.fetch = realFetch;
  }
  const link = (await pool.query("SELECT refresh_token, to_char(synced_through, 'YYYY-MM-DD') AS through, revenue, backfilled, error FROM network_analytics_links")).rows[0];
  t("…its history read: through the last day YouTube had, revenue included, lasting access sealed", [link?.through, link?.revenue, link?.backfilled, link?.error, String(link?.refresh_token).includes("r1-secret"), googleCalls.filter((c) => c.startsWith("youtubeanalytics")).length], [day4, true, true, null, false, 14]);
  const ytPage = await app.inject({ method: "GET", url: `/network?ch=${comics.id}&range=7d`, headers: { cookie } });
  const ytShorts = await app.inject({ method: "GET", url: `/network?ch=${comics.id}&range=7d&fmt=short`, headers: { cookie } });
  t("…Network Overview: YouTube's views (11.0K), revenue ($27.50, shown $28) and subscribers (+81), marked as from YouTube Analytics", [ytPage.body.includes("11.0K"), ytPage.body.includes(">$28<"), ytPage.body.includes("+81"), ytPage.body.includes("from YouTube Analytics")], [true, true, true, true]);
  t("…and Shorts alone: YouTube's 4,000 views and $3.00", [ytShorts.body.includes("4,000"), ytShorts.body.includes(">$3.00<")], [true, true]);
  const connectedPage = await app.inject({ method: "GET", url: "/settings/network", headers: { cookie } });
  t("…Settings shows it connected, with Read again and Disconnect", [connectedPage.body.includes("connected"), connectedPage.body.includes("Read again"), connectedPage.body.includes("/disconnect")], [true, true, true]);
  await post("/settings/network/analytics/UCcomics000000000000000/disconnect", {});
  t("…Disconnect takes the access and its figures away", [(await pool.query("SELECT (SELECT count(*) FROM network_analytics_links)::int + (SELECT count(*) FROM network_analytics_days)::int AS n")).rows[0].n], [0]);

  // Divisions: a new one, a channel moved into it, and the page filtered to it.
  await post("/settings/network/divisions/add", { name: "Anime <Group>", colour: "#123456" });
  const divId = String((await pool.query("SELECT id FROM network_divisions WHERE name = 'Anime <Group>'")).rows[0]?.id ?? "");
  const form: Record<string, string> = {};
  for (const c of await listNetChannels()) { form[`div_${c.id}`] = c.name === "Specular Anime" ? divId : c.divisionId ?? ""; if (c.active) form[`on_${c.id}`] = "1"; }
  await post("/settings/network/channels", form);
  const byDiv = await app.inject({ method: "GET", url: `/network?div=${divId}&range=today`, headers: { cookie } });
  t("a division made in Settings filters the page, its name escaped", [byDiv.statusCode, byDiv.body.includes("Anime &lt;Group&gt;"), byDiv.body.includes("Anime <Group>"), byDiv.body.includes("$8.86")], [200, true, false, true]);
  const blocked = await post(`/settings/network/divisions/${divId}/delete`, {});
  t("…and it can't be deleted while a channel is in it", /error=/.test(blocked.location ?? ""), true);

  // Exports: every kind, with the method stated.
  const kinds = ["channels", "divisions", "daily", "revenue", "uploads"];
  const csvs = await Promise.all(kinds.map((k) => app.inject({ method: "GET", url: `/network/export.csv?ch=${anime.id}&range=today&kind=${k}`, headers: { cookie } })));
  t("CSV exports: each kind downloads, saying it's estimated and for which period", csvs.map((r) => [r.statusCode, String(r.headers["content-type"]).startsWith("text/csv"), r.body.includes("ESTIMATED"), r.body.includes(today)]), kinds.map(() => [200, true, true, true]));
  t("…the revenue export carries the day's estimate", csvs[3]!.body.includes("8.86"), true);
}

// ── Even out uploads: each channel on its frequency from its last upload, with Undo ──
{
  const { saveRecord, setUploaded } = await import("../src/db/records.js");
  const { derive, instantIn } = await import("../src/parse/derive.js");
  const { everyFor } = await import("../src/web/targets.js");
  const mk = async (code: string, air: string) => {
    const record = derive({
      kind: "assignment", code, title: `Even ${code}`, category: "stories", channel: "Specular Manga", tag: null, air_date: air, stage: "script",
      word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
    } as never, "", new Date());
    return Number(await saveRecord(record, { messageId: `even-${code}`, channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
  };
  // Manga posted yesterday; its next two sit off its frequency (Stories: every 4 days).
  const up = await mk("EV-0", shiftDate(today, -1));
  await setUploaded(up, true);
  const ids = [await mk("EV-1", shiftDate(today, 9)), await mk("EV-2", shiftDate(today, 11))];
  const state = async () => (await pool.query(
    `SELECT to_char(air_date, 'YYYY-MM-DD') AS air, to_char(vo_due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD') AS vo FROM records WHERE id = ANY($1::bigint[]) ORDER BY id`, [ids],
  )).rows as Array<{ air: string; vo: string }>;
  const before = await state();
  const every = everyFor("Specular Manga")!;
  const calendar = await app.inject({ method: "GET", url: "/calendar", headers: { cookie } });
  const preview = await app.inject({ method: "GET", url: "/calendar/even", headers: { cookie } });
  const unconfirmed = await post("/calendar/even", {});
  t("Even out uploads: on the calendar, the preview lists the moves and changes nothing; without the box ticked, nothing happens", [
    calendar.body.includes('href="/calendar/even"'), preview.statusCode, preview.body.includes("EV-1 · Even EV-1"), unconfirmed.status, JSON.stringify(await state()) === JSON.stringify(before),
  ], [true, 200, true, 302, true]);
  await post("/calendar/even", { confirm: "1" });
  const after = await state();
  // A frequency after yesterday's is nearer than five days, so the next goes five days out, the one after a frequency on.
  const first = shiftDate(today, Math.max(every - 1, 5));
  const voOf = (air: string) => (shiftDate(air, -6) < today ? today : shiftDate(air, -6));
  t("…applied: the next upload a frequency on from the last (never nearer than five days), the one after a frequency later; a VO that would be past is due today", [after.map((r) => r.air), after.map((r) => r.vo)], [
    [first, shiftDate(first, every)], [voOf(first), voOf(shiftDate(first, every))],
  ]);
  const page = await app.inject({ method: "GET", url: "/calendar/even", headers: { cookie } });
  t("…and Undo is offered", page.body.includes('action="/calendar/even/undo"'), true);
  await post("/calendar/even/undo", {});
  t("…Undo puts every upload and deadline back", JSON.stringify(await state()), JSON.stringify(before));

  // Even out deadlines: a VO set due far earlier than its upload needs goes to six days before it.
  await pool.query(`UPDATE records SET vo_due = $2, vo_source = 'stated' WHERE id = $1`, [ids[0], instantIn(shiftDate(today, 1), "18:00", ORG_TZ)]);
  const dueBefore = await state();
  const duePage = await app.inject({ method: "GET", url: "/calendar/even-deadlines?per=15", headers: { cookie } });
  const dueUnconfirmed = await post("/calendar/even-deadlines", { per: "15" });
  t("Even out deadlines: on the calendar and Future reset, the preview lists the VO and changes nothing; without the box ticked, nothing happens", [
    calendar.body.includes('href="/calendar/even-deadlines"'), (await app.inject({ method: "GET", url: "/calendar/reset", headers: { cookie } })).body.includes('href="/calendar/even-deadlines"'),
    duePage.statusCode, duePage.body.includes("Even EV-1"), dueUnconfirmed.status, JSON.stringify(await state()) === JSON.stringify(dueBefore),
  ], [true, true, 200, true, 302, true]);
  await post("/calendar/even-deadlines", { per: "15", confirm: "1" });
  const dueAfter = await state();
  t("…applied: the VO is due six days before its upload, the upload stays", [dueAfter[0]!.vo, dueAfter[0]!.air], [shiftDate(dueBefore[0]!.air, -6), dueBefore[0]!.air]);
  t("…and Undo is offered, and puts it back", [(await app.inject({ method: "GET", url: "/calendar/even-deadlines", headers: { cookie } })).body.includes('action="/calendar/even-deadlines/undo"'), (await post("/calendar/even-deadlines/undo", {})).status, JSON.stringify(await state())], [true, 302, JSON.stringify(dueBefore)]);
}

// ── A day off takes its recurring work along; a day opened ahead joins My Day ──
{
  const { workdayOf } = await import("../src/web/work.js");
  const { getDayEnd } = await import("../src/db/timers.js");
  const { instantIn } = await import("../src/parse/derive.js");
  const off = shiftDate(today, 9);
  const category = (await pool.query("SELECT category FROM tasks LIMIT 1")).rows[0]?.category ?? "other";
  const task = Number((await pool.query(
    "INSERT INTO tasks (title, body, category, priority, due, repeat) VALUES ('Weekly report', '', $1, 'normal', $2, 'weekly') RETURNING id",
    [category, instantIn(off, "10:00", ORG_TZ)],
  )).rows[0].id);
  const taskDay = async () => (await pool.query(`SELECT to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD HH24:MI') AS due, to_char(off_day, 'YYYY-MM-DD') AS off FROM tasks WHERE id = $1`, [task])).rows[0];
  const dayNow = workdayOf(new Date(), await getDayEnd()).day;
  const batches = async () => (await pool.query(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE work_day = $2::date)::int AS ahead FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date AND status = 'open'`, [off, dayNow],
  )).rows[0];
  await post("/days-off", { date: off });
  const marked = { batches: await batches(), task: await taskDay() };
  t("Day off: its daily batches are opened and put straight on today's My Day; its repeating task comes to today too, same time", [
    marked.batches.n > 0, marked.batches.ahead === marked.batches.n, marked.task.due.startsWith(dayNow), marked.task.due.endsWith("10:00"), marked.task.off,
  ], [true, true, true, true, off]);
  const grouped = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("…in My Day it's one group for the day, saying it's a day off, its tasks a checklist", [grouped.body.includes('class="mdahd"'), grouped.body.includes('class="mdahdoff">Day off'), grouped.body.includes('class="mdtk')], [true, true, true]);
  await post(`/days-off/${off}`, { on: "0" });
  const back = { batches: (await pool.query(`SELECT count(*) FILTER (WHERE work_day IS NOT NULL)::int AS n FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date`, [off])).rows[0].n, task: await taskDay() };
  t("…made a working day again: the batches are back on their own day, the task due when it was", [back.batches, back.task], [0, { due: `${off} 10:00`, off: null }]);
  await pool.query("DELETE FROM tasks WHERE id = $1", [task]);

  // Every repeating task that falls on a day off comes ahead too, not just one whose next occurrence is that day.
  const dailyTask = Number((await pool.query(
    "INSERT INTO tasks (title, body, category, priority, due, repeat) VALUES ('Post the community update', '', $1, 'normal', $2, 'daily') RETURNING id",
    [category, instantIn(shiftDate(off, -3), "11:00", ORG_TZ)],
  )).rows[0].id);
  const copyOf = async () => (await pool.query(`SELECT id, to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD HH24:MI') AS due, to_char(off_day, 'YYYY-MM-DD') AS off FROM tasks WHERE title = 'Post the community update' AND ahead_for = $1::date AND status = 'open'`, [off])).rows;
  await post("/days-off", { date: off });
  const made = await copyOf();
  t("Day off: a repeating task whose occurrence falls on it is opened for it and put on today's My Day, same time", [made.length, made[0]?.due.startsWith(dayNow), made[0]?.due.endsWith("11:00"), made[0]?.off], [1, true, true, off]);
  // Catching up: a batch and the task's copy that went missing are opened and spread again; what's spread stays.
  const { catchUpDaysOff } = await import("../src/web/routes/calendar.js");
  const oneBatch = (await pool.query(`SELECT id, channel FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date AND status = 'open' ORDER BY id LIMIT 2`, [off])).rows;
  const keptDay = (await pool.query("SELECT to_char(work_day, 'YYYY-MM-DD') AS d FROM records WHERE id = $1", [oneBatch[1].id])).rows[0].d;
  await pool.query("DELETE FROM records WHERE id = $1", [oneBatch[0].id]);
  await pool.query("DELETE FROM tasks WHERE id = $1", [made[0].id]);
  const added = await catchUpDaysOff();
  const reopened = (await pool.query(`SELECT to_char(work_day, 'YYYY-MM-DD') AS d FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date AND channel = $2 AND status = 'open'`, [off, oneBatch[0].channel])).rows[0];
  t("…catching up: a missing batch and repeating task are opened and done ahead; nothing already spread moves; running it again adds nothing", [
    added >= 2, reopened?.d === dayNow, (await copyOf())[0]?.due < off, (await pool.query("SELECT to_char(work_day, 'YYYY-MM-DD') AS d FROM records WHERE id = $1", [oneBatch[1].id])).rows[0].d === keptDay, await catchUpDaysOff(),
  ], [true, true, true, true, 0]);
  // A day off marked before recurring work went straight to My Day: what was spread before it comes onto My Day.
  const spreadOne = (await pool.query(`SELECT id FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date AND status = 'open' ORDER BY id DESC LIMIT 1`, [off])).rows[0].id;
  await pool.query("UPDATE records SET work_day = $2::date WHERE id = $1", [spreadOne, shiftDate(off, -1)]);
  await catchUpDaysOff();
  t("…recurring work a day off spread over the days before it (as it used to) is brought onto My Day", (await pool.query("SELECT to_char(work_day, 'YYYY-MM-DD') AS d FROM records WHERE id = $1", [spreadOne])).rows[0].d, dayNow);
  await post(`/days-off/${off}`, { on: "0" });
  t("…made a working day again, the copy made for it goes (the chain brings the day's own)", (await copyOf()).length, 0);
  await pool.query("DELETE FROM tasks WHERE id = $1", [dailyTask]);

  // Opening a day ahead on Recurring puts its batches in today's My Day.
  const ahead = shiftDate(today, 12);
  await post("/recurring/ahead", { day: ahead });
  const myDay = workdayOf(new Date(), await getDayEnd()).day;
  const brought = (await pool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE work_day = $2::date)::int AS today FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date`, [ahead, myDay])).rows[0];
  const page = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  // The day itself, not just its weekday: a day off a week away has the same weekday.
  const label = `${new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(new Date(`${ahead}T12:00:00Z`))} ${Number(ahead.slice(5, 7))}/${Number(ahead.slice(8, 10))}`;
  t("Recurring: a day opened ahead joins today's My Day as new batches, saying whose day they are", [brought.n > 0, brought.today === brought.n, page.body.includes(`ahead, for ${label}`)], [true, true, true]);

  const { repeatTask } = await import("../src/db/tasks.js");
  const repeatTaskOf = repeatTask;
  // Today's daily task finished, so tomorrow's is open: opening tomorrow brings that one to today, and it repeats from tomorrow.
  const head = Number((await pool.query(
    "INSERT INTO tasks (title, body, category, priority, due, repeat) VALUES ('Check the analytics', '', $1, 'normal', $2, 'daily') RETURNING id",
    [category, instantIn(shiftDate(myDay, 1), "09:30", ORG_TZ)],
  )).rows[0].id);
  await post("/recurring/ahead", { day: shiftDate(myDay, 1) });
  const moved = (await pool.query(`SELECT to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD HH24:MI') AS due, to_char(ahead_for, 'YYYY-MM-DD') AS ahead, repeat FROM tasks WHERE id = $1`, [head])).rows[0];
  const copies = (await pool.query(`SELECT count(*)::int AS n FROM tasks WHERE title = 'Check the analytics'`)).rows[0].n;
  const shown = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  await post("/recurring/close", { day: shiftDate(myDay, 1) });
  const putBack = (await pool.query(`SELECT to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD HH24:MI') AS due, ahead_for FROM tasks WHERE id = $1`, [head])).rows[0];
  await post("/recurring/ahead", { day: shiftDate(myDay, 1) });
  const nextHead = await repeatTaskOf(head, myDay);
  const nextDue = (await pool.query(`SELECT to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD HH24:MI') AS d FROM tasks WHERE id = $1`, [nextHead])).rows[0].d;
  t("Recurring: a repeating task finished today, then tomorrow opened: tomorrow's comes to today's My Day (no copy), closing puts it back, and it repeats from tomorrow", [
    moved, copies, shown.body.includes("Check the analytics"), putBack, nextDue,
  ], [{ due: `${myDay} 09:30`, ahead: shiftDate(myDay, 1), repeat: "daily" }, 1, true, { due: `${shiftDate(myDay, 1)} 09:30`, ahead_for: null }, `${shiftDate(myDay, 2)} 09:30`]);
  await pool.query("DELETE FROM tasks WHERE title = 'Check the analytics'");

  // A repeating task that falls on a day opened ahead gets that day's occurrence now; its own repeat skips that day.

  const tomorrowMine = shiftDate(myDay, 1), later = shiftDate(myDay, 2);
  const daily = Number((await pool.query(
    "INSERT INTO tasks (title, body, category, priority, due, repeat) VALUES ('Post the community tab', '', $1, 'normal', $2, 'daily') RETURNING id",
    [category, instantIn(tomorrowMine, "10:00", ORG_TZ)],
  )).rows[0].id);
  await post("/recurring/ahead", { day: later });
  const copy = (await pool.query(`SELECT id, to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD HH24:MI') AS due, repeat FROM tasks WHERE title = 'Post the community tab' AND ahead_for = $1::date`, [later])).rows;
  await post("/recurring/ahead", { day: later });
  const twice = (await pool.query(`SELECT count(*)::int AS n FROM tasks WHERE title = 'Post the community tab' AND ahead_for = $1::date`, [later])).rows[0].n;
  const withTask = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  const nextId = await repeatTask(daily, myDay);
  const next = (await pool.query(`SELECT to_char(due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD') AS d FROM tasks WHERE id = $1`, [nextId])).rows[0].d;
  t("Recurring: a repeating task on a day opened ahead gets that day's occurrence today, once; its repeat then skips that day", [
    copy.length, copy[0]?.due, copy[0]?.repeat ?? null, twice, withTask.body.includes("Post the community tab"), next,
  ], [1, `${myDay} 10:00`, null, 1, true, shiftDate(later, 1)]);
  await post("/recurring/close", { day: later });
  t("…closing the day takes its task opened ahead away too", (await pool.query(`SELECT count(*)::int AS n FROM tasks WHERE ahead_for = $1::date AND status = 'open'`, [later])).rows[0].n, 0);
  await pool.query("DELETE FROM tasks WHERE title = 'Post the community tab'");

  // Getting ahead on a VO: added to today's My Day, and back off it.
  const { saveRecord: saveVo } = await import("../src/db/records.js");
  const { derive: deriveVo } = await import("../src/parse/derive.js");
  const voId = Number(await saveVo(deriveVo({
    kind: "assignment", code: "AHEAD-1", title: "What If Thor Was In Bleach?", category: "stories", channel: "Specular Verse", tag: null, air_date: shiftDate(myDay, 12), stage: "script",
    word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
  } as never, "", new Date()), { messageId: "ahead-vo-1", channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" }));
  const workDayOf = async () => (await pool.query(`SELECT to_char(work_day, 'YYYY-MM-DD') AS d FROM records WHERE id = $1`, [voId])).rows[0].d;
  const beforeAdd = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  await post("/my-day/ahead", { id: String(voId), back: "/my-day" });
  const addedDay = await workDayOf();
  const addedPage = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  await post("/my-day/ahead", { id: String(voId), off: "1", back: "/my-day" });
  const offDay = await workDayOf();
  await post("/my-day/ahead-vos", { n: "1" });
  const someAdded = (await pool.query(`SELECT count(*)::int AS n FROM records WHERE work_day = $1::date AND batch_no IS NULL AND category IN ('stories', 'movies')`, [myDay])).rows[0].n;
  t("My Day: + adds a VO not due yet to today's list, ↩ takes it back off; Add the next 1 adds one", [
    beforeAdd.body.includes('class="wbtn add"'), addedDay, addedPage.body.includes('name="off" value="1"'), offDay, someAdded,
  ], [true, myDay, true, null, 1]);
  await pool.query("UPDATE records SET work_day = NULL WHERE batch_no IS NULL");

  // Each group ungroups on its own; a day opened ahead can be closed again, and leaves My Day.
  const key = `bits-${ahead.replace(/-/g, "")}`;
  const split = await app.inject({ method: "POST", url: "/my-day/explode", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: `group=${key}&on=1` });
  const junk = await app.inject({ method: "POST", url: "/my-day/explode", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: "group=<x>&on=1" });
  const rec = await app.inject({ method: "GET", url: `/recurring?day=${ahead}`, headers: { cookie } });
  await post("/recurring/close", { day: ahead });
  const closed = (await pool.query(`SELECT count(*)::int AS n FROM records WHERE batch_no IS NOT NULL AND air_date = $1::date`, [ahead])).rows[0].n;
  const after = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("…a group ungroups on its own (nothing else gets in the cookie); Close this day takes its batches away, and out of My Day", [
    String(split.headers["set-cookie"]).includes(`myday_explode=${key}`), String(junk.headers["set-cookie"]).includes("myday_explode=;"), rec.body.includes('action="/recurring/close"'), closed, after.body.includes(`ahead, for ${label}`),
  ], [true, true, true, 0, false]);
}

// ── Narration: the set-up, whose VO each video is, and nothing else touched ──
// Videos on a personal channel (Studios), the Battles video that stays Ash's
// by name, a Comics VO not started and one with time tracked, a Comics VO
// already done, and a Movies VO. Before the set-up every VO is Ash's; the
// set-up changes no video's record, and running it again changes nothing.
{
  const { loadWork } = await import("../src/web/shell.js");
  const { getRecord } = await import("../src/db/records.js");
  const { applySetup, previewSetup, setChannelMode, setOverride, narrationCounts, listChannelNarration } = await import("../src/db/narration.js");
  const { voOwnerOf } = await import("../src/narration/rules.js");
  const { renameChannel } = await import("../src/db/channelsettings.js");
  const { CHANNELS } = await import("../src/catalog.js");
  const file = async (code: string, title: string, channel: string, category: string, days: number) =>
    Number(await saveRecord(derive({
      kind: "assignment", code, title, category, channel, tag: null, air_date: shiftDate(today, days), stage: "script", word_count: 3000,
      assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
    } as never, title, new Date()), { messageId: `narr-${code}`, channelId: "c", guildId: null, author: "ash", url: "", raw: title, parsedBy: "pattern" }));
  const studios = await file("N-1", "What If Spider-Man Was In Jujutsu Kaisen?", "Specular Studios", "stories", 9);
  const doom = await file("N-2", "What If Doctor Doom Fought The Viltrumites?", "Specular Battles", "stories", 4);
  const fresh = await file("N-3", "What If Venom Joined The Avengers?", "Specular Comics", "stories", 12);
  const started = await file("N-4", "What If Hulk Lost His Powers?", "Specular Comics", "stories", 8);
  const finished = await file("N-5", "What If Thor Was Unworthy?", "Specular Comics", "stories", 2);
  const movie = await file("N-6", "Specular Movie Night", "Specular", "movies", 5);
  const soon = await file("N-7", "What If Kakashi Trained Naruto Alone?", "Specular Manga", "stories", 6);
  await pool.query("UPDATE records SET status = 'done', done_at = now() WHERE id = $1", [finished]);
  await pool.query("INSERT INTO time_entries (record_id, started_at, ended_at) VALUES ($1, now() - interval '50 minutes', now() - interval '30 minutes')", [started]);
  // The Doom video is half recorded (its tracked recording kept): the set-up keeps it by name, not by tracked time.
  await pool.query("INSERT INTO time_entries (record_id, started_at, ended_at) VALUES ($1, now() - interval '3 hours', now() - interval '2 hours')", [doom]);
  const law = await file("N-9", "Every Law Of The Multiverse, Explained", "Specular Law", "stories", 7);
  const owner = async (id: number) => (await getRecord(id))?.voOwner ?? null;
  const mine = async () => new Set((await loadWork()).items.map((i) => i.id));

  const before = await mine();
  t("Narration: before the set-up every Stories VO is yours, as always (Movies isn't touched)", [
    await owner(studios), await owner(doom), await owner(fresh), await owner(started), await owner(finished), await owner(movie), [studios, doom, fresh, started, soon].every((id) => before.has(id)),
  ], ["ash", "ash", "ash", "ash", "ash", null, true]);

  // Specular Piece: added on the board under another name and renamed since — found by its earlier name, not duplicated.
  await post("/settings/channels/add", { name: "Specular One Piece", category: "stories", colour: "#AA3344" });
  const pieceId = CHANNELS.find((c) => c.name === "Specular One Piece")!.id;
  await renameChannel(pieceId, "Specular Piece Stories");
  const piece = await file("N-8", "What If Luffy Ate Two Devil Fruits?", "Specular Piece Stories", "stories", 10);

  const preview = await previewSetup();
  const actionOf = (id: number) => preview.rows.find((r) => r.video.id === id)?.action ?? "not listed";
  t("…the preview: the plan's channels (Piece found under its new name), Doom kept, started kept, the rest to narrators — and nothing changed yet", [
    preview.personal.map((c) => c.id), preview.delegate.length, preview.piece.map((c) => c.name), actionOf(doom), actionOf(started), actionOf(fresh), actionOf(studios), actionOf(finished), actionOf(piece),
    (await pool.query("SELECT count(*)::int AS n FROM channel_narration")).rows[0].n,
  ], [["studios", "anime", "fnaf"], 10, ["Specular Piece Stories"], "exception", "started", "delegate", "not listed", "not listed", "delegate", 0]);
  const pageRes = await app.inject({ method: "GET", url: "/narration/setup", headers: { cookie } });
  t("…the preview page opens, and says nothing changes until it's confirmed", [pageRes.statusCode, pageRes.body.includes("Nothing changes until you press"), pageRes.body.includes("What If Doctor Doom Fought The Viltrumites?")], [200, true, true]);

  const recordsBefore = JSON.stringify((await pool.query("SELECT * FROM records ORDER BY id")).rows);
  const timeBefore = JSON.stringify((await pool.query("SELECT * FROM time_entries ORDER BY id")).rows);
  await post("/narration/setup", {});
  const recordsAfter = JSON.stringify((await pool.query("SELECT * FROM records ORDER BY id")).rows);
  t("…set up: no video's record or tracked time changed at all", [recordsAfter === recordsBefore, JSON.stringify((await pool.query("SELECT * FROM time_entries ORDER BY id")).rows) === timeBefore], [true, true]);
  const after = await mine();
  const modesNow = await listChannelNarration();
  t("…your long-term plan: Studios, Anime and FNAF personal; the ten delegated; Doom yours with its tracked hour kept; Specular Law untouched", [
    ["Specular Studios", "Specular Anime", "Specular FNAF"].map((c) => modesNow.get(c)?.mode),
    ["Specular Comics", "Specular Animation", "Specular Manga", "Specular Force", "Specular Verse", "Specular Horror", "Specular YOU", "Specular Battles", "Specular Survives", "Specular Piece Stories"].every((c) => modesNow.get(c)?.mode === "delegated"),
    modesNow.has("Specular Law"), await owner(law), await owner(doom),
    Number((await pool.query("SELECT COALESCE(sum(extract(epoch from ended_at - started_at)), 0) AS s FROM time_entries WHERE record_id = $1", [doom])).rows[0].s) >= 3600,
  ], [["personal", "personal", "personal"], true, false, "ash", "ash", true]);
  t("…Studios and Doom stay yours, the started Comics VO stays yours, the fresh one and Piece's go to the narrators; done stays yours; Movies untouched", [
    await owner(studios), await owner(doom), await owner(started), await owner(fresh), await owner(piece), await owner(finished), await owner(movie),
    [studios, doom, started].every((id) => after.has(id)), [fresh, piece, soon].some((id) => after.has(id)),
  ], ["ash", "ash", "ash", "narrator", "narrator", "ash", null, true, false]);

  // The database's rule and the code's agree on every Stories video on the board.
  const modes = await listChannelNarration();
  const { rows: all } = await pool.query("SELECT r.id, a.override, a.narrator_id FROM records r LEFT JOIN vo_assignments a ON a.record_id = r.id");
  const disagree: number[] = [];
  for (const row of all) {
    const r = (await getRecord(Number(row.id)))!;
    const ts = voOwnerOf(r, row.override || row.narrator_id ? { override: row.override, narratorId: row.narrator_id === null ? null : Number(row.narrator_id) } : null, modes.get(r.channel ?? "")?.mode ?? null);
    if (ts !== r.voOwner) disagree.push(r.id);
  }
  t("…the database and the code decide whose VO it is the same way, for every video", disagree, []);

  const vo = await app.inject({ method: "GET", url: "/vo", headers: { cookie } });
  const narrationPage = await app.inject({ method: "GET", url: "/narration", headers: { cookie } });
  const counts = await narrationCounts();
  t("…the VO Queue drops the narrators' VOs; the Narration page lists them; every video got one line of history", [
    vo.body.includes("What If Venom Joined The Avengers?"), vo.body.includes("What If Doctor Doom Fought The Viltrumites?"),
    narrationPage.body.includes("What If Venom Joined The Avengers?"), narrationPage.body.includes("Set up on"), counts.unassigned >= 3,
    (await pool.query("SELECT count(*)::int AS n FROM vo_events WHERE kind = 'setup' AND record_id = ANY($1::bigint[])", [[doom, started, fresh, piece]])).rows[0].n,
  ], [false, true, true, true, true, 4]);

  const snapshot = async () => JSON.stringify((await pool.query(
    `SELECT (SELECT json_agg(x ORDER BY x.channel) FROM channel_narration x) AS c, (SELECT json_agg(y ORDER BY y.record_id) FROM vo_assignments y) AS a, (SELECT count(*) FROM vo_events) AS e`,
  )).rows[0]);
  const once = await snapshot();
  await applySetup({ handOff: new Set() });
  t("…running the set-up again changes nothing", [await snapshot() === once, JSON.stringify((await pool.query("SELECT * FROM records ORDER BY id")).rows) === recordsAfter], [true, true]);

  // One video against its channel, either way, and back.
  await setOverride(fresh, "personal");
  const pulled = await mine();
  await post(`/narration/video/${fresh}/owner`, { owner: "channel", back: "/narration" });
  t("Narration: one video set to you comes into My Day; following its channel again sends it back", [pulled.has(fresh), await owner(fresh), (await mine()).has(fresh)], [true, "narrator", false]);
  await setOverride(studios, "delegated");
  t("…and a video on a personal channel can be given to the narrators", [await owner(studios), (await mine()).has(studios)], ["narrator", false]);
  await setOverride(studios, null);

  // ✓ on a narrator's VO never completes it; clearing one keeps it the narrators' in the history.
  const tick = await post("/timer/done", { id: String(fresh), back: "/my-day" });
  t("Narration: ✓ on a narrator's VO doesn't complete it — it goes to its page", [tick.location, (await getRecord(fresh))?.status], [`/r/${fresh}#narration`, "open"]);
  await post(`/r/${soon}/done`, {});
  t("…cleared by hand, a narrator's VO stays the narrators' (it isn't counted as yours)", [(await getRecord(soon))?.status, await owner(soon)], ["done", "narrator"]);
  await post(`/r/${soon}/open`, {});

  // A channel back to Personal brings its open VOs home; delegating again keeps what you've started.
  const back = await setChannelMode("Specular Comics", "personal");
  const home = await mine();
  await pool.query("INSERT INTO time_entries (record_id, started_at, ended_at) VALUES ($1, now() - interval '20 minutes', now() - interval '10 minutes')", [fresh]);
  const again = await setChannelMode("Specular Comics", "delegated");
  t("Narration: a channel set Personal brings its VOs back; delegating again keeps the one you've since started", [
    back.toAsh >= 1, home.has(fresh), again.kept.map((k) => k.id), await owner(fresh), await owner(started),
  ], [true, true, [fresh], "ash", "ash"]);

  // A rename takes the setting along.
  await renameChannel(CHANNELS.find((c) => c.name === "Specular Manga")!.id, "Specular Manga Stories");
  t("…a renamed channel keeps its narration", [(await listChannelNarration()).get("Specular Manga Stories")?.mode, await owner(soon)], ["delegated", "narrator"]);
  await renameChannel(CHANNELS.find((c) => c.name === "Specular Manga Stories")!.id, "Specular Manga");

  // Settings → Channels sets it too, and its page and the video's own page show it.
  const set = await post("/settings/colours", { [`nm_${CHANNELS.find((c) => c.name === "Specular Studios")!.id}`]: "delegated" });
  const studiosNow = await owner(studios);
  await post("/settings/colours", { [`nm_${CHANNELS.find((c) => c.name === "Specular Studios")!.id}`]: "personal" });
  const recPage = await app.inject({ method: "GET", url: `/r/${doom}`, headers: { cookie } });
  t("…Settings → Channels sets a channel's narration; a video's page shows whose VO it is and why", [
    set.location?.includes("chmsg="), studiosNow, await owner(studios), recPage.body.includes('id="narration"'), recPage.body.includes("Set to you by hand"),
  ], [true, "narrator", "ash", true, true]);
  t("every page opens with narration set up", await crawl(), []);
}

// ── Narration phases 2–3, end to end: a narrator, a channel activated, a VO through to paid and credited ──
const { CHANNELS: CHANNELS_E2E } = await import("../src/catalog.js");
{
  const { getRecord, setUploaded } = await import("../src/db/records.js");
  const { addPayModel } = await import("../src/db/finance.js");
  const { autoAssign, narrationCounts, listChannelNarration } = await import("../src/db/narration.js");
  const { everyFor } = await import("../src/web/targets.js");
  const file = async (code: string, title: string, channel: string, days: number) =>
    Number(await saveRecord(derive({
      kind: "assignment", code, title, category: "stories", channel, tag: null, air_date: shiftDate(today, days), stage: "script", word_count: 3000,
      assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
    } as never, title, new Date()), { messageId: `e2e-${code}`, channelId: "c", guildId: null, author: "ash", url: "", raw: title, parsedBy: "pattern" }));
  const state = async (id: number) => (await pool.query("SELECT state, narrator_id, compensation_cents, expense_id FROM vo_assignments WHERE record_id = $1", [id])).rows[0] ?? null;
  const expenses = async (id: number) => (await pool.query("SELECT id, amount_cents, status, person_id, type FROM fin_expenses WHERE record_id = $1 ORDER BY id", [id])).rows;
  const loc = (r: { location?: string }) => decodeURIComponent((r.location ?? "").replace(/\+/g, " "));
  const horror = "Specular Horror";
  const v1 = await file("E-1", "What If Freddy Krueger Met Pennywise?", horror, 10);
  const v2 = await file("E-2", "What If Jason Joined The Avengers?", horror, 14);

  // A narrator: added from the Narration page (a new person on Finance's People list), paid $25 a video there.
  const added = await post("/narration/narrators", { name: "Nia Narrator" });
  const nia = Number((added.location ?? "").split("/").pop());
  await addPayModel(nia, "per_video", { rate: 2500 }, shiftDate(today, -1), "");
  const person = (await pool.query("SELECT name, role, active FROM fin_people WHERE id = $1", [nia])).rows[0];
  t("Narration e2e: a narrator added on the Narration page is a person on Finance's People list, with a profile", [Number.isInteger(nia) && nia > 0, person?.role, person?.active, (await pool.query("SELECT stage FROM narrator_profiles WHERE person_id = $1", [nia])).rows[0]?.stage], [true, "Narrator", true, "candidate"]);

  // Their channel: Horror (delegated by the set-up). Not confirmed yet, so activating is refused and nothing is given out.
  const hid = CHANNELS_E2E.find((c) => c.name === horror)!.id;
  await post("/narration/channel/narrators", { channel: hid, primary: String(nia), backup: "" });
  const early = await post("/narration/channel/activate", { channel: hid, on: "1", confirm: "1" });
  await autoAssign();
  t("…a channel's narrator who isn't confirmed (an Active narrator) can't be activated, and gets nothing by themselves", [loc(early).includes("isn't confirmed yet"), (await state(v1))?.narrator_id ?? null], [true, null]);

  // Confirmed: stage Active narrator. Activating gives its waiting VOs to them (pay fixed at $25) and moves it to every 4 days, with Undo.
  await post(`/narration/narrators/${nia}`, { stage: "active", contact: "nia@example.com", credit: "@nianarrates", turnaround: "3", availability: "weekdays" });
  // Committed work keeps its day: one VO given to Nia by hand before activation, and one of yours on the channel.
  const committedVo = await file("E-0", "What If Leatherface Met Jigsaw?", horror, 9);
  await post(`/narration/video/${committedVo}/assign`, { narrator: String(nia), back: "/narration" });
  const yours = await file("E-00", "What If Slender Man Was Real?", horror, 11);
  await post(`/narration/video/${yours}/owner`, { owner: "personal", back: "/narration" });
  const airOf = async (id: number) => (await pool.query("SELECT to_char(air_date, 'YYYY-MM-DD') AS d, vo_due FROM records WHERE id = $1", [id])).rows[0];
  const [committedBefore, yoursBefore] = [await airOf(committedVo), await airOf(yours)];
  const airsBefore = (await pool.query("SELECT id, to_char(air_date, 'YYYY-MM-DD') AS air FROM records WHERE channel = $1 AND status = 'open' AND batch_no IS NULL ORDER BY id", [horror])).rows;
  const preview = await app.inject({ method: "GET", url: `/narration/channel/${hid}/activate`, headers: { cookie } });
  const unticked = await post("/narration/channel/activate", { channel: hid, on: "1" });
  const airsPreviewed = (await pool.query("SELECT id, to_char(air_date, 'YYYY-MM-DD') AS air FROM records WHERE channel = $1 AND status = 'open' AND batch_no IS NULL ORDER BY id", [horror])).rows;
  t("…activating starts with a preview of what's given out, what moves and what keeps its day; it changes nothing until ticked", [
    preview.statusCode, preview.body.includes("What activating does"), preview.body.includes("keeps its day — Nia Narrator has it"), preview.body.includes("keeps its day — your VO"),
    unticked.location, JSON.stringify(airsPreviewed) === JSON.stringify(airsBefore), (await state(v1))?.narrator_id ?? null,
  ], [200, true, true, true, `/narration/channel/${hid}/activate`, true, null]);
  const activated = await post("/narration/channel/activate", { channel: hid, on: "1", confirm: "1" });
  const token = new URL(activated.location ?? "/", "http://x").searchParams.get("undo") ?? "";
  const s1 = await state(v1);
  t("…activated: its waiting VOs go to the narrator with their pay fixed, the channel posts every 4 days, and its upcoming uploads moved with an Undo", [
    s1?.state, Number(s1?.narrator_id), Number(s1?.compensation_cents), Number((await state(v2))?.narrator_id), everyFor(horror), (await listChannelNarration()).get(horror)?.activatedAt instanceof Date, token.length,
  ], ["assigned", nia, 2500, nia, 4, true, 36]);
  t("…committed work kept its day and deadline: the VO already given out, and yours", [
    JSON.stringify(await airOf(committedVo)) === JSON.stringify(committedBefore), JSON.stringify(await airOf(yours)) === JSON.stringify(yoursBefore),
  ], [true, true]);
  await post("/moves/undo", { token });
  const airsUndone = (await pool.query("SELECT id, to_char(air_date, 'YYYY-MM-DD') AS air FROM records WHERE channel = $1 AND status = 'open' AND batch_no IS NULL ORDER BY id", [horror])).rows;
  t("…Undo puts the respaced uploads back", JSON.stringify(airsUndone), JSON.stringify(airsBefore));

  // A new video on the activated channel reaches its narrator by itself (the job), never one on a channel that isn't activated.
  const v3 = await file("E-3", "What If Michael Myers Was In Stranger Things?", horror, 20);
  const other = await file("E-4", "What If Sonic Met Mario?", "Specular Verse", 15);
  const given = await autoAssign();
  t("…a new video on the activated channel goes to its narrator by itself; one on a channel not activated waits", [given >= 1, Number((await state(v3))?.narrator_id), (await state(other))?.narrator_id ?? null], [true, nia, null]);

  // The VO, step by step: script approved for recording, submitted, sent back, resubmitted.
  await post(`/narration/video/${v1}/script`, { on: "1", back: `/r/${v1}` });
  const afterScript = (await state(v1))?.state;
  const early2 = await post(`/narration/video/${v2}/approve`, { back: `/r/${v2}` });
  await post(`/narration/video/${v1}/submit`, { url: "https://example.com/nia/freddy.wav", back: `/r/${v1}` });
  const myDay = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  const counts = await narrationCounts();
  t("…script approved → recording; nothing can be approved before it's submitted; submitted shows in My Day's To review with Listen and Approve", [
    afterScript, loc(early2).includes("can't be done now"), (await state(v1))?.state, myDay.body.includes('id="review"'), myDay.body.includes("What If Freddy Krueger Met Pennywise?"),
    myDay.body.includes("https://example.com/nia/freddy.wav"), counts.review,
  ], ["recording", true, "submitted", true, true, true, 1]);
  await post(`/narration/video/${v1}/revisions`, { notes: "Slower on the intro, please.", back: `/r/${v1}` });
  const rev = await state(v1);
  await post(`/narration/video/${v1}/submit`, { url: "https://example.com/nia/freddy-v2.wav", back: `/r/${v1}` });
  t("…revisions send it back with notes; it's resubmitted", [rev?.state, (await state(v1))?.state], ["revisions", "submitted"]);

  // Approved: one expense, $25 to Nia on the video, and the video's VO done. Undo removes an unpaid expense; approving again makes one.
  await post(`/narration/video/${v1}/approve`, { back: `/r/${v1}` });
  const e1 = await expenses(v1);
  const twice = await post(`/narration/video/${v1}/approve`, { back: `/r/${v1}` });
  t("…approved: the video's VO is done and exactly one contractor expense of $25 goes to the narrator; approving again is refused", [
    (await state(v1))?.state, (await getRecord(v1))?.status, e1.length, Number(e1[0]?.amount_cents), Number(e1[0]?.person_id), e1[0]?.type, e1[0]?.status, loc(twice).includes("can't be done now"), (await expenses(v1)).length,
  ], ["approved", "done", 1, 2500, nia, "contractor", "unpaid", true, 1]);
  await post(`/narration/video/${v1}/unapprove`, { back: `/r/${v1}` });
  const undone = { state: (await state(v1))?.state, status: (await getRecord(v1))?.status, n: (await expenses(v1)).length };
  await post(`/narration/video/${v1}/approve`, { back: `/r/${v1}` });
  const again = await expenses(v1);
  await pool.query("UPDATE fin_expenses SET status = 'paid', paid_on = CURRENT_DATE WHERE id = $1", [again[0].id]);
  await post(`/narration/video/${v1}/unapprove`, { back: `/r/${v1}` });
  const kept = await expenses(v1);
  await post(`/narration/video/${v1}/approve`, { back: `/r/${v1}` });
  const final = await expenses(v1);
  t("…undo, approve, pay, undo, approve again: never more than one expense, and a paid one is kept and reused", [
    undone, again.length, kept.length, kept[0]?.status, final.length, final[0]?.id === again[0]?.id, Number((await state(v1))?.expense_id) === Number(final[0]?.id),
  ], [{ state: "submitted", status: "open", n: 0 }, 1, 1, "paid", 1, true, true]);

  // A VO with no pay worked out needs an amount typed; a typed amount is what's paid.
  await pool.query("UPDATE vo_assignments SET compensation_cents = NULL WHERE record_id = $1", [v2]);
  await post(`/narration/video/${v2}/submit`, { url: "", back: `/r/${v2}` });
  const noPay = await post(`/narration/video/${v2}/approve`, { back: `/r/${v2}` });
  await post(`/narration/video/${v2}/approve`, { amount: "30", back: `/r/${v2}` });
  t("…with no pay worked out, approving asks for an amount; the amount typed is the expense", [loc(noPay).includes("Enter what it pays"), (await expenses(v2)).map((e) => Number(e.amount_cents))], [true, [3000]]);

  // The pinned comment: once the video's up, it's on the checklist with the narrator's credit; ticked, it's off.
  await setUploaded(v1, true);
  const narr = await app.inject({ method: "GET", url: "/narration", headers: { cookie } });
  // The comment's wording is one template for every narrated video, edited on the Narration page.
  await post("/narration/comment", { text: "We're welcoming human narrators to the channel — this story is voiced by {narrator}. Tell us what you think!" });
  const edited = await app.inject({ method: "GET", url: "/narration", headers: { cookie } });
  const vPage = await app.inject({ method: "GET", url: `/r/${v1}`, headers: { cookie } });
  t("…the pinned comment's wording is edited once on the Narration page, and every narrated video uses it with its narrator's credit", [
    narr.body.includes("introducing new human narrators across Specular"), edited.body.includes("this story is voiced by @nianarrates"), vPage.body.includes("this story is voiced by @nianarrates"), edited.body.includes("introducing new human narrators"),
  ], [true, true, true, false]);
  await post(`/narration/video/${v1}/pinned`, { on: "1", back: "/narration#pins" });
  const narr2 = await app.inject({ method: "GET", url: "/narration", headers: { cookie } });
  t("…once it's up, the pinned-comment checklist has it with the narrator's credit; ticked, it's done", [
    narr.body.includes('id="pins"'), narr.body.includes("Narrated by @nianarrates"), narr2.body.includes('id="pins"'),
    (await pool.query("SELECT comment_pinned_at IS NOT NULL AS ok FROM vo_assignments WHERE record_id = $1", [v1])).rows[0].ok,
  ], [true, true, false, true]);

  // A day off of Ash's moves her VO due that day, never the narrator's.
  const v5 = await file("E-5", "What If Chucky Met Annabelle?", horror, 18);
  await autoAssign();
  const ashVo = await file("E-6", "What If Spider-Man Lost His Mask?", "Specular Studios", 18);
  const dueDay = async (id: number) => (await getRecord(id))?.voDue?.toISOString() ?? null;
  const [narrBefore, ashBefore] = [await dueDay(v5), await dueDay(ashVo)];
  await post("/days-off", { date: shiftDate(today, 12) });
  const [narrAfter, ashAfter] = [await dueDay(v5), await dueDay(ashVo)];
  t("…your day off moves your VO due that day, but not the narrator's", [narrAfter === narrBefore, ashAfter !== ashBefore, (await getRecord(v5))?.voOwner], [true, true, "narrator"]);
  await post(`/days-off/${shiftDate(today, 12)}`, { on: "0" });

  // Pages: the narrator's own page, a video's workflow, and the Narration page's sections all open.
  const np = await app.inject({ method: "GET", url: `/narration/narrators/${nia}`, headers: { cookie } });
  const vp = await app.inject({ method: "GET", url: `/r/${v3}`, headers: { cookie } });
  t("…the narrator's page lists their VOs; a video's page has its next step", [
    np.statusCode, np.body.includes("What If Freddy Krueger Met Pennywise?"), vp.body.includes("Script approved for recording"), narr.body.includes('id="narrators"'), narr.body.includes('id="progress"'),
  ], [200, true, true, true, true]);

  // Deactivated: new VOs wait again; what was given stays.
  await post("/narration/channel/activate", { channel: hid, on: "0" });
  const v7 = await file("E-7", "What If Ghostface Met Scream Queens?", horror, 22);
  await autoAssign();
  t("…deactivated, new VOs wait for a narrator again; ones already given stay theirs", [(await state(v7))?.narrator_id ?? null, Number((await state(v3))?.narrator_id)], [null, nia]);
  // Change narrator, after approval: it stays approved; an unpaid expense moves to them, a paid one stays and they get a new one.
  const samAdded = await post("/narration/narrators", { name: "Sam Ortega" });
  const sam = Number((samAdded.location ?? "").split("/").pop());
  const v2Page = await app.inject({ method: "GET", url: `/r/${v2}`, headers: { cookie } });
  const v2Before = await expenses(v2);
  const moved = await post(`/narration/video/${v2}/reassign`, { narrator: String(sam), back: `/r/${v2}` });
  const v2After = await expenses(v2);
  t("Change narrator on an approved VO: the button's on the video, it stays approved, and its unpaid expense moves to the new narrator", [
    v2Page.body.includes(`action="/narration/video/${v2}/reassign"`), loc(moved).includes("Narrator changed from Nia"), (await state(v2))?.state, Number((await state(v2))?.narrator_id), (await getRecord(v2))?.status,
    v2After.length, v2After[0]?.id === v2Before[0]?.id, Number(v2After[0]?.person_id), v2After[0]?.status,
  ], [true, true, "approved", sam, "done", 1, true, sam, "unpaid"]);
  const v1Before = await expenses(v1);
  await post(`/narration/video/${v1}/reassign`, { narrator: String(sam), back: `/r/${v1}` });
  const v1After = await expenses(v1);
  t("…when it was already paid, that payment stays with who was paid, and the new narrator gets a new one to pay", [
    v1Before.filter((e) => e.status === "paid").map((e) => Number(e.person_id)), v1After.length - v1Before.length, Number(v1After[v1After.length - 1]?.person_id), v1After[v1After.length - 1]?.status,
    Number((await state(v1))?.expense_id) === Number(v1After[v1After.length - 1]?.id), loc(await post(`/narration/video/${v1}/reassign`, { narrator: String(sam), back: `/r/${v1}` })).includes("already have it"),
  ], [[nia], 1, sam, "unpaid", true, true]);
  // …and once it's submitted, before approval: it stays submitted with its file; no expense yet.
  await post(`/narration/video/${v3}/script`, { on: "1", back: `/r/${v3}` });
  await post(`/narration/video/${v3}/submit`, { url: "https://example.com/nia/myers.wav", back: `/r/${v3}` });
  const v3Page = await app.inject({ method: "GET", url: `/r/${v3}`, headers: { cookie } });
  await post(`/narration/video/${v3}/reassign`, { narrator: String(sam), back: `/r/${v3}` });
  const v3State = (await pool.query("SELECT state, narrator_id, submission_url FROM vo_assignments WHERE record_id = $1", [v3])).rows[0];
  t("…a submitted VO can change narrator too: it stays submitted with its file, nothing paid yet", [
    v3Page.body.includes(`action="/narration/video/${v3}/reassign"`), v3State?.state, Number(v3State?.narrator_id), v3State?.submission_url, (await expenses(v3)).length,
  ], [true, "submitted", sam, "https://example.com/nia/myers.wav", 0]);
  await post(`/narration/video/${v3}/reassign`, { narrator: String(nia), back: `/r/${v3}` });
  // Back to Nia, so what follows finds the VOs as it expects.
  await post(`/narration/video/${v1}/reassign`, { narrator: String(nia), back: `/r/${v1}` });
  await post(`/narration/video/${v2}/reassign`, { narrator: String(nia), back: `/r/${v2}` });
  await post(`/narration/narrators/${sam}/remove`, {});
  // × in the Narrators list: off the narrators, with a confirm; their open VOs need one again; nothing paid is touched.
  const listPage = await app.inject({ method: "GET", url: "/narration", headers: { cookie } });
  await pool.query("UPDATE channel_narration SET primary_id = $2 WHERE channel = $1", [horror, nia]);
  const approvedBefore = (await pool.query("SELECT count(*)::int AS n FROM vo_assignments WHERE narrator_id = $1 AND state = 'approved'", [nia])).rows[0].n;
  const removed = await post(`/narration/narrators/${nia}/remove`, {});
  const chan = (await pool.query("SELECT primary_id, activated_at FROM channel_narration WHERE channel = $1", [horror])).rows[0];
  t("Removing a narrator: the × asks first; their open VO needs a narrator again, their channel has none, their profile's gone; they stay in Finance and what was approved stays theirs", [
    listPage.body.includes(`action="/narration/narrators/${nia}/remove"`) && listPage.body.includes("data-confirm="), decodeURIComponent(removed.location ?? "").includes("Removed Nia"),
    (await state(v3))?.state, (await state(v3))?.narrator_id ?? null, chan?.primary_id ?? null, chan?.activated_at ?? null,
    (await pool.query("SELECT 1 FROM narrator_profiles WHERE person_id = $1", [nia])).rowCount, (await pool.query("SELECT 1 FROM fin_people WHERE id = $1", [nia])).rowCount,
    (await pool.query("SELECT count(*)::int AS n FROM vo_assignments WHERE narrator_id = $1 AND state = 'approved'", [nia])).rows[0].n === approvedBefore,
  ], [true, true, "unassigned", null, null, null, 0, 1, true]);
  t("every page opens with narrators working", await crawl(), []);
}

// ── The production queue: which upload needs a video first; Assign puts it on the board ──
{
  const { productionView } = await import("../src/web/productiondata.js");
  const { leadFor } = await import("../src/web/targets.js");
  const { CHANNELS } = await import("../src/catalog.js");
  const battles = CHANNELS.find((c) => c.name === "Specular Battles")!;
  const lined = shiftDate(today, 3);
  await saveRecord(derive({
    kind: "assignment", code: "PQ-1", title: "What If Goku Fought Superman?", category: "stories", channel: "Specular Battles", tag: null, air_date: lined, stage: "script",
    word_count: 3000, assignee: null, script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
  } as never, "", new Date()), { messageId: "pq-1", channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" });
  const battlesOf = async () => (await productionView())!.plan.channels.find((c) => c.channel === "Specular Battles")!;
  const b1 = await battlesOf();
  // Battles is delegated with no narrator turnaround set: one is assumed (never 0), and marked as an estimate.
  const lead = 6 + b1.lead.narrator + leadFor("Specular Battles");
  t("Production queue: an empty upload is worked back to its latest safe and recommended assign-by days; a missing narrator turnaround is assumed, not 0", [b1.first?.date, b1.first?.latest, b1.first?.lead.total, b1.last! >= lined, b1.lead.narratorAssumed, b1.lead.narrator >= 3], [shiftDate(b1.last!, 4), shiftDate(b1.last!, 4 - lead), lead, true, true, true]);
  const dash = await app.inject({ method: "GET", url: "/", headers: { cookie } });
  t("…on the dashboard: the queue with the next script to assign as a card, its Assign button, the coverage timeline with today marked", [
    dash.body.includes('aria-label="Production queue"'), dash.body.includes("Assign script"), /href="\/assign\?channel=/.test(dash.body), dash.body.includes('id="coverage"'), dash.body.includes("cc s-assigned"), dash.body.includes(" today"),
  ], [true, true, true, true, true, true]);
  const prod = await app.inject({ method: "GET", url: "/production", headers: { cookie } });
  t("…/production: every channel's lead time, the reasons, and the margin; prep not set is marked as the default estimate", [prod.statusCode, prod.body.includes("Specular Battles"), prod.body.includes("How it's worked out"), prod.body.includes('name="margin"'), prod.body.includes("Some lead times are estimates."), prod.body.includes("prep 2 (default)")], [200, true, true, true, true, true]);
  const bad = await post("/production/margin", { margin: "99" });
  const good = await post("/production/margin", { margin: "3" });
  const b2 = await battlesOf();
  t("…the margin: out of range refused, in range saved and used", [decodeURIComponent(bad.location ?? "").includes("out of range"), decodeURIComponent(good.location ?? "").includes("Margin saved"), b2.first?.recommended], [true, true, shiftDate(b2.first!.latest, -3)]);
  await post("/settings/colours", { [`l_${battles.id}`]: "5" });
  const b3 = await battlesOf();
  t("…a channel's prep days (Settings → Channels) lengthen its lead time, and it's no longer marked the default", [leadFor("Specular Battles"), b3.first?.lead.total, b3.first?.latest, b3.lead.prepDefault], [5, 11 + b3.lead.narrator, shiftDate(b3.first!.date, -(11 + b3.lead.narrator)), false]);
  await post("/settings/colours", { [`l_${battles.id}`]: "" });

  const form = await app.inject({ method: "GET", url: `/assign?channel=${encodeURIComponent("Specular Battles")}&date=${b3.first!.date}`, headers: { cookie } });
  const noTitle = await app.inject({ method: "POST", url: "/assign", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ channel: "Specular Battles", date: "2026-02-31", title: "x" }).toString() });
  t("Assign: the form opens filled in from the queue; a date that isn't real is refused, nothing filed", [form.statusCode, form.body.includes(`value="${b3.first!.date}"`), form.body.includes("<option value=\"Specular Battles\" selected>"), noTitle.body.includes("Give it a real upload day.")], [200, true, true, true]);
  const made = await post("/assign", { channel: "Specular Battles", date: b3.first!.date, title: "What If Thanos Fought Darkseid?", code: "pq-2", script: "https://docs.google.com/document/d/abc" });
  const id = Number(/assigned=(\d+)/.exec(made.location ?? "")?.[1]);
  const row = (await pool.query(`SELECT category, code, to_char(air_date, 'YYYY-MM-DD') AS air, to_char(vo_due AT TIME ZONE '${ORG_TZ}', 'YYYY-MM-DD') AS vo, source_message_id FROM records WHERE id = $1`, [id])).rows[0];
  const after = await app.inject({ method: "GET", url: made.location!, headers: { cookie } });
  const b4 = await battlesOf();
  t("…puts the video on the board read like a Discord assignment (its category, its VO due 6 days before), and the queue moves on", [
    row?.category, row?.code, row?.air, row?.vo, String(row?.source_message_id).startsWith("board:"), after.body.includes("On the board:"), b4.first?.date,
  ], ["stories", "PQ-2", b3.first!.date, shiftDate(b3.first!.date, -6), true, true, shiftDate(b3.first!.date, 4)]);
  const claimed = await saveRecord(derive({
    kind: "assignment", code: "PQ-2", title: "What If Thanos Fought Darkseid?", category: "stories", channel: "Specular Battles", tag: null, air_date: b3.first!.date, stage: "script",
    word_count: 3200, assignee: "Rohan", script_due: null, vo_due: null, deadline: null, version: null, links: [], brief: null, note: null, confidence: 0.9,
  } as never, "", new Date()), { messageId: "pq-discord", channelId: "c", guildId: null, author: "ash", url: "", raw: "", parsedBy: "pattern" });
  const copies = (await pool.query("SELECT id, assignee, word_count, source_message_id FROM records WHERE code = 'PQ-2'")).rows;
  t("…the same assignment posted in Discord fills in that video rather than adding it twice", [Number(claimed), copies.length, copies[0]?.assignee, copies[0]?.word_count, copies[0]?.source_message_id], [id, 1, "Rohan", 3200, "pq-discord"]);

  const focus = await app.inject({ method: "GET", url: "/my-day?next=1", headers: { cookie } });
  t("My Day's What should I do next opens with the production plan in it", [focus.statusCode, focus.body.includes('id="focus"')], [200, true]);
  // To assign: due assignments and VOs that need a narrator are in My Day by themselves.
  const { assignDue } = await import("../src/web/production.js");
  const goku = Number((await pool.query("SELECT id FROM records WHERE code = 'PQ-1'")).rows[0].id);
  const planNow = (await productionView())!.plan;
  const dueSlot = planNow.queue.find((q) => q.kind === "slot" && assignDue(q));
  const md = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("My Day's To assign: a narrator VO with nobody on it, past the day it had to be given out, is there with Give (or Add a narrator, with none) and I'll record it; a due upload has Assign it", [
    md.body.includes('id="assign"'), md.body.includes(`action="/narration/video/${goku}/assign"`) || md.body.includes('href="/narration#narrators">Add a narrator'), md.body.includes(`action="/narration/video/${goku}/owner"`), dueSlot ? md.body.includes(`Assign script: ${dueSlot.channel}`) : true,
  ], [true, true, true, true]);
  await post(`/narration/video/${goku}/owner`, { owner: "personal", back: "/my-day#assign" });
  const md2 = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("…once it's sorted (kept, here) it leaves To assign", md2.body.includes(`action="/narration/video/${goku}/owner"`), false);
  await post(`/narration/video/${goku}/owner`, { owner: "channel", back: "/my-day" });
  const before = (await productionView())!.plan;
  await post("/channels/pause", { channel: "Specular Battles" });
  const narrPage = await app.inject({ method: "GET", url: "/narration", headers: { cookie } });
  const pausedPlan = (await productionView())!;
  const focusPaused = await app.inject({ method: "GET", url: "/my-day?next=1", headers: { cookie } });
  t("a paused channel: no assignment, no video at risk, no urgency, no timeline row, not in Focus; folded away on the Narration page", [
    before.queue.some((q) => q.channel === "Specular Battles"), pausedPlan.plan.queue.filter((q) => q.channel === "Specular Battles").length, pausedPlan.plan.channels.some((c) => c.channel === "Specular Battles"),
    pausedPlan.timeline.some((r) => r.channel.channel === "Specular Battles"), focusPaused.body.includes("Assign Specular Battles"), /paused channels? hidden: [^<]*Battles/.test(narrPage.body),
  ], [true, 0, false, false, false, true]);
  await post("/channels/resume", { channel: "Specular Battles" });
  const tc = await app.inject({ method: "GET", url: `/titlecheck?q=${encodeURIComponent("What If Superman Fought Darkseid?")}`, headers: { cookie } });
  const tcDash = await app.inject({ method: "GET", url: `/?tq=${encodeURIComponent("What If Thanos Fought Darkseid")}#titlecheck`, headers: { cookie } });
  t("Title check: as you type it answers with what's close (the board's own videos included); the dashboard's search bar works without scripts too", [
    tc.statusCode, tc.body.includes("What If Thanos Fought Darkseid?"), tcDash.body.includes('id="titlecheck"'), tcDash.body.includes("Too close to something already made"), (await app.inject({ method: "GET", url: "/titlecheck?q=", headers: { cookie } })).body,
  ], [200, true, true, true, ""]);
  // Assign video: once a VO's in, the video asks for an editor, in the queue and My Day, until it has one.
  const { setStatus } = await import("../src/db/records.js");
  const thanos = Number((await pool.query("SELECT id FROM records WHERE code = 'PQ-2'")).rows[0].id);
  await setStatus(thanos, "done");
  const dashVo = await app.inject({ method: "GET", url: "/", headers: { cookie } });
  const mdVo = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("Assign video: a video whose VO is in is in the queue (filed under Assign video) and in My Day's To assign, with an editor box", [
    (await productionView())!.plan.queue.some((q) => q.kind === "edit" && q.id === thanos), dashVo.body.includes(`action="/assign-video/${thanos}"`), dashVo.body.includes('data-pick="video"'), dashVo.body.includes("Assign script"), mdVo.body.includes(`action="/assign-video/${thanos}"`),
  ], [true, true, true, true, true]);
  const gave = await post(`/assign-video/${thanos}`, { editor: "Rohan", back: "/my-day#assign" });
  const mdVo2 = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
  t("…given to an editor, it leaves both, and the editor is offered next time", [gave.location, mdVo2.body.includes(`action="/assign-video/${thanos}"`), (await productionView())!.editors], ["/my-day#assign", false, ["Rohan"]]);
  // The 6-day schedule: a video whose VO isn't in yet asks for an editor once its editor-by day (6 days before the upload) is near; one far off doesn't yet.
  {
    const mk = async (code: string, air: string) => Number((await pool.query(
      "INSERT INTO records (kind, category, channel, code, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', 'Specular Anime', $1, $2, $3::date, 'open', 'test', 1, $4, '') RETURNING id",
      [code, `Editor Schedule ${code}`, air, `ed-${code}`],
    )).rows[0].id);
    const soon = await mk("ED-1", shiftDate(today, 7));
    const far = await mk("ED-2", shiftDate(today, 30));
    const md = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
    const q = (await productionView())!.plan.queue;
    const job = q.find((x) => x.kind === "edit" && x.id === soon);
    const tried = await post(`/assign-video/${soon}`, { editor: "Rohan", back: "/my-day#assign" });
    const given = (await pool.query("SELECT 1 FROM edit_assignments WHERE record_id = $1", [soon])).rowCount;
    t("Give to an editor: a video with its VO not in yet is shown on the 6-day schedule (by its upload − 6 days, counting down), waiting on the VO with no editor box, and can't be given one; one a month off isn't due yet", [
      job?.kind === "edit" ? [job.by, job.voIn, job.health] : null, md.body.includes(`action="/assign-video/${soon}"`), md.body.includes("Waiting on the VO"), md.body.includes(`action="/assign-video/${far}"`), tried.location, given,
    ], [[shiftDate(today, 1), false, "now"], false, true, false, "/my-day#assign", 0]);
    // A narrator's VO submitted (awaiting your review) is in: now it can go to an editor.
    await pool.query("INSERT INTO vo_assignments (record_id, override, state, submitted_at) VALUES ($1, 'delegated', 'submitted', now()) ON CONFLICT (record_id) DO UPDATE SET state = 'submitted'", [soon]);
    const mdIn = await app.inject({ method: "GET", url: "/my-day", headers: { cookie } });
    await post(`/assign-video/${soon}`, { editor: "Rohan", back: "/my-day#assign" });
    t("…once the narrator's submitted the VO it gets the editor box, and can be given one", [mdIn.body.includes(`action="/assign-video/${soon}"`), (await pool.query("SELECT editor FROM edit_assignments WHERE record_id = $1", [soon])).rows[0]?.editor], [true, "Rohan"]);
    await pool.query("DELETE FROM edit_assignments WHERE record_id = $1", [soon]);
    await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [[soon, far]]);
  }
  await pool.query("UPDATE records SET done_at = '2000-01-01' WHERE id = $1", [thanos]);
  await pool.query("DELETE FROM edit_assignments WHERE record_id = $1", [thanos]);
  t("…a VO finished before editors were tracked never asks (it went out in Discord)", (await productionView())!.plan.queue.some((q) => q.kind === "edit" && q.id === thanos), false);
  await setStatus(thanos, "open");
  // Scripts tab: × hides one of Josh's scripts here (his board isn't touched); Bring back undoes it.
  const hid = await post("/scripts/josh/hide", { id: "row-42", title: "What If Goku Joined The Avengers?", on: "1" });
  const afterHide = (await pool.query("SELECT title FROM script_hidden WHERE script_id = 'row-42'")).rows.map((r) => r.title);
  await post("/scripts/josh/hide", { id: "row-42", on: "0" });
  t("Scripts: × removes a script from the tab (kept to bring back), Bring back restores it", [hid.location, afterHide, (await pool.query("SELECT 1 FROM script_hidden WHERE script_id = 'row-42'")).rowCount], ["/scripts", ["What If Goku Joined The Avengers?"], 0]);
  // Stories only: a Gaming channel isn't planned, and a Gaming title isn't checked against.
  const { CHANNELS: ALL } = await import("../src/catalog.js");
  const gaming = ALL.find((c) => c.category === "gaming")!;
  await pool.query(`INSERT INTO uploads (video_id, channel, title, published_at, url, board) VALUES ('gamingtc001', $1, 'What If Thanos Fought Darkseid In Minecraft?', now() - interval '3 days', 'https://youtu.be/gamingtc001', true) ON CONFLICT DO NOTHING`, [gaming.name]);
  const { checkTitle } = await import("../src/web/productiondata.js");
  const onlyStories = await checkTitle("What If Thanos Fought Darkseid In Minecraft?", null);
  const pv = (await productionView())!;
  t("Stories only: no other category's channel in the production queue, and the title check never shows another category's video", [
    pv.plan.channels.every((c) => ALL.find((x) => x.name === c.channel)?.category === "stories"), onlyStories.matches.some((m) => m.channel === gaming.name),
  ], [true, false]);
  // A video made private after the board saw it: off the board (its day no longer posted) until it's public again.
  {
    const { syncUploads, markGone } = await import("../src/jobs/youtube.js");
    const ch = "Specular Comics";
    const ytId = "UCgonetestgonetestgone1x";
    await pool.query("INSERT INTO youtube_channels (channel, input, youtube_id) VALUES ($1, 'x', $2) ON CONFLICT (channel) DO UPDATE SET youtube_id = $2", [ch, ytId]);
    const ago = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    const vid = (id: string, title: string, d: number) => ({ id, title, at: ago(d) });
    const all = [vid("goneTest001", "Comics Gone One", 3), vid("goneTest002", "What If Hulk Lost His Powers?", 2), vid("goneTest003", "Comics Gone Three", 1)];
    for (const v of all) {
      await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ($1, $2, $3, $4, $5, 'long', true) ON CONFLICT DO NOTHING", [v.id, ch, v.title, v.at, `https://www.youtube.com/watch?v=${v.id}`]);
    }
    const { rows: rec } = await pool.query("INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content, uploaded_at, posted_video_id) VALUES ('assignment', 'stories', $1, 'What If Hulk Lost His Powers?', $2::date, 'done', 'test', 1, 'gone-test-1', '', now(), 'goneTest002') RETURNING id", [ch, ago(2).slice(0, 10)]);
    const feedOf = (vs: typeof all) => `<feed><author><name>${ch}</name></author>${vs.map((v) => `<entry><yt:videoId>${v.id}</yt:videoId><title>${v.title}</title><link rel="alternate" href="https://www.youtube.com/watch?v=${v.id}"/><published>${v.at}</published></entry>`).join("")}</feed>`;
    const fake = (vs: typeof all) => (async (u: string | URL) => (String(u).includes(`UULF${ytId.slice(2)}`) ? new Response(feedOf(vs)) : new Response("", { status: 404 }))) as unknown as typeof fetch;
    const key = process.env.YOUTUBE_API_KEY;
    delete process.env.YOUTUBE_API_KEY;
    const state = async () => (await pool.query("SELECT video_id, board, gone_at IS NOT NULL AS gone FROM uploads WHERE video_id LIKE 'goneTest%' ORDER BY video_id")).rows.map((r) => `${r.video_id}:${r.board ? "board" : "off"}${r.gone ? ":gone" : ""}`);
    const posted = async () => (await pool.query("SELECT uploaded_at IS NOT NULL AS up, posted_video_id FROM records WHERE id = $1", [rec[0].id])).rows[0];
    await syncUploads(fake([all[0]!, all[2]!]));
    const afterGone = [await state(), await posted()];
    await syncUploads(fake(all));
    const afterBack = await state();
    t("A video that drops off its channel's feed is off the board, and its day no longer posted; back in the feed, it's back", [afterGone, afterBack], [
      [["goneTest001:board", "goneTest002:off:gone", "goneTest003:board"], { up: false, posted_video_id: null }],
      ["goneTest001:board", "goneTest002:board", "goneTest003:board"],
    ]);
    // Posted again under the same title, then the first one taken down: the video stays posted, on the new upload.
    await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ('goneTest004', $1, 'What If Hulk Lost His Powers? (Reupload)', $2, 'https://youtu.be/goneTest004', 'long', true)", [ch, ago(1.5)]);
    await pool.query("UPDATE records SET uploaded_at = now(), status = 'done', posted_video_id = 'goneTest002' WHERE id = $1", [rec[0].id]);
    await markGone(["goneTest002"]);
    t("…a video posted again before the first was taken down stays posted, on the new upload", await posted(), { up: true, posted_video_id: "goneTest004" });
    if (key !== undefined) process.env.YOUTUBE_API_KEY = key;
    await pool.query("UPDATE records SET status = 'removed' WHERE id = $1", [rec[0].id]);
    await pool.query("UPDATE youtube_channels SET youtube_id = NULL WHERE channel = $1", [ch]);
  }
  // Channel reset: one channel's run, in an order you choose, with Undo.
  {
    const ch = "Specular Comics";
    const mk = async (code: string, title: string, air: string | null) => Number((await pool.query(
      "INSERT INTO records (kind, category, channel, code, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', $1, $2, $3, $4::date, 'open', 'test', 1, $5, '') RETURNING id",
      [ch, code, title, air, `cr-${code}`],
    )).rows[0].id);
    const a = await mk("CR-1", "Reset Test One", shiftDate(today, -3));
    const b = await mk("CR-2", "Reset Test Two", shiftDate(today, 2));
    const c = await mk("CR-3", "Reset Test Three", null);
    const enc = encodeURIComponent(ch);
    const start = shiftDate(today, 3);
    const page = await app.inject({ method: "GET", url: `/channel/${enc}/reset?start=${start}&every=4&rush=1&order=${c},${a},${b}`, headers: { cookie } });
    const airOf = async (id: number) => (await pool.query("SELECT to_char(air_date, 'YYYY-MM-DD') AS d FROM records WHERE id = $1", [id])).rows[0]?.d ?? null;
    const before = [await airOf(a), await airOf(b), await airOf(c)];
    t("Channel reset: the preview lists the channel's videos, overdue and unscheduled included, in the order chosen, and changes nothing", [
      page.statusCode, page.body.indexOf("Reset Test Three") < page.body.indexOf("Reset Test One"), page.body.includes("overdue"), page.body.includes("Reset Specular Comics"), before,
    ], [200, true, true, true, [shiftDate(today, -3), shiftDate(today, 2), null]]);
    const done = await post(`/channel/${enc}/reset`, { start, every: "4", rush: "1", order: `${c},${a},${b}`, left: "", confirm: "1" });
    t("…Reset puts them on the run in that order, every 4 days from the start", [done.location?.includes("done="), await airOf(c), await airOf(a), await airOf(b)], [true, start, shiftDate(start, 4), shiftDate(start, 8)]);
    const kept = await post(`/channel/${enc}/reset`, { start: shiftDate(today, 1), every: "2", rush: "1", order: `${a},${b},${c}`, left: String(b) });
    t("…without the confirm nothing moves", [kept.location?.startsWith(`/channel/${enc}/reset?`), await airOf(a)], [true, shiftDate(start, 4)]);
    await post(`/channel/${enc}/reset/undo`, {});
    t("…and Undo puts every one back", [await airOf(a), await airOf(b), await airOf(c)], before);
    const menu = await app.inject({ method: "GET", url: "/calendar", headers: { cookie } });
    const chanPage = await app.inject({ method: "GET", url: `/channel/${enc}`, headers: { cookie } });
    t("…offered from the Calendar and from the channel's page", [menu.body.includes(`/channel/${enc}/reset`), chanPage.body.includes(`/channel/${enc}/reset`)], [true, true]);
    await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [[a, b, c]]);
  }
  // Posted after all: a video the check called not posted (pushed, with its channel) whose channel has it up under the same title.
  {
    const { reconcilePosts } = await import("../src/jobs/postcheck.js");
    const { restoreMoves, snapshotMoves } = await import("../src/db/records.js");
    const ch = "Specular Verse";
    await pool.query("INSERT INTO youtube_channels (channel, input) VALUES ($1, 'x') ON CONFLICT (channel) DO NOTHING", [ch]);
    const mk = async (code: string, title: string, air: string) => Number((await pool.query(
      "INSERT INTO records (kind, category, channel, code, title, air_date, status, parsed_by, confidence, source_message_id, raw_content, created_at) VALUES ('assignment', 'stories', $1, $2, $3, $4::date, 'open', 'test', 1, $5, '', now() - interval '30 days') RETURNING id",
      [ch, code, title, air, `pa-${code}`],
    )).rows[0].id);
    const dn = await mk("PA-1", "Could The Death Note Kill Deadpool?", shiftDate(today, -2));
    const later = await mk("PA-2", "Could Iron Man Outsmart Dr. Doom?", shiftDate(today, 2));
    const snaps = await snapshotMoves([dn, later]);
    // The check pushed it to today, and the channel's next video two days on with it.
    await pool.query("UPDATE records SET air_date = $2::date WHERE id = $1", [dn, today]);
    await pool.query("UPDATE records SET air_date = $2::date WHERE id = $1", [later, shiftDate(today, 4)]);
    await pool.query("INSERT INTO missed_posts (record_id, channel, day, pushed_to, moved, snapshot) VALUES ($1, $2, $3::date - 2, $3::date, 1, $4)", [dn, ch, today, JSON.stringify(snaps)]);
    await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ('postedAft01', $1, 'Could the Death Note Kill Deadpool?', now() - interval '4 days', 'https://youtu.be/postedAft01', 'long', true), ('postedAft02', $1, 'Could Iron Man Outsmart Thanos?', now() - interval '1 day', 'https://youtu.be/postedAft02', 'long', true)", [ch]);
    // The Verse case above left an open video with this very title on the channel: two candidates, one upload.
    const unclear = await reconcilePosts(restoreMoves, today);
    const queued = (await pool.query("SELECT status, confidence, video_id FROM publication_matches WHERE record_id = $1", [dn])).rows;
    t("Posted after all with two open videos of the same title on the channel: neither is marked uploaded; it waits in the review queue with the upload as evidence", [unclear.length, queued], [0, [{ status: "review", confidence: "ambiguous", video_id: "postedAft01" }]]);
    await pool.query("UPDATE records SET status = 'removed' WHERE channel = $1 AND code LIKE 'VV-%'", [ch]);
    const found = await reconcilePosts(restoreMoves, today);
    const st = async (id: number) => (await pool.query("SELECT to_char(air_date, 'YYYY-MM-DD') AS d, uploaded_at IS NOT NULL AS up, posted_video_id AS v FROM records WHERE id = $1", [id])).rows[0];
    t("Posted after all: a video called not posted that's up under the same title is marked uploaded, and its channel's schedule goes back; a different video with a similar title isn't taken for it", [
      found.map((f) => [f.recordId === dn, f.videoId, f.restored]), await st(dn), await st(later),
      (await pool.query("SELECT undone_at IS NOT NULL AS u FROM missed_posts WHERE record_id = $1", [dn])).rows[0]?.u,
    ], [[[true, "postedAft01", true]], { d: shiftDate(today, -2), up: true, v: "postedAft01" }, { d: shiftDate(today, 2), up: false, v: null }, true]);
    await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [[dn, later]]);
  }
  // Uploads → a channel: every video on the board for it, whatever it's at.
  {
    const ch = "Specular Comics";
    const mk = async (code: string, title: string, air: string | null, extra = "") => Number((await pool.query(
      `INSERT INTO records (kind, category, channel, code, title, air_date, status, parsed_by, confidence, source_message_id, raw_content${extra ? ", uploaded_at" : ""}) VALUES ('assignment', 'stories', $1, $2, $3, $4::date, 'open', 'test', 1, $5, ''${extra ? ", now()" : ""}) RETURNING id`,
      [ch, code, title, air, `bv-${code}`],
    )).rows[0].id);
    const ids = [await mk("BV-1", "Board List Overdue One", shiftDate(today, -2)), await mk("BV-2", "Board List Coming Up", shiftDate(today, 5)), await mk("BV-3", "Board List Not Dated", null), await mk("BV-4", "Board List Went Up", shiftDate(today, -6), "up")];
    const page = await app.inject({ method: "GET", url: "/uploads/channel/comics", headers: { cookie } });
    const at = (t: string) => page.body.indexOf(t);
    t("Uploads → a channel lists its videos on the board: overdue, then coming up, then not scheduled, then what went up, each by where it stands", [
      page.statusCode, page.body.includes('id="boardvid"'), at("Board List Overdue One") < at("Board List Coming Up"), at("Board List Coming Up") < at("Board List Not Dated"), at("Board List Not Dated") < at("Board List Went Up"),
      /data-g="uploaded">[\s\S]*?Board List Went Up/.test(page.body), Number(/data-g="notup">Not up yet <b>(\d+)<\/b>/.exec(page.body)?.[1] ?? 0) >= 3,
    ], [200, true, true, true, true, true, true]);
    await pool.query("UPDATE records SET status = 'removed' WHERE id = ANY($1)", [ids]);
  }
  // Every video on all of a category's channels, each with its channel, and a Channels menu.
  {
    await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ('allVidsMan1', 'Specular Manga', 'All Videos Manga One', now() - interval '3 days', 'https://youtu.be/allVidsMan1', 'long', true), ('allVidsAni1', 'Specular Anime', 'All Videos Anime One', now() - interval '400 days', 'https://youtu.be/allVidsAni1', 'long', true) ON CONFLICT DO NOTHING");
    const all = await app.inject({ method: "GET", url: "/uploads/all?cat=stories", headers: { cookie } });
    const cat = await app.inject({ method: "GET", url: "/uploads?cat=stories", headers: { cookie } });
    t("Every Stories video: all channels' uploads, old ones too, newest first, each with its channel, and a menu to leave channels out", [
      all.statusCode, all.body.indexOf("All Videos Manga One") > 0 && all.body.indexOf("All Videos Manga One") < all.body.indexOf("All Videos Anime One"),
      all.body.includes('id="evchans"'), all.body.includes('<i></i>Manga</span>'), cat.body.includes('href="/uploads/all?cat=stories"'),
    ], [200, true, true, true, true]);
  }
  // Bulk add scripts: many pasted at once, each matched to its video, saved only once confirmed.
  {
    const rec = Number((await pool.query(
      "INSERT INTO records (kind, category, channel, code, title, air_date, status, parsed_by, confidence, source_message_id, raw_content, no_script_at) VALUES ('assignment', 'stories', 'Specular Manga', 'BK-101', 'What If Tanjiro Became A Hashira At Fifteen?', CURRENT_DATE + 9, 'open', 'test', 1, 'bk-1', '', now()) RETURNING id",
    )).rows[0].id);
    await pool.query("INSERT INTO uploads (video_id, channel, title, published_at, url, format, board) VALUES ('bulkUpld001', 'Specular Comics', 'Could Batman Survive A Week In Gotham Prison?', now() - interval '20 days', 'https://youtu.be/bulkUpld001', 'long', true) ON CONFLICT DO NOTHING");
    const words = (w: string) => Array.from({ length: 40 }, () => w).join(" ");
    const text = ["BK-101 Tanjiro Hashira Story", "INTRO", words("tanjiro"), "OUTRO", words("end"), "", "Could Batman Survive A Week In Gotham Prison", "INTRO", words("batman"), "", "A Script For Nothing Yet", "INTRO", words("zzz")].join("\n");
    const before = (await pool.query("SELECT count(*)::int AS n FROM scripts")).rows[0].n;
    const prev = await app.inject({ method: "POST", url: "/scripts/bulk/preview", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, payload: new URLSearchParams({ text }).toString() });
    const after = (await pool.query("SELECT count(*)::int AS n FROM scripts")).rows[0].n;
    const picked = (i: number) => new RegExp(`name="p${i}_to">[\\s\\S]*?<option value="([^"]+)" selected`).exec(prev.body)?.[1] ?? null;
    t("Bulk add scripts: the preview splits the paste and matches each (a video #, an upload with no script by its title, else Story Lab only), and saves nothing", [
      prev.statusCode, picked(0), picked(1), picked(2), after - before,
    ], [200, `r:${rec}`, "u:Could Batman Survive A Week In Gotham Prison?", "lab", 0]);
    const form: Record<string, string> = { n: "3" };
    for (let i = 0; i < 3; i++) {
      form[`p${i}_to`] = i === 2 ? "skip" : picked(i)!;
      form[`p${i}_title`] = /name="p\d+_title" value="([^"]*)"/g.exec(prev.body.slice(prev.body.indexOf(`name="p${i}_title"`) - 20))?.[1] ?? "";
      form[`p${i}_url`] = "";
      form[`p${i}_body`] = i === 0 ? `INTRO\n${words("tanjiro")}` : `INTRO\n${words("batman")}`;
    }
    const saved = await post("/scripts/bulk/save", form);
    const onVideo = (await pool.query("SELECT count(*)::int AS n FROM scripts WHERE record_id = $1", [rec])).rows[0].n;
    const onUpload = (await pool.query("SELECT count(*)::int AS n FROM scripts WHERE record_id IS NULL AND title = 'Could Batman Survive A Week In Gotham Prison?'")).rows[0].n;
    const noScript = (await pool.query("SELECT no_script_at IS NOT NULL AS x FROM records WHERE id = $1", [rec])).rows[0].x;
    t("…saved: each on its video (its No script mark cleared), the upload's under its title, the skipped one not at all", [saved.location, onVideo, onUpload, noScript], ["/scripts/bulk?done=2&skipped=1", 1, 1, false]);
    await pool.query("DELETE FROM scripts WHERE record_id = $1 OR title = 'Could Batman Survive A Week In Gotham Prison?'", [rec]);
    await pool.query("UPDATE records SET status = 'removed' WHERE id = $1", [rec]);
  }
  t("every page opens with the production queue", await crawl(), []);
}

// ── Sprint 01 ───────────────────────────────────────────────────────────────
{
  const { sprintDbTests } = await import("./test-db-sprint.js");
  await sprintDbTests({ t, pool, app, cookie, today, shiftDate, routes, fill });
}

await app.close();
await pool.end().catch(() => undefined);
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail > 0 ? 1 : 0);
