/**
 * Encryption of stored credentials (API keys and the Google client in
 * app_settings, YouTube Analytics refresh tokens), with versioned keys that
 * are independent of the sign-in secret.
 *
 * Formats:
 *   legacy   base64(iv|tag|body), AES-256-GCM, key = sha256("specular-keys|" + S)
 *            where S is SESSION_SECRET, else DASHBOARD_PASSWORD (as before).
 *            LEGACY_KEY_SECRET names S explicitly — set it to the old value
 *            before changing SESSION_SECRET, or legacy values become unreadable.
 *   v2       "v2:<keyId>:" + base64(iv|tag|body), AES-256-GCM with a data
 *            encryption key from DATA_ENCRYPTION_KEY (32 bytes, hex or base64).
 *            DATA_ENCRYPTION_KEY_PREVIOUS holds the one before a rotation, so
 *            values sealed with either stay readable until re-encrypted.
 *
 * New values are sealed v2 when DATA_ENCRYPTION_KEY is set, legacy otherwise,
 * so nothing changes until the owner configures a key. `npm run keys --
 * rotate --apply` re-encrypts every stored value under the current key, in
 * one transaction, refusing if any value can't be read (never blanking one).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export interface DataKey {
  id: string;
  key: Buffer;
}

export function parseKey(raw: string | undefined): Buffer | null {
  const v = raw?.trim();
  if (!v) return null;
  const key = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, "hex") : Buffer.from(v, "base64");
  return key.length === 32 ? key : null;
}

export const keyIdOf = (key: Buffer) => createHash("sha256").update(key).digest("hex").slice(0, 10);

export function legacySecret(env: NodeJS.ProcessEnv = process.env): string {
  return env.LEGACY_KEY_SECRET?.trim() || env.SESSION_SECRET?.trim() || env.DASHBOARD_PASSWORD?.trim() || "";
}

export const legacyKey = (env: NodeJS.ProcessEnv = process.env) => createHash("sha256").update(`specular-keys|${legacySecret(env)}`).digest();

/** The current data key, and any still accepted for reading. */
export function dataKeys(env: NodeJS.ProcessEnv = process.env): { current: DataKey | null; readable: DataKey[]; problems: string[] } {
  const problems: string[] = [];
  const cur = parseKey(env.DATA_ENCRYPTION_KEY);
  if (env.DATA_ENCRYPTION_KEY?.trim() && !cur) problems.push("DATA_ENCRYPTION_KEY isn't 32 bytes (64 hex characters or base64): ignored.");
  const prev = parseKey(env.DATA_ENCRYPTION_KEY_PREVIOUS);
  if (env.DATA_ENCRYPTION_KEY_PREVIOUS?.trim() && !prev) problems.push("DATA_ENCRYPTION_KEY_PREVIOUS isn't 32 bytes: ignored.");
  const current = cur ? { id: keyIdOf(cur), key: cur } : null;
  const readable = [current, prev ? { id: keyIdOf(prev), key: prev } : null].filter((k): k is DataKey => k !== null);
  return { current, readable, problems };
}

function gcmSeal(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

function gcmOpen(b64: string, key: Buffer): string | null {
  try {
    const b = Buffer.from(b64, "base64");
    if (b.length < 28) return null;
    const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export function sealValue(plain: string, env: NodeJS.ProcessEnv = process.env): string {
  const { current } = dataKeys(env);
  return current ? `v2:${current.id}:${gcmSeal(plain, current.key)}` : gcmSeal(plain, legacyKey(env));
}

export type SealFormat = { kind: "v2"; keyId: string } | { kind: "legacy" };

export function formatOf(sealed: string): SealFormat {
  const m = /^v2:([0-9a-f]{10}):/.exec(sealed);
  return m ? { kind: "v2", keyId: m[1]! } : { kind: "legacy" };
}

export function openValue(sealed: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const f = formatOf(sealed);
  if (f.kind === "v2") {
    const k = dataKeys(env).readable.find((x) => x.id === f.keyId);
    return k ? gcmOpen(sealed.slice(`v2:${f.keyId}:`.length), k.key) : null;
  }
  return gcmOpen(sealed, legacyKey(env));
}

/** Whether a value is already sealed the way new values would be. */
export function isCurrent(sealed: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const { current } = dataKeys(env);
  const f = formatOf(sealed);
  return current ? f.kind === "v2" && f.keyId === current.id : f.kind === "legacy";
}

/** Every place a sealed credential is stored. Fixed in code; read by the rotation tool and the preservation inventory. */
export const SEALED_LOCATIONS: ReadonlyArray<{ table: string; key: string; column: string; where: string }> = [
  { table: "app_settings", key: "key", column: "value", where: "secret" },
  { table: "network_analytics_links", key: "youtube_id", column: "refresh_token", where: "refresh_token IS NOT NULL" },
  { table: "accounts", key: "id", column: "mfa_secret_sealed", where: "mfa_secret_sealed IS NOT NULL" },
  { table: "accounts", key: "id", column: "mfa_pending_sealed", where: "mfa_pending_sealed IS NOT NULL" },
];
