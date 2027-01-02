/**
 * The only way the bridge may call out (S02-F09). Not a general URL fetcher:
 *
 *   - https only, no credentials in the URL, default port only;
 *   - the origin must equal the connection's approved origin, set by the owner;
 *   - the host is resolved here, every address checked against private,
 *     loopback, link-local, carrier-grade NAT, multicast and reserved ranges,
 *     and the connection is pinned to the checked address (no DNS rebinding
 *     between the check and the request);
 *   - redirects are refused, not followed;
 *   - bounded: a total timeout, and the response is cut off past a size cap.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";

export const OUTBOUND_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_BYTES = 256 * 1024;

/** Whether an address is one the bridge must never reach. */
export function privateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19));
  }
  if (v === 6) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    if (x.startsWith("::ffff:")) return privateAddress(x.slice(7));
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x) || x.startsWith("2001:db8");
  }
  return true;
}

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
export interface Transport {
  (url: URL, address: string, family: number, body: string, headers: Record<string, string>, signal: AbortSignal): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; chunks: AsyncIterable<Buffer> }>;
}

/** Why a URL can't be called for this connection, or null. */
export function urlProblem(raw: string, approvedOrigin: string | null): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return "not a web address"; }
  if (u.protocol !== "https:") return "must use https";
  if (u.username || u.password) return "must not contain credentials";
  if (u.port && u.port !== "443") return "must use the default https port";
  if (!approvedOrigin) return "no approved origin for this connection";
  if (u.origin !== approvedOrigin) return `origin ${u.origin} isn't the approved ${approvedOrigin}`;
  if (isIP(u.hostname.replace(/^\[|\]$/g, "")) && privateAddress(u.hostname.replace(/^\[|\]$/g, ""))) return "must be a public host";
  return null;
}

const defaultResolver: Resolver = async (host) => dnsLookup(host, { all: true, verbatim: true });

const defaultTransport: Transport = (url, address, family, body, headers, signal) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: url.hostname, servername: url.hostname, path: `${url.pathname}${url.search}`, method: "POST", port: 443, signal,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), ...headers },
      // Pinned to the address that was checked: no second DNS lookup.
      lookup: (_h, _o, cb) => cb(null, address, family),
    }, (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, chunks: res }));
    req.on("error", reject);
    req.end(body);
  });

export async function safePost(raw: string, approvedOrigin: string | null, body: string, headers: Record<string, string>, deps: { resolve?: Resolver; transport?: Transport; timeoutMs?: number; maxBytes?: number } = {}): Promise<{ status: number; body: string }> {
  const problem = urlProblem(raw, approvedOrigin);
  if (problem) throw new Error(`refused: ${problem}`);
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await (deps.resolve ?? defaultResolver)(host);
  if (!addrs.length) throw new Error("refused: the host doesn't resolve");
  const bad = addrs.find((a) => privateAddress(a.address));
  if (bad) throw new Error(`refused: ${host} resolves to a private or reserved address`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? OUTBOUND_TIMEOUT_MS);
  try {
    const res = await (deps.transport ?? defaultTransport)(url, addrs[0]!.address, addrs[0]!.family, body, headers, ctrl.signal);
    if (res.status >= 300 && res.status < 400) throw new Error(`refused: the peer answered with a redirect (${res.status}); redirects aren't followed`);
    const cap = deps.maxBytes ?? MAX_RESPONSE_BYTES;
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.chunks) {
      size += chunk.length;
      if (size > cap) { ctrl.abort(); throw new Error(`refused: the response is larger than ${cap} bytes`); }
      parts.push(chunk);
    }
    return { status: res.status, body: Buffer.concat(parts).toString("utf8") };
  } finally {
    clearTimeout(timer);
  }
}
