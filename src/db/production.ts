/**
 * The production plan's one studio-wide setting: the margin, how many days
 * before an upload's latest safe assign-by day to assign it (MARGIN_BOUNDS).
 */
import { randomUUID } from "node:crypto";
import { pool } from "./pool.js";
import { saveRecord } from "./records.js";
import { derive } from "../parse/derive.js";
import type { Extraction } from "../parse/schema.js";
import { MARGIN_BOUNDS, marginOf } from "../web/production.js";

const KEY = "assign_margin";

export async function getAssignMargin(): Promise<number> {
  const { rows } = await pool.query<{ value: string }>("SELECT value FROM app_settings WHERE key = $1", [KEY]);
  return rows[0] ? marginOf(rows[0].value) : MARGIN_BOUNDS.fallback;
}

/** Save it; one outside MARGIN_BOUNDS is refused (false). */
export async function saveAssignMargin(n: number): Promise<boolean> {
  if (!Number.isInteger(n) || n < MARGIN_BOUNDS.min || n > MARGIN_BOUNDS.max) return false;
  await pool.query(
    "INSERT INTO app_settings (key, value, secret, updated_at) VALUES ($1, $2, false, now()) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now()",
    [KEY, String(n)],
  );
  return true;
}

/** What the Assign form sends, already checked at the route. */
export interface BoardAssignment {
  channel: string;
  airDate: string;
  title: string;
  code: string | null;
  assignee: string | null;
  scriptUrl: string | null;
  note: string | null;
}

/**
 * Put a video on the board from the production queue's Assign form, read by
 * the same rules as a Discord assignment (derive): its category from its
 * channel, its VO due VO_BUFFER_DAYS before the upload. Its source is the
 * board ("board:…"), so when the team posts the same assignment in Discord
 * the bot fills this one in rather than adding a second (saveRecord).
 */
export async function assignFromBoard(a: BoardAssignment, by = "board"): Promise<number> {
  const raw = [`${a.code ? `${a.code} ` : ""}${a.title}`, `Channel: ${a.channel}`, `Air date: ${a.airDate}`, a.assignee ? `Assigned to: ${a.assignee}` : "", a.scriptUrl ? `Script: ${a.scriptUrl}` : "", a.note ?? ""].filter(Boolean).join("\n");
  const extraction: Extraction = {
    kind: "assignment", code: a.code, title: a.title, category: "unknown", channel: a.channel, tag: null, air_date: a.airDate, stage: "script",
    word_count: null, assignee: a.assignee, script_due: null, vo_due: null, deadline: null, version: null,
    links: a.scriptUrl ? [{ kind: /docs\.google\.com/i.test(a.scriptUrl) ? "docs" : /drive\.google\.com/i.test(a.scriptUrl) ? "drive" : "other", url: a.scriptUrl, label: "Script" }] : [],
    brief: null, note: a.note, confidence: 1,
  };
  const record = derive(extraction, raw);
  return saveRecord(record, { messageId: `board:${randomUUID()}`, channelId: "board", guildId: null, author: by, url: "", raw, parsedBy: "board" });
}
