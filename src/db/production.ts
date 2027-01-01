/**
 * The production plan's one studio-wide setting: the margin, how many days
 * before an upload's latest safe assign-by day to assign it (MARGIN_BOUNDS).
 */
import { auditSafely } from "./audit.js";
import { DEFAULT_EDIT_GATE, readyForEditingSql } from "../narration/status.js";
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

/**
 * A video's VO is in, so it can go to an editor: you recorded it (done), or
 * the narrator's VO is submitted or approved. Until then no editor can be
 * given it. One rule, used by the list and by Assign video itself.
 */
const VO_READY = (r: string) => readyForEditingSql(r, DEFAULT_EDIT_GATE);

/**
 * Videos that need an editor, on the 6-day schedule: not uploaded, not
 * paused, with nobody editing them yet, from `since` to `until`. One whose VO
 * is in (done: recorded, or a narrator's approved) only if it was finished
 * since editors were tracked (migration 060): older ones were handed out in
 * Discord. One whose VO isn't in yet, so its editor can be lined up ahead.
 */
export async function videosToEdit(since: string, until: string): Promise<Array<{ id: number; channel: string; title: string; code: string | null; airDate: string; voDue: Date | null; voIn: boolean }>> {
  const { rows } = await pool.query(
    `SELECT r.id, r.channel, COALESCE(r.title, r.code, 'Untitled') AS title, r.code, to_char(r.air_date, 'YYYY-MM-DD') AS air, r.vo_due,
            ${VO_READY("r")} AS vo_in
       FROM records r
      WHERE r.status IN ('done', 'open') AND r.uploaded_at IS NULL AND r.paused_at IS NULL AND r.batch_no IS NULL AND r.kind <> 'review'
        AND r.channel IS NOT NULL AND r.air_date >= $1::date
        AND (r.status = 'open' AND r.air_date <= $2::date
             OR r.status = 'done' AND r.done_at >= COALESCE((SELECT value::timestamptz FROM app_settings WHERE key = 'edit_tracking_since'), now()))
        AND NOT EXISTS (SELECT 1 FROM edit_assignments e WHERE e.record_id = r.id)
      ORDER BY r.air_date, r.id`,
    [since, until],
  );
  return rows.map((r) => ({ id: Number(r.id), channel: String(r.channel), title: String(r.title), code: r.code ?? null, airDate: String(r.air), voDue: r.vo_due ?? null, voIn: Boolean(r.vo_in) }));
}

/** Give a video to an editor (Assign video), once its VO is in: false (and nothing saved) before. Again replaces who has it. */
export async function assignEditor(recordId: number, editor: string, note = ""): Promise<boolean> {
  await auditSafely({ action: "assignment.editor", entityType: "record", entityId: recordId, after: { editor: editor.slice(0, 80) } });
  const { rowCount } = await pool.query(
    `INSERT INTO edit_assignments (record_id, editor, note) SELECT r.id, $2, $3 FROM records r WHERE r.id = $1 AND ${VO_READY("r")}
     ON CONFLICT (record_id) DO UPDATE SET editor = EXCLUDED.editor, note = EXCLUDED.note, assigned_at = now()`,
    [recordId, editor.slice(0, 80), note.slice(0, 500)],
  );
  return Boolean(rowCount);
}

/** Who's edited lately, most recent first: the Assign video box suggests them. */
export async function knownEditors(limit = 20): Promise<string[]> {
  const { rows } = await pool.query("SELECT editor FROM edit_assignments GROUP BY editor ORDER BY max(assigned_at) DESC LIMIT $1", [limit]);
  return rows.map((r) => String(r.editor));
}
