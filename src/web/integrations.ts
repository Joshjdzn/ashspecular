/**
 * Integration health, from what each integration has actually done — never
 * "healthy" just because a key is set. States:
 *   off          not configured
 *   configured   set up, but nothing has shown it working yet
 *   connected    worked recently
 *   stale        worked, but not recently enough for what it does
 *   paused       its job is paused in the Automation Centre
 *   failed       its last attempt failed, or it reports an error
 * No secret is ever read out here: only whether one is set, and masked keys
 * stay in Settings.
 */
import { config } from "../config.js";
import { keyStates } from "../db/keys.js";
import { pool } from "../db/pool.js";
import { jobStatuses } from "../jobs/runner.js";

export type IntegrationState = "off" | "configured" | "connected" | "stale" | "paused" | "failed";

export interface IntegrationHealth {
  id: string;
  label: string;
  state: IntegrationState;
  lastOk: Date | null;
  detail: string[];
  errors: string[];
  quota: string | null;
  actions: Array<{ label: string; href: string }>;
  /** Reads, writes or both, outside the board. */
  direction: string;
}

const HOUR = 3_600_000;
const ageState = (last: Date | null, staleAfterMs: number, now: number): IntegrationState => (!last ? "configured" : now - last.getTime() > staleAfterMs ? "stale" : "connected");
const q = async <T>(sql: string, args: unknown[] = []): Promise<T[]> => (await pool.query(sql, args).catch(() => ({ rows: [] as T[] }))).rows as T[];

export async function integrationHealth(now = Date.now()): Promise<IntegrationHealth[]> {
  const keys = new Map(keyStates().map((k) => [k.def.id, k]));
  const jobs = new Map((await jobStatuses().catch(() => [])).map((j) => [j.def.name, j]));
  const out: IntegrationHealth[] = [];

  // Discord: the bot's token and the last message it filed.
  const [intake] = await q<{ at: Date | null }>("SELECT max(created_at) AS at FROM records WHERE parsed_by <> 'board' AND source_message_id NOT LIKE 'board:%'");
  const digestJob = jobs.get("digest");
  out.push({
    id: "discord", label: "Discord", direction: "reads intake messages; posts the digest, nudges and missed-post notes",
    state: !config.discordToken ? "off" : digestJob?.failures && digestJob.failures >= digestJob.alertAfter ? "failed" : ageState(intake?.at ?? null, 72 * HOUR, now),
    lastOk: intake?.at ?? null, detail: [config.digestChannelId ? "digest channel set" : "no digest channel (digest and nudges off)", config.intakeChannelIds.length ? `${config.intakeChannelIds.length} intake channel(s)` : "listens in every channel it can see"],
    errors: digestJob?.lastStatus === "failed" && digestJob.lastError ? [`digest: ${digestJob.lastError}`] : [], quota: null, actions: [{ label: "Automation", href: "/automation#digest" }],
  });

  // YouTube Data API / RSS: linked channels, last clean read, errors, quota.
  const [yt] = await q<{ linked: number; errs: number; last: Date | null }>("SELECT count(*)::int AS linked, count(*) FILTER (WHERE error IS NOT NULL)::int AS errs, max(checked_at) FILTER (WHERE error IS NULL) AS last FROM youtube_channels");
  const ytErr = await q<{ channel: string; error: string }>("SELECT channel, error FROM youtube_channels WHERE error IS NOT NULL ORDER BY channel LIMIT 5");
  const read = jobs.get("hourly-read");
  const ytKey = keys.get("youtube");
  out.push({
    id: "youtube", label: "YouTube (uploads and views)", direction: "reads only",
    state: !yt?.linked ? "off" : read?.paused ? "paused" : yt.errs && yt.errs === yt.linked ? "failed" : ageState(yt.last ?? null, 3 * HOUR, now),
    lastOk: yt?.last ?? null, detail: [`${yt?.linked ?? 0} channel(s) linked`, ytKey?.masked.length ? `${ytKey.masked.length} API key(s): full history and exact views` : "no API key: the free feed only (latest 15 videos)"],
    errors: ytErr.map((e) => `${e.channel}: ${e.error}`), quota: ytKey?.masked.length ? "keys rotate when one runs out of daily quota" : null,
    actions: [{ label: "Channel links", href: "/uploads" }, { label: "API keys", href: "/settings#keys" }],
  });

  // YouTube Analytics: connected channels and their last sync.
  const [ya] = await q<{ links: number; last: Date | null; errs: number }>("SELECT count(*)::int AS links, max(synced_at) AS last, count(*) FILTER (WHERE error IS NOT NULL)::int AS errs FROM network_analytics_links");
  out.push({
    id: "analytics", label: "YouTube Analytics", direction: "reads only (views, revenue estimates)",
    state: !ya?.links ? "off" : jobs.get("analytics")?.paused ? "paused" : ya.errs ? "failed" : ageState(ya.last ?? null, 30 * HOUR, now),
    lastOk: ya?.last ?? null, detail: [`${ya?.links ?? 0} channel(s) connected`], errors: ya?.errs ? [`${ya.errs} connection(s) report an error: reconnect in Network settings`] : [], quota: null,
    actions: [{ label: "Network settings", href: "/settings/network" }],
  });

  // Anthropic: the key, and the last call any feature made.
  const [ai] = await q<{ last: Date | null }>("SELECT greatest((SELECT max(at) FROM lab_ai_runs), (SELECT max(day)::timestamptz FROM idea_usage WHERE calls > 0 AND kind LIKE 'ai%'), (SELECT max(day)::timestamptz FROM comp_usage WHERE kind = 'ai' AND units > 0)) AS last");
  const [use] = await q<{ calls: number; failed: number; tokens: number }>("SELECT count(*)::int AS calls, count(*) FILTER (WHERE NOT ok)::int AS failed, COALESCE(sum(input_tokens + output_tokens), 0)::bigint AS tokens FROM ai_calls WHERE at >= now() - interval '7 days'");
  const byWhat = await q<{ what: string; calls: number; tokens: number }>("SELECT what, count(*)::int AS calls, COALESCE(sum(input_tokens + output_tokens), 0)::bigint AS tokens FROM ai_calls WHERE at >= now() - interval '7 days' GROUP BY what ORDER BY 3 DESC LIMIT 5");
  out.push({
    id: "anthropic", label: "Claude (Anthropic)", direction: "sends text for analysis; daily caps in Settings → Limits",
    state: !process.env.ANTHROPIC_API_KEY?.trim() ? "off" : keys.get("anthropic")?.unreadable ? "failed" : ageState(ai?.last ?? null, 7 * 24 * HOUR, now),
    lastOk: ai?.last ?? null, detail: ["Story Lab, Idea Feed, Competitors, intake fallback, summaries", `Last 7 days: ${use?.calls ?? 0} call(s), ${Number(use?.tokens ?? 0).toLocaleString("en-US")} tokens${use?.failed ? `, ${use.failed} failed` : ""}`, ...byWhat.map((b) => `· ${b.what || "other"}: ${b.calls} call(s), ${Number(b.tokens).toLocaleString("en-US")} tokens`)], errors: keys.get("anthropic")?.unreadable ? ["the saved key can't be decrypted: enter it again"] : [], quota: "daily caps: Settings → Limits & spending",
    actions: [{ label: "Limits", href: "/settings#limits" }],
  });

  // Tumblr: the Idea Feed's reads.
  const [tb] = await q<{ last: Date | null }>("SELECT max(last_success_at) AS last FROM idea_feeds");
  out.push({
    id: "tumblr", label: "Tumblr", direction: "reads only",
    state: !process.env.TUMBLR_API_KEY?.trim() ? "off" : jobs.get("idea-feed")?.paused ? "paused" : ageState(tb?.last ?? null, 24 * HOUR, now),
    lastOk: tb?.last ?? null, detail: ["the Idea Feed's tag reads"], errors: [], quota: "5,000 calls a day from Tumblr; the board's own cap in Settings",
    actions: [{ label: "Idea Feed sources", href: "/ideas/sources" }],
  });

  out.push({
    id: "frameio", label: "Frame.io", direction: "reads cut names and comments",
    state: !process.env.FRAMEIO_TOKEN?.trim() ? (process.env.FRAMEIO_LOOKUP === "off" ? "off" : "configured") : "configured",
    lastOk: null, detail: [process.env.FRAMEIO_TOKEN?.trim() ? "token set: comments can be read" : "no token: link names only", process.env.FRAMEIO_LOOKUP === "off" ? "link lookups off" : "link lookups on"], errors: [], quota: null, actions: [],
  });

  out.push({
    id: "scripts", label: "Scriptwriter board", direction: "reads its report (view-only token)",
    state: !config.scriptsUrl ? "off" : "configured", lastOk: null,
    detail: [config.scriptsUrl ? `at ${new URL(config.scriptsUrl).host}` : "SCRIPTS_URL not set", config.scriptsToken ? "view-only token set (sent in a header where supported)" : "no view-only token"], errors: [], quota: null,
    actions: config.scriptsUrl ? [{ label: "Scripts tab", href: "/scripts" }] : [],
  });

  out.push({
    id: "calendar", label: "Calendar feed (ICS)", direction: "others read it with its private link",
    state: config.publicUrl ? "configured" : "off", lastOk: null, detail: [config.publicUrl ? "subscribe from the Calendar page; the link's key can be changed with CALENDAR_FEED_KEY" : "PUBLIC_URL not set"], errors: [], quota: null,
    actions: [{ label: "Calendar", href: "/calendar" }],
  });

  // The board itself: database, schema and the running release — measured now, not assumed.
  const t0 = Date.now();
  const dbOk = await pool.query("SELECT 1").then(() => true).catch(() => false);
  const ms = Date.now() - t0;
  const { migrationStatus, historyProblem } = await import("../db/migrate.js");
  const schema = dbOk ? await migrationStatus().catch(() => null) : null;
  const drift = schema ? historyProblem(schema) : "can't read the schema";
  const { appCommit } = await import("../ops/backup.js");
  const commit = appCommit();
  out.push({
    id: "database", label: "Database and release", direction: "the board's own Postgres",
    state: !dbOk || drift || schema?.pending.length ? "failed" : "connected", lastOk: dbOk ? new Date(now) : null,
    detail: [dbOk ? `answered in ${ms} ms` : "not answering", schema ? `${schema.applied.length} migrations applied${schema.pending.length ? `, ${schema.pending.length} pending` : ""}` : "", commit ? `running ${commit.slice(0, 7)}` : "commit not reported"].filter(Boolean),
    errors: drift ? [drift] : [], quota: null, actions: [{ label: "Data protection", href: "/settings/data" }],
  });

  // Backups: the data-protection status (what actually ran), never "on" because it's configured.
  const p = await import("../ops/protection.js");
  const ps = await p.protectionStatus(new Date(now)).catch(() => null);
  const alerts = ps ? p.protectionAlerts(ps, new Date(now)) : [];
  out.push({
    id: "backups", label: "Backups and restore tests", direction: "writes encrypted copies to the vault database and, once set up, Backblaze B2",
    state: !ps ? "failed" : !ps.active ? "off" : !ps.lastBackup ? "configured" : alerts.some((a) => a.tone === "danger") ? "failed" : ageState(ps.lastBackup.at, 36 * HOUR, now),
    lastOk: ps?.lastBackup?.at ?? null,
    detail: ps ? [ps.lastRestoreTest ? `last restore test ${ps.lastRestoreTest.ok ? "passed" : "FAILED"}` : "no restore test yet", ps.external.configured ? (ps.external.last ? "off-site copy made" : "off-site set up, no copy yet") : "off-site storage not set up", ps.encrypted ? "encrypted" : "not encrypted"] : ["status unavailable"],
    errors: alerts.filter((a) => a.tone === "danger").map((a) => a.title), quota: null, actions: [{ label: "Data protection", href: "/settings/data" }],
  });

  // The Ecosystem Bridge: off unless the owner turned it on and a peer is enabled; live exchange is reported only from real messages.
  const live = process.env.ECOSYSTEM_BRIDGE_LIVE?.trim() === "on";
  const [conns] = await q<{ active: number }>("SELECT count(*) FILTER (WHERE status = 'active')::int AS active FROM eco_connections");
  const [msg] = await q<{ at: Date | null }>("SELECT max(received_at) AS at FROM eco_messages WHERE status = 'accepted'");
  out.push({
    id: "bridge", label: "Ecosystem Bridge (Ash HQ, Entertainment OS)", direction: "shares only the scopes you grant",
    state: !live || !conns?.active ? "off" : ageState(msg?.at ?? null, 7 * 24 * HOUR, now), lastOk: msg?.at ?? null,
    detail: [live ? "live exchange on" : "live exchange off (ECOSYSTEM_BRIDGE_LIVE)", `${conns?.active ?? 0} connection(s) enabled`, msg?.at ? "a peer's message was accepted" : "no message from a peer yet"], errors: [], quota: null,
    actions: [{ label: "Ecosystem Bridge", href: "/settings/ecosystem" }],
  });
  return out;
}
