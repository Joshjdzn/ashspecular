/**
 * Catching up on Discord messages posted while the bot was stopped or the
 * board was frozen for a release (S03-F02). Every handled message is kept in
 * intake_seen; on start and when a freeze ends, each intake and tasks channel
 * is read from its last handled message onwards and anything not yet handled
 * goes through the normal intake — once. A message already filed as a record
 * or task is never re-read (that would overwrite edits made on the board).
 * A channel the bot has never handled anything in isn't back-filled.
 */
import { ChannelType, type Message } from "discord.js";
import { client, isIntakeChannel, isTasksChannel } from "./client.js";
import { pool } from "../db/pool.js";

const PAGES = 5; // up to 500 messages per channel per catch-up

/** Which fetched messages still need handling, oldest first (pure: tested). */
export function toCatchUp(messages: Array<{ id: string; bot: boolean }>, handled: Set<string>, selfId: string | null): string[] {
  return messages
    .filter((m) => !m.bot && m.id !== selfId && !handled.has(m.id))
    .map((m) => m.id)
    .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
}

async function cursorFor(channelId: string): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT max(id) AS c FROM (
       SELECT message_id::numeric AS id FROM intake_seen WHERE channel_id = $1
       UNION ALL SELECT source_message_id::numeric FROM records WHERE source_channel_id = $1 AND source_message_id ~ '^[0-9]+$') x`, [channelId]);
  return rows[0]?.c ? String(rows[0].c) : null;
}

export async function catchUp(handle: (m: Message) => Promise<void>): Promise<number> {
  let done = 0;
  for (const ch of client.channels.cache.values()) {
    if (ch.type !== ChannelType.GuildText) continue;
    if (!isIntakeChannel(ch.id, ch.name) && !isTasksChannel(ch.id, ch.name)) continue;
    const cursor = await cursorFor(ch.id).catch((err) => (console.error("[bot] catch-up cursor failed:", err), null));
    if (!cursor) continue;
    const fetched: Message[] = [];
    let after = cursor;
    for (let i = 0; i < PAGES; i++) {
      const page = await ch.messages.fetch({ after, limit: 100 }).catch((err) => (console.error(`[bot] catch-up couldn't read #${ch.name}:`, err), null));
      if (!page || !page.size) break;
      fetched.push(...page.values());
      after = [...page.keys()].reduce((a, b) => (BigInt(a) > BigInt(b) ? a : b));
      if (page.size < 100) break;
    }
    if (!fetched.length) continue;
    const ids = fetched.map((m) => m.id);
    const { rows } = await pool.query(
      "SELECT message_id AS id FROM intake_seen WHERE message_id = ANY($1) UNION SELECT source_message_id FROM records WHERE source_message_id = ANY($1) UNION SELECT source_message_id FROM tasks WHERE source_message_id = ANY($1)", [ids]);
    const handled = new Set(rows.map((r) => String(r.id)));
    const byId = new Map(fetched.map((m) => [m.id, m]));
    for (const id of toCatchUp(fetched.map((m) => ({ id: m.id, bot: m.author.bot })), handled, client.user?.id ?? null)) {
      await handle(byId.get(id)!).catch((err) => console.error(`[bot] catch-up of ${id} failed:`, err));
      done++;
    }
  }
  if (done) console.log(`[bot] caught up ${done} message(s) posted while it was away`);
  return done;
}

/** Whether a message was handled already (the gateway can deliver twice), and record it once handled. */
export async function alreadySeen(messageId: string): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM intake_seen WHERE message_id = $1", [messageId]);
  return rows.length > 0;
}
export async function markSeen(messageId: string, channelId: string, kind: "record" | "task" | "ignored", outcome = ""): Promise<void> {
  await pool.query("INSERT INTO intake_seen (message_id, channel_id, kind, outcome) VALUES ($1, $2, $3, $4) ON CONFLICT (message_id) DO NOTHING", [messageId, channelId, kind, outcome.slice(0, 200)])
    .catch((err) => console.error("[bot] couldn't record a handled message:", err));
}
