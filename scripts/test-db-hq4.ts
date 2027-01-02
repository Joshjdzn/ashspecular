/**
 * Specular HQ 4.0 database checks: nothing reported that isn't real — every
 * Bridge scope returns real, minimal data (no placeholders), and System
 * Health shows the database, backups and the Bridge as measured.
 */
import type { Ctx } from "./test-db-sprint.js";

export async function hq4Tests({ t, pool, app }: Ctx): Promise<void> {
  const acc = await import("../src/db/accounts.js");
  const cookie = `${acc.SESSION_COOKIE}=${await acc.createSession((await acc.ensureOwner()).id)}`;
  const bridge = await import("../src/ecosystem/bridge.js");
  const { SCOPES } = await import("../src/ecosystem/contracts.js");
  await pool.query("INSERT INTO fin_people (name) SELECT 'Bridge Test Payee (synthetic)' WHERE NOT EXISTS (SELECT 1 FROM fin_people WHERE name = 'Bridge Test Payee (synthetic)')").catch(() => undefined);
  const outScopes = SCOPES["ash-hq"].filter((s) => s.direction === "out").map((s) => s.id as string);
  await bridge.setConnection("ash-hq", { status: "active", scopes: outScopes }, "test");
  const today = new Date().toISOString().slice(0, 10);
  const results: Record<string, unknown> = {};
  for (const scope of outScopes) {
    const r = await bridge.buildExport("ash-hq", scope, await bridge.getConnection("ash-hq"), { today });
    results[scope] = r.ok ? (r.envelope as { payload: unknown }).payload : r.reason;
  }
  const text = JSON.stringify(results);
  t("every outbound Bridge scope answers with real data — none says 'not yet produced'", [Object.values(results).every((v) => typeof v === "object"), text.includes("not yet produced")], [true, false]);
  t("…finance is monthly totals only (no payees or line items); commitments are counts", [Array.isArray((results["out:finance.summary"] as { months?: unknown[] }).months), text.includes("Bridge Test Payee"), typeof (results["out:owner.commitments"] as { openTasks?: number }).openTasks], [true, false, "number"]);
  const eos = await bridge.buildExport("entertainment-os", "out:coverage", { ...(await bridge.getConnection("ash-hq"))!, status: "active", scopes: ["out:coverage"] } as never, { today });
  t("Entertainment OS gets public published titles only", eos.ok && Array.isArray(((eos.envelope as { payload: { published?: unknown[] } }).payload).published), true);
  const unknown = await bridge.buildExport("ash-hq", "out:nonsense", { ...(await bridge.getConnection("ash-hq"))!, scopes: ["out:nonsense"] } as never, { today });
  t("a scope that doesn't exist is refused, not answered with a placeholder", unknown.ok, false);
  await bridge.setConnection("ash-hq", { status: "disabled", scopes: [] }, "test");

  const { integrationHealth } = await import("../src/web/integrations.js");
  const h = await integrationHealth();
  const get = (id: string) => h.find((x) => x.id === id);
  t("System Health includes the database (measured), backups (from what actually ran) and the Bridge (off unless live and enabled)", [get("database")?.state, Boolean(get("database")?.detail.some((d) => /answered in \d+ ms/.test(d))), Boolean(get("backups")), get("bridge")?.state], ["connected", true, true, "off"]);
  const page = await app.inject({ method: "GET", url: "/integrations", headers: { cookie } });
  t("…and the Integrations page shows them", [page.statusCode, page.body.includes("Database and release"), page.body.includes("Backups and restore tests")], [200, true, true]);
}
