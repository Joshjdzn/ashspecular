/**
 * Operations: the audit explorer, the Automation Centre, the Integration
 * Centre and Settings → Data & recovery. Owner/administrator pages.
 */
import type { AuditRow } from "../../db/audit.js";
import type { JobStatus } from "../../jobs/runner.js";
import type { IntegrationHealth } from "../integrations.js";
import { ORG_TZ, renderIn } from "../../parse/derive.js";
import { esc } from "../html.js";
import { layout, pageHeader, timeAgo, type Shell } from "../page.js";
import { RETENTION_BOUNDS, type ProtectionStatus, type catalog } from "../../ops/protection.js";

const when = (d: Date | null) => (d ? `${esc(renderIn(d, ORG_TZ, "ET"))}` : "never");
const ago = (d: Date | null) => (d ? esc(timeAgo(d)) : "never");
const EFFECT_LABEL: Record<string, string> = { "internal-calc": "internal calculation", "internal-write": "changes board records", "external-read": "reads an outside service", "external-write": "posts to an outside service", consequential: "consequential outside action" };

// ── audit ──────────────────────────────────────────────────────────────────

export function renderAudit(shell: Shell, rows: AuditRow[], f: { q: string; actorType: string; entityType: string; action: string; since: string; until: string }, next: number | null, undoable: Set<number>): string {
  const sel = (name: string, cur: string, opts: string[]) => `<select name="${name}" aria-label="${name}"><option value="">any ${name.replace(/([A-Z])/g, " $1").toLowerCase()}</option>${opts.map((o) => `<option${o === cur ? " selected" : ""}>${esc(o)}</option>`).join("")}</select>`;
  const link = (r: AuditRow) => r.entityType === "record" && r.entityId && /^\d+$/.test(r.entityId) ? `/r/${r.entityId}` : r.entityType === "channel" && r.entityId ? `/channel/${encodeURIComponent(r.entityId)}` : r.entityType === "account" ? "/settings/security" : r.entityType.startsWith("fin_") ? "/finance" : r.entityType === "repair" || r.entityType === "secrets" ? "/settings/data" : null;
  return layout("Audit history", shell, `
  ${pageHeader("Audit history")}
  <form class="filters" method="get" action="/audit" role="search">
    <input type="search" name="q" value="${esc(f.q)}" placeholder="Search actions, people, ids…" aria-label="Search the audit trail">
    ${sel("actorType", f.actorType, ["human", "automation", "integration", "system"])}
    <input name="entityType" value="${esc(f.entityType)}" placeholder="entity (record, channel…)" aria-label="Entity type" size="14">
    <input name="action" value="${esc(f.action)}" placeholder="action" aria-label="Action" size="14">
    <label class="sub">from <input type="date" name="since" value="${esc(f.since)}"></label>
    <label class="sub">to <input type="date" name="until" value="${esc(f.until)}"></label>
    <button class="btn small">Filter</button> <a class="linkbtn" href="/audit">Clear</a>
  </form>
  <section class="panel">
    <p class="hint">Every consequential change, by whom (a person, an automation, an integration or the system). Append-only: corrections are new entries. Secrets, bank details and contact details are never recorded.</p>
    ${rows.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th><th>Change</th><th></th></tr></thead><tbody>${rows.map((r) => {
      const href = link(r);
      return `<tr><td title="${when(r.at)}">${ago(r.at)}</td><td>${esc(r.actorLabel)}<div class="sub">${esc(r.actorType)}</div></td>
        <td>${esc(r.action)}${r.result !== "ok" ? ` <span class="pill ${r.result === "failed" ? "late" : "warn"}">${esc(r.result)}</span>` : ""}${r.reason ? `<div class="sub">${esc(r.reason)}</div>` : ""}${r.reversedBy ? `<div class="sub">reversed by #${r.reversedBy}</div>` : ""}</td>
        <td>${href ? `<a href="${esc(href)}">` : ""}${esc(r.entityType)}${r.entityId ? ` #${esc(r.entityId)}` : ""}${href ? "</a>" : ""}</td>
        <td>${r.before || r.after ? `<details><summary class="sub">details</summary><pre class="auditjson">${esc(JSON.stringify({ before: r.before ?? undefined, after: r.after ?? undefined }, null, 1))}</pre></details>` : ""}</td>
        <td>${undoable.has(r.id) ? `<form method="post" action="/audit/${r.id}/undo" class="inline" data-confirm="Undo this change?"><button class="linkbtn">Undo</button></form>` : ""}</td></tr>`;
    }).join("")}</tbody></table></div>` : `<div class="empty">Nothing matches.</div>`}
    ${next ? `<p><a class="clear secondary" href="/audit?${esc(new URLSearchParams({ ...Object.fromEntries(Object.entries(f).filter(([, v]) => v)), before: String(next) }).toString())}">Older →</a></p>` : ""}
  </section>`);
}

// ── automation ─────────────────────────────────────────────────────────────

export function renderAutomation(shell: Shell, jobs: JobStatus[], runs: Array<{ id: number; name: string; trigger: string; status: string; startedAt: Date; summary: string | null; error: string | null; durationMs: number | null; actor: string | null }>, flash: string): string {
  const stateOf = (j: JobStatus) => (j.paused ? ["paused", "Paused"] : j.failures >= j.alertAfter ? ["late", `Failing (${j.failures} in a row)`] : j.lastStatus === "failed" || j.lastStatus === "timeout" ? ["warn", "Last run failed"] : j.lastStatus === "ok" ? ["ok", "Healthy"] : ["", "Not run yet"]);
  return layout("Automation Centre", shell, `
  ${pageHeader("Automation Centre", `<a class="clear secondary" href="/automation/rules">Rules</a>`)}
  ${flash ? `<p class="flash" role="status">${esc(flash)}</p>` : ""}
  <section class="panel">
    <p class="hint">Everything the board does by itself. Each runs on one instance at a time (a lease in the database), records every run, and can be paused. Running one by hand does exactly what its schedule does; a dry run changes nothing.</p>
    <div class="tablewrap"><table class="tbl"><thead><tr><th>Automation</th><th>State</th><th>Schedule</th><th>Last success</th><th>Last run</th><th>Side effects</th><th></th></tr></thead><tbody>
    ${jobs.map((j) => {
      const [tone, label] = stateOf(j);
      return `<tr id="${esc(j.def.name)}"><td><b>${esc(j.def.label)}</b><div class="sub">${esc(j.def.purpose)}</div>
          <details><summary class="sub">how it's kept safe</summary><p class="sub"><b>One at a time:</b> ${esc(j.def.lock)}</p><p class="sub"><b>Re-runs:</b> ${esc(j.def.idempotency)}</p></details></td>
        <td><span class="statusdot ${tone}"></span>${esc(label)}${j.lastError && tone !== "ok" ? `<div class="sub">${esc(j.lastError.slice(0, 160))}</div>` : ""}</td>
        <td class="sub">${esc(j.def.schedule)}</td><td title="${when(j.lastOkAt)}">${ago(j.lastOkAt)}</td>
        <td title="${when(j.lastStartedAt)}">${ago(j.lastStartedAt)}${j.lastDurationMs !== null ? `<div class="sub">${Math.round(j.lastDurationMs / 100) / 10}s</div>` : ""}</td>
        <td class="sub">${j.def.effects.map((e) => esc(EFFECT_LABEL[e] ?? e)).join(" · ")}</td>
        <td><div class="acctacts">
          <form method="post" action="/automation/${esc(j.def.name)}/${j.paused ? "resume" : "pause"}"><button class="linkbtn">${j.paused ? "Resume" : "Pause"}</button></form>
          <form method="post" action="/automation/${esc(j.def.name)}/run"${j.def.effects.includes("external-write") ? ` data-confirm="This can post to an outside service (it will only do what its schedule would). Run it now?"` : ""}><button class="linkbtn">Run now</button></form>
          ${j.def.dryRun ? `<form method="post" action="/automation/${esc(j.def.name)}/dry-run"><button class="linkbtn">Dry run</button></form>` : ""}
          <form method="post" action="/automation/${esc(j.def.name)}/threshold" class="inline"><label class="sub">alert after <input type="number" name="n" min="1" max="50" value="${j.alertAfter}" style="width:56px"> failures</label> <button class="linkbtn">Save</button></form>
          ${j.def.link ? `<a class="linkbtn" href="${esc(j.def.link)}">Records →</a>` : ""}
        </div></td></tr>`;
    }).join("")}
    </tbody></table></div>
  </section>
  <section class="panel">
    <h2>Recent runs</h2>
    ${runs.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>Automation</th><th>Trigger</th><th>Outcome</th><th>Took</th></tr></thead><tbody>${runs.map((r) => `<tr><td title="${when(r.startedAt)}">${ago(r.startedAt)}</td><td>${esc(jobs.find((j) => j.def.name === r.name)?.def.label ?? r.name)}</td><td class="sub">${esc(r.trigger)}${r.actor ? ` · ${esc(r.actor)}` : ""}</td><td><span class="pill ${r.status === "ok" ? "ok" : r.status === "running" ? "soft" : r.status === "skipped" ? "unknown" : "late"}">${esc(r.status)}</span> <span class="sub">${esc((r.error ?? r.summary ?? "").slice(0, 160))}</span></td><td class="sub">${r.durationMs === null ? "" : `${Math.round(r.durationMs / 100) / 10}s`}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No runs recorded yet.</div>`}
  </section>
  <section class="panel"><h2>Event-driven automation</h2><p class="hint">Foundation only: changes are recorded as audit events with stable ids, their source and a correlation id, which future rules can react to without loops. No rule engine is switched on.</p></section>`);
}

// ── integrations ───────────────────────────────────────────────────────────

const STATE_TONE: Record<string, string> = { off: "", configured: "soft", connected: "ok", stale: "warn", paused: "unknown", failed: "late" };
const STATE_LABEL: Record<string, string> = { off: "Not set up", configured: "Set up, not yet verified", connected: "Working", stale: "Stale", paused: "Paused", failed: "Failing" };

export function renderIntegrations(shell: Shell, list: IntegrationHealth[]): string {
  return layout("Integrations", shell, `
  ${pageHeader("Integrations")}
  <p class="hint">Each integration's state comes from what it has actually done, not from whether a key is saved. Keys stay in Settings, masked.</p>
  <div class="kpis">${list.map((i) => `<div class="kpi" id="${esc(i.id)}"><span class="k">${esc(i.label)}</span>
      <span><span class="pill ${STATE_TONE[i.state] ?? ""}">${esc(STATE_LABEL[i.state] ?? i.state)}</span></span>
      <span class="d">Last success: ${ago(i.lastOk)}</span>
      <span class="basis">${esc(i.direction)}</span>
      ${i.detail.map((d) => `<span class="sub">${esc(d)}</span>`).join("")}
      ${i.quota ? `<span class="sub">Quota: ${esc(i.quota)}</span>` : ""}
      ${i.errors.map((e) => `<span class="sub" style="color:#F7A49D">${esc(e)}</span>`).join("")}
      ${i.actions.length ? `<span>${i.actions.map((a) => `<a class="linkbtn" href="${esc(a.href)}">${esc(a.label)} →</a>`).join(" ")}</span>` : ""}
    </div>`).join("")}</div>`);
}

// ── data and recovery ──────────────────────────────────────────────────────

export interface RecoveryData {
  runs: Array<{ kind: string; ok: boolean; startedAt: Date; label: string; fileName: string | null; schemaLast: string | null; encrypted: boolean; operator: string }>;
  migrations: { applied: number; pending: string[]; problem: string | null; last: string | null };
  encryption: { currentKey: string | null; values: number; byFormat: Record<string, number>; unreadable: number };
  env: string;
  protection?: ProtectionStatus | null;
  alerts?: Array<{ key: string; title: string; why: string; tone: "danger" | "warn" }>;
  backups?: Awaited<ReturnType<typeof catalog>>;
  msg?: string;
}

/** "in 2h 20m" until a future instant. */
const untilText = (d: Date, now = new Date()) => { const m = Math.max(0, Math.round((d.getTime() - now.getTime()) / 60_000)); return m >= 60 ? `in ${Math.floor(m / 60)}h ${m % 60}m` : `in ${m}m`; };
const size = (n: number | null) => (n === null ? "—" : n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const yesNo = (v: boolean | null, yes: string, no: string, none = "not yet") => (v === null ? `<span class="pill unknown">${none}</span>` : v ? `<span class="pill ok">${yes}</span>` : `<span class="pill late">${no}</span>`);
const TIER_LABEL: Record<string, string> = { daily: "Daily", weekly: "Weekly", monthly: "Monthly", "pre-migration": "Before migration", "pre-deploy": "Before deploy", manual: "Manual" };
const KIND_LABEL: Record<string, string> = { backup: "Backup", check: "Check", external: "Off-site copy", restore_test: "Restore test", prune: "Retention", deploy_check: "Deploy check", migration: "Guarded migration", recovery: "Recovery copy", alert: "Alert", config: "Settings" };

export function renderRecovery(shell: Shell, d: RecoveryData): string {
  const p = d.protection ?? null;
  const backups = d.backups ?? [];
  const alerts = d.alerts ?? [];
  const lastVerified = d.runs.find((r) => r.kind === "rehearsal" && r.ok);
  const post = (action: string, label: string, cls = "btn small", extra = "") => `<form method="post" action="${esc(action)}" class="inline">${extra}<button class="${cls}">${esc(label)}</button></form>`;
  const kpi = (k: string, v: string, detail: string, tone = "") => `<div class="kpi${tone ? ` ${tone}` : ""}"><span class="k">${esc(k)}</span><span class="v">${v}</span><span class="d">${detail}</span></div>`;
  const deployTone = p?.deploy && !p.deploy.ok ? "bad" : "";
  return layout("Data protection", shell, `
  ${pageHeader("Data protection & business continuity", `<a class="clear secondary" href="/settings">← Settings</a>`)}
  ${d.msg ? `<p class="flash" role="status">${esc(d.msg)}</p>` : ""}
  ${alerts.length ? `<section class="panel dp-alerts" aria-label="Needs attention">${alerts.map((a) => `<div class="dp-alert ${a.tone}"><strong>${esc(a.title)}</strong><span class="sub">${esc(a.why)}</span></div>`).join("")}</section>` : p?.active ? `<p class="flash dp-ok" role="status">Everything is protected: a recent backup, an off-site copy and a passing restore test.</p>` : ""}
  ${p ? `<div class="kpis">
    ${kpi("Last successful backup", p.lastBackup ? ago(p.lastBackup.at) : "none yet", p.lastBackup ? `${esc(TIER_LABEL[p.lastBackup.tier] ?? p.lastBackup.tier)} · ${when(p.lastBackup.at)} · ${p.lastBackup.checkOk ? "checked" : p.lastBackup.checkOk === false ? "check failed" : "not checked"}` : "The first automatic backup runs tonight, or take one now.")}
    ${kpi("Next scheduled backup", esc(untilText(p.nextBackup)), p.active ? `${esc(renderIn(p.nextBackup, ORG_TZ, "ET"))} · daily; the first each week and month are kept longer.` : "Automatic backups are off here (not production). DATA_PROTECTION=on turns them on.")}
    ${kpi("Last restore test", p.lastRestoreTest ? ago(p.lastRestoreTest.at) : "never", p.lastRestoreTest ? `${p.lastRestoreTest.ok ? "passed" : "FAILED"} · next ${esc(renderIn(p.nextRestoreTest, ORG_TZ, "ET"))}` : `Weekly, into a temporary database. Next ${esc(renderIn(p.nextRestoreTest, ORG_TZ, "ET"))}.`, p.lastRestoreTest && !p.lastRestoreTest.ok ? "bad" : "")}
    ${kpi("Off-site copy", !p.external.configured ? "not set up" : p.external.last ? ago(p.external.last) : "none yet", !p.external.configured ? "Add S3-compatible storage (BACKUP_S3_*) so a copy lives outside Railway." : `${p.external.lastError ? `Last attempt: ${esc(p.external.lastError)} · ` : ""}${size(p.external.bytes)} stored, encrypted`, p.external.configured && p.external.lastError ? "bad" : "")}
    ${kpi("Storage", size(p.local.bytes), `${p.local.count} backup${p.local.count === 1 ? "" : "s"} on ${esc(p.local.where)}${p.local.vaulted ? `, ${p.local.vaulted} also in the vault database` : ""} · limit ${p.retention.maxGb} GB${p.local.freeBytes !== null ? ` · ${size(p.local.freeBytes)} free` : ""}`, p.local.persistent || p.local.vaulted ? "" : "warn")}
    ${kpi("Deploy safety", p.frozen ? "frozen" : p.deploy ? (p.deploy.ok ? "protected" : "blocked") : "no deploy yet", p.deploy ? `${esc(p.deploy.summary)} · ${ago(p.deploy.at)}` : "Each new deploy takes a checked backup before it serves anything.", deployTone)}
    ${kpi("Migrations", d.migrations.pending.length ? `${d.migrations.pending.length} pending` : "current", `${d.migrations.applied} applied · ${p.autoRelease ? "guarded automatic migration on" : "migrations through the release gate"}${p.migration ? ` · last: ${p.migration.ok ? "preserved" : "refused"} ${ago(p.migration.at)}` : ""}${d.migrations.problem ? ` · ${esc(d.migrations.problem)}` : ""}`)}
    ${kpi("Encryption", p.encrypted ? "on" : "off", `${p.encrypted ? "Backups are encrypted (AES-256-GCM)." : "Set BACKUP_ENCRYPTION_KEY: nothing goes off-site unencrypted."} · ${d.encryption.values} stored credential${d.encryption.values === 1 ? "" : "s"}${d.encryption.unreadable ? `, ${d.encryption.unreadable} unreadable` : ""}`, p.encrypted ? "" : "warn")}
  </div>` : `<div class="kpis">${kpi("Verified restore", lastVerified ? ago(lastVerified.startedAt) : "never", "No database connected.")}</div>`}
  ${p ? `<section class="panel"><h2>Emergency actions</h2>
    <div class="dp-actions">
      ${post("/settings/data/backup", "Back up now", "btn")}
      ${post("/settings/data/restore-test", "Run a restore test", "btn secondary")}
      ${post("/settings/data/offsite-test", "Test off-site storage", "btn secondary")}
    </div>
    <p class="hint">A manual backup is checked and, when storage is set up, copied off-site. A restore test works on a temporary database that's dropped afterwards. Each asks for your password again if you signed in over 15 minutes ago.</p>
  </section>
  <section class="panel"><h2>Backups and retention</h2>
    ${backups.length ? `<div class="tablewrap"><table class="tbl dp-table"><thead><tr><th>When</th><th>Kind</th><th>Size</th><th>Checked</th><th>Restore test</th><th>Off-site</th><th></th></tr></thead><tbody>${backups.map((b) => `<tr class="${b.removedAt ? "dp-removed" : ""}">
      <td title="${when(b.createdAt)}">${ago(b.createdAt)}${b.pinned ? ` <span class="pill soft" title="${esc(b.pinReason)}">pinned</span>` : ""}</td>
      <td>${esc(TIER_LABEL[b.tier] ?? b.tier)}${b.encrypted ? "" : ` <span class="pill warn">not encrypted</span>`}</td>
      <td>${size(b.bytes)}${b.rows !== null ? `<span class="sub"> · ${b.rows.toLocaleString("en-US")} rows</span>` : ""}</td>
      <td>${yesNo(b.checkOk, "ok", "failed")}</td>
      <td>${yesNo(b.rehearsalOk, "verified", "failed")}</td>
      <td>${b.externalAt && !b.externalRemovedAt ? `<span class="pill ok">copied</span>` : b.externalError ? `<span class="pill late" title="${esc(b.externalError)}">not copied</span>` : `<span class="sub">—</span>`}</td>
      <td>${b.removedAt ? `<span class="sub">${esc(b.removedReason ?? "removed")}</span>` : `<details class="dp-more"><summary class="linkbtn">Actions</summary><div class="dp-menu">
        ${post(`/settings/data/${b.id}/download`, "Download (encrypted)", "linkbtn")}
        ${b.pinned ? post(`/settings/data/${b.id}/unpin`, "Unpin", "linkbtn") : post(`/settings/data/${b.id}/pin`, "Pin (keep)", "linkbtn")}
        ${p.external.configured && b.encrypted ? post(`/settings/data/${b.id}/offsite`, "Copy off-site now", "linkbtn") : ""}
        ${post(`/settings/data/${b.id}/recover`, "Restore into a new database", "linkbtn")}
      </div></details>`}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No backups in the catalog yet.</div>`}
    <p class="hint">Kept: the newest ${p.retention.daily} daily, ${p.retention.weekly} weekly, ${p.retention.monthly} monthly, ${p.retention.preDeploy} before-deploy and ${p.retention.manual} manual backups; every pinned one (backups before a migration are pinned for at least 90 days); the newest verified one whatever its age. Removed files are moved aside and deleted a week later. Downloads are the encrypted file: open it with <code>npm run ops -- restore</code> and your BACKUP_ENCRYPTION_KEY.</p>
  </section>
  <section class="panel"><h2>Protection history</h2>
    ${p.events.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>Outcome</th><th>Details</th></tr></thead><tbody>${p.events.map((e) => `<tr><td title="${when(e.at)}">${ago(e.at)}</td><td>${esc(KIND_LABEL[e.kind] ?? e.kind)}</td><td><span class="pill ${e.ok ? "ok" : "late"}">${e.ok ? "ok" : "failed"}</span></td><td class="sub">${esc(e.summary)}${e.actor !== "system" ? ` · ${esc(e.actor)}` : ""}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">Nothing recorded yet.</div>`}
  </section>
  <section class="panel"><h2>Retention and storage</h2>
    <form method="post" action="/settings/data/retention" class="dp-form">
      ${(Object.entries(RETENTION_BOUNDS) as Array<[keyof typeof RETENTION_BOUNDS, (typeof RETENTION_BOUNDS)[keyof typeof RETENTION_BOUNDS]]>).map(([k, b]) => `<label>${esc(b.label)} <input type="number" name="${k}" min="${b.min}" max="${b.max}" value="${p.retention[k]}" inputmode="numeric"></label>`).join("")}
      <button class="btn small">Save retention</button>
    </form>
  </section>
  <section class="panel"><h2>Railway volume backups</h2>
    <p class="sub">Railway can back up a service's volume on its own schedule (daily, weekly, monthly). The board can't see that setting, so confirm it here once you've turned it on in Railway: the Postgres service → Backups (and the board's volume, if it has one).</p>
    <form method="post" action="/settings/data/railway-volume" class="dp-form">
      <label class="check"><input type="checkbox" name="confirmed" value="1"${p.railwayVolumeBackups ? " checked" : ""}> Railway volume backups are on</label>
      <label>Schedule <input name="schedule" maxlength="80" placeholder="daily, weekly and monthly" value="${esc((p.railwayVolumeBackups as { schedule?: string } | null)?.schedule ?? "")}"></label>
      <button class="btn small">Save</button>
    </form>
    ${p.railwayVolumeBackups ? `<p class="hint">Confirmed ${esc(renderIn(new Date(p.railwayVolumeBackups.confirmedAt), ORG_TZ, "ET"))} by ${esc(p.railwayVolumeBackups.by)}.</p>` : ""}
  </section>` : ""}
  <section class="panel"><h2>Recovery procedure</h2>
    <ol class="sub" style="line-height:1.7">
      <li>Never restore over the live database. Choose a backup above and <strong>Restore into a new database</strong> (or <code>npm run ops -- restore &lt;file.meta.json&gt; --target &lt;new database URL&gt;</code>). It's compared with the backup's inventory before it counts.</li>
      <li>See what was recorded after the backup: <code>npm run ops -- since &lt;file.meta.json&gt;</code> lists, per table, the records added, changed or removed since (keys only).</li>
      <li>Freeze the board (<code>npm run ops -- freeze on</code>), bring those records across to the restored copy, then point <code>DATABASE_URL</code> at it in Railway and redeploy. Keep the old database until you're sure.</li>
      <li>Keep <code>BACKUP_ENCRYPTION_KEY</code>, <code>DATA_ENCRYPTION_KEY</code> and <code>SESSION_SECRET</code>/<code>LEGACY_KEY_SECRET</code> in a password manager outside Railway: without them backups and stored credentials can't be opened.</li>
    </ol>
    <p class="hint">Environment: ${esc(d.env)}. Full runbook: DATA_PROTECTION.md and DEPLOYMENT.md.</p>
  </section>
  <section class="panel"><h2>Toolkit runs</h2>
    ${d.runs.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>Outcome</th><th>By</th></tr></thead><tbody>${d.runs.map((r) => `<tr><td title="${when(r.startedAt)}">${ago(r.startedAt)}</td><td>${esc(r.kind)}${r.label ? ` · ${esc(r.label)}` : ""}</td><td><span class="pill ${r.ok ? "ok" : "late"}">${r.ok ? "ok" : "failed"}</span></td><td class="sub">${esc(r.operator)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No runs recorded in this database yet.</div>`}
    <p class="hint">Backup contents are never shown on a page. Only the owner, or someone explicitly given “backups.manage”, can open this page.</p>
  </section>`);
}
