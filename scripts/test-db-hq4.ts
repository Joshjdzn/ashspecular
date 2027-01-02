/**
 * Specular HQ 4.0 database checks: nothing reported that isn't real — every
 * Bridge scope returns real, minimal data (no placeholders), and System
 * Health shows the database, backups and the Bridge as measured.
 */
import type { Ctx } from "./test-db-sprint.js";

export async function hq4Tests(ctx: Ctx): Promise<void> {
  await phaseA(ctx);
  await phaseB(ctx);
}

async function phaseA({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession((await acc.ensureOwner()).id)}`;
  const bridge = await import("../src/ecosystem/bridge.js");
  const { SCOPES } = await import("../src/ecosystem/contracts.js");
  await pool.query("INSERT INTO fin_people (name) SELECT 'Bridge Test Payee (synthetic)' WHERE NOT EXISTS (SELECT 1 FROM fin_people WHERE name = 'Bridge Test Payee (synthetic)')").catch(() => undefined);
  const outScopes = SCOPES["ash-hq"].filter((s) => s.direction === "out").map((s) => s.id as string);
  await bridge.setConnection("ash-hq", { status: "active", scopes: outScopes }, "test");
  const today = new Date().toISOString().slice(0, 10);
  const results: Record<string, unknown> = {};
  for (const scope of outScopes) {
    const r = await bridge.buildExport("ash-hq", scope, await bridge.getConnection("ash-hq"), { today });
    results[scope] = r.ok ? (r.envelope as { payload: unknown }).payload : r.reason;
  }
  const text = JSON.stringify(results);
  t("every outbound Bridge scope answers with real data — none says 'not yet produced'", [Object.values(results).every((v) => typeof v === "object"), text.includes("not yet produced")], [true, false]);
  t("…finance is monthly totals only (no payees or line items); commitments are counts", [Array.isArray((results["out:finance.summary"] as { months?: unknown[] }).months), text.includes("Bridge Test Payee"), typeof (results["out:owner.commitments"] as { openTasks?: number }).openTasks], [true, false, "number"]);
  const eos = await bridge.buildExport("entertainment-os", "out:coverage", { ...(await bridge.getConnection("ash-hq"))!, status: "active", scopes: ["out:coverage"] } as never, { today });
  t("Entertainment OS gets public published titles only", eos.ok && Array.isArray(((eos.envelope as { payload: { published?: unknown[] } }).payload).published), true);
  const unknown = await bridge.buildExport("ash-hq", "out:nonsense", { ...(await bridge.getConnection("ash-hq"))!, scopes: ["out:nonsense"] } as never, { today });
  t("a scope that doesn't exist is refused, not answered with a placeholder", unknown.ok, false);
  await bridge.setConnection("ash-hq", { status: "disabled", scopes: [] }, "test");

  const { integrationHealth } = await import("../src/web/integrations.js");
  const h = await integrationHealth();
  const get = (id: string) => h.find((x) => x.id === id);
  t("System Health includes the database (measured), backups (from what actually ran) and the Bridge (off unless live and enabled)", [get("database")?.state, Boolean(get("database")?.detail.some((d) => /answered in \d+ ms/.test(d))), Boolean(get("backups")), get("bridge")?.state], ["connected", true, true, "off"]);
  const page = await app.inject({ method: "GET", url: "/integrations", headers: { cookie } });
  t("…and the Integrations page shows them", [page.statusCode, page.body.includes("Database and release"), page.body.includes("Backups and restore tests")], [200, true, true]);
}

/** Phase B: one finding per delay, what holds a video up, measured turnaround — each within the account's channels. */
async function phaseB({ t, pool, app, today, shiftDate }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const owner = `${acc.SESSION_COOKIE}=${await acc.createSession((await acc.ensureOwner()).id)}`;
  const rec = async (channel: string, title: string, inDays: number) => Number((await pool.query(
    "INSERT INTO records (kind, category, channel, title, air_date, status, parsed_by, confidence, source_message_id, raw_content) VALUES ('assignment', 'stories', $1, $2, $3::date, 'open', 'test', 1, $4, '') RETURNING id",
    [channel, title, shiftDate(today, inDays), `hq4b-${title}`])).rows[0].id);
  const anime = await rec("Specular Anime", "Gap Anime Video (synthetic)", 3);
  const manga = await rec("Specular Manga", "Gap Manga Video (synthetic)", 3);
  const person = Number((await pool.query("INSERT INTO people (display_name, roles, channels) VALUES ('Gap Thumbnailer', ARRAY['thumbnail'], ARRAY['Specular Anime']) RETURNING id")).rows[0].id);
  await pool.query("INSERT INTO deliverables (record_id, channel, kind, title, person_id, due_at) VALUES ($1, 'Specular Anime', 'thumbnail', 'Thumb', $2, now() - interval '4 days'), ($3, 'Specular Manga', 'thumbnail', 'Thumb', NULL, now() - interval '4 days')", [anime, person, manga]);
  // Five voiceovers handed in three days after they were set up: enough to be measured.
  for (let i = 0; i < 5; i++) {
    const id = Number((await pool.query("INSERT INTO deliverables (channel, kind, title, state, created_at) VALUES ('Specular Anime', 'voiceover', $1, 'submitted', now() - interval '3 days') RETURNING id", [`Measured VO ${i}`])).rows[0].id);
    await pool.query("INSERT INTO deliverable_versions (deliverable_id, version, submitted_at) VALUES ($1, 1, now())", [id]);
  }
  const url = `/production/control?view=bottlenecks&from=${shiftDate(today, -7)}&to=${shiftDate(today, 28)}`;
  const page = await app.inject({ method: "GET", url, headers: { cookie: owner } });
  const li = page.body.split("<li").filter((x) => x.includes("Gap Anime Video (synthetic)"));
  t("the Gaps view lists each video once, with every issue about it and the worst first", [page.statusCode, page.body.includes(">Gaps<"), li.length, li[0]?.includes("Thumbnail overdue 4 days (Gap Thumbnailer)"), li[0]?.includes("No editor, 3 days to its upload"), li[0]?.includes("Critical")], [200, true, 1, true, true, true]);
  const voRow = page.body.split("<tr>").find((r) => r.startsWith("<td>Voiceover</td><td>Doing the work")) ?? "";
  t("…and measures turnaround from handed-in work: five voiceovers, about three days, used instead of the assumption", [/<td>3 days<div class="sub">4 in 5 within 3 days/.test(voRow), voRow.includes('<span class="stage done">measured</span>')], [true, true]);
  const { samples } = { samples: await (await import("../src/db/blockers.js")).turnaroundSamples({ kind: "some", channels: new Set(["Specular Manga"]) }) };
  t("turnaround is measured within the account's channels", samples.some((x) => x.kind === "voiceover"), false);
  const mk = await pool.query("INSERT INTO accounts (email, display_name, role, status, channels) VALUES ('gaps@hq4.example.com', 'Gaps Manager', 'production_manager', 'active', ARRAY['Specular Anime']) RETURNING id");
  const am = `${acc.SESSION_COOKIE}=${await acc.createSession(Number(mk.rows[0].id))}`;
  const limited = await app.inject({ method: "GET", url, headers: { cookie: am } });
  t("a manager limited to Anime sees Anime's gaps, never Manga's, and is told empty uploads need the studio-wide plan", [limited.statusCode, limited.body.includes("Gap Anime Video (synthetic)"), limited.body.includes("Gap Manga Video (synthetic)"), limited.body.includes("accounts limited to some channels")], [200, true, false, true]);
  const video = await app.inject({ method: "GET", url: `/production/video/${anime}`, headers: { cookie: owner } });
  t("a video's stages page says what's holding it up", [video.statusCode, video.body.includes("What&#39;s holding it up") || video.body.includes("What's holding it up")], [200, true]);
  // Handed-in work is history and can't be deleted: cancel it so later checks don't count it.
  await pool.query("UPDATE deliverables SET state = 'cancelled' WHERE title LIKE 'Measured VO %' OR record_id = ANY($1::bigint[])", [[anime, manga]]);
}
