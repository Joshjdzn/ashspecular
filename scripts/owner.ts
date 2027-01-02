/**
 * Owner recovery, from a shell with the database's URL (never from the web):
 *
 *   npm run owner -- status               the owner account and how many others exist
 *   npm run owner -- reset-link           a one-time password reset link for the owner (24 h)
 *   npm run owner -- unlock               clear the owner's failed-sign-in lock
 *   npm run owner -- sessions-end         end every individual sign-in
 *   npm run owner -- legacy-login on|off  let the shared studio password sign in again (emergency), or stop it
 *   npm run owner -- mfa-off              remove the owner's authenticator (lost phone and recovery codes)
 *
 * The studio password (DASHBOARD_PASSWORD, or the one set in Settings; reset
 * with DASHBOARD_PASSWORD_RESET=true) signs in as the owner while it's on.
 * Once retired in Settings → Security, this shell is the way back in, so the
 * owner can't be locked out by the accounts system.
 * Against production: CONFIRM_PRODUCTION=<db name> for anything that writes.
 */
import "../src/preflight.js";
import { actingAs } from "../src/context.js";
import { createPasswordReset, ensureOwner } from "../src/db/accounts.js";
import { audit } from "../src/db/audit.js";
import { disableMfa, setLegacyLogin } from "../src/db/mfa.js";
import { pool } from "../src/db/pool.js";
import { assertSafeTarget, assertUnmarkedOrConfirmed } from "../src/db/release.js";

async function main(): Promise<number> {
  const [cmd] = process.argv.slice(2);
  const operator = { type: "system" as const, id: null, label: `owner recovery by ${process.env.OPERATOR?.trim() || process.env.USER || "operator"}` };
  if (cmd === "status") {
    const { rows } = await pool.query("SELECT display_name, email IS NOT NULL AS has_email, password_hash IS NOT NULL AS has_password, locked_until, last_login_at FROM accounts WHERE is_owner");
    const others = await pool.query("SELECT status, count(*)::int AS n FROM accounts WHERE NOT is_owner GROUP BY status");
    console.log(JSON.stringify({ owner: rows[0] ?? "not created yet (first sign-in with the studio password creates it)", others: others.rows }, null, 2));
    return 0;
  }
  const arg = process.argv[3];
  if (cmd === "legacy-login" && arg !== "on" && arg !== "off") {
    console.log("npm run owner -- legacy-login on|off");
    return 1;
  }
  if (!["reset-link", "unlock", "sessions-end", "legacy-login", "mfa-off"].includes(cmd ?? "")) {
    console.log("npm run owner -- status | reset-link | unlock | sessions-end | legacy-login on|off | mfa-off");
    return cmd ? 1 : 0;
  }
  assertSafeTarget(`owner ${cmd}`);
  await assertUnmarkedOrConfirmed(`owner ${cmd}`);
  return actingAs(operator, `owner:${cmd}`, async () => {
    const owner = await ensureOwner();
    if (cmd === "reset-link") {
      const token = await createPasswordReset(owner.id, null);
      const base = process.env.PUBLIC_URL?.trim().replace(/\/+$/, "") || "https://<your board>";
      console.log(`One-time link (24 hours): ${base}/reset/${token}`);
    } else if (cmd === "unlock") {
      await pool.query("UPDATE accounts SET failed_logins = 0, locked_until = NULL WHERE id = $1", [owner.id]);
      await audit({ action: "account.unlocked", entityType: "account", entityId: owner.id });
      console.log("Unlocked.");
    } else if (cmd === "legacy-login") {
      await setLegacyLogin(arg === "on", operator.label);
      console.log(arg === "on" ? "The studio password signs in again (through your authenticator, if you have one)." : "The studio password no longer signs in.");
    } else if (cmd === "mfa-off") {
      await disableMfa(owner.id, operator.label);
      console.log("Authenticator removed from the owner account. Set it up again at /account.");
    } else {
      const { rowCount } = await pool.query("UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL");
      await audit({ action: "sessions.ended-all", entityType: "sessions", after: { ended: rowCount ?? 0 } });
      console.log(`Ended ${rowCount ?? 0} sign-in(s).`);
    }
    return 0;
  });
}

main()
  .then(async (code) => {
    await pool.end();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(`[owner] ${err instanceof Error ? err.message : err}`);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
