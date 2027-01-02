/**
 * The board's web server: Fastify, the sign-in gate, and every route.
 *
 * startWeb() gets the database ready, builds the app with its guards (errors
 * logged and answered plainly, POSTs from other sites refused, everything
 * but the login behind the session cookie), registers each area's routes —
 * one module per area in routes/, as finance/, bitsfeed/ and competitors/
 * already were — starts the background work that belongs with the board,
 * and listens.
 */
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import formbody from "@fastify/formbody";
import { config, hasDatabase } from "../config.js";
import { prepareDatabase } from "../db/prepare.js";
import { pool } from "../db/pool.js";
import { historyProblem, migrationStatus } from "../db/migrate.js";
import { onShutdown } from "../process.js";
import { onChannelsChanged } from "../db/channelsettings.js";
import { forgetLoginFailures, loadBoardPassword, loadLoginFailures, recordLoginFailure } from "../db/password.js";
import { listScripts } from "../db/scripts.js";
import { listLabAdditions } from "../db/lab.js";
import { markReleases } from "../db/releases.js";
import { forgetHistory } from "../db/ideas.js";
import { loadChannelColours } from "../jobs/avatars.js";
import { startIdeaJobs } from "../jobs/ideas.js";
import { startCompetitorJobs } from "../jobs/competitors.js";
import { startStoryIdeas } from "../jobs/storyideas.js";
import { startDaysOffJobs } from "../jobs/daysoff.js";
import { startHourlyRead } from "../jobs/hourly.js";
import { COOKIE_NAME, checkPassword, clearLoginFailures, cookieOptions, issueToken, loginWait, noteLoginFailure, verifyToken } from "./auth.js";
import { formText, localPath, originIsThisBoard, refererPath, wantsJson } from "./http.js";
import { SESSION_COOKIE, createSession, ensureOwner, principalOf, revokeSession, sessionAccount, signInWithPassword } from "../db/accounts.js";
import { allowed, homeFor, principalFor, type Principal } from "../auth/permissions.js";
import { scopeRefusal } from "../auth/scope.js";
import { actingAs } from "../context.js";
import { randomUUID } from "node:crypto";
import { layout, renderError, renderLogin, renderMfaChallenge } from "./page.js";
import { checkSecondFactor, legacyLoginEnabled, mfaState } from "../db/mfa.js";
import { maintenance } from "../db/maintenance.js";
import { REAUTH_MINUTES, SENSITIVE } from "../auth/reauth.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { applyNonce, newNonce, policy } from "./csp.js";
import { RELEASES } from "./changelog.js";
import { setBoardScripts } from "./stories/corpus.js";
import { applyAdditions } from "./stories/added.js";
import { forgetPaces, requestCookies, setReleaseTimes, shell } from "./shell.js";
import { registerFinance } from "./finance/routes.js";
import { registerIdeaFeed } from "./bitsfeed/routes.js";
import { registerCompetitors } from "./competitors/routes.js";
import { registerCalendar } from "./routes/calendar.js";
import { registerDashboard } from "./routes/dashboard.js";
import { registerLists } from "./routes/lists.js";
import { registerMyWork } from "./routes/mywork.js";
import { registerRecords } from "./routes/records.js";
import { registerRecurring } from "./routes/recurring.js";
import { registerRevisions } from "./routes/revisions.js";
import { registerScripts } from "./routes/scripts.js";
import { registerSettings } from "./routes/settings.js";
import { registerStoryLab, storyContext } from "./routes/storylab.js";
import { registerTasks } from "./routes/tasks.js";
import { registerUploads } from "./routes/uploads.js";
import { registerNetwork } from "./routes/network.js";
import { registerReset } from "./routes/reset.js";
import { registerEvenOut } from "./routes/evenout.js";
import { registerChannelReset } from "./routes/channelreset.js";
import { registerNarration } from "./routes/narration.js";
import { registerProduction } from "./routes/production.js";
import { registerPublications } from "./routes/publications.js";
import { registerSecurity } from "./routes/security.js";
import { registerExecutive } from "./routes/executive.js";
import { registerOperations } from "./routes/operations.js";
import { registerProductionControl } from "./routes/productioncontrol.js";
import { registerDeliverables } from "./routes/deliverables.js";
import { registerInbox } from "./routes/inbox.js";
import { registerInvoices } from "./routes/invoices.js";
import { registerGrowth } from "./routes/growth.js";
import { registerRules } from "./routes/rules.js";
import { registerAssistant } from "./routes/assistant.js";
import { registerTeam } from "./routes/team.js";
import { registerSystem } from "./routes/system.js";
import { registerIdentity } from "./routes/identity.js";
import { registerPasskeys } from "./routes/passkeys.js";
import { registerAiSettings } from "./routes/aisettings.js";
import { runRules } from "../db/rules.js";
import { registerEcosystem } from "./routes/ecosystem.js";
import { registerPeople } from "./routes/people.js";
import { MANIFEST, icon } from "./icons.js";
import { registerVoice } from "./routes/voice.js";
import { startNarrationJobs } from "../jobs/narration.js";
import { startProtectionJobs } from "../jobs/protection.js";
import { scheduleJob } from "../jobs/runner.js";
import { dueBillsPreview, postDueBills } from "../db/finance.js";
import { audit } from "../db/audit.js";
import { ORG_TZ, dateIn } from "../parse/derive.js";

/**
 * Reachable without signing in, each for a reason:
 *   /login    the sign-in itself.
 *   /login/mfa  its second step: only usable with the short-lived signed
 *             challenge cookie the first step issued (MFA_COOKIE).
 *   /healthz  liveness for Railway: the process answers. Says nothing else.
 *   /readyz   readiness: the database answers and the schema matches the code.
 *             Only "ok"/"not ready" and the count of pending migrations.
 *   /manifest.webmanifest, /icon-*.png  the Home Screen app's name and icons:
 *             no data, and iOS fetches them without cookies.
 * Plus, by prefix: /invite/<token> and /reset/<token> — a one-time link is
 * the credential there (hashed in the database, expiring, single use) — and
 * POST /bridge/v1/<peer>/inbound, where a signed request (HMAC, timestamp,
 * single-use nonce) from an enabled ecosystem connection is the credential;
 * it answers 503 while ECOSYSTEM_BRIDGE_LIVE is off.
 * /login/passkey and its /options: a passkey sign-in. The single-use,
 * five-minute server challenge and the registered passkey's signature are the
 * credential; failures count toward the same sign-in rate limit as passwords.
 */
const PUBLIC = new Set(["/login", "/login/mfa", "/login/passkey", "/login/passkey/options", "/healthz", "/readyz", "/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"]);
const PUBLIC_PREFIX = /^\/((invite|reset)\/[A-Za-z0-9_-]{20,80}|bridge\/v1\/(ash-hq|entertainment-os)\/inbound)$/;

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    sessionId: number | null;
  }
}

/** The signed-in person: an individual session, else the shared-password cookie (the owner). */
/** The second step's challenge: account id, expiry and where to go, signed with the session secret. */
const MFA_COOKIE = "sq_mfa";
function signChallenge(body: string): string {
  return createHmac("sha256", `mfa|${config.sessionSecret}`).update(body).digest("base64url");
}
function challenge(reply: FastifyReply, accountId: number, next: string, secure: ReturnType<typeof cookieOptions>, origin: "shared" | "password" = "password") {
  const body = Buffer.from(JSON.stringify({ a: accountId, e: Date.now() + 5 * 60_000, n: localPath(next, "/"), o: origin })).toString("base64url");
  return reply.setCookie(MFA_COOKIE, `${body}.${signChallenge(body)}`, { ...secure, path: "/login", maxAge: 300 }).redirect("/login/mfa");
}
function readChallenge(raw: string | undefined): { accountId: number; next: string; shared: boolean } | null {
  const [body, sig] = (raw ?? "").split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(signChallenge(body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const c = JSON.parse(Buffer.from(body, "base64url").toString()) as { a: number; e: number; n: string; o?: string };
    return c.e > Date.now() && Number.isSafeInteger(c.a) ? { accountId: c.a, next: localPath(c.n, "/"), shared: c.o === "shared" } : null;
  } catch {
    return null;
  }
}

async function resolvePrincipal(request: FastifyRequest): Promise<{ principal: Principal; sessionId: number | null } | null> {
  if (hasDatabase) {
    const s = await sessionAccount(request.cookies[SESSION_COOKIE]).catch((err) => (console.error("[auth] couldn't read a session:", err), null));
    if (s) return { principal: principalOf(s.account), sessionId: s.sessionId };
  }
  if (verifyToken(request.cookies[COOKIE_NAME])) {
    // The shared password's old cookie stops working once the owner retires shared sign-in (S02-F10).
    if (hasDatabase && !(await legacyLoginEnabled())) return null;
    if (!hasDatabase) return { principal: principalFor({ id: null, displayName: "Owner", role: "owner", isOwner: true, grants: [], denies: [], channels: null, personId: null }), sessionId: null };
    const owner = await ensureOwner();
    return { principal: principalOf(owner), sessionId: null };
  }
  return null;
}

/** How many proxies sit in front (Railway: one). Trusting more lets a client pick its own address. */
export function trustedProxies(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.TRUST_PROXY?.trim();
  if (v && /^\d+$/.test(v)) return Number(v);
  return env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT ? 1 : 0;
}

export async function startWeb(): Promise<void> {
  if (!config.dashboardPassword) {
    console.error("[web] DASHBOARD_PASSWORD is not set.");
    console.error("      The board shows the whole studio's work, so it will not run open.");
    process.exit(1);
  }

  if (hasDatabase) {
    // The schema, the API keys set in Settings and the channels added or renamed there.
    await prepareDatabase();
    // When the channels change, colours and caches follow.
    onChannelsChanged(async () => {
      forgetPaces();
      forgetHistory();
      await loadChannelColours();
    });
    // The Shorts channels' avatar colours and any set by hand, before the first page.
    await loadChannelColours().catch((err) => console.error("[colours] load failed:", err));
    // Whatever's been added to Story Lab from its dice.
    applyAdditions(await listLabAdditions().catch((err) => (console.error("[lab] couldn't read the dice additions:", err), [])));
    // A login password changed in Settings takes over from DASHBOARD_PASSWORD.
    await loadBoardPassword().catch((err) => console.error("[auth] couldn't read the stored password:", err));
    // Wrong passwords from the last fifteen minutes still count after a restart.
    await loadLoginFailures().catch((err) => console.error("[auth] couldn't read failed sign-ins:", err));
    // Scripts pasted in or read from a doc: Story Lab and the idea hooks learn from them.
    setBoardScripts(await listScripts().catch((err) => (console.error("[scripts] couldn't read them:", err), [])));
    // One-off repairs (the catch-up pushes of 2026) are explicit commands now: npm run repair.
    // What's new: each change is announced from the first start that ships it.
    setReleaseTimes(await markReleases(RELEASES).catch((err) => (console.error("[whats-new] couldn't mark the releases:", err), new Map())));
  }

  const app = await buildApp();

  // The background work that belongs with the board.
  if (hasDatabase) {
    // The Idea Feed reading Tumblr and analysing posts.
    startIdeaJobs();
    // Competitors: channels read and concepts worked out.
    startCompetitorJobs();
    // Claude's ideas for each Stories channel, kept topped up.
    startStoryIdeas(storyContext);
    // YouTube read hourly, then the posting check, breakouts and avatars.
    startHourlyRead();
    // Narrators' VOs given out on activated channels.
    startNarrationJobs();
    startDaysOffJobs();
    // Data protection: the nightly backup and the weekly restore test (ops/protection.ts).
    startProtectionJobs();
    // Recurring bills that have come due, posted by a job — never by opening a Finance page.
    scheduleJob("finance-bills", async ({ dryRun, assertOwner }) => {
      const today = dateIn(ORG_TZ);
      if (dryRun) {
        const due = await dueBillsPreview(today);
        return `would post ${due.length} bill${due.length === 1 ? "" : "s"}${due.length ? `: ${due.slice(0, 5).map((d) => `${d.vendor} ${d.date}`).join(", ")}` : ""}`;
      }
      await assertOwner(); // a stale worker posts nothing (each bill is also unique per period)
      const n = await postDueBills(today);
      if (n) await audit({ action: "finance.bills.posted", entityType: "fin_recurring", after: { posted: n } });
      return n ? `posted ${n} bill${n === 1 ? "" : "s"}` : "nothing due";
    }, { cron: "17 * * * *", bootDelayMs: 60_000 });
    // Automation rules: Inbox notices only; each rule fires once per event.
    scheduleJob("automation-rules", async ({ dryRun, assertOwner }) => {
      const r = await runRules({ forceDry: dryRun, assertOwner: () => assertOwner() });
      if (dryRun) return r.preview.length ? `would fire ${r.preview.length}: ${r.preview.slice(0, 5).join("; ")}` : "nothing would fire";
      return r.fired || r.dry ? `notified ${r.fired}${r.dry ? `, ${r.dry} in dry run` : ""}` : "nothing to fire";
    }, { cron: "37 * * * *", bootDelayMs: 90_000 });
  }

  onShutdown("web server", () => app.close(), 10);
  await app.listen({ port: config.port, host: "0.0.0.0" });
  console.log(`[web] listening on :${config.port}`);
  console.log(`[web] storage: ${hasDatabase ? "connected" : "none — set DATABASE_URL"}`);
}

/**
 * Pages carry their styles and scripts inline, so most are hundreds of KB:
 * gzipped when the browser takes it, about a tenth of that on the wire.
 */
const gzipAsync = promisify(gzip);
async function compressed(request: FastifyRequest, reply: FastifyReply, payload: unknown): Promise<unknown> {
  if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return payload;
  if (Buffer.byteLength(payload) < 1024 || request.method === "HEAD" || reply.getHeader("content-encoding")) return payload;
  if (!/^(text\/|application\/(json|javascript))/.test(String(reply.getHeader("content-type") ?? ""))) return payload;
  reply.header("Vary", "Accept-Encoding");
  if (!/\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) return payload;
  reply.header("Content-Encoding", "gzip");
  reply.removeHeader("content-length");
  return gzipAsync(payload);
}

/**
 * The board as a Fastify app with every route registered, not listening yet.
 * startWeb() runs it; the tests build one to check every route's guards.
 * `everyRoute` registers the areas that otherwise need the database too, and
 * `onRoute` hears each route as it's added.
 */
export async function buildApp(opts: { everyRoute?: boolean; onRoute?: (method: string, url: string) => void } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, // Fastify takes a hop count here (proxy-addr); its types only list boolean/string.
    trustProxy: (trustedProxies() || false) as unknown as boolean });
  if (opts.onRoute) app.addHook("onRoute", (r) => { for (const m of [r.method].flat()) opts.onRoute!(String(m), r.url); });
  await app.register(cookie);
  await app.register(formbody);

  // A failure is logged here (Fastify's own logger is off) and answered
  // plainly: never the error's text, which can carry SQL or internals.
  app.setErrorHandler((err: Error & { statusCode?: number }, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) console.error(`[web] ${request.method} ${request.url.split("?")[0]} failed:`, err);
    const message = status >= 500 ? "Something went wrong on the board." : err.message;
    if (wantsJson(request)) return reply.code(status).send({ ok: false, error: message });
    return reply.code(status).type("text/html").send(renderError(status, status >= 500 ? "" : message));
  });
  app.setNotFoundHandler((request, reply) =>
    wantsJson(request) ? reply.code(404).send({ ok: false, error: "Not found" }) : reply.code(404).type("text/html").send(renderError(404)),
  );

  // Every answer: no type sniffing, no framing by other sites, and links out
  // (YouTube, Tumblr, Frame.io) don't learn the board's addresses.
  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "SAMEORIGIN");
    if (!reply.getHeader("referrer-policy")) reply.header("Referrer-Policy", "same-origin");
    reply.header("Permissions-Policy", "camera=(), microphone=(self), geolocation=(), payment=()");
    if (request.protocol === "https" || config.publicUrl.startsWith("https://")) reply.header("Strict-Transport-Security", "max-age=31536000");
    // Pages: a fresh nonce for the board's own inline scripts, and the policy naming it (csp.ts).
    if (typeof payload === "string" && String(reply.getHeader("content-type") ?? "").startsWith("text/html")) {
      const nonce = newNonce();
      payload = applyNonce(payload, nonce);
      reply.header("Content-Security-Policy", policy(nonce, config.scriptsUrl ? [config.scriptsUrl] : []));
      // Signed-in pages aren't kept by shared caches or the back-forward cache of another person's browser.
      if (request.principal) reply.header("Cache-Control", "private, no-store");
    }
    return compressed(request, reply, payload);
  });

  // Every change is a POST from the board's own pages, and a browser says
  // where a POST came from. One from another site is refused — on top of the
  // SameSite cookie — so no other site can make a signed-in browser change
  // anything. No Origin at all is a non-browser client, left to the cookie.
  app.addHook("onRequest", async (request, reply) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    // Browsers say when a request comes from another site even without an Origin header.
    if (request.headers["sec-fetch-site"] === "cross-site") {
      console.warn(`[web] refused a cross-site ${request.method} to ${request.url.split("?")[0]}`);
      return reply.code(403).type("text/plain").send("Refused: this came from another site.");
    }
    const origin = request.headers.origin;
    if (origin === undefined) return;
    if (!originIsThisBoard(origin, request)) {
      console.warn(`[web] refused a ${request.method} to ${request.url.split("?")[0]} from ${origin}`);
      return reply.code(403).type("text/plain").send("Refused: this came from another site.");
    }
  });
  // Everything after this runs with the request's cookies to hand.
  app.addHook("onRequest", (request, _reply, done) => {
    requestCookies.run(request.cookies, done);
  });

  // The release write freeze (db/maintenance.ts): changes are refused plainly, never half-saved. Signing in and out still work.
  const FREEZE_EXEMPT = new Set(["/login", "/login/mfa", "/login/passkey", "/login/passkey/options", "/logout"]);
  app.addHook("onRequest", async (request, reply) => {
    if (request.method !== "POST" || !hasDatabase) return;
    const path = request.url.split("?")[0] ?? "";
    if (FREEZE_EXEMPT.has(path)) return;
    const m = await maintenance();
    if (!m.on) return;
    reply.header("Retry-After", "300");
    if (wantsJson(request) || path.startsWith("/bridge/")) return reply.code(503).send({ ok: false, error: "maintenance" });
    return reply.code(503).type("text/html").send(renderError(503, "The board is being updated. Nothing you just sent was saved — go back and send it again in a few minutes."));
  });

  app.decorateRequest("principal", null);
  app.decorateRequest("sessionId", null);
  // Who is asking, and whether they may: every route, checked here on the server (auth/permissions.ts).
  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0] ?? "";
    if (PUBLIC.has(path) || PUBLIC_PREFIX.test(path)) return;
    // The calendar feed can't sign in: its own key in the link is the check.
    if (path === "/calendar.ics") return;
    const who = await resolvePrincipal(request);
    if (!who) {
      if (wantsJson(request)) return reply.code(401).send({ ok: false, error: "Sign in first." });
      return reply.redirect(request.method === "GET" && path !== "/" ? `/login?next=${encodeURIComponent(localPath(request.url, "/"))}` : "/login");
    }
    request.principal = who.principal;
    request.sessionId = who.sessionId;
    // No route matched: nothing to protect, so the not-found page answers (an unknown address is a 404, not a 403).
    const matched = Boolean(request.routeOptions?.url);
    if (matched && !allowed(who.principal, request.method, path)) {
      console.warn(`[auth] refused ${request.method} ${path} for account ${who.principal.accountId ?? "owner"} (${who.principal.role})`);
      if (wantsJson(request)) return reply.code(403).send({ ok: false, error: "You don't have access to this." });
      return reply.code(403).type("text/html").send(renderError(403, "You don't have access to this page. Ask the owner if you need it.", homeFor(who.principal)));
    }
    // Sensitive actions need a recent proof of identity (§7): within REAUTH_MINUTES of signing in or re-confirming.
    if (matched && request.method === "POST" && SENSITIVE.test(path) && hasDatabase) {
      const fresh = who.sessionId ? (await pool.query("SELECT reauth_at > now() - make_interval(mins => $2) AS ok FROM sessions WHERE id = $1", [who.sessionId, REAUTH_MINUTES])).rows[0]?.ok === true : false;
      if (!fresh) {
        const back = localPath(refererPath(request.headers.referer, "/account"), "/account");
        if (wantsJson(request)) return reply.code(403).send({ ok: false, error: "Confirm it's you first.", reauth: `/account/reauth?next=${encodeURIComponent(back)}` });
        return reply.code(403).type("text/html").send(layout("Confirm it's you", null, `<div class="empty" style="padding:40px 22px;line-height:1.7"><strong>This needs you to confirm it's you.</strong> Nothing was changed.<br><a class="btn small" href="/account/reauth?next=${encodeURIComponent(back)}">Confirm it's you</a></div>`));
      }
    }
    // Data scope (auth/scope.ts): a channel-limited account only reaches scope-aware routes, and only its channels' entities.
    if (who.principal.channels !== null) {
      const why = hasDatabase ? await scopeRefusal(pool, who.principal, request.method, path) : "No database.";
      if (why) {
        console.warn(`[auth] refused ${request.method} ${path} (channel scope) for account ${who.principal.accountId}`);
        if (wantsJson(request)) return reply.code(403).send({ ok: false, error: why });
        return reply.code(403).type("text/html").send(renderError(403, why, homeFor(who.principal)));
      }
    }
  });
  // The rest of the request runs as that person, for the audit trail.
  app.addHook("onRequest", (request, _reply, done) => {
    const p = request.principal;
    if (!p) return done();
    actingAs({ type: "human", id: p.accountId, label: p.label }, `web ${request.method} ${request.url.split("?")[0]}`, done, randomUUID(), p);
  });

  app.get("/healthz", async () => ({ ok: true }));
  // The Home Screen app (public: no data; iOS fetches these without cookies).
  app.get("/manifest.webmanifest", async (_request, reply) => reply.type("application/manifest+json").header("Cache-Control", "public, max-age=86400").send(JSON.stringify(MANIFEST)));
  for (const size of [192, 512] as const) app.get(`/icon-${size}.png`, async (_request, reply) => reply.type("image/png").header("Cache-Control", "public, max-age=604800").send(icon(size)));
  app.get("/apple-touch-icon.png", async (_request, reply) => reply.type("image/png").header("Cache-Control", "public, max-age=604800").send(icon(180)));
  app.get("/readyz", async (_request, reply) => {
    if (!hasDatabase) return reply.code(503).send({ ok: false, reason: "no database" });
    try {
      await pool.query("SELECT 1");
      const s = await migrationStatus();
      const ready = !s.pending.length && !historyProblem(s);
      return reply.code(ready ? 200 : 503).send({ ok: ready, pending: s.pending.length, history: historyProblem(s) ? "mismatch" : "ok" });
    } catch (err) {
      console.error("[web] readiness check failed:", err);
      return reply.code(503).send({ ok: false, reason: "database unreachable" });
    }
  });

  // Finance, the Bits Idea Feed, Competitors and Network Overview: their own sections, the same shell.
  if (hasDatabase || opts.everyRoute) {
    registerFinance(app, shell);
    registerIdeaFeed(app, shell);
    registerCompetitors(app, shell);
    registerNetwork(app);
    registerReset(app);
    registerEvenOut(app);
    registerChannelReset(app);
    registerNarration(app);
    registerProduction(app);
    registerPublications(app);
    registerExecutive(app);
    registerOperations(app);
    registerProductionControl(app);
    registerDeliverables(app);
    registerInbox(app);
    registerInvoices(app);
    registerGrowth(app);
    registerRules(app);
    registerAssistant(app);
    registerTeam(app);
    registerSystem(app);
    registerIdentity(app);
    registerPasskeys(app);
    registerAiSettings(app);
    registerEcosystem(app);
    registerPeople(app);
  }

  app.get<{ Querystring: { out?: string; next?: string } }>("/login", async (request, reply) =>
    reply.type("text/html").send(renderLogin("", request.query.out === "1" ? "You're signed out." : "", localPath(request.query.next, "/"))),
  );

  // Signing in: an email and password for an individual account, or — with the
  // email left empty — the shared password, which signs in as the owner.
  app.post<{ Body: { email?: string; password?: string; next?: string } }>("/login", async (request, reply) => {
    const next = localPath(request.body?.next, "");
    const wait = loginWait(request.ip);
    if (wait) {
      return reply.code(429).type("text/html").send(renderLogin(`Too many wrong passwords. Try again in ${Math.ceil(wait / 60)} minute${wait > 60 ? "s" : ""}.`, "", next));
    }
    const email = formText(request.body?.email).slice(0, 200);
    const password = String(request.body?.password ?? "").slice(0, 200);
    const meta = { ip: request.ip, userAgent: String(request.headers["user-agent"] ?? "") };
    const failed = async (msg: string, code = 401) => {
      if (hasDatabase) await recordLoginFailure(request.ip).catch((err) => console.error("[auth] couldn't keep a failed sign-in:", err));
      else noteLoginFailure(request.ip);
      return reply.code(code).type("text/html").send(renderLogin(msg, "", next));
    };
    const secure = cookieOptions(request.protocol === "https");
    if (email && hasDatabase) {
      const r = await signInWithPassword(email, password);
      if (!r.ok) return failed(r.reason === "locked" ? `Too many wrong passwords for this account. Try again in ${r.waitMinutes} minute${r.waitMinutes === 1 ? "" : "s"}.` : r.reason === "inactive" ? "This account isn't active yet. The owner activates new accounts." : "Wrong email or password.", r.reason === "locked" ? 429 : 401);
      await forgetLoginFailures(request.ip).catch((err) => console.error("[auth] couldn't clear failed sign-ins:", err));
      if ((await mfaState(r.account.id)).enabled) return challenge(reply, r.account.id, next || homeFor(principalOf(r.account)), secure);
      const token = await createSession(r.account.id, meta);
      await audit({ action: "account.signin", entityType: "account", entityId: r.account.id, actor: { type: "human", id: r.account.id, label: r.account.displayName } });
      return reply.setCookie(SESSION_COOKIE, token, secure).redirect(next || homeFor(principalOf(r.account)));
    }
    if (hasDatabase && !(await legacyLoginEnabled())) return failed("Signing in with the studio password is turned off. Use your email and password.");
    if (!(await checkPassword(password))) return failed("Wrong password.");
    if (hasDatabase) await forgetLoginFailures(request.ip).catch((err) => console.error("[auth] couldn't clear failed sign-ins:", err));
    else clearLoginFailures(request.ip);
    if (!hasDatabase) return reply.setCookie(COOKIE_NAME, issueToken(), secure).redirect(next || "/");
    const owner = await ensureOwner();
    // The studio password signs in as the owner — so the owner's second step applies to it too.
    if ((await mfaState(owner.id)).enabled) return challenge(reply, owner.id, next || "/", secure, "shared");
    const token = await createSession(owner.id, { ...meta, origin: "shared" });
    await audit({ action: "account.signin", entityType: "account", entityId: owner.id, reason: "shared password", actor: { type: "human", id: owner.id, label: owner.displayName } });
    return reply.setCookie(SESSION_COOKIE, token, secure).redirect(next || "/");
  });

  // The second step: the challenge cookie names the account (signed, five minutes); the code finishes signing in.
  app.get("/login/mfa", async (request, reply) => {
    if (!readChallenge(request.cookies[MFA_COOKIE])) return reply.redirect("/login");
    return reply.type("text/html").header("Cache-Control", "no-store").send(renderMfaChallenge());
  });
  app.post<{ Body: { code?: string } }>("/login/mfa", async (request, reply) => {
    const ch = readChallenge(request.cookies[MFA_COOKIE]);
    if (!ch || !hasDatabase) return reply.redirect("/login");
    const wait = loginWait(request.ip);
    if (wait) return reply.code(429).type("text/html").send(renderMfaChallenge(`Too many wrong codes. Try again in ${Math.ceil(wait / 60)} minutes.`));
    const kind = await checkSecondFactor(ch.accountId, formText(request.body?.code).slice(0, 30));
    if (!kind) {
      await recordLoginFailure(request.ip).catch((err) => console.error("[auth] couldn't keep a failed code:", err));
      return reply.code(401).type("text/html").send(renderMfaChallenge("That code isn't right, or it was already used."));
    }
    await forgetLoginFailures(request.ip).catch(() => undefined);
    // A shared-password sign-in stays marked as one even after the code, so retiring the studio password ends it too.
    const token = await createSession(ch.accountId, { ip: request.ip, userAgent: String(request.headers["user-agent"] ?? ""), mfa: true, origin: ch.shared ? "shared" : "mfa" });
    await audit({ action: "account.signin", entityType: "account", entityId: ch.accountId, reason: kind === "recovery" ? "with a recovery code" : "with two-step sign-in", actor: { type: "human", id: ch.accountId, label: "" } });
    const secure = cookieOptions(request.protocol === "https");
    return reply.clearCookie(MFA_COOKIE, { path: "/login" }).setCookie(SESSION_COOKIE, token, secure).redirect(ch.next);
  });

  // Signing out: this browser's sign-in ends. (Ending every sign-in is in Settings → Security.)
  app.post("/logout", async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token && hasDatabase) await revokeSession(token).catch((err) => console.error("[auth] couldn't end a session:", err));
    const opts = { path: "/", secure: cookieOptions(request.protocol === "https").secure, sameSite: "lax" as const, httpOnly: true };
    return reply.clearCookie(COOKIE_NAME, opts).clearCookie(SESSION_COOKIE, opts).redirect("/login?out=1");
  });

  // Every page of the board, one module per area.
  registerDashboard(app);
  registerCalendar(app);
  registerLists(app);
  registerRecords(app);
  registerRevisions(app);
  registerScripts(app);
  registerUploads(app);
  registerStoryLab(app);
  registerRecurring(app);
  registerMyWork(app);
  registerVoice(app);
  registerTasks(app);
  registerSettings(app);
  registerSecurity(app);
  return app;
}
