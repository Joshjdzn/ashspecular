/**
 * System health and data quality (Sprint 02 §36, §40): read-only. What the
 * database connection, releases, backups and automation look like, and the
 * data checks with where to fix each.
 */
import type { QualityCheck, SystemHealth } from "../../db/quality.js";
import { ORG_TZ, renderIn } from "../../parse/derive.js";
import { esc, safeHref } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

const TLS_TEXT: Record<string, string> = {
  verify: "Encrypted and verified (DATABASE_SSL=verify).",
  "no-verify": "Encrypted, certificate not verified (DATABASE_SSL=no-verify). See the security review for the trade-off.",
  off: "Not encrypted (DATABASE_SSL=off). Only right for a database on the same private network.",
  legacy: "As before: encrypted without verification on hosted databases, plain locally. Set DATABASE_SSL to choose (see DEPLOYMENT.md).",
};

export function renderSystem(shell: Shell, h: SystemHealth, checks: QualityCheck[]): string {
  const when = (d: Date | null | undefined) => (d ? renderIn(d, ORG_TZ, "ET") : "never");
  const problems = checks.filter((c) => c.count > 0);
  return layout("System health", shell, `${pageHeader("System health", `<a class="clear secondary" href="/automation">Automation</a> <a class="clear secondary" href="/integrations">Integrations</a>`)}
    <section class="panel"><div class="kpis">
      <div class="kpi"><span class="k">Database</span><strong>${h.migrations.count} migrations</strong><span class="sub">last ${esc(h.migrations.last ?? "—")}${h.dbSizeMb !== null ? ` · ${h.dbSizeMb} MB` : ""}</span></div>
      <div class="kpi"><span class="k">This database is</span><strong>${esc(h.identity?.role ?? "not marked")}</strong><span class="sub">${h.identity ? `marked ${esc(when(h.identity.markedAt))}` : "npm run ops -- mark --role …"}</span></div>
      <div class="kpi"><span class="k">Last release</span><strong>${esc(h.lastRelease?.outcome ?? "none recorded")}</strong><span class="sub">${h.lastRelease ? esc(when(h.lastRelease.at)) : "through npm run ops -- release"}</span></div>
      <div class="kpi"><span class="k">Last backup</span><strong>${h.lastBackup ? (h.lastBackup.ok ? "OK" : "Failed") : "none recorded"}</strong><span class="sub">${esc(when(h.lastBackup?.at))}</span></div>
      <div class="kpi"><span class="k">Automation</span><strong>${h.jobs.failing ? `${h.jobs.failing} failing` : "All working"}</strong><span class="sub">${h.jobs.ok} OK · ${h.jobs.paused} paused</span></div>
      <div class="kpi"><span class="k">Signed in</span><strong>${h.sessions}</strong><span class="sub">active sign-ins · studio password ${h.legacyLogin ? "still on" : "retired"}</span></div>
    </div>
    <p class="hint"><strong>Database connection:</strong> ${esc(TLS_TEXT[h.tls] ?? h.tls)}</p></section>
    <section class="panel" id="quality"><h2>Data quality <span class="n">${problems.length}</span></h2>
      <p class="hint">Checks that find records the board can't use properly. They only look: nothing is changed or deleted here. Fix each on its page.</p>
      <ul class="plain dlist">${checks.map((c) => `<li class="${c.count ? "" : "muted"}">${c.count ? `<span class="pill warn">${c.count}</span>` : `<span class="pill ok">0</span>`} <strong>${esc(c.label)}</strong>
        ${c.count ? `<div class="sub">${esc(c.why)}${c.samples.length ? ` e.g. ${esc(c.samples.join(", "))}` : ""}</div>${c.fix ? `<a class="linkbtn" href="${esc(safeHref(c.fix.href))}">${esc(c.fix.label)} →</a>` : ""}` : ""}</li>`).join("")}</ul>
    </section>`);
}
