/**
 * What Claude may know while organising a recording: a directory of records
 * the speaker could already open on the board, and nothing else. A
 * contractor's recording never sees the studio's people list, finance or
 * other channels' videos, because they can't.
 *
 * Names, titles and codes are inerted (tags and line breaks removed) so a
 * record's text can't pose as an instruction.
 */
import type { Principal } from "../auth/permissions.js";
import { channelScope, scopeClause, seesChannel } from "../auth/scope.js";
import { classify, mayShareWithAi } from "../auth/classification.js";
import { CHANNELS } from "../catalog.js";
import { pool } from "../db/pool.js";
import { ORG_TZ } from "../parse/derive.js";
import type { Directory } from "./analysis.js";

const inert = (s: unknown, n = 160) => String(s ?? "").replace(/<\/?[a-z_]+>/gi, "").replace(/\s+/g, " ").trim().slice(0, n);

export interface VoiceContext { directory: Directory; text: string }

export async function voiceContext(p: Principal, opts: { shareConfidential: boolean; focus?: { kind: string; ref: string; label: string } | null }): Promise<VoiceContext> {
  const scope = channelScope(p);
  const dir: Directory = { people: [], channels: [], videos: [], tasks: [] };
  const lines: string[] = [];
  const now = new Date();
  lines.push(`Today in New York: ${now.toLocaleDateString("en-US", { timeZone: ORG_TZ, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit" })} (${now.toLocaleDateString("en-CA", { timeZone: ORG_TZ })}). The team also works in IST (India).`);
  lines.push(`Speaker: ${inert(p.label, 80)}.`);
  if (opts.focus) lines.push(`Recorded from: ${inert(opts.focus.kind, 20)} "${inert(opts.focus.label, 120)}" — things said probably concern it.`);

  dir.channels = CHANNELS.map((c) => c.name).filter((n) => seesChannel(scope, n));
  lines.push(`Channels: ${dir.channels.map((c) => inert(c, 60)).join(", ") || "none"}.`);

  if (p.permissions.has("people.view") && p.channels === null) {
    const { rows } = await pool.query(
      `SELECT p.display_name, p.roles, array_remove(array_agg(a.alias), NULL) AS aliases
         FROM people p LEFT JOIN person_aliases a ON a.person_id = p.id
        WHERE p.status = 'active' GROUP BY p.id ORDER BY p.display_name LIMIT 300`).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    dir.people = rows.map((r) => ({ name: String(r.display_name), roles: (r.roles as string[]) ?? [], aliases: ((r.aliases as string[]) ?? []).filter(Boolean) }));
    // People records are confidential: the list goes to the AI provider only when the owner allows confidential data (Settings → AI).
    // Without it, spoken names are still matched here on the board (analysis.ts refine), just not by Claude.
    if (mayShareWithAi(classify("people"), opts.shareConfidential)) lines.push(`People (name — roles — also called): ${dir.people.map((x) => `${inert(x.name, 60)} — ${(x.roles ?? []).join("/") || "?"}${x.aliases?.length ? ` — ${x.aliases.map((a) => inert(a, 40)).join(", ")}` : ""}`).join("; ") || "none"}.`);
    else lines.push("People: not shared. Give people's names exactly as spoken in proposals; the board matches them.");
  }

  if (p.permissions.has("production.view")) {
    const params: unknown[] = [];
    const { rows } = await pool.query(
      `SELECT id, code, title, channel, air_date, vo_due FROM records
        WHERE status = 'open' AND kind = 'assignment'${scopeClause(scope, "channel", params)}
        ORDER BY air_date NULLS LAST, id DESC LIMIT 250`, params).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    dir.videos = rows.map((r) => ({ id: Number(r.id), code: (r.code as string) ?? null, title: String(r.title ?? ""), channel: (r.channel as string) ?? null }));
    lines.push(`Videos in production (code | channel | title | air date):`);
    for (const r of rows) lines.push(`- ${inert(r.code, 20) || "no code"} | ${inert(r.channel, 40)} | ${inert(r.title, 120)} | ${r.air_date ? new Date(r.air_date as string).toISOString().slice(0, 10) : "no date"}`);
  }

  if (p.permissions.has("tasks.use")) {
    const { rows } = await pool.query("SELECT id, title FROM tasks WHERE status = 'open' ORDER BY id DESC LIMIT 80").catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    dir.tasks = rows.map((r) => ({ id: Number(r.id), title: String(r.title) }));
    if (rows.length) lines.push(`Open tasks: ${rows.map((r) => inert(r.title, 80)).join("; ")}.`);
  }

  if (p.permissions.has("policies.manage") || p.permissions.has("production.view")) {
    const { rows } = await pool.query("SELECT title, kind FROM knowledge_articles WHERE published AND ($1 OR audience = 'everyone') ORDER BY updated_at DESC LIMIT 40", [p.permissions.has("people.manage") || p.permissions.has("policies.manage")]).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    if (rows.length) lines.push(`Procedures and policies: ${rows.map((r) => `${inert(r.title, 80)} (${inert(r.kind, 20)})`).join("; ")}.`);
  }

  // Recent decisions the speaker approved: so "as we decided" can be linked, and repeats noticed.
  const { rows: decided } = await pool.query(
    `SELECT vp.title FROM voice_proposals vp JOIN voice_recordings vr ON vr.id = vp.recording_id
      WHERE vp.status = 'approved' AND vp.kind = 'decision' AND vr.account_id IS NOT DISTINCT FROM $1 ORDER BY vp.decided_at DESC LIMIT 20`, [p.accountId]).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  if (decided.length) lines.push(`Earlier decisions: ${decided.map((r) => inert(r.title, 120)).join("; ")}.`);

  // Money only when this person sees finance AND the owner allows sending confidential figures to the AI (S03-F14).
  if (p.permissions.has("finance.view") && p.channels === null && mayShareWithAi(classify("fin_invoices"), opts.shareConfidential)) {
    const { rows } = await pool.query("SELECT p.name, i.status, count(*)::int AS n FROM fin_invoices i JOIN fin_people p ON p.id = i.person_id WHERE i.status IN ('submitted', 'approved', 'disputed') GROUP BY 1, 2 ORDER BY 1 LIMIT 40").catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
    if (rows.length) lines.push(`Invoices waiting: ${rows.map((r) => `${inert(r.name, 60)} ${r.n} ${r.status}`).join("; ")}.`);
  }
  return { directory: dir, text: lines.join("\n") };
}
