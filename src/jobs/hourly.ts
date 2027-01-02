/**
 * The hourly read (at :07, and once shortly after boot): every linked
 * channel's uploads from YouTube, Network Overview's readings, then the
 * posting check for yesterday's videos, breakout alerts, and the Shorts
 * avatars' colours.
 */
import { scheduleJob } from "./runner.js";
import { moveWithRest } from "../web/moves.js";
import { syncUploads } from "./youtube.js";
import { announceBreakouts } from "./breakouts.js";
import { sampleAvatars } from "./avatars.js";
import { checkPosts, missedLine, reconcilePosts } from "./postcheck.js";
import { runNetworkRead } from "./network.js";
import { syncAnalytics } from "./analytics.js";
import { openMyDayBatches } from "./batches.js";
import { config } from "../config.js";
import { displayTitle } from "../web/page.js";
import { getRecord as getRecordById, restoreMoves } from "../db/records.js";
import { usDate } from "../parse/derive.js";
import { forgetGaps } from "../web/shell.js";

/** Read YouTube hourly (at :07), and once twenty seconds after boot, with YouTube Analytics alongside. Each step's failure is logged. */
export function startHourlyRead(): void {
  // S03-F13: the lease is checked between steps (and in every transaction), and each Discord message is sent at most once.
  type Fence = { assertOwner: () => Promise<void>; sendOnce: (key: string, send: () => Promise<void>) => Promise<"sent" | "already"> };
  const read = (why: string, f: Fence) =>
    syncUploads()
      .then(async (r) => { await f.assertOwner(); return r; })
      .then((r) => r.channels && console.log(`[uploads] ${why}: ${r.channels} channels, ${r.added} new, ${r.errors} failed`))
      .then(() => runNetworkRead())
      .then(() => f.assertOwner())
      .then(() => reconcilePosts(restoreMoves).catch((err) => (console.error("[posts] couldn't look for videos posted after all:", err), [])))
      .then((found) => {
        for (const f of found) console.log(`[posts] record ${f.recordId} was posted after all (${f.videoId})${f.restored ? ": its channel's schedule is back as it was" : ""}`);
        if (found.length) forgetGaps();
      })
      .then(() => f.assertOwner())
      .then(() => runPostCheck(f.sendOnce))
      .then(() => f.assertOwner())
      .then(() => announceBreakouts(new Date(), f.sendOnce))
      .then((n) => n && console.log(`[uploads] announced ${n} breakout${n === 1 ? "" : "s"}`))
      .then(() => sampleAvatars())
      .then((a) => (a.sampled || a.failed) && console.log(`[colours] ${a.sampled} avatars sampled, ${a.failed} failed`));
  // YouTube Analytics needs no API key and doesn't wait on the rest.
  const analytics = () =>
    syncAnalytics()
      .then((n) => (n ? `read ${n} channel${n === 1 ? "" : "s"}` : "nothing to read"));
  // The batches of the day My Day is on, if it moved on before they'd open (End my day): after a restart too.
  const myDay = () =>
    openMyDayBatches()
      .then((n) => (n ? `opened ${n} batch${n === 1 ? "" : "es"} for the day My Day is on` : "nothing to open"));
  // Each through the job runner: one instance at a time, recorded, pausable (jobs/runner.ts).
  scheduleJob("hourly-read", async ({ trigger, assertOwner, sendOnce }) => { await read(trigger, { assertOwner: () => assertOwner(), sendOnce }); return "read done"; }, { cron: "7 * * * *", bootDelayMs: 20_000 });
  scheduleJob("analytics", () => analytics(), { cron: "7 * * * *", bootDelayMs: 25_000 });
  scheduleJob("my-day-batches", () => myDay(), { cron: "7 * * * *", bootDelayMs: 30_000 });
}

/**
 * The daily posting check, after each hourly read: yesterday's scheduled
 * videos (and any day a channel couldn't be read on, up to two weeks back)
 * against what went up. Missed ones are pushed to today, the rest of the
 * channel with them, and posted to the digest channel on Discord.
 */
async function runPostCheck(once: (key: string, send: () => Promise<void>) => Promise<"sent" | "already">): Promise<void> {
  const r = await checkPosts(async (record, to, alone, from) => {
    const m = await moveWithRest(record, to, "posting", alone, from);
    return { ok: m.ok, moved: m.plan.moves.length };
  });
  if (r.checked.length) {
    console.log(`[posts] ${r.day}: ${r.checked.length} channels checked, ${r.posted.length} posted, ${r.missed.length} missed${r.waiting.length ? `, waiting on ${r.waiting.join(", ")}` : ""}`);
    forgetGaps();
  }
  if (!r.missed.length || !config.digestChannelId) return;
  try {
    const { client } = await import("../bot/client.js");
    if (!client.isReady()) return;
    const channel = await client.channels.fetch(config.digestChannelId);
    if (!channel?.isSendable()) return;
    const lines = await Promise.all(
      r.missed.map(async (m) => {
        const rec = await getRecordById(m.recordId);
        const link = config.publicUrl ? ` · [open](${config.publicUrl}/r/${m.recordId})` : "";
        return missedLine(m, rec ? displayTitle(rec) : `#${m.recordId}`, usDate) + link;
      }),
    );
    await once(`postcheck:${r.day}:${r.missed.map((m) => m.recordId).join(",")}`, async () => { await channel.send({
      content: `📅 **Not posted** — ${r.missed.length === 1 ? "pushed to today" : `${r.missed.length} videos pushed to today`}\n${lines.join("\n")}\nPosted after all? Open it and press *It was posted* to put the schedule back.`,
      allowedMentions: { parse: [] },
    }); });
  } catch (err) {
    console.error("[posts] couldn't post to Discord:", err);
  }
}
