/**
 * The overdue nudge.
 *
 * A deadline that passes quietly is the failure this whole system exists to
 * prevent, so once something is past its time the bot says so — once. Every
 * nudge is recorded against the record, which is what stops an hourly check
 * turning into an hourly nag about the same late video.
 *
 * Recurring batches (bits and reading) are left out: they go past 6pm most
 * days by design, and a notification you learn to ignore is worse than none.
 */
import { EmbedBuilder, type SendableChannels } from "discord.js";
import { config } from "../config.js";
import { pool } from "../db/pool.js";
import { voOwnerSql } from "../db/records.js";
import { ORG_TZ, renderIn } from "../parse/derive.js";

interface LateRow {
  id: number;
  code: string | null;
  title: string | null;
  channel: string | null;
  due: Date;
  /** A narrator's VO: who has it ("" when nobody does yet). Null when it's Ash's or not a VO. */
  narrator: string | null;
}

/** A deadline as it stands: Ash's days off move hers, never a narrator's VO. */
const standingDue = `CASE WHEN ${voOwnerSql("r")} = 'narrator' THEN COALESCE(r.vo_due, r.deadline, r.script_due) ELSE off_placed(r.id, COALESCE(r.vo_due, r.deadline, r.script_due)) END`;

/** Records past their time that nobody has been told about yet. */
export async function unNudged(): Promise<LateRow[]> {
  const { rows } = await pool.query<LateRow>(
    `SELECT r.id, r.code, r.title, r.channel,
            ${standingDue} AS due,
            CASE WHEN ${voOwnerSql("r")} = 'narrator' THEN COALESCE(p.name, '') END AS narrator
     FROM records r
     LEFT JOIN nudges n ON n.record_id = r.id
     LEFT JOIN vo_assignments a ON a.record_id = r.id
     LEFT JOIN fin_people p ON p.id = a.narrator_id
     WHERE r.status = 'open' AND r.paused_at IS NULL
       AND r.batch_no IS NULL
       AND n.record_id IS NULL
       AND ${standingDue} < now()
     ORDER BY due ASC
     LIMIT 10`,
  );
  return rows;
}

/** Posts one message covering everything newly late. Returns how many. */
export async function postNudge(channel: SendableChannels, once: (key: string, send: () => Promise<void>) => Promise<"sent" | "already"> = async (_k, s) => { await s(); return "sent"; }): Promise<number> {
  // S03-F13: claim first. Only the records this worker marks itself are announced, so two workers finding
  // the same late work at once announce it once.
  const found = await unNudged();
  if (!found.length) return 0;
  const claimed = new Set((await pool.query("INSERT INTO nudges (record_id) SELECT unnest($1::bigint[]) ON CONFLICT (record_id) DO NOTHING RETURNING record_id", [found.map((r) => r.id)])).rows.map((r) => Number(r.record_id)));
  const late = found.filter((r) => claimed.has(Number(r.id)));
  if (!late.length) return 0;

  const embed = new EmbedBuilder()
    .setColor(0xd4453a)
    .setTitle(late.length === 1 ? "Past its time" : `${late.length} past their time`)
    .setDescription(
      late
        .map((r) => {
          const link = config.publicUrl ? ` · [open](${config.publicUrl}/r/${r.id})` : "";
          const where = r.channel ? ` · ${r.channel}` : "";
          // A narrator's VO says whose it is, so nobody reads it as Ash's to record.
          const who = r.narrator === null ? "" : r.narrator ? ` · narrator: ${r.narrator}` : " · narrator VO, nobody assigned yet";
          return `**${r.code ? `${r.code} ` : ""}${r.title ?? "(untitled)"}**${where}${who}\n${renderIn(
            r.due,
            ORG_TZ,
            "ET",
          )}${link}`;
        })
        .join("\n\n"),
    );

  // If the send fails part-way the outcome is uncertain: the records stay marked (no repeat message) and the
  // failure shows in the job's outbox for someone to check.
  const r = await once(`nudge:${late.map((x) => x.id).join(",")}`, async () => { await channel.send({ embeds: [embed] }); });
  return r === "sent" ? late.length : 0;
}
