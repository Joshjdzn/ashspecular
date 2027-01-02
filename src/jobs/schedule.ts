/**
 * The daily schedule.
 *
 * Batches open at each channel's opensAt in the catalog, in the studio's zone:
 * the Shorts channels at 6 AM on their 3 AM day, Specular's daily long-form
 * batch just after midnight on the calendar day.
 * It also runs once at boot: a container that was asleep at 6am would
 * otherwise skip the day entirely, and the opener is idempotent so a boot run
 * on a day already opened does nothing.
 */
import cron from "node-cron";
import { scheduleJob } from "./runner.js";
import { config } from "../config.js";
import { ORG_TZ, dateIn } from "../parse/derive.js";
import { openBatchesFor, recurringChannels } from "./batches.js";

/** Every distinct opening time in the catalog: Shorts at 6 AM, Specular just after midnight. */
function openingTimes(): string[] {
  return [...new Set(recurringChannels().map((c) => c.recurring?.opensAt ?? "06:00"))].sort();
}

async function run(reason: string, opensAt?: string): Promise<void> {
  try {
    // Each channel opens its own today (see batchDay): at 00:05 that's the
    // new calendar day for Specular, at 6 AM the new Shorts day.
    const result = await openBatchesFor(undefined, (c) => !opensAt || (c.recurring?.opensAt ?? "06:00") === opensAt);
    if (result.opened) {
      console.log(`[batches] ${reason}: opened ${result.opened}`);
    } else {
      console.log(`[batches] ${reason}: nothing to open`);
    }
  } catch (err) {
    console.error("[batches] failed:", err);
  }
}

/**
 * The morning digest. Skipped entirely when no channel is configured, so the
 * board can run without the bot and vice versa.
 */
function scheduleDigest(): void {
  if (!config.digestChannelId) {
    console.log("[digest] off — set DIGEST_CHANNEL_ID to turn it on");
    return;
  }
  if (!cron.validate(config.digestCron)) {
    console.error(`[digest] DIGEST_CRON is not a cron expression: ${config.digestCron}`);
    return;
  }

  scheduleJob("digest", async ({ sendOnce }) => {
    const { client } = await import("../bot/client.js");
    const channel = await client.channels.fetch(config.digestChannelId);
    if (!channel?.isSendable()) throw new Error("the digest channel is not one the bot can post in");
    // At most once a day, whichever worker gets there (the digest also keeps its own daily marker).
    let posted = false;
    const r = await sendOnce(`digest:${dateIn(ORG_TZ)}`, async () => { posted = await (await import("./digest.js")).postDigest(channel); });
    return r === "already" ? "already went out today (outbox)" : posted ? "posted" : "already went out today";
  }, { cron: config.digestCron });
  console.log(`[digest] ${config.digestCron} ${ORG_TZ} → channel ${config.digestChannelId}`);
}

/**
 * The overdue nudge, into the same channel as the digest. Hourly by default,
 * but it only ever speaks about records it has not spoken about before.
 */
function scheduleNudge(): void {
  if (!config.digestChannelId || !config.nudgeCron) return;
  if (!cron.validate(config.nudgeCron)) {
    console.error(`[nudge] NUDGE_CRON is not a cron expression: ${config.nudgeCron}`);
    return;
  }

  scheduleJob("nudge", async ({ assertOwner, sendOnce }) => {
    const { client } = await import("../bot/client.js");
    const channel = await client.channels.fetch(config.digestChannelId);
    if (!channel?.isSendable()) return "the digest channel isn't available";
    await assertOwner(); // a stale worker sends nothing; each record is flagged once (its own marker)
    const n = await (await import("./nudge.js")).postNudge(channel, sendOnce);
    return n ? `flagged ${n}` : "nothing new overdue";
  }, { cron: config.nudgeCron });
  console.log(`[nudge] ${config.nudgeCron} ${ORG_TZ}`);
}

export function startSchedule(options: { withDigest: boolean }): void {
  // Each opening time is its own tick of one job, so two instances never open the same day twice at once.
  for (const time of openingTimes()) {
    const [hh, mm] = time.split(":");
    scheduleJob("batches-open", () => run("scheduled", time).then(() => `opened for ${time}`), { cron: `${Number(mm ?? 0)} ${Number(hh ?? 6)} * * *` });
  }
  console.log(`[batches] opening daily at ${openingTimes().join(" and ")} ${ORG_TZ}`);

  // Catch up now in case an opening time passed while this was down.
  scheduleJob("batches-open", () => run("startup").then(() => "startup catch-up"), { bootDelayMs: 0 });

  // Only the half that holds a Discord connection can post the digest.
  if (options.withDigest) {
    scheduleDigest();
    scheduleNudge();
  }
}
