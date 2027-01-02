import pg from "pg";
import { currentContext } from "../context.js";
import { config } from "../config.js";
import { onShutdown } from "../process.js";

/**
 * TLS to PostgreSQL, chosen explicitly with DATABASE_SSL:
 *   verify     encrypted and the server's certificate checked (DATABASE_CA_CERT
 *              holds the CA in PEM when it isn't a public one).
 *   no-verify  encrypted, certificate not checked. Railway's private network
 *              (*.railway.internal) and its TCP proxy use a self-signed
 *              certificate, so this is the honest setting there.
 *   off        no TLS (local databases, CI).
 * Unset keeps the earlier behaviour exactly — no-verify for hosts naming
 * railway/render/neon/supabase, plain otherwise — and says so once, so the
 * connection production already uses doesn't change until the owner chooses
 * (see DEPLOYMENT.md, "Database TLS"). An sslmode= in the URL is left to pg.
 */
export type SslMode = "verify" | "no-verify" | "off" | "legacy";
export function sslMode(env: NodeJS.ProcessEnv = process.env): SslMode {
  const v = env.DATABASE_SSL?.trim().toLowerCase();
  return v === "verify" || v === "no-verify" || v === "off" ? v : "legacy";
}
export function sslOptions(url: string, env: NodeJS.ProcessEnv = process.env): pg.PoolConfig["ssl"] {
  if (/[?&]sslmode=/i.test(url)) return undefined;
  const mode = sslMode(env);
  if (mode === "off") return undefined;
  if (mode === "no-verify") return { rejectUnauthorized: false };
  if (mode === "verify") return env.DATABASE_CA_CERT?.trim() ? { rejectUnauthorized: true, ca: env.DATABASE_CA_CERT.replace(/\\n/g, "\n") } : { rejectUnauthorized: true };
  return /\b(railway|render|neon|supabase)\b/i.test(url) ? { rejectUnauthorized: false } : undefined;
}
if (sslMode() === "legacy" && /\b(railway|render|neon|supabase)\b/i.test(config.databaseUrl)) {
  console.warn("[db] DATABASE_SSL isn't set: using encrypted, unverified TLS as before. Set DATABASE_SSL=no-verify to keep it, or verify with DATABASE_CA_CERT.");
}

/**
 * This process's connections are named uniquely, so a guarded migration can
 * end every other process's connections (an older deployment) and never its
 * own (ops/protection.ts).
 */
export const APP_NAME = `specular-hq:${process.pid}:${Math.random().toString(36).slice(2, 8)}`;

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ssl: sslOptions(config.databaseUrl),
  application_name: APP_NAME,
  max: 8,
  idleTimeoutMillis: 30_000,
});

pool.on("error", (err) => {
  console.error("[db] idle client error", err);
});

onShutdown("database pool", () => pool.end(), 90);

/** Something to run queries on: the pool, or the one connection inside a transaction. */
export type Db = Pick<pg.Pool, "query">;

/**
 * Run `work` as one transaction on one connection: all of it is saved, or —
 * when anything in it throws — none of it. Queries inside must use the `db`
 * handed in, not the pool, or they run outside the transaction.
 */
export async function inTransaction<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Inside a job: a worker that lost its lease writes nothing (S03-F13).
    const fence = currentContext().fence;
    if (fence) await fence(client);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
