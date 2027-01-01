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
}

export function renderRecovery(shell: Shell, d: RecoveryData): string {
  const lastBackup = d.runs.find((r) => r.kind === "backup" && r.ok);
  const lastVerified = d.runs.find((r) => r.kind === "rehearsal" && r.ok);
  const verifiedFresh = lastVerified && lastBackup && lastVerified.startedAt >= lastBackup.startedAt;
  return layout("Data & recovery", shell, `
  ${pageHeader("Data & recovery", `<a class="clear secondary" href="/settings">← Settings</a>`)}
  <div class="kpis">
    <div class="kpi"><span class="k">Last backup</span><span class="v">${lastBackup ? ago(lastBackup.startedAt) : "none recorded"}</span><span class="d">${lastBackup ? `${esc(lastBackup.label || "backup")} · schema ${esc(lastBackup.schemaLast ?? "?")} · ${lastBackup.encrypted ? "encrypted" : "not encrypted"}` : "Backups are taken with npm run ops -- backup (see DEPLOYMENT.md)."}</span></div>
    <div class="kpi"><span class="k">Verified restore</span><span class="v">${lastVerified ? ago(lastVerified.startedAt) : "never"}</span><span class="d">${lastVerified ? (verifiedFresh ? "the latest backup was restored elsewhere and compared" : "an older backup was verified; the latest one hasn't been") : "A backup counts as verified only after a rehearsal restores it into another database and compares every table."}</span></div>
    <div class="kpi"><span class="k">Schema</span><span class="v">${d.migrations.pending.length ? `${d.migrations.pending.length} pending` : "current"}</span><span class="d">${d.migrations.applied} migrations · last ${esc(d.migrations.last ?? "—")}${d.migrations.problem ? ` · ${esc(d.migrations.problem)}` : ""}</span></div>
    <div class="kpi"><span class="k">Stored credentials</span><span class="v">${d.encryption.values}</span><span class="d">${d.encryption.unreadable ? `${d.encryption.unreadable} can't be decrypted` : "all readable"} · ${d.encryption.currentKey ? `data key ${esc(d.encryption.currentKey)}` : "legacy key (from SESSION_SECRET)"} · ${esc(Object.entries(d.encryption.byFormat).map(([k, v]) => `${v} ${k}`).join(", ") || "none")}</span></div>
  </div>
  <section class="panel"><h2>Recent backup and recovery runs</h2>
    ${d.runs.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>What</th><th>Outcome</th><th>File</th><th>By</th></tr></thead><tbody>${d.runs.map((r) => `<tr><td title="${when(r.startedAt)}">${ago(r.startedAt)}</td><td>${esc(r.kind)}${r.label ? ` · ${esc(r.label)}` : ""}</td><td><span class="pill ${r.ok ? "ok" : "late"}">${r.ok ? "ok" : "failed"}</span></td><td class="sub">${esc(r.fileName ?? "")}</td><td class="sub">${esc(r.operator)}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No runs recorded in this database yet.</div>`}
    <p class="hint">Backup contents are never shown or downloadable here. The files live where the operator keeps them (never in the repository).</p>
  </section>
  <section class="panel"><h2>Recovery checklist</h2>
    <ol class="sub" style="line-height:1.7">
      <li>Take a backup: <code>npm run ops -- backup --dir &lt;private dir&gt; --label pre-migration --pin</code> (set BACKUP_ENCRYPTION_KEY to encrypt).</li>
      <li>Check it: <code>npm run ops -- verify &lt;file.meta.json&gt;</code>.</li>
      <li>Prove it: create an empty database and <code>npm run ops -- rehearse &lt;file.meta.json&gt; --target &lt;its URL&gt;</code>. Only this marks it verified.</li>
      <li>Before a migration: also <code>npm run ops -- inventory --out before.json</code>, then after it <code>npm run ops -- check --before before.json</code>.</li>
      <li>Restoring never goes over the live database: restore into a new one, check it, then point <code>DATABASE_URL</code> at it.</li>
      <li>Keep <code>SESSION_SECRET</code>/<code>LEGACY_KEY_SECRET</code> and <code>DATA_ENCRYPTION_KEY</code> in a password manager: without them stored credentials can't be decrypted.</li>
    </ol>
    <p class="hint">Environment: ${esc(d.env)}. Full steps: DEPLOYMENT.md and the rollback runbook.</p>
  </section>`);
}
