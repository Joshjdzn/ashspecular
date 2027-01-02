/**
 * Stored credentials: where they stand, and re-encrypting them under the
 * current data key (src/db/crypto.ts).
 *
 *   npm run keys -- status           how many values, in which format/key, and whether each opens
 *   npm run keys -- rotate           dry run: what would be re-encrypted
 *   npm run keys -- rotate --apply   re-encrypt everything under DATA_ENCRYPTION_KEY, in one transaction
 *   npm run keys -- generate         print a new random 32-byte key (hex) to put in DATA_ENCRYPTION_KEY
 *
 * Rotation refuses to start if any stored value can't be opened with the
 * keys it has (LEGACY_KEY_SECRET / SESSION_SECRET / DASHBOARD_PASSWORD for
 * legacy values, DATA_ENCRYPTION_KEY and DATA_ENCRYPTION_KEY_PREVIOUS for v2):
 * it never writes a blank or an unreadable value. Each new value is opened
 * again before the transaction commits. Values are never printed.
 */
import "../src/preflight.js";
import { randomBytes } from "node:crypto";
import { actingAs } from "../src/context.js";
import { audit } from "../src/db/audit.js";
import { SEALED_LOCATIONS, dataKeys, formatOf, isCurrent, openValue, sealValue } from "../src/db/crypto.js";
import { inTransaction, pool } from "../src/db/pool.js";
import { assertSafeTarget, assertUnmarkedOrConfirmed } from "../src/db/release.js";

export const SEALED = SEALED_LOCATIONS;

export interface SealedValue {
  table: string;
  column: string;
  id: string;
  sealed: string;
}

export async function readSealed(db: Pick<typeof pool, "query"> = pool): Promise<SealedValue[]> {
  const out: SealedValue[] = [];
  for (const s of SEALED) {
    const exists = await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2", [s.table, s.column]);
    if (!exists.rows.length) continue;
    const { rows } = await db.query(`SELECT ${s.key} AS id, ${s.column} AS v FROM ${s.table} WHERE ${s.where} ORDER BY 1`);
    for (const r of rows) out.push({ table: s.table, column: s.column, id: String(r.id), sealed: String(r.v) });
  }
  return out;
}

export function summarise(values: SealedValue[]): { total: number; byFormat: Record<string, number>; unreadable: string[]; stale: number } {
  const byFormat: Record<string, number> = {};
  const unreadable: string[] = [];
  let stale = 0;
  for (const v of values) {
    const f = formatOf(v.sealed);
    const label = f.kind === "v2" ? `v2:${f.keyId}` : "legacy";
    byFormat[label] = (byFormat[label] ?? 0) + 1;
    if (openValue(v.sealed) === null) unreadable.push(`${v.table}:${v.id}`);
    if (!isCurrent(v.sealed)) stale += 1;
  }
  return { total: values.length, byFormat, unreadable, stale };
}

/** Re-encrypt every value not already under the current key. Returns how many changed. */
export async function rotate(apply: boolean): Promise<{ changed: number; skipped: number }> {
  const { current, problems } = dataKeys();
  if (problems.length) throw new Error(problems.join(" "));
  if (!current) throw new Error("DATA_ENCRYPTION_KEY isn't set: generate one (npm run keys -- generate), set it, then rotate.");
  return inTransaction(async (c) => {
    const values = await readSealed(c);
    const s = summarise(values);
    if (s.unreadable.length) throw new Error(`${s.unreadable.length} stored value(s) can't be opened with the keys available (${s.unreadable.join(", ")}). Set LEGACY_KEY_SECRET to the secret they were sealed with. Nothing was changed.`);
    let changed = 0;
    for (const v of values) {
      if (isCurrent(v.sealed)) continue;
      const plain = openValue(v.sealed)!;
      const next = sealValue(plain);
      if (openValue(next) !== plain) throw new Error(`re-encrypted ${v.table}:${v.id} didn't open again; nothing was changed`);
      changed += 1;
      if (!apply) continue;
      const def = SEALED.find((d) => d.table === v.table && d.column === v.column)!;
      await c.query(`UPDATE ${def.table} SET ${def.column} = $2 WHERE ${def.key} = $1`, [v.id, next]);
    }
    if (apply) await audit({ action: "secrets.rotated", entityType: "secrets", entityId: current.id, after: { reencrypted: changed, total: values.length, keyId: current.id } }, c);
    return { changed, skipped: values.length - changed };
  });
}

async function main(): Promise<number> {
  const [cmd] = process.argv.slice(2);
  const apply = process.argv.includes("--apply");
  if (cmd === "generate") {
    console.log(randomBytes(32).toString("hex"));
    console.log("Keep it in a password manager AND in DATA_ENCRYPTION_KEY. Losing it makes v2 values unreadable.");
    return 0;
  }
  if (cmd === "status") {
    const s = summarise(await readSealed());
    const { current, readable, problems } = dataKeys();
    console.log(JSON.stringify({ values: s.total, byFormat: s.byFormat, unreadable: s.unreadable, notUnderCurrentKey: s.stale, currentKey: current?.id ?? "none (legacy sealing)", readableKeys: readable.map((k) => k.id), problems }, null, 2));
    return s.unreadable.length ? 1 : 0;
  }
  if (cmd === "rotate") {
    if (apply) { assertSafeTarget("keys rotate"); await assertUnmarkedOrConfirmed("keys rotate"); }
    const r = await actingAs({ type: "system", id: null, label: `keys rotate by ${process.env.OPERATOR?.trim() || process.env.USER || "operator"}` }, "keys", () => rotate(apply));
    console.log(`${apply ? "Re-encrypted" : "Would re-encrypt"} ${r.changed} value(s); ${r.skipped} already under the current key.${apply ? " Keep DATA_ENCRYPTION_KEY_PREVIOUS set until every instance runs with the new key." : " Add --apply to do it."}`);
    return 0;
  }
  console.log("npm run keys -- status | rotate [--apply] | generate");
  return cmd ? 1 : 0;
}

if (process.argv[1] && /keys\.(ts|js)$/.test(process.argv[1])) {
  main()
    .then(async (code) => {
      await pool.end();
      process.exit(code);
    })
    .catch(async (err) => {
      console.error(`[keys] ${err instanceof Error ? err.message : err}`);
      await pool.end().catch(() => undefined);
      process.exit(1);
    });
}
