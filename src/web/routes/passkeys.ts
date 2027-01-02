/**
 * Passkey sign-in and management (Sprint 03 §7). The browser side is a small
 * script (PASSKEY_SCRIPT) that turns the server's options into a
 * navigator.credentials call and posts the answer back as JSON; verification
 * happens here (db/passkeys.ts); the script is web/passkey-script.ts. A passkey sign-in counts as two-step: the
 * device checked the person's face, fingerprint or PIN.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { homeFor } from "../../auth/permissions.js";
import { createSession, getAccount, principalOf, SESSION_COOKIE } from "../../db/accounts.js";
import { audit } from "../../db/audit.js";
import { finishRegistration, finishSignIn, PASSKEY_COOKIE, registrationOptions, relyingParty, removePasskey, signInOptions } from "../../db/passkeys.js";
import { forgetLoginFailures, recordLoginFailure } from "../../db/password.js";
import { hasDatabase } from "../../config.js";
import { cookieOptions, loginWait } from "../auth.js";
import { formId, formText, localPath } from "../http.js";

const rpFor = (request: FastifyRequest) => relyingParty(request.protocol, request.headers.host);

export function registerPasskeys(app: FastifyInstance): void {
  const challengeCookie = (request: FastifyRequest) => ({ ...cookieOptions(request.protocol === "https"), maxAge: 300 });

  // ── signing in (public: the signed challenge and the passkey are the check) ──
  app.post("/login/passkey/options", async (request, reply) => {
    const rp = rpFor(request);
    if (!hasDatabase || !rp) return reply.code(503).send({ ok: false, error: "Passkeys aren't available here." });
    const { options, token } = await signInOptions(rp);
    return reply.setCookie(PASSKEY_COOKIE, token, challengeCookie(request)).header("Cache-Control", "no-store").send({ ok: true, options });
  });
  app.post<{ Body: { response?: unknown; next?: string } }>("/login/passkey", async (request, reply) => {
    const rp = rpFor(request);
    if (!hasDatabase || !rp) return reply.code(503).send({ ok: false, error: "Passkeys aren't available here." });
    const wait = loginWait(request.ip);
    if (wait) return reply.code(429).send({ ok: false, error: `Too many tries. Try again in ${Math.ceil(wait / 60)} minutes.` });
    const accountId = await finishSignIn(rp, request.cookies[PASSKEY_COOKIE], request.body?.response as never);
    reply.clearCookie(PASSKEY_COOKIE, { path: "/" });
    if (!accountId) {
      await recordLoginFailure(request.ip).catch((err) => console.error("[auth] couldn't keep a failed sign-in:", err));
      return reply.code(401).send({ ok: false, error: "That passkey didn't work here. Use your email and password." });
    }
    await forgetLoginFailures(request.ip).catch((err) => console.error("[auth] couldn't clear failed sign-ins:", err));
    const account = await getAccount(accountId);
    if (!account) return reply.code(401).send({ ok: false, error: "That passkey didn't work here." });
    const token = await createSession(accountId, { ip: request.ip, userAgent: String(request.headers["user-agent"] ?? ""), mfa: true, origin: "passkey" });
    await audit({ action: "account.signin", entityType: "account", entityId: accountId, reason: "passkey", actor: { type: "human", id: accountId, label: account.displayName } });
    const next = localPath(request.body?.next, "") || homeFor(principalOf(account));
    return reply.setCookie(SESSION_COOKIE, token, cookieOptions(request.protocol === "https")).send({ ok: true, next });
  });

  // ── the person's own passkeys ─────────────────────────────────────────────
  app.post("/account/passkeys/options", async (request, reply) => {
    const id = request.principal?.accountId;
    const rp = rpFor(request);
    const account = id && hasDatabase ? await getAccount(id) : null;
    if (!account || !rp) return reply.code(400).send({ ok: false, error: "Passkeys need your own account (not the studio password)." });
    const { options, token } = await registrationOptions(rp, account);
    return reply.setCookie(PASSKEY_COOKIE, token, challengeCookie(request)).header("Cache-Control", "no-store").send({ ok: true, options });
  });
  app.post<{ Body: { response?: unknown; label?: string } }>("/account/passkeys", async (request, reply) => {
    const id = request.principal?.accountId;
    const rp = rpFor(request);
    if (!id || !rp || !hasDatabase) return reply.code(400).send({ ok: false, error: "Passkeys need your own account." });
    const added = await finishRegistration(rp, id, request.cookies[PASSKEY_COOKIE], request.body?.response as never, formText(request.body?.label));
    reply.clearCookie(PASSKEY_COOKIE, { path: "/" });
    if (!added) return reply.code(400).send({ ok: false, error: "That passkey couldn't be added. Try again." });
    return reply.send({ ok: true, next: "/account?msg=Passkey+added.#passkeys" });
  });
  app.post<{ Params: { id: string } }>("/account/passkeys/:id/remove", async (request, reply) => {
    const id = formId(request.params.id);
    const p = request.principal;
    const ok = id && p?.accountId && hasDatabase ? await removePasskey(p.accountId, id, p.label) : false;
    return reply.redirect(ok ? "/account?msg=Passkey+removed.#passkeys" : "/account#passkeys");
  });
}
