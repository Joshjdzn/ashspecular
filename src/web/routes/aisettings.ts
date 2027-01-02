/**
 * Settings → AI (Sprint 03 S03-F14): which AI features are on, the
 * studio-wide daily cap, the answer length, a monthly budget, prices for
 * estimates, whether confidential data may be shared, and 30 days of usage.
 * Integration management (integrations.manage); changing sharing needs a recent sign-in.
 */
import type { FastifyInstance } from "fastify";
import { AI_BOUNDS, aiSettings, monthCostCents, usageHistory } from "../../ai/controls.js";
import { hasDatabase } from "../../config.js";
import { audit } from "../../db/audit.js";
import { pool } from "../../db/pool.js";
import { esc } from "../html.js";
import { formText } from "../http.js";
import { layout, pageHeader } from "../page.js";
import { shell } from "../shell.js";

// Only switches the board enforces are shown. The other AI features (intake, ideas, Story Lab…) run as before,
// governed by their API key and the spending limits in Settings → Limits.
const FEATURES: Array<{ id: string; label: string }> = [
  { id: "assistant", label: "Assistant (questions about the studio)" },
  { id: "voice", label: "Voice Intelligence (organising spoken updates into proposals)" },
];
const money = (c: number | null) => (c === null ? "—" : `$${(c / 100).toFixed(2)}`);

export function registerAiSettings(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string } }>("/settings/ai", async (request, reply) => {
    const s = await aiSettings();
    const [history, month] = hasDatabase ? await Promise.all([usageHistory(s), monthCostCents(s)]) : [[], null];
    const num = (name: string, label: string, value: number, b: { min: number; max: number }, hint = "") => `<label>${esc(label)} <input type="number" name="${name}" min="${b.min}" max="${b.max}" value="${value}">${hint ? ` <span class="sub">${esc(hint)}</span>` : ""}</label>`;
    return reply.type("text/html").header("Cache-Control", "no-store").send(layout("AI", await shell("settings"), `${pageHeader("AI", `<a class="clear secondary" href="/settings">Settings</a>`)}
      ${request.query.msg ? `<p class="flash" role="status">${esc(formText(request.query.msg).slice(0, 200))}</p>` : ""}
      <section class="panel"><h2>What it may do</h2>
        <form method="post" action="/settings/ai" class="acctform">
          <fieldset><legend>Features</legend>${FEATURES.map((f) => `<label class="check"><input type="checkbox" name="on" value="${f.id}"${s.enabled[f.id] !== false ? " checked" : ""}> ${esc(f.label)}</label>`).join("")}</fieldset>
          ${num("globalDailyCap", "Assistant questions a day, whole studio", s.globalDailyCap, AI_BOUNDS.globalDailyCap, "each person also has their own cap")}
          ${num("maxTokens", "Longest answer (tokens)", s.maxTokens, AI_BOUNDS.maxTokens)}
          ${num("budget", "Monthly budget ($, 0 for none)", Math.round(s.budgetCents / 100), { min: 0, max: AI_BOUNDS.budgetCents.max / 100 }, "needs prices below to be counted")}
          ${num("priceIn", "Price per million input tokens (cents)", s.priceIn, AI_BOUNDS.priceCents, "from your provider's price list; 0 = not set")}
          ${num("priceOut", "Price per million output tokens (cents)", s.priceOut, AI_BOUNDS.priceCents)}
          <label class="check"><input type="checkbox" name="shareConfidential" value="on"${s.shareConfidential ? " checked" : ""}> Let the assistant send confidential figures (invoices, money) to the AI provider</label>
          <p class="hint">Off by default. Restricted data (accounts, security, personnel cases) is never sent. Nothing the assistant says can pay, publish, message anyone or change anyone's work.</p>
          <button class="btn small">Save</button></form></section>
      <section class="panel"><h2>Use in the last 30 days</h2><p class="hint">This month, estimated: <strong>${esc(money(month))}</strong>${s.budgetCents ? ` of ${esc(money(s.budgetCents))}` : ""}. Calls are logged without their content.</p>
        ${history.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>Day</th><th>Feature</th><th class="num">Calls</th><th class="num">Failed</th><th class="num">Tokens in / out</th><th class="num">Est. cost</th></tr></thead><tbody>${history.map((h) => `<tr><td>${esc(h.day)}</td><td>${esc(h.what)}</td><td class="num">${h.calls}</td><td class="num">${h.failed}</td><td class="num">${h.inputTokens.toLocaleString("en-US")} / ${h.outputTokens.toLocaleString("en-US")}</td><td class="num">${esc(money(h.cents))}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No AI calls in the last 30 days.</div>`}
      </section>`));
  });

  app.post<{ Body: Record<string, string | string[] | undefined> }>("/settings/ai", async (request, reply) => {
    const b = request.body ?? {};
    const on = new Set(([] as string[]).concat(b.on ?? []).map(String));
    const clamp = (v: unknown, x: { min: number; max: number }) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(x.max, Math.max(x.min, n)) : null; };
    const values: Array<[string, string]> = FEATURES.map((f) => [`ai.enabled.${f.id}`, on.has(f.id) ? "on" : "off"]);
    const cap = clamp(b.globalDailyCap, AI_BOUNDS.globalDailyCap); if (cap !== null) values.push(["ai.global_daily_cap", String(cap)]);
    const tok = clamp(b.maxTokens, AI_BOUNDS.maxTokens); if (tok !== null) values.push(["ai.max_tokens", String(tok)]);
    const bud = clamp(Number(b.budget) * 100, AI_BOUNDS.budgetCents); if (bud !== null) values.push(["ai.monthly_budget_cents", String(bud)]);
    const pin = clamp(b.priceIn, AI_BOUNDS.priceCents); if (pin !== null) values.push(["ai.price_in", String(pin)]);
    const pout = clamp(b.priceOut, AI_BOUNDS.priceCents); if (pout !== null) values.push(["ai.price_out", String(pout)]);
    values.push(["ai.share_confidential", b.shareConfidential === "on" ? "on" : "off"]);
    if (hasDatabase) {
      for (const [k, v] of values) await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ($1, $2, false) ON CONFLICT (key) DO UPDATE SET value = $2", [k, v]);
      await audit({ action: "settings.ai.saved", entityType: "setting", entityId: "ai", after: Object.fromEntries(values) });
    }
    return reply.redirect(`/settings/ai?msg=${encodeURIComponent("Saved.")}`);
  });
}
