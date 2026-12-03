/**
 * Narration's background work: every ten minutes (and shortly after boot),
 * VOs waiting on an activated channel go to its narrator — so a video filed
 * from Discord reaches its narrator without anyone opening a page.
 */
import cron from "node-cron";
import { autoAssign } from "../db/narration.js";

export function startNarrationJobs(): void {
  const run = () =>
    autoAssign()
      .then((n) => n && console.log(`[narration] gave ${n} VO${n === 1 ? "" : "s"} to their channels' narrators`))
      .catch((err) => console.error("[narration] auto-assign failed:", err));
  cron.schedule("*/10 * * * *", run);
  setTimeout(run, 30_000).unref();
}
