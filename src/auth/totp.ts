/**
 * Time-based one-time passwords (RFC 6238, SHA-1, 6 digits, 30 s): what an
 * authenticator app (1Password, Google Authenticator, Authy…) generates.
 * No library and no paid provider. A code is accepted once: the step it
 * matched is remembered, and an earlier or equal step is refused.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error("not base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export const newSecret = () => base32Encode(randomBytes(20));

export function hotp(secret: string, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const n = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(n % 1_000_000).padStart(6, "0");
}

export const stepOf = (at: number) => Math.floor(at / 1000 / 30);
export const totp = (secret: string, at = Date.now()) => hotp(secret, stepOf(at));

/** The step a code matches within ±1 step of now (clock drift), after `lastStep`; null when it doesn't. */
export function verifyTotp(secret: string, code: string, lastStep: number | null, at = Date.now()): number | null {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const now = stepOf(at);
  for (const s of [now - 1, now, now + 1]) {
    if (lastStep !== null && s <= lastStep) continue;
    const want = Buffer.from(hotp(secret, s));
    if (timingSafeEqual(want, Buffer.from(c))) return s;
  }
  return null;
}

export const otpauthUrl = (secret: string, account: string, issuer = "Specular HQ") =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;

/** Ten recovery codes like "k7qd-3mxa-9wpe": shown once, stored hashed. */
export function newRecoveryCodes(n = 10): string[] {
  const alpha = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: n }, () => {
    // Rejection sampling: only bytes below the largest multiple of the alphabet's size, so every character is equally likely.
    const limit = 256 - (256 % alpha.length);
    let s = "";
    while (s.length < 12) for (const x of randomBytes(16)) if (x < limit && s.length < 12) s += alpha[x % alpha.length];
    return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
  });
}
