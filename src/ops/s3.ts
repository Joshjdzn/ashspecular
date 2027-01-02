/**
 * A minimal S3-compatible client for off-Railway backup copies (Sprint 03,
 * data protection): put, head, list, get and delete objects with AWS
 * Signature Version 4, using Node's own crypto and fetch (no SDK). Works with
 * any S3-compatible store (Cloudflare R2, Backblaze B2, AWS S3, MinIO…).
 *
 * Read at call time (Settings can't hold these; they're service variables):
 *   BACKUP_S3_ENDPOINT           https://<account>.r2.cloudflarestorage.com, https://s3.<region>.backblazeb2.com…
 *   BACKUP_S3_BUCKET             the bucket (path-style addressing)
 *   BACKUP_S3_REGION             optional: read from a Backblaze endpoint, "auto" for R2; the bucket's region elsewhere
 *   BACKUP_S3_ACCESS_KEY_ID / BACKUP_S3_SECRET_ACCESS_KEY   a key limited to that bucket
 *   BACKUP_S3_PREFIX             optional folder inside the bucket (default "specular-hq/")
 *
 * Only files that are already encrypted are ever sent (the caller checks).
 * Payloads are signed with their real SHA-256, so the store rejects a body
 * that changed in transit.
 */
import { createHash, createHmac } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface S3Config { endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string; prefix: string }

export function s3Config(env: NodeJS.ProcessEnv = process.env): S3Config | null {
  const endpoint = env.BACKUP_S3_ENDPOINT?.trim().replace(/\/+$/, "") ?? "";
  const bucket = env.BACKUP_S3_BUCKET?.trim() ?? "";
  const accessKeyId = env.BACKUP_S3_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = env.BACKUP_S3_SECRET_ACCESS_KEY?.trim() ?? "";
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  if (!/^https:\/\//i.test(endpoint) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(endpoint)) return null;
  const prefix = (env.BACKUP_S3_PREFIX?.trim() || "specular-hq/").replace(/^\/+/, "");
  // Backblaze B2 signs with the region in its endpoint (s3.<region>.backblazeb2.com); R2 uses "auto".
  const b2Region = /^https:\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com$/i.exec(endpoint)?.[1];
  return { endpoint, bucket, region: env.BACKUP_S3_REGION?.trim() || b2Region || "auto", accessKeyId, secretAccessKey, prefix: prefix.endsWith("/") ? prefix : `${prefix}/` };
}

const sha256hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding as SigV4 wants it (each path segment; '/' kept). */
const encodePath = (p: string) => p.split("/").map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
const encodeQuery = (q: Record<string, string>) => Object.keys(q).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(q[k]!)}`).join("&");

/**
 * The Authorization header for one request (SigV4). Pure, for tests: given the
 * same inputs it gives AWS's documented signature.
 */
export function signV4(input: { method: string; url: URL; headers: Record<string, string>; payloadSha256: string; region: string; accessKeyId: string; secretAccessKey: string; now: Date; service?: string }): Record<string, string> {
  const service = input.service ?? "s3";
  const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])), host: input.url.host, "x-amz-date": amzDate, "x-amz-content-sha256": input.payloadSha256 };
  const names = Object.keys(headers).sort();
  const query: Record<string, string> = {};
  input.url.searchParams.forEach((v, k) => (query[k] = v));
  const canonical = [input.method.toUpperCase(), encodePath(input.url.pathname), encodeQuery(query), names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), input.payloadSha256].join("\n");
  const scope = `${day}/${input.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

const objectUrl = (c: S3Config, key: string, query: Record<string, string> = {}) => {
  const u = new URL(`${c.endpoint}/${c.bucket}/${key}`);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
  return u;
};
const EMPTY = sha256hex("");

async function send(c: S3Config, method: string, key: string, opts: { query?: Record<string, string>; body?: Readable | Buffer; payloadSha256?: string; length?: number } = {}): Promise<Response> {
  const url = objectUrl(c, key, opts.query);
  const headers = signV4({ method, url, headers: opts.length !== undefined ? { "content-length": String(opts.length) } : {}, payloadSha256: opts.payloadSha256 ?? EMPTY, region: c.region, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, now: new Date() });
  delete headers.host;
  const init: RequestInit & { duplex?: "half" } = { method, headers, signal: AbortSignal.timeout(30 * 60_000) };
  if (opts.body) { init.body = opts.body instanceof Readable ? (Readable.toWeb(opts.body) as unknown as RequestInit["body"]) : new Uint8Array(opts.body); init.duplex = "half"; }
  return fetch(url, init);
}

/** Upload a file (already encrypted) under the prefix. Returns the object key. */
export async function putFile(c: S3Config, name: string, path: string, sha256: string): Promise<string> {
  const key = `${c.prefix}${name}`;
  const { size } = await stat(path);
  const res = await send(c, "PUT", key, { body: createReadStream(path), payloadSha256: sha256, length: size });
  if (!res.ok) throw new Error(`upload of ${name} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return key;
}

export async function putText(c: S3Config, name: string, text: string): Promise<string> {
  const key = `${c.prefix}${name}`;
  const body = Buffer.from(text);
  const res = await send(c, "PUT", key, { body, payloadSha256: sha256hex(body), length: body.length });
  if (!res.ok) throw new Error(`upload of ${name} failed: HTTP ${res.status}`);
  return key;
}

export async function headObject(c: S3Config, key: string): Promise<{ bytes: number } | null> {
  const res = await send(c, "HEAD", key);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`checking ${key} failed: HTTP ${res.status}`);
  return { bytes: Number(res.headers.get("content-length") ?? 0) };
}

export async function getToFile(c: S3Config, key: string, path: string): Promise<void> {
  const res = await send(c, "GET", key);
  if (!res.ok || !res.body) throw new Error(`download of ${key} failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(path, { mode: 0o600 }));
}

export async function getText(c: S3Config, key: string): Promise<string | null> {
  const res = await send(c, "GET", key);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`download of ${key} failed: HTTP ${res.status}`);
  return res.text();
}

export async function deleteObject(c: S3Config, key: string): Promise<void> {
  const res = await send(c, "DELETE", key);
  if (!res.ok && res.status !== 404) throw new Error(`removing ${key} failed: HTTP ${res.status}`);
}

/** Object keys and sizes under the prefix (ListObjectsV2, all pages). */
export async function listObjects(c: S3Config): Promise<Array<{ key: string; bytes: number }>> {
  const out: Array<{ key: string; bytes: number }> = [];
  let token: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await send(c, "GET", "", { query: { "list-type": "2", prefix: c.prefix, ...(token ? { "continuation-token": token } : {}) } });
    if (!res.ok) throw new Error(`listing the bucket failed: HTTP ${res.status}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Contents>[\s\S]*?<Key>([^<]+)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>[\s\S]*?<\/Contents>/g)) out.push({ key: m[1]!.replace(/&amp;/g, "&"), bytes: Number(m[2]) });
    const next = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
    if (!next || !/<IsTruncated>true<\/IsTruncated>/.test(xml)) break;
    token = next;
  }
  return out;
}
