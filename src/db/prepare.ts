/**
 * Getting the database ready, once per process, whichever half asks first
 * (start.ts for the bot and the schedule, startWeb for the board): the schema
 * checked (and, only where release.ts allows it, migrated), a pre-deploy
 * backup on a protected database (ops/protection.ts), then the API keys
 * and limits set in Settings, then the channels added or renamed there —
 * before anything files, opens a batch or calls out. Both keep themselves
 * current afterwards (once a minute), so a second process sees what the
 * board saves.
 *
 * Nothing here repairs or rewrites data: one-off repairs are explicit
 * commands (scripts/repair.ts), audited, with a dry run.
 */
import { ensureSchema } from "./release.js";
import { loadKeys, startKeySync } from "./keys.js";
import { loadChannelSettings, startChannelSync } from "./channelsettings.js";

let ready: Promise<void> | null = null;

export function prepareDatabase(): Promise<void> {
  ready ??= (async () => {
    await ensureSchema();
    // A checked backup before a new deploy serves anything (production/staging; ops/protection.ts).
    const { deployCheck } = await import("../ops/protection.js");
    await deployCheck();
    await loadKeys().catch((err) => console.error("[keys] load failed:", err));
    startKeySync();
    await loadChannelSettings().catch((err) => console.error("[channels] load failed:", err));
    startChannelSync();
  })();
  return ready;
}
