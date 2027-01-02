/**
 * Passkeys (WebAuthn, §7): register one from the account page, sign in with
 * it from the sign-in page. Verification is done by @simplewebauthn/server;
 * this module keeps the credentials and the single-use challenges.
 *
 * The relying party is the board's own address: PUBLIC_URL when it's set
 * (production), otherwise the address the request came to (local use). A
 * passkey made for one address doesn't work on another — that's WebAuthn's
 * protection against look-alike sites.
 */
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { config } from "../config.js";
import { newToken, tokenHash } from "./accounts.js";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";

export const PASSKEY_COOKIE = "sq_wa";
const CHALLENGE_MINUTES = 5;

export interface RelyingParty { id: string; origin: string }

/** Where passkeys belong: PUBLIC_URL when set, else the request's own host (read at call time; Settings can't change it, config does). */
export function relyingParty(protocol: string, host: string | undefined): RelyingParty | null {
  const base = config.publicUrl || (host ? `${protocol}://${host}` : "");
  try {
    const u = new URL(base);
    return { id: u.hostname, origin: u.origin };
  } catch {
    return null;
  }
}

async function keepChallenge(purpose: "register" | "signin", challenge: string, accountId: number | null): Promise<string> {
  const token = newToken();
  await pool.query("DELETE FROM webauthn_challenges WHERE expires_at < now()");
  await pool.query(
    "INSERT INTO webauthn_challenges (token_hash, account_id, purpose, challenge, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))",
    [tokenHash(token), accountId, purpose, challenge, CHALLENGE_MINUTES],
  );
  return token;
}

/** Use a challenge up (single use, whether or not the answer verifies). */
async function takeChallenge(token: string | undefined, purpose: "register" | "signin", accountId: number | null): Promise<string | null> {
  if (!token) return null;
  const { rows } = await pool.query(
    "DELETE FROM webauthn_challenges WHERE token_hash = $1 AND purpose = $2 AND account_id IS NOT DISTINCT FROM $3 RETURNING challenge, expires_at > now() AS live",
    [tokenHash(token), purpose, accountId],
  );
  return rows[0]?.live ? String(rows[0].challenge) : null;
}

export interface Passkey { id: number; label: string; createdAt: Date; lastUsedAt: Date | null }

export async function listPasskeys(accountId: number): Promise<Passkey[]> {
  const { rows } = await pool.query("SELECT id, label, created_at, last_used_at FROM account_passkeys WHERE account_id = $1 AND revoked_at IS NULL ORDER BY created_at", [accountId]);
  return rows.map((r) => ({ id: Number(r.id), label: String(r.label), createdAt: r.created_at, lastUsedAt: r.last_used_at }));
}

export async function registrationOptions(rp: RelyingParty, account: { id: number; email: string | null; displayName: string }) {
  const existing = await pool.query("SELECT credential_id, transports FROM account_passkeys WHERE account_id = $1 AND revoked_at IS NULL", [account.id]);
  const options = await generateRegistrationOptions({
    rpName: "Specular",
    rpID: rp.id,
    userName: account.email ?? account.displayName,
    userDisplayName: account.displayName,
    userID: new TextEncoder().encode(`account-${account.id}`),
    attestationType: "none",
    excludeCredentials: existing.rows.map((r) => ({ id: String(r.credential_id), transports: r.transports ?? [] })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return { options, token: await keepChallenge("register", options.challenge, account.id) };
}

/** Verify a new passkey and keep it. Returns null when it isn't valid. */
export async function finishRegistration(rp: RelyingParty, accountId: number, token: string | undefined, response: RegistrationResponseJSON, label: string): Promise<Passkey | null> {
  const challenge = await takeChallenge(token, "register", accountId);
  if (!challenge) return null;
  const result = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true }).catch((err) => {
    console.error("[passkeys] registration didn't verify:", err instanceof Error ? err.message : err);
    return null;
  });
  if (!result?.verified) return null;
  const c = result.registrationInfo.credential;
  return inTransaction(async (db) => {
    const { rows } = await db.query(
      "INSERT INTO account_passkeys (account_id, credential_id, public_key, counter, transports, label) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (credential_id) DO NOTHING RETURNING id, label, created_at",
      [accountId, c.id, Buffer.from(c.publicKey), c.counter, c.transports ?? [], label.slice(0, 60) || "Passkey"],
    );
    if (!rows[0]) return null;
    await audit({ action: "account.passkey.added", entityType: "account", entityId: accountId, after: { passkey: Number(rows[0].id), label: rows[0].label } }, db);
    return { id: Number(rows[0].id), label: String(rows[0].label), createdAt: rows[0].created_at, lastUsedAt: null };
  });
}

export async function signInOptions(rp: RelyingParty) {
  const options = await generateAuthenticationOptions({ rpID: rp.id, userVerification: "required" });
  return { options, token: await keepChallenge("signin", options.challenge, null) };
}

/** Check a passkey sign-in. Returns the account id, or null (unknown or revoked passkey, wrong site, replayed challenge, cloned key). */
export async function finishSignIn(rp: RelyingParty, token: string | undefined, response: AuthenticationResponseJSON): Promise<number | null> {
  const challenge = await takeChallenge(token, "signin", null);
  if (!challenge || typeof response?.id !== "string") return null;
  const { rows } = await pool.query(
    "SELECT k.id, k.account_id, k.public_key, k.counter, k.transports FROM account_passkeys k JOIN accounts a ON a.id = k.account_id WHERE k.credential_id = $1 AND k.revoked_at IS NULL AND a.status = 'active'",
    [response.id.slice(0, 400)],
  );
  const k = rows[0];
  if (!k) return null;
  const result = await verifyAuthenticationResponse({
    response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
    credential: { id: response.id, publicKey: new Uint8Array(k.public_key), counter: Number(k.counter), transports: k.transports ?? [] },
  }).catch((err) => {
    console.error("[passkeys] sign-in didn't verify:", err instanceof Error ? err.message : err);
    return null;
  });
  if (!result?.verified) return null;
  await pool.query("UPDATE account_passkeys SET counter = $2, last_used_at = now() WHERE id = $1", [k.id, result.authenticationInfo.newCounter]);
  return Number(k.account_id);
}

export async function removePasskey(accountId: number, id: number, by: string): Promise<boolean> {
  return inTransaction(async (db) => {
    const r = await db.query("UPDATE account_passkeys SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING label", [id, accountId]);
    if (!r.rows[0]) return false;
    await audit({ action: "account.passkey.removed", entityType: "account", entityId: accountId, after: { passkey: id, label: r.rows[0].label, by } }, db);
    return true;
  });
}
