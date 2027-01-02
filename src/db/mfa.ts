/**
 * Multi-factor sign-in, recovery codes, temporary grants and the legacy
 * shared-password switch (S02-F10, §6).
 */
import { createHash } from "node:crypto";
import { base32Decode, newRecoveryCodes, newSecret, verifyTotp } from "../auth/totp.js";
import { audit } from "./audit.js";
import { openValue, sealValue } from "./crypto.js";
import { inTransaction, pool } from "./pool.js";

const codeHash = (accountId: number, code: string) => createHash("sha256").update(`recovery|${accountId}|${code.trim().toLowerCase().replace(/\s/g, "")}`).digest("hex");

export interface MfaState { enabled: boolean; enabledAt: Date | null; recoveryLeft: number; pending: boolean }

export async function mfaState(accountId: number): Promise<MfaState> {
  const { rows } = await pool.query(
    "SELECT mfa_enabled_at, mfa_pending_sealed IS NOT NULL AS pending, (SELECT count(*)::int FROM account_recovery_codes r WHERE r.account_id = a.id AND r.used_at IS NULL) AS left FROM accounts a WHERE id = $1",
    [accountId],
  );
  const r = rows[0];
  return { enabled: Boolean(r?.mfa_enabled_at), enabledAt: r?.mfa_enabled_at ?? null, recoveryLeft: Number(r?.left ?? 0), pending: Boolean(r?.pending) };
}

/** Start enrolment: a new secret, kept sealed as pending until a code from it is confirmed. */
export async function startEnrolment(accountId: number): Promise<string> {
  const secret = newSecret();
  await pool.query("UPDATE accounts SET mfa_pending_sealed = $2 WHERE id = $1", [accountId, sealValue(secret)]);
  return secret;
}

export async function pendingSecret(accountId: number): Promise<string | null> {
  const { rows } = await pool.query("SELECT mfa_pending_sealed FROM accounts WHERE id = $1", [accountId]);
  return rows[0]?.mfa_pending_sealed ? openValue(String(rows[0].mfa_pending_sealed)) : null;
}

/** Confirm enrolment with a code from the pending secret. Returns the recovery codes (shown once), or null for a wrong code. */
export async function confirmEnrolment(accountId: number, code: string, at = Date.now(), currentSession: number | null = null): Promise<string[] | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT mfa_pending_sealed FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
    const secret = rows[0]?.mfa_pending_sealed ? openValue(String(rows[0].mfa_pending_sealed)) : null;
    if (!secret) return null;
    const step = verifyTotp(secret, code, null, at);
    if (step === null) return null;
    const codes = newRecoveryCodes();
    await c.query("UPDATE accounts SET mfa_secret_sealed = mfa_pending_sealed, mfa_pending_sealed = NULL, mfa_enabled_at = now(), mfa_last_step = $2 WHERE id = $1", [accountId, step]);
    await c.query("DELETE FROM account_recovery_codes WHERE account_id = $1", [accountId]);
    for (const k of codes) await c.query("INSERT INTO account_recovery_codes (account_id, code_hash) VALUES ($1, $2)", [accountId, codeHash(accountId, k)]);
    // Turning MFA on closes the way round it: this account's other sign-ins made without a code end now (§7).
    // The one setting it up has just proved the code, so it counts as two-step from here.
    const ended = await c.query("UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL AND NOT mfa AND id IS DISTINCT FROM $2 RETURNING id", [accountId, currentSession]);
    if (currentSession) await c.query("UPDATE sessions SET mfa = true, reauth_at = now() WHERE id = $1 AND account_id = $2", [currentSession, accountId]);
    await audit({ action: "account.mfa.enabled", entityType: "account", entityId: accountId, after: { recoveryCodes: codes.length, otherSignInsEnded: ended.rows.length } }, c);
    return codes;
  });
}

/** Check a sign-in code: a TOTP code (single use) or an unused recovery code (used up). */
export async function checkSecondFactor(accountId: number, code: string, at = Date.now()): Promise<"totp" | "recovery" | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT mfa_secret_sealed, mfa_last_step FROM accounts WHERE id = $1 FOR UPDATE", [accountId]);
    const secret = rows[0]?.mfa_secret_sealed ? openValue(String(rows[0].mfa_secret_sealed)) : null;
    if (!secret) return null;
    if (/^\d{6}$/.test(code.replace(/\s/g, ""))) {
      const step = verifyTotp(secret, code, rows[0].mfa_last_step === null ? null : Number(rows[0].mfa_last_step), at);
      if (step === null) return null;
      await c.query("UPDATE accounts SET mfa_last_step = $2 WHERE id = $1", [accountId, step]);
      return "totp";
    }
    const used = await c.query("UPDATE account_recovery_codes SET used_at = now() WHERE account_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id", [accountId, codeHash(accountId, code)]);
    if (!used.rows.length) return null;
    await audit({ action: "account.mfa.recovery_code_used", entityType: "account", entityId: accountId }, c);
    return "recovery";
  });
}

export async function disableMfa(accountId: number, by: string): Promise<void> {
  await inTransaction(async (c) => {
    await c.query("UPDATE accounts SET mfa_secret_sealed = NULL, mfa_pending_sealed = NULL, mfa_enabled_at = NULL, mfa_last_step = NULL WHERE id = $1", [accountId]);
    await c.query("DELETE FROM account_recovery_codes WHERE account_id = $1", [accountId]);
    await audit({ action: "account.mfa.disabled", entityType: "account", entityId: accountId, after: { by } }, c);
  });
}

export async function regenerateRecovery(accountId: number): Promise<string[]> {
  return inTransaction(async (c) => {
    const codes = newRecoveryCodes();
    await c.query("DELETE FROM account_recovery_codes WHERE account_id = $1", [accountId]);
    for (const k of codes) await c.query("INSERT INTO account_recovery_codes (account_id, code_hash) VALUES ($1, $2)", [accountId, codeHash(accountId, k)]);
    await audit({ action: "account.mfa.recovery_regenerated", entityType: "account", entityId: accountId }, c);
    return codes;
  });
}

// ── the shared (legacy) password ─────────────────────────────────────────

/** Whether the shared studio password may still sign in. On until the owner turns it off. */
export async function legacyLoginEnabled(): Promise<boolean> {
  const { rows } = await pool.query("SELECT value FROM app_settings WHERE key = 'legacy_login'").catch(() => ({ rows: [] as Array<{ value: string }> }));
  return rows[0]?.value !== "disabled";
}

/** Why the owner can't turn the shared password off yet (so they can't lock themselves out), or []. */
export async function legacyRetirementBlockers(ownerId: number): Promise<string[]> {
  const { rows } = await pool.query("SELECT email, password_hash IS NOT NULL AS pw FROM accounts WHERE id = $1 AND is_owner", [ownerId]);
  const o = rows[0];
  const s = await mfaState(ownerId);
  const out: string[] = [];
  if (!o?.email) out.push("give your account an email address");
  if (!o?.pw) out.push("set a password for your own account");
  if (!s.enabled) out.push("turn on two-step sign-in (MFA)");
  if (s.recoveryLeft < 5) out.push("keep at least 5 unused recovery codes");
  return out;
}

export async function setLegacyLogin(on: boolean, by: string): Promise<void> {
  await inTransaction(async (c) => {
    await c.query("INSERT INTO app_settings (key, value, secret) VALUES ('legacy_login', $1, false) ON CONFLICT (key) DO UPDATE SET value = $1", [on ? "enabled" : "disabled"]);
    // Turning it off ends the old shared cookie (checked per request) AND every session the shared password
    // started — including ones from before sessions recorded their origin ('unknown') that didn't pass a code (§7).
    const ended = on ? { rows: [] } : await c.query("UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL AND (origin = 'shared' OR (origin = 'unknown' AND NOT mfa)) RETURNING id");
    await audit({ action: on ? "account.legacy_login.enabled" : "account.legacy_login.disabled", entityType: "secrets", entityId: "legacy_login", after: { by, sessionsEnded: ended.rows.length } }, c);
  });
}

// ── temporary access ───────────────────────────────────────────────────────

export async function liveGrants(accountId: number): Promise<string[]> {
  const { rows } = await pool.query("SELECT permission FROM access_grants WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > now()", [accountId]);
  return rows.map((r) => String(r.permission));
}

export const secretLooksValid = (s: string) => { try { return base32Decode(s).length >= 10; } catch { return false; } };
