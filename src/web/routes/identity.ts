/**
 * Identity management beyond signing in (Sprint 03 §7):
 * - /account/reauth: prove it's you again before a sensitive action
 *   (server.ts SENSITIVE); password, plus the code when MFA is on;
 * - /settings/security/access: permission review (each account's effective
 *   access, last sign-in, when it was last reviewed) and custom roles;
 * - offboarding: suspend, end sign-ins and temporary access, and hand the
 *   person's open deliverables back to scheduling — history kept;
 * - /settings/security/events: the security event history.
 * All owner-only (security.manage) except /account/reauth.
 */
import type { FastifyInstance } from "fastify";
import { OWNER_ONLY, PERMISSIONS, roleOf, type Permission } from "../../auth/permissions.js";
import { getAccount, listAccounts, principalOf, signInWithPassword } from "../../db/accounts.js";
import { audit } from "../../db/audit.js";
import { checkSecondFactor, legacyLoginEnabled, mfaState } from "../../db/mfa.js";
import { inTransaction, pool } from "../../db/pool.js";
import { hasDatabase } from "../../config.js";
import { ORG_TZ, renderIn } from "../../parse/derive.js";
import { checkPassword } from "../auth.js";
import { esc } from "../html.js";
import { formId, formText, localPath } from "../http.js";
import { layout, pageHeader } from "../page.js";
import { shell } from "../shell.js";
import { REAUTH_MINUTES } from "../../auth/reauth.js";

const when = (d: Date | null | undefined) => (d ? renderIn(d, ORG_TZ, "ET") : "never");

export function registerIdentity(app: FastifyInstance): void {
  // ── re-authentication ────────────────────────────────────────────────────
  app.get<{ Querystring: { next?: string; err?: string } }>("/account/reauth", async (request, reply) => {
    const p = request.principal!;
    const a = p.accountId && hasDatabase ? await getAccount(p.accountId) : null;
    const mfa = a ? (await mfaState(a.id)).enabled : false;
    const next = localPath(request.query.next, "/account");
    return reply.type("text/html").header("Cache-Control", "no-store").send(layout("Confirm it's you", null, `${pageHeader("Confirm it's you")}
      <section class="panel"><p>For the next ${REAUTH_MINUTES} minutes you can make sensitive changes (access, keys, payments) without being asked again.</p>
      ${request.query.err ? `<p class="seterr" role="alert">${esc(formText(request.query.err).slice(0, 200))}</p>` : ""}
      <form method="post" action="/account/reauth" class="acctform"><input type="hidden" name="next" value="${esc(next)}">
        <label>${a?.email ? "Your password" : "The studio password"} <input type="password" name="password" autocomplete="current-password" required autofocus></label>
        ${mfa ? `<label>Code from your authenticator (or a recovery code) <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="20" required></label>` : ""}
        <button class="btn small">Confirm</button></form></section>`));
  });

  app.post<{ Body: { password?: string; code?: string; next?: string } }>("/account/reauth", async (request, reply) => {
    const p = request.principal!;
    const next = localPath(request.body?.next, "/account");
    const fail = (msg: string) => reply.redirect(`/account/reauth?${new URLSearchParams({ next, err: msg }).toString()}`);
    if (!hasDatabase || !p.accountId || !request.sessionId) return fail("Sign in with your own account first.");
    const a = await getAccount(p.accountId);
    if (!a) return fail("Sign in again.");
    const password = String(request.body?.password ?? "").slice(0, 200);
    let ok = false;
    if (a.email) {
      const r = await signInWithPassword(a.email, password);
      ok = r.ok && r.account.id === a.id;
    } else if (a.isOwner && (await legacyLoginEnabled())) {
      ok = await checkPassword(password);
    }
    if (!ok) return fail("That password isn't right.");
    if ((await mfaState(a.id)).enabled && !(await checkSecondFactor(a.id, formText(request.body?.code).slice(0, 30)))) return fail("That code isn't right, or it was already used.");
    await pool.query("UPDATE sessions SET reauth_at = now() WHERE id = $1 AND account_id = $2", [request.sessionId, a.id]);
    await audit({ action: "account.reauthenticated", entityType: "account", entityId: a.id });
    return reply.redirect(next);
  });

  // ── permission review and custom roles ───────────────────────────────────
  app.get<{ Querystring: { msg?: string } }>("/settings/security/access", async (request, reply) => {
    const [accounts, roles] = hasDatabase ? await Promise.all([listAccounts(), pool.query("SELECT id, label, permissions, archived_at FROM custom_roles ORDER BY label").then((r) => r.rows)]) : [[], []];
    const reviewed = hasDatabase ? new Map((await pool.query("SELECT id, reviewed_at, reviewed_by, custom_role_id FROM accounts")).rows.map((r) => [Number(r.id), r])) : new Map();
    const stale = (d: Date | null) => !d || Date.now() - d.getTime() > 90 * 86_400_000;
    const grantable = PERMISSIONS.filter((x) => !OWNER_ONLY.has(x));
    return reply.type("text/html").header("Cache-Control", "private, no-store").send(layout("Access review", await shell("settings"), `${pageHeader("Access review", `<a class="clear secondary" href="/settings/security">Security</a> <a class="clear secondary" href="/settings/security/events">Security events</a>`)}
      ${request.query.msg ? `<p class="flash" role="status">${esc(formText(request.query.msg).slice(0, 200))}</p>` : ""}
      <section class="panel"><h2>Who can do what</h2><p class="hint">Check every account at least every 90 days; each review is recorded.</p>
      <div class="tablewrap"><table class="tbl"><thead><tr><th>Account</th><th>Role</th><th class="hide-phone">Access</th><th>Last sign-in</th><th>Reviewed</th><th></th></tr></thead><tbody>
      ${accounts.map((a) => { const r = reviewed.get(a.id); const p = principalOf(a); const cr = r?.custom_role_id ? roles.find((x) => Number(x.id) === Number(r.custom_role_id)) : null; return `<tr><td>${esc(a.displayName)}<div class="sub">${esc(a.email ?? "")} · ${esc(a.status)}</div></td>
        <td>${esc(cr ? `${cr.label} (custom)` : roleOf(a.role)?.label ?? a.role)}${a.channels !== null ? `<div class="sub">limited: ${esc(a.channels.join(", ") || "no channels")}</div>` : ""}</td>
        <td class="hide-phone"><span class="sub">${esc([...p.permissions].sort().join(", ").slice(0, 300))}</span></td>
        <td>${esc(when(a.lastLoginAt))}</td><td>${stale(r?.reviewed_at ?? null) ? `<span class="pill warn">${r?.reviewed_at ? "over 90 days" : "never"}</span>` : esc(when(r?.reviewed_at))}</td>
        <td>${a.isOwner ? "" : `<form method="post" action="/settings/security/accounts/${a.id}/reviewed" class="inline"><button class="linkbtn">Looks right</button></form>`}</td></tr>`; }).join("")}
      </tbody></table></div></section>
      <section class="panel" id="roles"><h2>Custom roles <span class="n">${roles.filter((r) => !r.archived_at).length}</span></h2>
        ${roles.length ? `<ul class="plain dlist">${roles.map((r) => `<li><strong>${esc(r.label)}</strong>${r.archived_at ? ` <span class="pill">archived</span>` : ""}<div class="sub">${esc((r.permissions as string[]).join(", "))}</div>
          ${r.archived_at ? "" : `<form method="post" action="/settings/security/roles/${r.id}" class="inline"><input type="hidden" name="archive" value="1"><button class="linkbtn">Archive</button></form>`}</li>`).join("")}</ul>` : `<p class="sub">None yet. A custom role is a named set of permissions you can give to accounts.</p>`}
        <details><summary class="linkbtn">New custom role</summary><form method="post" action="/settings/security/roles" class="acctform">
          <label>Name <input name="label" maxlength="60" required></label>
          <fieldset><legend>Permissions</legend>${grantable.map((x) => `<label class="check"><input type="checkbox" name="perm" value="${x}"> ${esc(x)}</label>`).join("")}</fieldset>
          <button class="btn small">Create</button></form></details>
        ${roles.some((r) => !r.archived_at) ? `<details><summary class="linkbtn">Give an account a custom role</summary><form method="post" action="/settings/security/accounts/0/role" class="acctform" data-account-role>
          <label>Account <select name="account">${accounts.filter((a) => !a.isOwner).map((a) => `<option value="${a.id}">${esc(a.displayName)}</option>`).join("")}</select></label>
          <label>Role <select name="role">${roles.filter((r) => !r.archived_at).map((r) => `<option value="${r.id}">${esc(r.label)}</option>`).join("")}</select></label>
          <button class="btn small">Apply</button></form></details>` : ""}
      </section>`));
  });

  app.post<{ Params: { id: string } }>("/settings/security/accounts/:id/reviewed", async (request, reply) => {
    const id = formId(request.params.id);
    if (id && hasDatabase) {
      await pool.query("UPDATE accounts SET reviewed_at = now(), reviewed_by = $2 WHERE id = $1 AND NOT is_owner", [id, request.principal?.label ?? "owner"]);
      await audit({ action: "account.access_reviewed", entityType: "account", entityId: id });
    }
    return reply.redirect("/settings/security/access?msg=Review+recorded.");
  });

  app.post<{ Body: { label?: string; perm?: string | string[] } }>("/settings/security/roles", async (request, reply) => {
    const label = formText(request.body?.label).slice(0, 60);
    const perms = (Array.isArray(request.body?.perm) ? request.body!.perm : request.body?.perm ? [request.body.perm] : []).filter((x): x is Permission => (PERMISSIONS as readonly string[]).includes(x) && !OWNER_ONLY.has(x as Permission));
    if (!label || !hasDatabase) return reply.redirect("/settings/security/access?msg=Give+the+role+a+name.#roles");
    const r = await pool.query("INSERT INTO custom_roles (label, permissions, created_by) VALUES ($1, $2, $3) ON CONFLICT (label) DO NOTHING RETURNING id", [label, perms, request.principal?.label ?? "owner"]);
    if (r.rows[0]) await audit({ action: "role.created", entityType: "custom_role", entityId: Number(r.rows[0].id), after: { label, permissions: perms } });
    return reply.redirect(`/settings/security/access?msg=${encodeURIComponent(r.rows[0] ? "Role created." : "A role with that name exists.")}#roles`);
  });

  app.post<{ Params: { id: string }; Body: { archive?: string } }>("/settings/security/roles/:id", async (request, reply) => {
    const id = formId(request.params.id);
    if (id && hasDatabase && request.body?.archive === "1") {
      await pool.query("UPDATE custom_roles SET archived_at = now() WHERE id = $1 AND archived_at IS NULL", [id]);
      await audit({ action: "role.archived", entityType: "custom_role", entityId: id });
    }
    return reply.redirect("/settings/security/access?msg=Role+archived.+Accounts+keep+their+current+access+until+you+change+it.#roles");
  });

  // Apply a custom role: the account takes the role's permissions as its grants (the existing model), and remembers the role.
  app.post<{ Params: { id: string }; Body: { account?: string; role?: string } }>("/settings/security/accounts/:id/role", async (request, reply) => {
    const accountId = formId(request.params.id) || formId(request.body?.account);
    const roleId = formId(request.body?.role);
    const a = accountId && hasDatabase ? await getAccount(accountId) : null;
    const role = roleId ? (await pool.query("SELECT id, label, permissions FROM custom_roles WHERE id = $1 AND archived_at IS NULL", [roleId])).rows[0] : null;
    if (!a || a.isOwner || !role) return reply.redirect("/settings/security/access?msg=Choose+an+account+and+an+active+role.#roles");
    const perms = (role.permissions as string[]).filter((x) => !OWNER_ONLY.has(x as Permission));
    await inTransaction(async (c) => {
      await c.query("UPDATE accounts SET role = 'custom', grants = $2, denies = '{}', custom_role_id = $3 WHERE id = $1", [a.id, perms, role.id]);
      await audit({ action: "account.role.custom", entityType: "account", entityId: a.id, before: { role: a.role, grants: a.grants }, after: { role: role.label, grants: perms } }, c);
    });
    return reply.redirect(`/settings/security/access?msg=${encodeURIComponent(`${a.displayName} now has the ${role.label} role.`)}`);
  });

  // ── offboarding ──────────────────────────────────────────────────────────
  app.post<{ Params: { id: string }; Body: { reason?: string } }>("/settings/security/accounts/:id/offboard", async (request, reply) => {
    const id = formId(request.params.id);
    const a = id && hasDatabase ? await getAccount(id) : null;
    if (!a || a.isOwner) return reply.redirect("/settings/security?err=That+account+can%27t+be+offboarded.");
    const result = await inTransaction(async (c) => {
      await c.query("UPDATE accounts SET status = 'deactivated' WHERE id = $1", [a.id]);
      const sessions = await c.query("UPDATE sessions SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL RETURNING id", [a.id]);
      const grants = await c.query("UPDATE access_grants SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL RETURNING id", [a.id]);
      // Their open work goes back to scheduling (it shows as "Nobody assigned" with suggestions); who had it stays in the audit history.
      const work = a.personId ? await c.query("UPDATE deliverables SET person_id = NULL, row_version = row_version + 1, updated_at = now() WHERE person_id = $1 AND state IN ('open', 'changes') RETURNING id", [a.personId]) : { rows: [] };
      for (const w of work.rows) await audit({ action: "deliverable.unassigned", entityType: "deliverable", entityId: Number(w.id), before: { personId: a.personId }, reason: "offboarding" }, c);
      await audit({ action: "account.offboarded", entityType: "account", entityId: a.id, after: { sessionsEnded: sessions.rows.length, grantsEnded: grants.rows.length, workReturned: work.rows.length }, reason: formText(request.body?.reason).slice(0, 200) || undefined }, c);
      return { sessions: sessions.rows.length, work: work.rows.length };
    });
    return reply.redirect(`/settings/security?msg=${encodeURIComponent(`${a.displayName} is offboarded: ${result.sessions} sign-in(s) ended, ${result.work} open deliverable(s) back in Scheduling. Their history stays.`)}`);
  });

  // ── security events ──────────────────────────────────────────────────────
  app.get("/settings/security/events", async (_request, reply) => {
    const { rows } = hasDatabase
      ? await pool.query(`SELECT at, actor_label, action, entity_type, entity_id, result FROM audit_events
          WHERE action ~ '^(account|session|sessions|maintenance|role|calendar\\.feed|keys|secrets)' OR entity_type IN ('account', 'session', 'secrets', 'custom_role')
          ORDER BY at DESC LIMIT 300`)
      : { rows: [] as Array<Record<string, unknown>> };
    return reply.type("text/html").header("Cache-Control", "private, no-store").send(layout("Security events", await shell("settings"), `${pageHeader("Security events", `<a class="clear secondary" href="/settings/security/access">Access review</a>`)}
      <section class="panel">${rows.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>Who</th><th class="hide-phone">About</th></tr></thead><tbody>
        ${rows.map((r) => `<tr class="${r.result === "refused" || r.result === "failed" ? "warnrow" : ""}"><td>${esc(when(r.at as Date))}</td><td>${esc(String(r.action))}${r.result && r.result !== "ok" ? ` <span class="pill warn">${esc(String(r.result))}</span>` : ""}</td><td>${esc(String(r.actor_label ?? ""))}</td><td class="hide-phone">${esc(`${r.entity_type}${r.entity_id ? ` ${r.entity_id}` : ""}`)}</td></tr>`).join("")}
      </tbody></table></div>` : `<div class="empty">No security events yet.</div>`}</section>`));
  });
}
