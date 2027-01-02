/**
 * Imported first by the test suites (test-db, test-rules) and the review
 * tools. It makes a test run unable to touch anything real:
 *
 *   1. The database must be local (localhost, 127.0.0.1, ::1 or a socket), or
 *      a host named in TEST_DB_ALLOWED_HOSTS, and its name must END in _test
 *      (or _review/_local when ISOLATION_ALLOW_REVIEW=1). A production or
 *      staging environment marker (APP_ENV, RAILWAY_*) stops the run.
 *   2. Every outbound connection that isn't to loopback or the allowed
 *      database host is refused at the socket level (net/tls connect), not
 *      only fetch — so an SDK with its own HTTP client can't get out either.
 *   3. Integration credentials are replaced with test-only values, and the
 *      integrations' base URLs point at a closed local port, so a call that
 *      slips past a fake fails fast instead of reaching a service.
 */
import net from "node:net";
import tls from "node:tls";

export interface IsolationOptions {
  needsDatabase: boolean;
  allowReviewNames?: boolean;
  /** Replace integration credentials/endpoints with test ones (default true). */
  testEnv?: boolean;
}

export function databaseProblem(url: string, env: NodeJS.ProcessEnv = process.env, allowReviewNames = false): string | null {
  if (env.APP_ENV && ["production", "staging"].includes(env.APP_ENV.trim().toLowerCase())) return `APP_ENV=${env.APP_ENV} — tests never run in a protected environment.`;
  if (env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID) return "this looks like a Railway environment — tests run only on an isolated local database.";
  if (!url) return "DATABASE_URL isn't set.";
  // libpq variables are read by pg too: a production PGHOST/PGPASSWORD inherited from the shell must not reach a test.
  for (const k of ["PGHOST", "PGHOSTADDR"]) {
    const v = env[k]?.trim().toLowerCase();
    if (v && !["localhost", "127.0.0.1", "::1", "/var/run/postgresql", "/tmp"].includes(v) && !(env.TEST_DB_ALLOWED_HOSTS ?? "").toLowerCase().split(",").includes(v)) return `${k}=${v} is set to a non-local server: unset it before running tests.`;
  }
  let host = "";
  let name = "";
  try {
    const u = new URL(url);
    host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    name = decodeURIComponent(u.pathname.replace(/^\//, ""));
  } catch {
    return "DATABASE_URL isn't a valid URL.";
  }
  const allowed = (env.TEST_DB_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const local = host === "" || host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!local && !allowed.includes(host)) return `the database host "${host}" isn't local. Add it to TEST_DB_ALLOWED_HOSTS only if it is an isolated test server.`;
  const ok = allowReviewNames ? /_(test|review|local)$/.test(name) : /_test$/.test(name);
  if (!ok) return `the database "${name}" isn't named for tests (it must end in _test${allowReviewNames ? ", _review or _local" : ""}). The tests write to it.`;
  return null;
}

let installed = false;
export function isolate(opts: IsolationOptions): void {
  if (installed) return;
  installed = true;
  const env = process.env;
  if (opts.needsDatabase) {
    const problem = databaseProblem(env.DATABASE_URL?.trim() ?? "", env, opts.allowReviewNames);
    if (problem) {
      console.error(`[isolation] refusing to run: ${problem}`);
      process.exit(1);
    }
  }
  const dbHost = (() => {
    try {
      return new URL(env.DATABASE_URL ?? "").hostname.replace(/^\[|\]$/g, "").toLowerCase();
    } catch {
      return "";
    }
  })();
  const allowedHosts = new Set(["localhost", "127.0.0.1", "::1", "", dbHost, ...(env.TEST_DB_ALLOWED_HOSTS ?? "").split(",").map((s) => s.trim().toLowerCase())]);
  const refuse = (host: string) => new Error(`[isolation] outbound connection to ${host} blocked during tests`);

  // Socket level: net.connect / tls.connect and Socket#connect (pg, undici, SDKs).
  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // net.connect() hands Socket#connect its already-normalised [options, callback] array.
    const raw = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
    const first = raw as { host?: string; path?: string; port?: number } | number | string | undefined;
    let host: string | undefined;
    if (typeof first === "object" && first !== null) host = first.path ? "" : first.host ?? "localhost";
    else if (typeof first === "number") host = typeof args[1] === "string" ? (args[1] as string) : "localhost";
    else if (typeof first === "string") host = ""; // a Unix socket path
    if (host !== undefined && !allowedHosts.has(host.toLowerCase())) {
      const err = refuse(host);
      process.nextTick(() => this.destroy(err));
      return this;
    }
    return (origConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
  const origTls = tls.connect;
  (tls as { connect: typeof tls.connect }).connect = ((...args: unknown[]) => {
    const o = args[0] as { host?: string; servername?: string } | number | undefined;
    const host = typeof o === "object" && o ? o.host ?? o.servername ?? "localhost" : typeof args[1] === "string" ? (args[1] as string) : "localhost";
    if (!allowedHosts.has(host.toLowerCase())) throw refuse(host);
    return (origTls as (...a: unknown[]) => tls.TLSSocket)(...args);
  }) as typeof tls.connect;

  // fetch: refused unless a test installs its own fake (they replace globalThis.fetch).
  globalThis.fetch = (async (input: unknown) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as { url?: string })?.url ?? String(input);
    throw refuse(url);
  }) as typeof fetch;

  if (opts.testEnv === false) return;
  // Test-only credentials and closed endpoints.
  const closed = "http://127.0.0.1:9";
  Object.assign(env, {
    DISCORD_TOKEN: "", BREAKOUT_WEBHOOK_URL: "", SCRIPTS_URL: env.SCRIPTS_URL_TEST ?? "", SCRIPTS_TOKEN: "",
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY_TEST ?? "", YOUTUBE_API_KEY: "", TUMBLR_API_KEY: "", FRAMEIO_TOKEN: "", FRAMEIO_LOOKUP: "off",
    GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "",
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL || closed, YOUTUBE_API_BASE: env.YOUTUBE_API_BASE || closed, TUMBLR_API_BASE: env.TUMBLR_API_BASE || closed,
    APP_ENV: "test", ECOSYSTEM_BRIDGE_LIVE: "off",
    DASHBOARD_PASSWORD: env.DASHBOARD_PASSWORD || "test-only-studio-password",
  });
}
