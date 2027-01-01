/**
 * The inbox page (Sprint 02 §9, §32): everything that needs you, ranked,
 * grouped by urgency, each with why, where it came from and what to do.
 * Done and Snooze change only your own view.
 */
import { usDate } from "../../parse/derive.js";
import { esc, safeHref } from "../html.js";
import type { InboxItem } from "../inbox.js";
import { layout, pageHeader, type Shell } from "../page.js";

const TONE_LABEL = { late: "Urgent", block: "Blocked", warn: "Soon", ok: "FYI" } as const;

export function inboxRow(i: InboxItem, actions = true): string {
  return `<li class="inbox-item tone-${i.tone}">
    <div class="ib-head"><span class="pill ${i.tone === "late" || i.tone === "block" ? "bad" : i.tone === "warn" ? "warn" : "ok"}">${TONE_LABEL[i.tone]}</span> <strong>${esc(i.title)}</strong></div>
    <div class="sub">${esc(i.why)}${i.impact ? ` ${esc(i.impact)}` : ""}</div>
    <div class="sub ib-meta">${esc(i.area)}${i.channel ? ` · ${esc(i.channel)}` : ""}${i.deadline ? ` · by ${esc(usDate(i.deadline))}` : ""} · ${esc(i.confidence)}</div>
    <div class="ib-acts">${i.actions.map((a) => `<a class="btn small" href="${esc(safeHref(a.href))}">${esc(a.label)}</a>`).join(" ")}
      ${actions ? `<form method="post" action="/inbox/${esc(i.key)}/done" class="inline"><button class="linkbtn">Done</button></form>
      <form method="post" action="/inbox/${esc(i.key)}/snooze" class="inline"><button class="linkbtn">Tomorrow</button></form>` : ""}</div>
  </li>`;
}

export function renderInbox(shell: Shell | null, items: InboxItem[], hidden: number, area: string, areas: string[]): string {
  const urgent = items.filter((i) => i.tone === "late" || i.tone === "block");
  const rest = items.filter((i) => !(i.tone === "late" || i.tone === "block"));
  const group = (title: string, list: InboxItem[]) => list.length ? `<section class="panel"><h2>${esc(title)} <span class="n">${list.length}</span></h2><ul class="plain inbox">${list.map((i) => inboxRow(i)).join("")}</ul></section>` : "";
  return layout("Inbox", shell, `${pageHeader("Inbox")}
    <nav class="viewtabs" aria-label="Areas"><a href="/inbox"${!area ? ' aria-current="page"' : ""}>Everything</a>${areas.map((a) => `<a href="/inbox?area=${encodeURIComponent(a)}"${a === area ? ' aria-current="page"' : ""}>${esc(a)}</a>`).join("")}</nav>
    ${items.length ? group("Urgent", urgent) + group("Next", rest) : `<section class="panel"><div class="empty">Nothing needs you right now.</div></section>`}
    <p class="hint">Worked out live from the board: an item goes away by itself once it's dealt with. Done hides it for you; Tomorrow brings it back in 24 hours if it's still true.${hidden ? ` ${hidden} hidden by you.` : ""}</p>`);
}
