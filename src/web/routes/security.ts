/**
 * Accounts and access: Settings → Security (owner only, via auth/permissions.ts),
 * the public one-time invitation and reset pages, the personal account page,
 * and the contractor workspace (/me) showing only the person's own work.
 */
import type { FastifyReply } from "fastify";
import { listDeliverables } from "../../db/deliverables.js";
import { channelScope } from "../../auth/scope.js";
import { portalAvailability, portalDeliverables, portalReviews } from "../pages/portal.js";
import { portalInvoices } from "../pages/invoices.js";
import { finPersonOf, listInvoices } from "../../db/invoices.js";
import { legacyLoginEnabled, checkSecondFactor, confirmEnrolment, disableMfa, legacyRetirementBlockers, mfaState, regenerateRecovery, setLegacyLogin, startEnrolment } from "../../db/mfa.js";
import { otpauthUrl } from "../../auth/totp.js";
import { addWindow, loadPolicies, removeWindow } from "../../db/people.js";
import { editingDeadlines } from "../../production/policy.js";
import { listPasskeys } from "../../db/passkeys.js";
import { PASSKEY_SCRIPT } from "../passkey-script.js";
import { passesFor } from "../../db/scriptreview.js";
import type { FastifyInstance } from "fastify";
import { CATEGORY_IDS, CHANNELS } from "../../catalog.js";
import { hasDatabase } from "../../config.js";
import {
  acceptInvitation, createInvitation, createPasswordReset, getAccount, invitationByToken, listAccounts, listInvitations, listSessions,
  passwordProblem, resetValid, revokeInvitation, revokeSessionsOf, setPassword, updateAccount, useReset, type Account,
} from "../../db/accounts.js";
import { audit, listAudit } from "../../db/audit.js";
import { pool } from "../../db/pool.js";
import { OWNER_ONLY, PERMISSIONS, roleOf, type Permission } from "../../auth/permissions.js";
import { usDate, dateIn, renderIn, ORG_TZ, TEAM_TZ } from "../../parse/derive.js";
import { baseUrlOf, formId, formText, safeDate } from "../http.js";
import { esc } from "../html.js";
import { layout, pageHeader } from "../page.js";
import { renderInvite, renderReset, renderSecurity } from "../pages/security.js";
import { shell } from "../shell.js";

const TOKEN = /^[A-Za-z0-9_-]{20,80}$/;
/**
 * Access scope from the form (S02-F03): "All channels" → null; "Selected" →
 * exactly the ticked channels and departments, where ticking nothing means no
 * channels — never silently "all".
 */
const listOf = (v: unknown) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => String(x));
export function scopeFrom(b: Record<string, unknown>): { channels: string[] | null; departments: string[] | null } {
  if (formText(b.scope) !== "selected") return { channels: null, departments: null };
  const channels = listOf(b.channels).filter((x) => CHANNELS.some((c) => c.name === x));
  const departments = listOf(b.departments).filter((x) => (CATEGORY_IDS as string[]).includes(x));
  return { channels, departments: departments.length ? departments : null };
}

export function registerSecurity(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string; err?: string } }>("/settings/security", async (request, reply) => {
    const [s, accounts, invitations, sessions, activity] = hasDatabase
      ? await Promise.all([shell("settings"), listAccounts(), listInvitations(), listSessions(), listAudit({ entityType: "account", limit: 30 })])
      : [await shell("settings"), [], [], [], []];
    const link = request.cookies.sq_newlink;
    const newLink = link ? (JSON.parse(Buffer.from(link, "base64url").toString()) as { kind: "invite" | "reset"; url: string }) : undefined;
    if (link) reply.clearCookie("sq_newlink", { path: "/settings/security" });
    return reply.type("text/html").send(renderSecurity(s, {
      accounts, invitations, sessions, activity, channels: CHANNELS.map((c) => c.name), newLink,
      flash: formText(request.query.msg).slice(0, 200) || undefined, error: formText(request.query.err).slice(0, 200) || undefined, meId: request.principal?.accountId ?? null,
      legacy: hasDatabase && request.principal?.isOwner && request.principal.accountId ? { on: await legacyLoginEnabled(), blockers: await legacyRetirementBlockers(request.principal.accountId) } : undefined,
    }));
  });

  const back = (msg = "", err = "") => `/settings/security${msg || err ? `?${new URLSearchParams(err ? { err } : { msg }).toString()}` : ""}`;
  // A one-time link is shown once: carried to the page in a short-lived cookie, never in the address.
  const showLinkOnce = (reply: import("fastify").FastifyReply, request: import("fastify").FastifyRequest, kind: "invite" | "reset", token: string) =>
    reply.setCookie("sq_newlink", Buffer.from(JSON.stringify({ kind, url: `${baseUrlOf(request)}/${kind === "invite" ? "invite" : "reset"}/${token}` })).toString("base64url"), { path: "/settings/security", httpOnly: true, sameSite: "strict", maxAge: 120, secure: request.protocol === "https" });

  app.post<{ Params: { id: string }; Body: Record<string, string | string[] | undefined> }>("/settings/security/accounts/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const a = id ? await getAccount(id) : null;
    if (!a) return reply.redirect(back("", "That account isn't here."));
    const b = request.body ?? {};
    const email = formText(b.email).slice(0, 200);
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply.redirect(back("", "That email doesn't look right."));
    try {
      if (a.isOwner) {
        await updateAccount(a.id, { displayName: formText(b.displayName).slice(0, 120) || a.displayName, email: email || null });
      } else {
        const role = formText(b.role);
        if (!roleOf(role) || role === "owner") return reply.redirect(back("", "Choose a role."));
        const grants: string[] = [];
        const denies: string[] = [];
        for (const p of PERMISSIONS) {
          const v = formText(b[`perm:${p}`]);
          if (v === "grant") grants.push(p);
          else if (v === "deny") denies.push(p);
        }
        await updateAccount(a.id, { displayName: formText(b.displayName).slice(0, 120) || a.displayName, email: email || null, role, grants, denies, ...scopeFrom(b) });
      }
    } catch (err) {
      return reply.redirect(back("", err instanceof Error && err.message.includes("duplicate") ? "That email is already used by another account." : err instanceof Error ? err.message : "Couldn't save."));
    }
    return reply.redirect(back(`Saved ${a.displayName}.`));
  });

  app.post<{ Params: { id: string }; Body: { status?: string } }>("/settings/security/accounts/:id/status", async (request, reply) => {
    const id = formId(request.params.id);
    const status = formText(request.body?.status) as Account["status"];
    if (!id || !["active", "suspended", "deactivated"].includes(status)) return reply.redirect(back("", "Choose what to do."));
    try {
      await updateAccount(id, { status });
    } catch (err) {
      return reply.redirect(back("", err instanceof Error ? err.message : "Couldn't change it."));
    }
    return reply.redirect(back(status === "active" ? "Activated." : status === "suspended" ? "Suspended: signed out everywhere." : "Deactivated: signed out everywhere."));
  });

  app.post<{ Params: { id: string }; Body: { password?: string; again?: string } }>("/settings/security/accounts/:id/password", async (request, reply) => {
    const id = formId(request.params.id);
    const a = id ? await getAccount(id) : null;
    if (!a?.isOwner || request.principal?.accountId !== a.id) return reply.redirect(back("", "You can set your own password here; others use a reset link."));
    const pw = String(request.body?.password ?? "");
    const problem = passwordProblem(pw) ?? (pw !== String(request.body?.again ?? "") ? "The two passwords don't match." : null);
    if (problem) return reply.redirect(back("", problem));
    if (!a.email) return reply.redirect(back("", "Set your email first, so you can sign in with it."));
    await setPassword(a.id, pw);
    return reply.redirect("/login?out=1");
  });

  app.post<{ Params: { id: string } }>("/settings/security/accounts/:id/reset", async (request, reply) => {
    const id = formId(request.params.id);
    const a = id ? await getAccount(id) : null;
    if (!a || a.isOwner) return reply.redirect(back("", "Reset links are for other accounts."));
    const token = await createPasswordReset(a.id, request.principal?.accountId ?? null);
    showLinkOnce(reply, request, "reset", token);
    return reply.redirect(back(`Reset link made for ${a.displayName}.`));
  });

  app.post<{ Params: { id: string } }>("/settings/security/accounts/:id/sessions/revoke", async (request, reply) => {
    const id = formId(request.params.id);
    if (id) await revokeSessionsOf(id, request.principal?.accountId === id ? request.sessionId : null);
    return reply.redirect(back("Signed out everywhere."));
  });

  app.post<{ Body: Record<string, string | string[] | undefined> }>("/settings/security/invites", async (request, reply) => {
    const b = request.body ?? {};
    const name = formText(b.displayName).slice(0, 120);
    const email = formText(b.email).slice(0, 200);
    const role = formText(b.role);
    if (!name) return reply.redirect(back("", "Give them a name."));
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply.redirect(back("", "That email doesn't look right."));
    try {
      const token = await createInvitation({ email: email || null, displayName: name, role, ...scopeFrom(b), personId: null, createdBy: request.principal?.accountId ?? null });
      showLinkOnce(reply, request, "invite", token);
    } catch (err) {
      return reply.redirect(back("", err instanceof Error ? err.message : "Couldn't make the invitation."));
    }
    return reply.redirect(back(`Invitation made for ${name}. Nothing was sent: share the link yourself.`));
  });

  app.post<{ Params: { id: string } }>("/settings/security/invites/:id/revoke", async (request, reply) => {
    const id = formId(request.params.id);
    if (id) await revokeInvitation(id);
    return reply.redirect(back("Invitation revoked."));
  });

  // ── public one-time links ──────────────────────────────────────────────
  app.get<{ Params: { token: string } }>("/invite/:token", async (request, reply) => {
    const token = TOKEN.test(request.params.token) ? request.params.token : "";
    const inv = token && hasDatabase ? await invitationByToken(token) : null;
    return reply.type("text/html").header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").send(renderInvite(inv, "", token));
  });
  app.post<{ Params: { token: string }; Body: { displayName?: string; email?: string; password?: string; again?: string } }>("/invite/:token", async (request, reply) => {
    const token = TOKEN.test(request.params.token) ? request.params.token : "";
    const inv = token && hasDatabase ? await invitationByToken(token) : null;
    if (!inv) return reply.code(410).type("text/html").send(renderInvite(null));
    const pw = String(request.body?.password ?? "");
    const email = formText(request.body?.email).slice(0, 200);
    const problem = passwordProblem(pw) ?? (pw !== String(request.body?.again ?? "") ? "The two passwords don't match." : !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(inv.email ?? email) ? "Enter your email." : null);
    if (problem) return reply.code(400).type("text/html").send(renderInvite(inv, problem, token));
    try {
      await acceptInvitation(token, { email, displayName: formText(request.body?.displayName).slice(0, 120), password: pw });
    } catch (err) {
      return reply.code(400).type("text/html").send(renderInvite(inv, err instanceof Error && err.message.includes("duplicate") ? "That email already has an account." : "Couldn't create the account.", token));
    }
    return reply.type("text/html").send(layout("Invitation", null, `<div class="login"><h1>Specular</h1><p>Your account is made. The owner will activate it; then sign in with your email and password.</p></div>`));
  });
  app.get<{ Params: { token: string } }>("/reset/:token", async (request, reply) => {
    const token = TOKEN.test(request.params.token) ? request.params.token : "";
    return reply.type("text/html").header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer").send(renderReset(Boolean(token && hasDatabase && (await resetValid(token))), "", token));
  });
  app.post<{ Params: { token: string }; Body: { password?: string; again?: string } }>("/reset/:token", async (request, reply) => {
    const token = TOKEN.test(request.params.token) ? request.params.token : "";
    const pw = String(request.body?.password ?? "");
    const problem = passwordProblem(pw) ?? (pw !== String(request.body?.again ?? "") ? "The two passwords don't match." : null);
    if (problem) return reply.code(400).type("text/html").send(renderReset(true, problem, token));
    const ok = token && hasDatabase ? await useReset(token, pw) : false;
    return reply.code(ok ? 200 : 410).type("text/html").send(renderReset(ok, "", token, ok));
  });

  // ── the person's own pages ─────────────────────────────────────────────
  app.get<{ Querystring: { msg?: string } }>("/account", async (request, reply) => {
    const p = request.principal!;
    const a = p.accountId && hasDatabase ? await getAccount(p.accountId) : null;
    const sessions = a ? await listSessions(a.id) : [];
    const mfa = a ? await mfaState(a.id) : null;
    const keys = a ? await listPasskeys(a.id) : [];
    const current = request.sessionId;
    const when = (d: Date) => `${usDate(dateIn(ORG_TZ, d))}`;
    return reply.type("text/html").header("Cache-Control", "no-store").send(layout("Your account", null, `${pageHeader("Your account", p.permissions.has("production.view") ? `<a class="clear secondary" href="${p.channels === null ? "/" : "/production/control"}">← Board</a>` : `<a class="clear secondary" href="/me">← My assignments</a>`)}
      ${request.query.msg ? `<p class="flash" role="status">${esc(formText(request.query.msg).slice(0, 200))}</p>` : ""}
      <section class="panel"><h2>${esc(p.label)}</h2><p class="hint">${esc(roleOf(p.role)?.label ?? p.role)}${a?.email ? ` · ${esc(a.email)}` : ""}</p>
      <form method="post" action="/logout"><button class="btn small">Sign out</button></form></section>
      ${a ? `<section class="panel" id="mfa"><h2>Two-step sign-in ${mfa?.enabled ? `<span class="pill ok">on</span>` : `<span class="pill warn">off</span>`}</h2>
        ${mfa?.enabled
          ? `<p class="hint">On since ${esc(when(mfa.enabledAt!))}. ${mfa.recoveryLeft} unused recovery code${mfa.recoveryLeft === 1 ? "" : "s"} left.</p>
             <form method="post" action="/account/mfa/recovery" class="acctform"><label>Current code <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required></label><button class="btn small ghost">New recovery codes</button></form>
             ${p.isOwner ? `<p class="hint">As the owner, two-step sign-in can't be turned off here while it guards the studio. Use <code>npm run owner -- mfa-off</code> from a shell with the database if you lose your device and codes.</p>` : `<form method="post" action="/account/mfa/disable" class="acctform" data-confirm="Turn off two-step sign-in?"><label>Current code <input name="code" inputmode="numeric" maxlength="20" required></label><button class="linkbtn">Turn off</button></form>`}`
          : `<p class="hint">After your password, you'll also enter a 6-digit code from an authenticator app on your phone. It stops anyone who learns your password.</p>
             <form method="post" action="/account/mfa/start"><button class="btn small">Set up two-step sign-in</button></form>`}
      </section>
      <section class="panel" id="passkeys"><h2>Passkeys</h2>
        <p class="hint">Sign in with your phone or computer's lock (face, fingerprint or PIN) instead of typing a password. It counts as two-step sign-in, and it only works on this board's real address.</p>
        ${keys.length ? `<ul class="plain">${keys.map((k) => `<li>${esc(k.label)} <span class="sub">added ${esc(when(k.createdAt))}${k.lastUsedAt ? ` · last used ${esc(when(k.lastUsedAt))}` : " · not used yet"}</span>
          <form method="post" action="/account/passkeys/${k.id}/remove" class="inline" data-confirm="Remove this passkey? You won't be able to sign in with it."><button class="linkbtn">Remove</button></form></li>`).join("")}</ul>` : ""}
        <form data-passkey="register" class="acctform" hidden><label>Name it <input name="label" maxlength="60" placeholder="e.g. My phone"></label><button class="btn small">Add a passkey</button><p class="hint" data-passkey-msg role="status"></p></form>
      </section>
      <section class="panel" id="sessions"><h2>Where you're signed in</h2>
        <ul class="plain">${sessions.map((s) => `<li>${esc(s.userAgent?.slice(0, 80) ?? "Unknown device")} <span class="sub">${esc(s.ip ?? "")} · since ${esc(when(s.createdAt))} · last seen ${esc(when(s.lastSeenAt))}${s.id === current ? " · this device" : ""}</span>
          ${s.id === current ? "" : `<form method="post" action="/account/sessions/${s.id}/revoke" class="inline"><button class="linkbtn">Sign out</button></form>`}</li>`).join("")}</ul>
      </section>${PASSKEY_SCRIPT}` : ""}`));
  });

  // Two-step sign-in: start (a new secret, pending), confirm with a code (recovery codes shown once), recovery, off.
  app.post("/account/mfa/start", async (request, reply) => {
    const id = request.principal?.accountId;
    if (!id || !hasDatabase) return reply.redirect("/account");
    if ((await mfaState(id)).enabled) return reply.redirect("/account?msg=Two-step+sign-in+is+already+on.");
    const secret = await startEnrolment(id);
    const a = await getAccount(id);
    return reply.type("text/html").header("Cache-Control", "no-store").send(layout("Set up two-step sign-in", null, `${pageHeader("Set up two-step sign-in")}
      <section class="panel"><ol class="plain steps">
        <li>In your authenticator app, add an account with this key (or open the link on the phone that has the app):</li></ol>
        <p><code class="mfakey">${esc(secret.replace(/(.{4})/g, "$1 ").trim())}</code></p>
        <p><a href="${esc(otpauthUrl(secret, a?.email ?? a?.displayName ?? "account"))}">Open in authenticator app</a></p>
        <form method="post" action="/account/mfa/confirm" class="acctform"><label>Then enter the 6-digit code it shows <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required autofocus></label><button class="btn small">Turn on</button></form>
        <p class="hint">The key is shown only while you set this up.</p></section>`));
  });
  const showCodes = (reply: FastifyReply, codes: string[], title: string) =>
    reply.type("text/html").header("Cache-Control", "no-store").send(layout(title, null, `${pageHeader(title)}
      <section class="panel"><p>Keep these recovery codes somewhere safe (a password manager). Each works once if you lose your phone. They won't be shown again.</p>
      <ul class="plain recovery">${codes.map((c) => `<li><code>${esc(c)}</code></li>`).join("")}</ul>
      <p><a class="btn small" href="/account">Done</a></p></section>`));
  app.post<{ Body: { code?: string } }>("/account/mfa/confirm", async (request, reply) => {
    const id = request.principal?.accountId;
    if (!id || !hasDatabase) return reply.redirect("/account");
    const codes = await confirmEnrolment(id, formText(request.body?.code), Date.now(), request.sessionId);
    if (!codes) return reply.redirect("/account?msg=That+code+didn%27t+match.+Set+it+up+again.");
    return showCodes(reply, codes, "Two-step sign-in is on");
  });
  app.post<{ Body: { code?: string } }>("/account/mfa/recovery", async (request, reply) => {
    const id = request.principal?.accountId;
    if (!id || !hasDatabase) return reply.redirect("/account");
    if (!(await checkSecondFactor(id, formText(request.body?.code)))) return reply.redirect("/account?msg=That+code+isn%27t+right.");
    return showCodes(reply, await regenerateRecovery(id), "New recovery codes");
  });
  app.post<{ Body: { code?: string } }>("/account/mfa/disable", async (request, reply) => {
    const p = request.principal;
    if (!p?.accountId || !hasDatabase || p.isOwner) return reply.redirect("/account");
    if (!(await checkSecondFactor(p.accountId, formText(request.body?.code)))) return reply.redirect("/account?msg=That+code+isn%27t+right.");
    await disableMfa(p.accountId, p.label);
    return reply.redirect("/account?msg=Two-step+sign-in+is+off.");
  });
  app.post<{ Params: { id: string } }>("/account/sessions/:id/revoke", async (request, reply) => {
    const id = formId(request.params.id);
    const me = request.principal?.accountId;
    if (id && me && hasDatabase) {
      const r = await pool.query("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING id", [id, me]);
      if (r.rows.length) await audit({ action: "session.revoked", entityType: "session", entityId: id });
    }
    return reply.redirect("/account?msg=Signed+out+there.#sessions");
  });

  // The owner: retire the shared studio password once their own sign-in is strong (S02-F10), and temporary access.
  app.post<{ Body: { on?: string } }>("/settings/security/legacy", async (request, reply) => {
    const p = request.principal;
    if (!p?.isOwner || !p.accountId || !hasDatabase) return reply.code(403).send("Owner only");
    const on = request.body?.on === "1";
    if (!on) {
      const blockers = await legacyRetirementBlockers(p.accountId);
      if (blockers.length) return reply.redirect(back("", `Before turning it off: ${blockers.join(", ")}.`));
    }
    await setLegacyLogin(on, p.label);
    return reply.redirect(back(on ? "The studio password works again." : "The studio password no longer signs in. Sign in with your email, password and code."));
  });
  app.post<{ Params: { id: string }; Body: { permission?: string; days?: string; reason?: string } }>("/settings/security/accounts/:id/grant", async (request, reply) => {
    const id = formId(request.params.id);
    const perm = formText(request.body?.permission);
    const days = Math.min(30, Math.max(1, Number(request.body?.days) || 1));
    const a = id ? await getAccount(id) : null;
    if (!a || a.isOwner || !(PERMISSIONS as readonly string[]).includes(perm) || OWNER_ONLY.has(perm as Permission)) return reply.redirect(back("", "Choose a permission that can be granted."));
    await pool.query("INSERT INTO access_grants (account_id, permission, expires_at, reason, created_by) VALUES ($1, $2, now() + make_interval(days => $3), $4, $5)", [a.id, perm, days, formText(request.body?.reason).slice(0, 200), request.principal?.label ?? "owner"]);
    await audit({ action: "account.grant.temporary", entityType: "account", entityId: a.id, after: { permission: perm, days } });
    return reply.redirect(back(`${a.displayName} has ${perm} for ${days} day${days === 1 ? "" : "s"}.`));
  });

  // Your own time away: dates only, no reasons (availability_windows, person = you).
  app.post<{ Body: { from?: string; to?: string; tentative?: string } }>("/me/availability", async (request, reply) => {
    const p = request.principal!;
    const from = safeDate(request.body?.from);
    let to = safeDate(request.body?.to) ?? from;
    if (!p.personId || !from || !to || !hasDatabase) return reply.redirect("/me#availability");
    if (to < from) to = from;
    if (Date.parse(to) - Date.parse(from) > 366 * 86_400_000) return reply.redirect("/me#availability");
    await addWindow({ personId: p.personId, kind: "time_off", startsOn: from, endsOn: to, confidence: request.body?.tentative === "1" ? "tentative" : "confirmed" });
    return reply.redirect("/me#availability");
  });
  app.post<{ Params: { id: string } }>("/me/availability/:id/remove", async (request, reply) => {
    const p = request.principal!;
    const id = formId(request.params.id);
    if (id && p.personId && hasDatabase) {
      const own = await pool.query("SELECT 1 FROM availability_windows WHERE id = $1 AND person_id = $2 AND source = 'manual'", [id, p.personId]);
      if (own.rows.length) await removeWindow(id);
    }
    return reply.redirect("/me#availability");
  });

  app.get<{ Querystring: { msg?: string } }>("/me", async (request, reply) => {
    const p = request.principal!;
    const today = dateIn(ORG_TZ);
    type Row = { id: string; title: string | null; channel: string | null; air: string | null; due: Date | null; state: string; kind: string };
    let rows: Row[] = [];
    if (hasDatabase && p.personId) {
      // Narration: VOs assigned to this person (their people row's contractor record). Editing: only through a decided alias.
      const { rows: r } = await pool.query<Row>(
        `SELECT r.id, r.title, r.channel, to_char(r.air_date, 'YYYY-MM-DD') AS air, r.vo_due AS due, a.state, 'voiceover' AS kind
           FROM vo_assignments a JOIN records r ON r.id = a.record_id JOIN people pe ON pe.fin_person_id = a.narrator_id
          WHERE pe.id = $1 AND r.status <> 'removed' AND (a.state IN ('assigned', 'recording', 'revisions', 'submitted') OR r.air_date >= $2::date - 14)
         UNION ALL
         SELECT r.id, r.title, r.channel, to_char(r.air_date, 'YYYY-MM-DD'), NULL, 'assigned', 'editing'
           FROM edit_assignments e JOIN records r ON r.id = e.record_id JOIN person_aliases pa ON pa.alias = e.editor AND pa.source = 'editor'
          WHERE pa.person_id = $1 AND r.status <> 'removed' AND r.uploaded_at IS NULL
          ORDER BY 4 NULLS LAST`,
        [p.personId, today],
      );
      rows = r.filter((x) => p.channels === null || (x.channel !== null && p.channels.includes(x.channel)));
      // An editor's due date is the first cut, from the editing policy in force for that upload.
      if (rows.some((x) => x.kind === "editing")) {
        const policies = await loadPolicies();
        for (const x of rows) if (x.kind === "editing" && x.air) x.due = editingDeadlines(policies, x.air, { channel: x.channel })[0]?.at ?? null;
      }
    }
    const fin = hasDatabase && p.personId ? await finPersonOf(p.personId) : null;
    const myInvoices = fin ? await listInvoices({ personId: fin }, 24) : [];
    const reviews = hasDatabase && p.personId ? await passesFor(p.personId) : [];
    const [mineDeliverables, away] = hasDatabase && p.personId
      ? await Promise.all([
          listDeliverables(channelScope(p), { personId: p.personId }),
          pool.query("SELECT id, kind, to_char(starts_on, 'YYYY-MM-DD') AS s, to_char(ends_on, 'YYYY-MM-DD') AS e, confidence FROM availability_windows WHERE person_id = $1 AND ends_on >= $2::date AND kind IN ('time_off', 'unavailable') ORDER BY starts_on", [p.personId, today]).then((r) => r.rows.map((w) => ({ id: Number(w.id), kind: String(w.kind), startsOn: String(w.s), endsOn: String(w.e), confidence: String(w.confidence) }))),
        ])
      : [[], []];
    const s = p.permissions.has("production.view") ? await shell("me") : null;
    return reply.type("text/html").send(layout("My assignments", s, `${pageHeader("My assignments", `<a class="clear secondary" href="/account">Account</a>`)}
      ${request.query.msg ? `<p class="flash" role="status">${esc(formText(request.query.msg).slice(0, 200))}</p>` : ""}
      <section class="panel"><h2>Your work <span class="n">${rows.length}</span></h2>
      <p class="hint">Only what's assigned to you. ${p.personId ? "" : "Your account isn't linked to a person on the team yet, so nothing can be shown: ask the owner."}</p>
      ${rows.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Video</th><th>Channel</th><th>Work</th><th>Due</th><th>Airs</th></tr></thead><tbody>${rows.map((r) => `<tr><td>${esc(r.title ?? "Untitled")}</td><td>${esc(r.channel ?? "")}</td><td>${r.kind === "editing" ? "Edit · first cut" : `Voiceover · ${esc(r.state)}`}</td><td>${r.due ? `${esc(renderIn(r.due, ORG_TZ, "ET"))}<br><span class="sub">${esc(renderIn(r.due, TEAM_TZ, "IST"))}</span>` : "—"}</td><td>${r.air ? esc(usDate(r.air)) : "—"}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">Nothing assigned to you right now.</div>`}
      </section>
      ${p.personId ? portalReviews(reviews) + portalDeliverables(mineDeliverables) + portalAvailability(away) : ""}${fin ? portalInvoices(myInvoices, today) : ""}
      <p class="hint"><a href="/team">Studio guides and policies →</a></p>`));
  });
}
