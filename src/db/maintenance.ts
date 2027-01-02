/**
 * The write freeze for a release (S03-F02). While it's on:
 * - the board refuses changes (POSTs) with a plain 503 page, so nothing is
 *   half-saved and the person knows to try again (sign-in still works);
 * - background jobs skip their runs;
 * - the Discord bot leaves new messages unread and catches them up, once,
 *   when the freeze ends (intake_seen);
 * - the bridge's inbound endpoints answer 503 (peers retry).
 * Set with `npm run ops -- freeze on|off` (recorded in the audit history).
 * Read with a short cache so every request doesn't query it.
 */
import { pool, type Db } from "./pool.js";

export interface Maintenance { on: boolean; since: string | null; by: string; reason: string }
const OFF: Maintenance = { on: false, since: null, by: "", reason: "" };
let cached: { at: number; value: Maintenance } | null = null;
const TTL_MS = 3_000;

export async function maintenance(db: Db = pool, fresh = false): Promise<Maintenance> {
  if (!fresh && cached && Date.now() - cached.at < TTL_MS) return cached.value;
  const { rows } = await db.query("SELECT value FROM app_settings WHERE key = 'maintenance'").catch(() => ({ rows: [] as Array<{ value: string }> }));
  let value = OFF;
  try { if (rows[0]) value = { ...OFF, ...(JSON.parse(String(rows[0].value)) as Partial<Maintenance>) }; } catch { value = OFF; }
  cached = { at: Date.now(), value };
  return value;
}

export async function setMaintenance(db: Db, on: boolean, by: string, reason: string): Promise<Maintenance> {
  const value: Maintenance = on ? { on: true, since: new Date().toISOString(), by, reason } : OFF;
  await db.query("INSERT INTO app_settings (key, value, secret) VALUES ('maintenance', $1, false) ON CONFLICT (key) DO UPDATE SET value = $1", [JSON.stringify(value)]);
  cached = null;
  return value;
}

/** Tests only: forget the cached value. */
export const forgetMaintenance = () => { cached = null; };
