/**
 * Narration's background work: every ten minutes (and shortly after boot),
 * VOs waiting on an activated channel go to its narrator — so a video filed
 * from Discord reaches its narrator without anyone opening a page.
 */
import { scheduleJob } from "./runner.js";
import { autoAssign } from "../db/narration.js";

export function startNarrationJobs(): void {
  const run = () =>
    autoAssign().then((n) => (n ? `gave ${n} VO${n === 1 ? "" : "s"} to their channels' narrators` : "nothing to give out"));
  scheduleJob("narration-assign", run, { cron: "*/10 * * * *", bootDelayMs: 30_000 });
}
