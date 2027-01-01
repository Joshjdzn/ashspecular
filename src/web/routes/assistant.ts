/**
 * The assistant page (ai/assistant.ts). A question is a POST (it spends a
 * Claude call); nothing is stored but the call's metadata.
 */
import type { FastifyInstance } from "fastify";
import { ANSWER, SYSTEM, dailyCap, safeLinks, snapshot, usageKey, usedToday, type Answer } from "../../ai/assistant.js";
import { askClaude, canUseClaude, claudeErrorOf, modelFor } from "../../ai/claude.js";
import { hasDatabase } from "../../config.js";
import { esc } from "../html.js";
import { formText } from "../http.js";
import { layout, pageHeader } from "../page.js";
import { shell } from "../shell.js";
import { inboxOf } from "./inbox.js";

function page(s: Awaited<ReturnType<typeof shell>>, d: { q: string; answer: Answer | null; error: string; left: number; ready: boolean }): string {
  return layout("Assistant", s, `${pageHeader("Assistant")}
    <section class="panel">
      ${d.ready ? `<form method="post" action="/assistant" class="acctform"><label>Ask about the studio <textarea name="q" rows="3" maxlength="500" required placeholder="What's late this week? Who could take the Anime first cut? What needs me today?">${esc(d.q)}</textarea></label>
        <button class="btn small">Ask</button> <span class="sub">${d.left} question${d.left === 1 ? "" : "s"} left today</span></form>` : `<div class="empty">The assistant needs a Claude key (Settings → Keys).</div>`}
      <p class="hint">It answers from what you can already see on the board — your inbox, deliverables, scheduling and Shorts${d.ready ? "" : ""}, and Finance if you have access. It can't change anything, and nothing you ask is stored.</p>
    </section>
    ${d.error ? `<p class="seterr" role="alert">${esc(d.error)}</p>` : ""}
    ${d.answer ? `<section class="panel" aria-live="polite"><h2>Answer</h2><p class="answer">${esc(d.answer.answer)}</p>
      ${d.answer.links.length ? `<p>${d.answer.links.map((l) => `<a class="btn small" href="${esc(l.href)}">${esc(l.label)}</a>`).join(" ")}</p>` : ""}
      <p class="hint">Check anything important on its page before acting on it.</p></section>` : ""}`);
}

export function registerAssistant(app: FastifyInstance): void {
  app.get("/assistant", async (request, reply) => {
    const used = hasDatabase ? await usedToday(request.principal?.accountId ?? null) : 0;
    return reply.type("text/html").send(page(await shell("assistant"), { q: "", answer: null, error: "", left: Math.max(0, dailyCap() - used), ready: canUseClaude() && hasDatabase }));
  });

  app.post<{ Body: { q?: string } }>("/assistant", async (request, reply) => {
    const p = request.principal!;
    const q = formText(request.body?.q).slice(0, 500);
    const s = await shell("assistant");
    const ready = canUseClaude() && hasDatabase;
    const used = hasDatabase ? await usedToday(p.accountId) : 0;
    const cap = dailyCap();
    if (!ready || !q) return reply.type("text/html").send(page(s, { q, answer: null, error: ready ? "Type a question." : "", left: Math.max(0, cap - used), ready }));
    if (used >= cap) return reply.code(429).type("text/html").send(page(s, { q, answer: null, error: `That's today's ${cap} questions. More tomorrow.`, left: 0, ready }));
    try {
      const data = await snapshot(p, (await inboxOf(p)).shown);
      const r = await askClaude({
        model: modelFor("assistant"), system: SYSTEM, schema: ANSWER, effort: "low", maxTokens: 1500, what: usageKey(p.accountId),
        content: [{ type: "text", text: `<board_data>\n${data}\n</board_data>\n\nQuestion: ${q}` }],
      });
      return reply.type("text/html").send(page(s, { q, answer: { answer: r.parsed.answer, links: safeLinks(r.parsed.links) }, error: "", left: Math.max(0, cap - used - 1), ready }));
    } catch (err) {
      const e = claudeErrorOf(err);
      console.error("[assistant] failed:", e.message);
      return reply.type("text/html").send(page(s, { q, answer: null, error: e.message, left: Math.max(0, cap - used - 1), ready }));
    }
  });
}
