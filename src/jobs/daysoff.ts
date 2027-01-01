/**
 * Days off, kept whole: every few hours (and shortly after boot), any daily
 * batch or repeating task that falls on a day off ahead and isn't open yet is
 * opened and spread over the working days before it (catchUpDaysOff), so
 * nothing for a day off goes missing because it was added after the day was
 * marked.
 */
import { scheduleJob } from "./runner.js";
import { catchUpDaysOff } from "../web/routes/calendar.js";

export function startDaysOffJobs(): void {
  const run = () =>
    catchUpDaysOff().then((n) => (n ? `brought ${n} batch${n === 1 ? "" : "es"} or repeating task${n === 1 ? "" : "s"} ahead` : "nothing to bring ahead"));
  scheduleJob("days-off", run, { cron: "7 */4 * * *", bootDelayMs: 45_000 });
}
