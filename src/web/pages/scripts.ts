/**
 * The Scripts tab: the scriptwriter's board, read through its report (or
 * framed, when there's no view-only password).
 */
import { ORG_TZ, TEAM_TZ, daysUntil, relativeDay, renderIn, usDate } from "../../parse/derive.js";
import { isHiddenRow, type ScriptReport, type ScriptRow, type ScriptStatus } from "../scriptcheck.js";
import { type Shell, layout, pageHeader, timeAgo } from "../page.js";
import { esc, safeUrl } from "../html.js";

/**
 * The scriptwriter's board, inside this one. Shown in a frame when his site
 * allows it; when it doesn't (many sites refuse to be framed, and a login
 * inside a frame can be blocked by the browser), a clear way to open it.
 */
export function renderScripts(shell: Shell, url: string, embeddable: boolean, why = ""): string {
  const open = `<a class="clear" href="${esc(url)}" target="_blank" rel="noopener">Open in a new tab ↗</a>`;
  return layout(
    "Scripts",
    shell,
    `${pageHeader("Scripts", open)}
    ${
      embeddable
        ? `<div class="scriptsframe"><iframe src="${esc(url)}" title="Scripts board"
             referrerpolicy="no-referrer" allow="clipboard-write"></iframe></div>
           <p class="hint">This is Josh's board, live. If it asks you to sign in and the
           sign-in doesn't stick, use <b>Open in a new tab</b> — some browsers block logins inside another site.</p>`
        : `<div class="panel scriptsblocked">
             <h2>Josh's board can't be shown inside this one</h2>
             <p class="hint">${esc(why || "The site doesn't allow being embedded in another page.")}
             It opens in its own tab instead, and stays signed in there.</p>
             <p style="margin-top:18px">${open}</p>
           </div>`
    }`,
  );
}

/** His statuses, in the order they need you, with a label and a colour each. */
const SCRIPT_GROUPS: Array<{ status: ScriptStatus; label: string; colour: string }> = [
  { status: "OVERDUE", label: "Overdue", colour: "#F2685E" },
  { status: "DUE_TODAY", label: "Due today", colour: "#EE9A55" },
  { status: "DUE_SOON", label: "Due soon", colour: "#F3E96C" },
  { status: "NO_DEADLINE", label: "No deadline found", colour: "#94949E" },
  { status: "PENDING", label: "Pending", colour: "#8D9BF2" },
  { status: "SUBMITTED_LATE", label: "Delivered late", colour: "#56C990" },
  { status: "SUBMITTED", label: "Delivered", colour: "#56C990" },
];

/** Left off the tab on purpose, by his board's own reading; counted in a line so none goes missing unseen. */
const LEFT_OUT: Partial<Record<ScriptStatus, [string, string]>> = {
  NOT_MINE: ["assigned to someone else", "assigned to someone else"],
  DUPLICATE: ["duplicate", "duplicates"],
  IGNORED: ["ignored there", "ignored there"],
};
/** A status his board starts using that this one doesn't know yet: shown, under its own words, never dropped. */
const OTHER = { label: "Other", colour: "#B79CF2" };
const KNOWN = new Set<string>(SCRIPT_GROUPS.map((g) => g.status));

/**
 * The Scripts tab, from his board's own data: every script grouped by where
 * it stands, in this board's rows, with its air date, deadline, the script
 * doc he delivered and the Discord thread.
 */
export function renderScriptBoard(shell: Shell, url: string, full: ScriptReport, hidden: Array<{ id: string; title: string; at: Date }> = []): string {
  const open = `<a class="clear" href="${esc(url)}" target="_blank" rel="noopener">Open Josh's board ↗</a>`;
  // Removed with ×: hidden here, and listed at the bottom to bring back.
  const report = { ...full, rows: full.rows.filter((r) => !isHiddenRow(r, hidden)) };
  const groupOf = (r: ScriptRow): string | null => (KNOWN.has(r.status) ? r.status : r.status in LEFT_OUT ? null : "OTHER");
  const counts = [...SCRIPT_GROUPS, { status: "OTHER", ...OTHER }].map((g) => ({ ...g, n: report.rows.filter((r) => groupOf(r) === g.status).length }));
  const leftOut = Object.entries(LEFT_OUT)
    .map(([st, [one, many]]) => ({ n: report.rows.filter((r) => r.status === st).length, one, many }))
    .filter((x) => x.n)
    .map((x) => `${x.n} ${x.n === 1 ? x.one : x.many}`);

  const scriptRow = (r: ScriptRow, colour: string) => {
    const done = r.status === "SUBMITTED" || r.status === "SUBMITTED_LATE";
    const meta: string[] = [];
    if (r.code) meta.push(`<span class="code">${esc(r.code)}</span>`);
    if (r.airDate) {
      const n = daysUntil(r.airDate);
      meta.push(`<span class="airs${!done && n >= 0 && n <= 3 ? " soon" : ""}">airs ${esc(usDate(r.airDate))} · ${esc(relativeDay(r.airDate))}</span>`);
    }
    if (r.role) meta.push(`<span>${esc(r.role.toLowerCase())}</span>`);
    r.delivered.slice(-1).forEach((l) => meta.push(`<a class="lnk" href="${esc(safeUrl(l))}" target="_blank" rel="noreferrer">Script doc ↗</a>`));
    if (r.discordUrl) meta.push(`<a class="lnk" href="${esc(safeUrl(r.discordUrl))}" target="_blank" rel="noreferrer">Discord ↗</a>`);
    if (r.needsReview) meta.push(`<span class="warn">needs a look</span>`);
    if (!KNOWN.has(r.status)) meta.push(`<span>${esc(r.label.toLowerCase().replace(/_/g, " "))}</span>`);

    let pill = `<span class="due none">no deadline</span>`;
    if (done) {
      pill = `<span class="due delivered"><b>${r.status === "SUBMITTED_LATE" ? "Late" : "Sent"}</b>${
        r.deliveredAt ? esc(renderIn(r.deliveredAt, ORG_TZ, "ET").split(" @ ")[0] ?? "") : "delivered"
      }</span>`;
    } else if (r.deadline) {
      const ms = r.deadline.getTime() - Date.now();
      const h = Math.round(Math.abs(ms) / 3_600_000);
      const span = h < 1 ? "<1h" : h < 24 ? `${h}h` : `${Math.round(h / 24)}d`;
      const [date, time] = renderIn(r.deadline, ORG_TZ, "ET").split(" @ ");
      pill = `<span class="due${ms < 0 ? " late" : ms < 86_400_000 ? " soon" : ""}" title="${esc(renderIn(r.deadline, TEAM_TZ, "IST"))}"><b>Due</b>${esc(date ?? "")}<span class="tm">${esc((time ?? "").replace(/ ET$/, ""))}</span>${
        ms < 0 ? `<em>${span} late</em>` : ms < 86_400_000 ? `<em>in ${span}</em>` : ""
      }</span>`;
    }
    const confirmText = `Remove "${r.title}" from the Scripts tab?\n\nJosh's board isn't changed. Here it's hidden and stops counting as a video's script. You can bring it back from Removed at the bottom.`;
    return `<div class="row${done ? " cleared" : ""}" style="--c:${colour}">
      <div class="title"><span class="swatch" style="border-radius:50%"></span><span class="t">${esc(r.title)}</span></div>
      <div class="meta">${meta.join("")}</div>
      ${pill}
      <form method="post" action="/scripts/josh/hide" class="scrm"><input type="hidden" name="id" value="${esc(r.id)}"><input type="hidden" name="title" value="${esc(r.title)}"><input type="hidden" name="on" value="1">
        <button aria-label="${esc(`Remove ${r.title}`)}" title="Remove from the Scripts tab" onclick="return confirm(${esc(JSON.stringify(confirmText))})">×</button></form>
    </div>`;
  };

  const groups = counts
    .filter((g) => g.n)
    .map((g) => {
      const list = report.rows
        .filter((r) => groupOf(r) === g.status)
        .sort((a, b) => (a.deadline?.getTime() ?? Infinity) - (b.deadline?.getTime() ?? Infinity));
      return `<div class="group" id="s-${g.status.toLowerCase()}">
        <div class="head" style="--c:${g.colour}"><span class="dot" style="border-radius:50%"></span>
          <span class="name">${esc(g.label)}</span><span class="n">${g.n}</span></div>
        <div class="rows">${list.map((r) => scriptRow(r, g.colour)).join("")}</div>
      </div>`;
    })
    .join("");

  const chips = counts
    .filter((g) => g.n)
    .map((g) => `<a class="cattoggle" href="#s-${g.status.toLowerCase()}" style="--c:${g.colour}"><i style="border-radius:50%"></i>${esc(g.label)} <b>${g.n}</b></a>`)
    .join("");

  return layout(
    "Scripts",
    shell,
    `${pageHeader("Scripts", open)}
    ${
      report.error
        ? `<div class="panel"><h2>Couldn't read Josh's board</h2><p class="hint">${esc(report.error)}</p></div>`
        : `<div class="cattoggles">${chips || ""}<span class="draghint">From Josh's board${
            report.generatedAt ? ` · updated ${esc(timeAgo(report.generatedAt))}` : ""
          }</span></div>
          ${groups || `<div class="empty">No scripts on Josh's board right now.</div>`}
          ${leftOut.length ? `<p class="hint">Not shown: ${esc(leftOut.join(", "))}, by Josh's board's reading. Open his board to change that.</p>` : ""}
          ${
            hidden.length
              ? `<details class="panel scremoved"><summary>Removed <span class="n">${hidden.length}</span> <span class="sub">— hidden here; still on Josh's board</span></summary>
                  <div class="scremlist">${hidden
                    .map((h) => `<div><span>${esc(h.title || h.id)}</span><small>removed ${esc(timeAgo(h.at))}</small>
                      <form method="post" action="/scripts/josh/hide"><input type="hidden" name="id" value="${esc(h.id)}"><input type="hidden" name="on" value="0"><button class="linkbtn">Bring back</button></form></div>`)
                    .join("")}</div></details>`
              : ""
          }`
    }`,
  );
}
