/**
 * Data protection's scheduled work (ops/protection.ts): the nightly backup
 * (tiered daily/weekly/monthly, checked, copied off-site weekly, retention
 * applied) and the weekly restore test into a temporary database. Both run
 * through the job runner (lease, fencing, the release freeze) and take the
 * protection lock, so they never overlap each other or a migration.
 */
import { scheduleJob } from "./runner.js";
import { BACKUP_CRON, RESTORE_TEST_CRON, protectionActive, restoreTest, scheduledBackup } from "../ops/protection.js";

export const backupWork = async ({ assertOwner, trigger }: { assertOwner: () => Promise<void>; trigger: string }) => {
  if (trigger !== "manual" && !(await protectionActive())) return "data protection is off here (DATA_PROTECTION, or not production)";
  return scheduledBackup({ actor: trigger === "manual" ? "manual run" : "schedule", tier: trigger === "manual" ? "manual" : undefined, assertOwner });
};

export const restoreTestWork = async ({ trigger }: { trigger: string }) => {
  if (trigger !== "manual" && !(await protectionActive())) return "data protection is off here (DATA_PROTECTION, or not production)";
  const { withProtectionLock } = await import("../ops/protection.js");
  const r = await withProtectionLock(() => restoreTest({ actor: trigger === "manual" ? "manual run" : "schedule" }));
  if (!r.ok) throw new Error(r.message);
  return r.message;
};

export function startProtectionJobs(): void {
  scheduleJob("data-backup", ({ assertOwner, trigger }) => backupWork({ assertOwner: () => assertOwner(), trigger }), { cron: BACKUP_CRON.cron });
  scheduleJob("restore-test", ({ trigger }) => restoreTestWork({ trigger }), { cron: RESTORE_TEST_CRON.cron });
}
