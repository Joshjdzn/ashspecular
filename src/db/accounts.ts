/**
 * Accounts, sessions, invitations and password resets (migration 069).
 * Tokens are random and only their SHA-256 is stored; passwords are scrypt
 * hashed with a per-account salt. Every consequential change is audited.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { audit } from "./audit.js";
import { inTransaction, pool } from "./pool.js";
import { hashPassword } from "../web/auth.js";
import { OWNER_ONLY, principalFor, roleOf, type Principal } from "../auth/permissions.js";

export const SESSION_COOKIE = "sq_session";
export const SESSION_DAYS = 30;
export const INVITE_DAYS = 7;
export const RESET_HOURS = 24;
export const MAX_FAILED = 10;
export const LOCK_MINUTES = 15;
export const MIN_PASSWORD = 12;

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
export const newToken = () => randomBytes(32).toString("base64url");

export interface Account {
  id: number;
  email: string | null;
  displayName: string;
  role: string;
  grants: string[];
  denies: string[];
  channels: string[] | null;
  /** Departments (categories) whose channels are added to the scope. */
  departments: string[] | null;
  status: "pending" | "active" | "suspended" | "deactivated";
  isOwner: boolean;
  personId: number | null;
  hasPassword: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  lockedUntil: Date | null;
}

const toAccount = (r: Record<string, unknown>): Account => ({
  id: Number(r.id), email: (r.email as string | null) ?? null, displayName: String(r.display_name), role: String(r.role),
  grants: (r.grants as string[]) ?? [], denies: (r.denies as string[]) ?? [], channels: (r.channels as string[] | null) ?? null, departments: (r.departments as string[] | null) ?? null,
  status: r.status as Account["status"], isOwner: Boolean(r.is_owner), personId: r.person_id === null ? null : Number(r.person_id),
  hasPassword: Boolean(r.password_hash), lastLoginAt: (r.last_login_at as Date | null) ?? null, createdAt: r.created_at as Date, lockedUntil: (r.locked_until as Date | null) ?? null,
});

export const principalOf = (a: Account): Principal => principalFor({ id: a.id, displayName: a.displayName, role: a.role, isOwner: a.isOwner, grants: a.grants, denies: a.denies, channels: a.channels, departments: a.departments, personId: a.personId });

export function passwordProblem(pw: string): string | null {
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (pw.length > 200) return "That's too long.";
  if (/^(.)\1+$/.test(pw)) return "Choose something less predictable.";
  return null;
}

export async function listAccounts(): Promise<Account[]> {
  const { rows } = await pool.query("SELECT * FROM accounts ORDER BY is_owner DESC, status, display_name");
  return rows.map(toAccount);
}

export async function getAccount(id: number): Promise<Account | null> {
  const { rows } = await pool.query("SELECT * FROM accounts WHERE id = $1", [id]);
  return rows[0] ? toAccount(rows[0]) : null;
}

/** The owner account, created on first use of the shared password (the safe transition). */
export async function ensureOwner(): Promise<Account> {
  const { rows } = await pool.query("SELECT * FROM accounts WHERE is_owner");
  if (rows[0]) return toAccount(rows[0]);
  return inTransaction(async (c) => {
    const { rows: made } = await c.query(
      "INSERT INTO accounts (display_name, role, status, is_owner) VALUES ('Owner', 'owner', 'active', true) ON CONFLICT DO NOTHING RETURNING *",
    );
    const row = made[0] ?? (await c.query("SELECT * FROM accounts WHERE is_owner")).rows[0];
    if (made[0]) await audit({ action: "account.owner.created", entityType: "account", entityId: Number(row.id), after: { role: "owner" }, reason: "first sign-in with the shared password" }, c);
    return toAccount(row);
  });
}

// ── sessions ───────────────────────────────────────────────────────────────

export async function createSession(accountId: number, meta: { ip?: string; userAgent?: string; mfa?: boolean; origin?: "shared" | "password" | "mfa" | "passkey" } = {}): Promise<string> {
  const token = newToken();
  await pool.query(
    "INSERT INTO sessions (token_hash, account_id, expires_at, ip, user_agent, mfa, origin, reauth_at) VALUES ($1, $2, now() + make_interval(days => $3), $4, $5, $6, $7, now())",
    [tokenHash(token), accountId, SESSION_DAYS, meta.ip?.slice(0, 64) ?? null, meta.userAgent?.slice(0, 200) ?? null, Boolean(meta.mfa), meta.origin ?? (meta.mfa ? "mfa" : "password")],
  );
  await pool.query("UPDATE accounts SET last_login_at = now(), failed_logins = 0, locked_until = NULL WHERE id = $1", [accountId]);
  return token;
}

/** The active account behind a session token, or null (expired, revoked, suspended). Touches last_seen at most once a minute. */
export async function sessionAccount(token: string | undefined): Promise<{ account: Account; sessionId: number } | null> {
  if (!token || token.length > 100) return null;
  const { rows } = await pool.query(
    `SELECT s.id AS session_id, s.last_seen_at, a.*,
            (SELECT array_agg(g.permission) FROM access_grants g WHERE g.account_id = a.id AND g.revoked_at IS NULL AND g.expires_at > now()) AS temp_grants
       FROM sessions s JOIN accounts a ON a.id = s.account_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND a.status = 'active'`,
    [tokenHash(token)],
  );
  const r = rows[0];
  if (!r) return null;
  if (Date.now() - (r.last_seen_at as Date).getTime() > 60_000) {
    await pool.query("UPDATE sessions SET last_seen_at = now() WHERE id = $1", [r.session_id]).catch((err) => console.error("[auth] couldn't touch a session:", err));
  }
  // Temporary grants (access_grants) count while they last; they're read on every request, so they end by themselves.
  const account = toAccount(r);
  if (Array.isArray(r.temp_grants) && r.temp_grants.length) account.grants = [...new Set([...account.grants, ...(r.temp_grants as string[])])];
  return { account, sessionId: Number(r.session_id) };
}

export async function revokeSession(token: string): Promise<void> {
  await pool.query("UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL", [tokenHash(token)]);
}

export async function revokeSessionsOf(accountId: number, exceptSessionId: number | null = null): Promise<number> {
  const { rowCount } = await pool.query("UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL AND ($2::bigint IS NULL OR id <> $2)", [accountId, exceptSessionId]);
  return rowCount ?? 0;
}

export async function listSessions(accountId?: number): Promise<Array<{ id: number; accountId: number; createdAt: Date; lastSeenAt: Date; expiresAt: Date; ip: string | null; userAgent: string | null }>> {
  const { rows } = await pool.query(
    `SELECT id, account_id, created_at, last_seen_at, expires_at, ip, user_agent FROM sessions
      WHERE revoked_at IS NULL AND expires_at > now() ${accountId ? "AND account_id = $1" : ""} ORDER BY last_seen_at DESC LIMIT 100`,
    accountId ? [accountId] : [],
  );
  return rows.map((r) => ({ id: Number(r.id), accountId: Number(r.account_id), createdAt: r.created_at, lastSeenAt: r.last_seen_at, expiresAt: r.expires_at, ip: r.ip ?? null, userAgent: r.user_agent ?? null }));
}

// ── sign-in ────────────────────────────────────────────────────────────────

export type SignIn = { ok: true; account: Account } | { ok: false; reason: "wrong" | "locked" | "inactive"; waitMinutes?: number };

/** An email + password sign-in. Wrong passwords count toward a per-account lock. Constant work for unknown emails. */
export async function signInWithPassword(email: string, password: string): Promise<SignIn> {
  const { rows } = await pool.query("SELECT * FROM accounts WHERE lower(email) = lower($1)", [email.trim().slice(0, 200)]);
  const r = rows[0];
  if (!r || !r.password_hash) {
    await hashPassword(password, "no-such-account-salt");
    return { ok: false, reason: "wrong" };
  }
  const a = toAccount(r);
  if (a.lockedUntil && a.lockedUntil > new Date()) return { ok: false, reason: "locked", waitMinutes: Math.ceil((a.lockedUntil.getTime() - Date.now()) / 60_000) };
  const given = Buffer.from(await hashPassword(password, String(r.password_salt)));
  const stored = Buffer.from(String(r.password_hash));
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
    await pool.query(
      `UPDATE accounts SET failed_logins = failed_logins + 1,
              locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END WHERE id = $1`,
      [a.id, MAX_FAILED, LOCK_MINUTES],
    );
    await audit({ action: "account.signin.failed", entityType: "account", entityId: a.id, result: "refused", actor: { type: "system", id: null, label: "sign-in" } });
    return { ok: false, reason: "wrong" };
  }
  if (a.status !== "active") return { ok: false, reason: "inactive" };
  return { ok: true, account: a };
}

export async function setPassword(accountId: number, password: string): Promise<void> {
  const salt = randomBytes(16).toString("base64");
  const hash = await hashPassword(password, salt);
  await inTransaction(async (c) => {
    await c.query("UPDATE accounts SET password_hash = $2, password_salt = $3, password_changed_at = now(), failed_logins = 0, locked_until = NULL WHERE id = $1", [accountId, hash, salt]);
    await c.query("UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL", [accountId]);
    await audit({ action: "account.password.set", entityType: "account", entityId: accountId, after: { password: "changed" } }, c);
  });
}

// ── managing accounts ──────────────────────────────────────────────────────

export interface AccountChange {
  displayName?: string;
  email?: string | null;
  role?: string;
  grants?: string[];
  denies?: string[];
  channels?: string[] | null;
  departments?: string[] | null;
  status?: Account["status"];
  personId?: number | null;
}

export async function updateAccount(id: number, change: AccountChange): Promise<Account | null> {
  return inTransaction(async (c) => {
    const { rows } = await c.query("SELECT * FROM accounts WHERE id = $1 FOR UPDATE", [id]);
    if (!rows[0]) return null;
    const before = toAccount(rows[0]);
    if (before.isOwner && (change.role || change.status || change.grants || change.denies || change.channels !== undefined || change.departments !== undefined)) throw new Error("The owner account's access can't be changed or suspended.");
    if (change.role && !roleOf(change.role)) throw new Error("Unknown role.");
    const grants = change.grants?.filter((g) => !OWNER_ONLY.has(g as never));
    const next = { ...before, ...change, ...(grants ? { grants } : {}) };
    await c.query(
      "UPDATE accounts SET display_name = $2, email = $3, role = $4, grants = $5, denies = $6, channels = $7, status = $8, person_id = $9, departments = $10 WHERE id = $1",
      [id, next.displayName.slice(0, 120), next.email ? next.email.trim().toLowerCase().slice(0, 200) : null, next.role, next.grants, next.denies, next.channels, next.status, next.personId, next.departments],
    );
    if (change.status && change.status !== "active") await c.query("UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL", [id]);
    const pick = (a: Account) => ({ displayName: a.displayName, email: a.email, role: a.role, grants: a.grants, denies: a.denies, channels: a.channels, departments: a.departments, status: a.status, personId: a.personId });
    await audit({ action: "account.updated", entityType: "account", entityId: id, before: pick(before), after: pick(next as Account) }, c);
    return next as Account;
  });
}

// ── invitations and resets ─────────────────────────────────────────────────

export async function createInvitation(input: { email: string | null; displayName: string; role: string; channels: string[] | null; departments?: string[] | null; personId: number | null; createdBy: number | null }): Promise<string> {
  if (!roleOf(input.role) || input.role === "owner") throw new Error("Choose a role other than owner.");
  const token = newToken();
  await inTransaction(async (c) => {
    const { rows } = await c.query(
      `INSERT INTO invitations (token_hash, email, display_name, role, channels, person_id, created_by, expires_at, departments)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8), $9) RETURNING id`,
      [tokenHash(token), input.email?.trim().toLowerCase().slice(0, 200) || null, input.displayName.slice(0, 120), input.role, input.channels, input.personId, input.createdBy, INVITE_DAYS, input.departments ?? null],
    );
    await audit({ action: "invitation.created", entityType: "invitation", entityId: Number(rows[0].id), after: { role: input.role, email: input.email ? "set" : null, channels: input.channels } }, c);
  });
  return token;
}

export async function invitationByToken(token: string): Promise<{ id: number; email: string | null; displayName: string; role: string } | null> {
  const { rows } = await pool.query("SELECT id, email, display_name, role FROM invitations WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()", [tokenHash(token)]);
  return rows[0] ? { id: Number(rows[0].id), email: rows[0].email ?? null, displayName: String(rows[0].display_name), role: String(rows[0].role) } : null;
}

/** Accepting creates the account PENDING: the owner activates it. */
export async function acceptInvitation(token: string, input: { email: string; displayName: string; password: string }): Promise<Account | null> {
  const inv = await invitationByToken(token);
  if (!inv) return null;
  const salt = randomBytes(16).toString("base64");
  const hash = await hashPassword(input.password, salt);
  return inTransaction(async (c) => {
    const { rows: full } = await c.query("SELECT * FROM invitations WHERE id = $1 AND accepted_at IS NULL FOR UPDATE", [inv.id]);
    if (!full[0]) return null;
    const { rows } = await c.query(
      `INSERT INTO accounts (email, display_name, role, channels, status, person_id, password_hash, password_salt, password_changed_at, created_by, departments)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, now(), $8, $9) RETURNING *`,
      [(inv.email ?? input.email).trim().toLowerCase().slice(0, 200), input.displayName.slice(0, 120) || inv.displayName, inv.role, full[0].channels, full[0].person_id, hash, salt, full[0].created_by, full[0].departments ?? null],
    );
    await c.query("UPDATE invitations SET accepted_at = now(), account_id = $2 WHERE id = $1", [inv.id, rows[0].id]);
    await audit({ action: "invitation.accepted", entityType: "account", entityId: Number(rows[0].id), after: { role: inv.role, status: "pending" }, actor: { type: "human", id: Number(rows[0].id), label: input.displayName.slice(0, 60) } }, c);
    return toAccount(rows[0]);
  });
}

export async function revokeInvitation(id: number): Promise<void> {
  await inTransaction(async (c) => {
    await c.query("UPDATE invitations SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL", [id]);
    await audit({ action: "invitation.revoked", entityType: "invitation", entityId: id }, c);
  });
}

export async function listInvitations(): Promise<Array<{ id: number; email: string | null; displayName: string; role: string; createdAt: Date; expiresAt: Date; acceptedAt: Date | null; revokedAt: Date | null }>> {
  const { rows } = await pool.query("SELECT id, email, display_name, role, created_at, expires_at, accepted_at, revoked_at FROM invitations ORDER BY id DESC LIMIT 50");
  return rows.map((r) => ({ id: Number(r.id), email: r.email ?? null, displayName: String(r.display_name), role: String(r.role), createdAt: r.created_at, expiresAt: r.expires_at, acceptedAt: r.accepted_at ?? null, revokedAt: r.revoked_at ?? null }));
}

export async function createPasswordReset(accountId: number, createdBy: number | null): Promise<string> {
  const token = newToken();
  await inTransaction(async (c) => {
    await c.query("INSERT INTO password_resets (token_hash, account_id, created_by, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))", [tokenHash(token), accountId, createdBy, RESET_HOURS]);
    await audit({ action: "account.reset.created", entityType: "account", entityId: accountId }, c);
  });
  return token;
}

export async function useReset(token: string, password: string): Promise<boolean> {
  const { rows } = await pool.query("UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING account_id", [tokenHash(token)]);
  if (!rows[0]) return false;
  await setPassword(Number(rows[0].account_id), password);
  return true;
}

export async function resetValid(token: string): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM password_resets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()", [tokenHash(token)]);
  return rows.length > 0;
}
