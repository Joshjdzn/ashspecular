/**
 * Settings → Security (owner only): accounts, roles and restrictions,
 * invitations (links shown once, shared by hand), sessions, and recent
 * sign-in activity. Plus the public invitation/reset pages and the personal
 * account page.
 */
import { CATEGORIES } from "../../catalog.js";
import type { Account } from "../../db/accounts.js";
import { ROLES, PERMISSIONS, OWNER_ONLY } from "../../auth/permissions.js";
import type { AuditRow } from "../../db/audit.js";
import { renderIn, ORG_TZ } from "../../parse/derive.js";
import { esc } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

const when = (d: Date | null) => (d ? esc(renderIn(d, ORG_TZ, "ET")) : "never");
const STATUS_LABEL: Record<string, string> = { pending: "Awaiting your activation", active: "Active", suspended: "Suspended", deactivated: "Deactivated" };

export interface SecurityData {
  accounts: Account[];
  invitations: Array<{ id: number; email: string | null; displayName: string; role: string; createdAt: Date; expiresAt: Date; acceptedAt: Date | null; revokedAt: Date | null }>;
  sessions: Array<{ id: number; accountId: number; lastSeenAt: Date; ip: string | null; userAgent: string | null }>;
  activity: AuditRow[];
  channels: string[];
  newLink?: { kind: "invite" | "reset"; url: string };
  flash?: string;
  error?: string;
  meId: number | null;
  /** The shared studio password: still signing in, and what's left before it can be retired. */
  legacy?: { on: boolean; blockers: string[] };
}

function roleSelect(name: string, current: string, includeOwner = false): string {
  return `<select name="${name}" aria-label="Role">${ROLES.filter((r) => includeOwner || r.id !== "owner").map((r) => `<option value="${r.id}"${r.id === current ? " selected" : ""}>${esc(r.label)}</option>`).join("")}</select>`;
}

function accountRow(a: Account, d: SecurityData): string {
  const sessions = d.sessions.filter((s) => s.accountId === a.id).length;
  const role = ROLES.find((r) => r.id === a.role);
  return `<details class="acct"${a.status === "pending" ? " open" : ""}>
    <summary><b>${esc(a.displayName)}</b> <span class="sub">${esc(a.email ?? (a.isOwner ? "studio password" : "no email"))}</span>
      <span class="pill ${a.status === "active" ? "ok" : a.status === "pending" ? "warn" : ""}">${esc(a.isOwner ? "Owner" : STATUS_LABEL[a.status] ?? a.status)}</span>
      <span class="sub">${esc(role?.label ?? a.role)} · last sign-in ${when(a.lastLoginAt)} · ${sessions} active session${sessions === 1 ? "" : "s"}</span></summary>
    ${a.isOwner ? `<p class="hint">The owner has every permission and can't be restricted or suspended. Set an email and password below to sign in individually; the studio password keeps working for you.</p>
      <form method="post" action="/settings/security/accounts/${a.id}" class="acctform">
        <label>Name <input name="displayName" value="${esc(a.displayName)}" maxlength="120"></label>
        <label>Email <input name="email" type="email" value="${esc(a.email ?? "")}" maxlength="200" autocomplete="off"></label>
        <button class="btn small">Save</button></form>
      <form method="post" action="/settings/security/accounts/${a.id}/password" class="acctform">
        <label>New password <input name="password" type="password" minlength="12" autocomplete="new-password" required></label>
        <label>Again <input name="again" type="password" minlength="12" autocomplete="new-password" required></label>
        <button class="btn small">Set my password</button></form>`
    : `<form method="post" action="/settings/security/accounts/${a.id}" class="acctform">
        <label>Name <input name="displayName" value="${esc(a.displayName)}" maxlength="120"></label>
        <label>Email <input name="email" type="email" value="${esc(a.email ?? "")}" maxlength="200" autocomplete="off"></label>
        <label>Role ${roleSelect("role", a.role)}</label>
        ${scopeFields(d.channels, a.channels, a.departments)}
        <details><summary>Adjust permissions</summary>
          <p class="hint">Adds to or removes from the role. Security, data recovery and ecosystem connections stay the owner's.</p>
          <div class="permgrid">${PERMISSIONS.filter((p) => !OWNER_ONLY.has(p)).map((p) => `<label><select name="perm:${p}" aria-label="${p}"><option value="">role default${role?.permissions.includes(p) ? " (yes)" : " (no)"}</option><option value="grant"${a.grants.includes(p) ? " selected" : ""}>allow</option><option value="deny"${a.denies.includes(p) ? " selected" : ""}>deny</option></select> ${esc(p)}</label>`).join("")}</div>
        </details>
        <button class="btn small">Save</button></form>
      <div class="acctacts">
        ${a.status === "pending" || a.status === "suspended" ? `<form method="post" action="/settings/security/accounts/${a.id}/status"><input type="hidden" name="status" value="active"><button class="btn small">Activate</button></form>` : ""}
        ${a.status === "active" ? `<form method="post" action="/settings/security/accounts/${a.id}/status"><input type="hidden" name="status" value="suspended"><button class="linkbtn">Suspend</button></form>` : ""}
        ${a.status !== "deactivated" ? `<form method="post" action="/settings/security/accounts/${a.id}/status"><input type="hidden" name="status" value="deactivated"><button class="linkbtn">Deactivate</button></form>` : ""}
        <form method="post" action="/settings/security/accounts/${a.id}/reset"><button class="linkbtn">Make a password reset link</button></form>
        ${a.status !== "deactivated" ? `<form method="post" action="/settings/security/accounts/${a.id}/offboard" data-confirm="Offboard ${esc(a.displayName)}? Their account is deactivated, every sign-in and temporary access ends, and their open deliverables go back to Scheduling. Their history stays."><button class="linkbtn">Offboard</button></form>` : ""}
        <details><summary class="linkbtn">Temporary access</summary><form method="post" action="/settings/security/accounts/${a.id}/grant" class="acctform"><label>Permission <select name="permission">${PERMISSIONS.filter((p) => !OWNER_ONLY.has(p)).map((p) => `<option>${esc(p)}</option>`).join("")}</select></label><label>For <select name="days"><option value="1">1 day</option><option value="3">3 days</option><option value="7">7 days</option><option value="30">30 days</option></select></label><label>Why <input name="reason" maxlength="200"></label><button class="btn small">Grant</button></form></details>
        ${sessions ? `<form method="post" action="/settings/security/accounts/${a.id}/sessions/revoke"><button class="linkbtn">Sign out everywhere</button></form>` : ""}
      </div>`}
  </details>`;
}

export function renderSecurity(shell: Shell, d: SecurityData): string {
  const openInvites = d.invitations.filter((i) => !i.acceptedAt && !i.revokedAt && i.expiresAt > new Date());
  return layout("Security", shell, `
  ${pageHeader("Security", `<a class="clear secondary" href="/settings/security/access">Access review</a> <a class="clear secondary" href="/settings/security/events">Security events</a> <a class="clear secondary" href="/settings">← Settings</a>`)}
  ${d.flash ? `<p class="flash" role="status">${esc(d.flash)}</p>` : ""}
  ${d.error ? `<p class="flash err" role="alert">${esc(d.error)}</p>` : ""}
  ${d.newLink ? `<section class="panel newlink"><h2>${d.newLink.kind === "invite" ? "Invitation link" : "Password reset link"}</h2>
    <p class="hint">Shown once. Copy it and send it yourself — the board sends no email. It works once and expires (${d.newLink.kind === "invite" ? "7 days" : "24 hours"}).</p>
    <input class="copylink" readonly value="${esc(d.newLink.url)}" data-select aria-label="Link to share"></section>` : ""}
  ${d.legacy ? `<section class="panel" id="legacy"><h2>Studio password ${d.legacy.on ? `<span class="pill warn">still signs in</span>` : `<span class="pill ok">retired</span>`}</h2>
    ${d.legacy.on
      ? `<p class="hint">The shared studio password signs in as you. Once your own sign-in is strong, turn it off so nobody who knows it can get in.</p>
         ${d.legacy.blockers.length ? `<p>Before you can: ${d.legacy.blockers.map(esc).join("; ")}. <a href="/account#mfa">Your account →</a></p>` : `<form method="post" action="/settings/security/legacy" data-confirm="Turn off the studio password? From now on you sign in with your email, password and code. If you're ever locked out, the emergency steps are in ROLLBACK_RUNBOOK.md."><input type="hidden" name="on" value="0"><button class="btn small">Turn off the studio password</button></form>`}`
      : `<p class="hint">Only individual accounts sign in. Stored API keys are unaffected (they don't depend on this). Emergency access: <code>npm run owner -- legacy-login on</code> from a shell with the database.</p>
         <form method="post" action="/settings/security/legacy"><input type="hidden" name="on" value="1"><button class="linkbtn">Let the studio password sign in again</button></form>`}
  </section>` : ""}
  <section class="panel">
    <h2>Accounts <span class="n">${d.accounts.length}</span></h2>
    <p class="hint">Each person signs in with their own email and password. Access is checked on the server for every page and action. New accounts wait for you to activate them.</p>
    <div class="accts">${d.accounts.map((a) => accountRow(a, d)).join("") || `<div class="empty">No accounts yet: the owner account is created the first time the studio password is used.</div>`}</div>
  </section>
  <section class="panel">
    <h2>Invite someone</h2>
    <form method="post" action="/settings/security/invites" class="acctform">
      <label>Name <input name="displayName" maxlength="120" required></label>
      <label>Email <input name="email" type="email" maxlength="200"></label>
      <label>Role ${roleSelect("role", "editor")}</label>
      ${scopeFields(d.channels, null, null)}
      <button class="btn">Create invitation link</button>
    </form>
    ${openInvites.length ? `<h3>Open invitations</h3><ul class="plain">${openInvites.map((i) => `<li>${esc(i.displayName)} <span class="sub">${esc(i.email ?? "")} · ${esc(ROLES.find((r) => r.id === i.role)?.label ?? i.role)} · expires ${when(i.expiresAt)}</span>
      <form method="post" action="/settings/security/invites/${i.id}/revoke" class="inline"><button class="linkbtn">Revoke</button></form></li>`).join("")}</ul>` : ""}
  </section>
  <section class="panel">
    <h2>Recent sign-in and access activity</h2>
    ${d.activity.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Result</th></tr></thead><tbody>${d.activity.map((e) => `<tr><td>${when(e.at)}</td><td>${esc(e.actorLabel)}</td><td>${esc(e.action)}${e.entityId ? ` <span class="sub">#${esc(e.entityId)}</span>` : ""}</td><td>${esc(e.result)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No activity recorded yet.</div>`}
    <p><a class="clear secondary" href="/audit?entityType=account">Everything in the audit trail →</a></p>
  </section>`);
}

export function renderInvite(inv: { displayName: string; email: string | null; role: string } | null, error = "", token = ""): string {
  if (!inv) return layout("Invitation", null, `<div class="login"><h1>Specular</h1><p>This invitation link has expired, been used, or been revoked. Ask the owner for a new one.</p></div>`);
  return layout("Invitation", null, `<div class="login"><h1>Specular</h1><p>You've been invited as ${esc(ROLES.find((r) => r.id === inv.role)?.label ?? inv.role)}. Choose your password; the owner then activates your account.</p>
    <form method="post" action="/invite/${esc(token)}">
      ${error ? `<div class="err" role="alert">${esc(error)}</div>` : ""}
      <label class="sr" for="iv-name">Name</label><input id="iv-name" name="displayName" value="${esc(inv.displayName)}" placeholder="Your name" required maxlength="120">
      <label class="sr" for="iv-email">Email</label><input id="iv-email" name="email" type="email" value="${esc(inv.email ?? "")}" placeholder="Email" required maxlength="200" autocomplete="username"${inv.email ? " readonly" : ""}>
      <label class="sr" for="iv-pw">Password</label><input id="iv-pw" name="password" type="password" placeholder="Password (12+ characters)" minlength="12" required autocomplete="new-password">
      <label class="sr" for="iv-pw2">Password again</label><input id="iv-pw2" name="again" type="password" placeholder="Password again" minlength="12" required autocomplete="new-password">
      <button type="submit">Create my account</button>
    </form></div>`);
}

export function renderReset(valid: boolean, error = "", token = "", done = false): string {
  if (done) return layout("Password", null, `<div class="login"><h1>Specular</h1><p>Your password is set. <a href="/login">Sign in</a>.</p></div>`);
  if (!valid) return layout("Password", null, `<div class="login"><h1>Specular</h1><p>This reset link has expired or been used. Ask the owner for a new one.</p></div>`);
  return layout("Password", null, `<div class="login"><h1>Specular</h1><p>Choose a new password. Every other sign-in ends.</p>
    <form method="post" action="/reset/${esc(token)}">
      ${error ? `<div class="err" role="alert">${esc(error)}</div>` : ""}
      <label class="sr" for="rs-pw">Password</label><input id="rs-pw" name="password" type="password" placeholder="New password (12+ characters)" minlength="12" required autocomplete="new-password">
      <label class="sr" for="rs-pw2">Password again</label><input id="rs-pw2" name="again" type="password" placeholder="Again" minlength="12" required autocomplete="new-password">
      <button type="submit">Set password</button>
    </form></div>`);
}

/** Access scope (S02-F03): all channels, or exactly the ticked channels and departments (nothing ticked = no channels). */
function scopeFields(all: string[], channels: string[] | null, departments: string[] | null): string {
  const selected = channels !== null || departments !== null;
  return `<fieldset class="chips"><legend>Channel access</legend>
    <label><input type="radio" name="scope" value="all"${selected ? "" : " checked"}> All channels</label>
    <label><input type="radio" name="scope" value="selected"${selected ? " checked" : ""}> Only what's ticked below (nothing ticked = no channels)</label></fieldset>
    <fieldset class="chips"><legend>Departments</legend>${CATEGORIES.map((c) => `<label><input type="checkbox" name="departments" value="${esc(c.id)}"${departments?.includes(c.id) ? " checked" : ""}> ${esc(c.label)}</label>`).join("")}</fieldset>
    <fieldset class="chips"><legend>Channels</legend>${all.map((c) => `<label><input type="checkbox" name="channels" value="${esc(c)}"${channels?.includes(c) ? " checked" : ""}> ${esc(c)}</label>`).join("")}</fieldset>`;
}
