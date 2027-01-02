/**
 * One-off data repairs, run deliberately instead of at every start.
 *
 *   npm run repair -- list
 *   npm run repair -- <name>            dry run: says what it would change
 *   npm run repair -- <name> --apply    changes it, recording each change in the audit trail
 *
 * Against production or staging it also needs CONFIRM_PRODUCTION=<db name>
 * (and a verified backup first: DEPLOYMENT.md).
 */
import "../src/preflight.js";
import { actingAs } from "../src/context.js";
import { auditSafely } from "../src/db/audit.js";
import { pool } from "../src/db/pool.js";
import { assertSafeTarget, assertUnmarkedOrConfirmed } from "../src/db/release.js";
import { restoreMoves } from "../src/db/records.js";
import { repairCatchUpPushes } from "../src/jobs/postcheck.js";

interface Repair {
  name: string;
  what: string;
  run: (apply: boolean) => Promise<string[]>;
}

const REPAIRS: Repair[] = [
  {
    name: "catch-up-pushes",
    what: "Undo the first posting catch-up's multi-day pushes (2026). Runs once; a flag in app_settings records it. Pushes changed by hand since are left alone.",
    run: async (apply) => {
      const r = await repairCatchUpPushes(restoreMoves, { dryRun: !apply });
      if (!r) return ["already done (flag set): nothing to change"];
      return [...r.restored.map((x) => `${apply ? "put back" : "would put back"}: ${x}`), ...r.left.map((x) => `left (changed since): ${x}`)];
    },
  },
];

const [name, ...rest] = process.argv.slice(2);
const apply = rest.includes("--apply");

async function main(): Promise<number> {
  if (!name || name === "list") {
    for (const r of REPAIRS) console.log(`${r.name}\n  ${r.what}`);
    return 0;
  }
  const repair = REPAIRS.find((r) => r.name === name);
  if (!repair) {
    console.error(`No repair called "${name}". Try: npm run repair -- list`);
    return 1;
  }
  if (apply) { assertSafeTarget(`repair ${name}`); await assertUnmarkedOrConfirmed(`repair ${name}`); }
  const operator = process.env.OPERATOR?.trim() || process.env.USER || "operator";
  const lines = await actingAs({ type: "system", id: null, label: `repair by ${operator}` }, `repair:${name}`, async () => {
    const out = await repair.run(apply);
    await auditSafely({ action: `repair.${name}`, entityType: "repair", entityId: name, after: { lines: out.length }, result: apply ? "ok" : "dry-run" });
    return out;
  });
  console.log(`${apply ? "Applied" : "Dry run (nothing changed; add --apply)"}: ${name}`);
  for (const l of lines) console.log(`  ${l}`);
  return 0;
}

main()
  .then(async (code) => {
    await pool.end();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error("[repair] failed:", err);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
