/**
 * Publications: the review queue of unclear upload matches, and the history
 * of every match decision with Undo. Owner-facing; evidence shown plainly.
 */
import type { PublicationMatch } from "../../db/publications.js";
import { usDate } from "../../parse/derive.js";
import { esc } from "../html.js";
import { layout, pageHeader, type Shell } from "../page.js";

const CONF_LABEL: Record<string, string> = { verified: "Verified (its own link)", confirmed: "Confirmed", probable: "Probable", ambiguous: "Unclear", unmatched: "Not up", manual: "Confirmed by you" };
const SOURCE_LABEL: Record<string, string> = { "daily-check": "daily posting check", "posted-after-all": "posted after all", manual: "you", reupload: "re-upload", gone: "upload taken down", legacy: "before reconciliation history" };

const yt = (id: string | null) => (id ? `https://youtu.be/${encodeURIComponent(id)}` : "");
const gapText = (g: number | null) => (g === null ? "" : g === 0 ? "on its day" : g < 0 ? `${-g} day${g === -1 ? "" : "s"} early` : `${g} day${g === 1 ? "" : "s"} late`);

function reviewItem(m: PublicationMatch): string {
  const cands = m.evidence.candidates ?? [];
  return `<li class="pubrow">
    <div class="pubhead"><a href="/r/${m.recordId}"><b>${esc(m.title ?? m.code ?? `Video ${m.recordId}`)}</b></a>
      <span class="sub">${esc(m.channel ?? "")}${m.air ? ` · due ${esc(usDate(m.air))}` : ""}</span>
      <span class="pill warn" role="status">Unclear</span></div>
    <ul class="pubwhy">${(m.evidence.reasons ?? []).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    ${cands.length ? `<p class="hint">Possible uploads:</p><ul class="pubcands">${cands.map((c) => `<li>
      <a href="${esc(yt(c.videoId))}" rel="noopener" target="_blank">${esc(c.title)}</a>
      <span class="sub">title match ${Math.round(c.score * 100)}%${c.dayGap === null ? "" : ` · ${esc(gapText(c.dayGap))}`}</span>
      <form method="post" action="/publications/${m.id}/confirm" class="inline"><input type="hidden" name="video" value="${esc(c.videoId)}"><button class="btn small">This is it</button></form>
    </li>`).join("")}</ul>` : ""}
    <form method="post" action="/publications/${m.id}/reject" class="inline"><button class="linkbtn">None of these — keep it open</button></form>
    ${!cands.length && m.videoId ? `<form method="post" action="/publications/${m.id}/confirm" class="inline"><button class="btn small">Confirm</button></form>` : ""}
  </li>`;
}

function historyRow(m: PublicationMatch): string {
  const undo = m.status === "applied" && m.source !== "gone"
    ? `<form method="post" action="/publications/${m.id}/undo" class="inline"><button class="linkbtn">Undo</button></form>` : "";
  return `<tr>
    <td>${esc(usDate(m.createdAt.toISOString().slice(0, 10)))}</td>
    <td><a href="/r/${m.recordId}">${esc(m.title ?? m.code ?? `Video ${m.recordId}`)}</a><div class="sub">${esc(m.channel ?? "")}</div></td>
    <td>${m.videoId ? `<a href="${esc(yt(m.videoId))}" rel="noopener" target="_blank">${esc(m.uploadTitle ?? m.videoId)}</a>` : "—"}<div class="sub">${esc(gapText(m.dayGap))}</div></td>
    <td><span class="pill ${m.confidence === "verified" || m.confidence === "confirmed" || m.confidence === "manual" ? "ok" : m.confidence === "probable" ? "soft" : "warn"}">${esc(CONF_LABEL[m.confidence] ?? m.confidence)}</span></td>
    <td>${esc(SOURCE_LABEL[m.source] ?? m.source)}</td>
    <td>${esc(m.status)}${m.decidedBy ? ` <span class="sub">by ${esc(m.decidedBy)}</span>` : ""} ${undo}</td>
  </tr>`;
}

export function renderPublications(shell: Shell, queue: PublicationMatch[], history: PublicationMatch[], opts: { next?: number; flash?: string }): string {
  return layout("Publications", shell, `
  ${pageHeader("Publications")}
  ${opts.flash ? `<p class="flash" role="status">${esc(opts.flash)}</p>` : ""}
  <section class="panel">
    <h2>To review <span class="n">${queue.length}</span></h2>
    <p class="hint">Uploads the board couldn't tie to a video with confidence. Nothing here was marked uploaded or pushed: choose the right upload, or keep the video open.</p>
    ${queue.length ? `<ul class="publist">${queue.map(reviewItem).join("")}</ul>` : `<div class="empty">Nothing to review. Confirmed matches are applied by themselves.</div>`}
  </section>
  <section class="panel">
    <h2>History</h2>
    <p class="hint">Every match decision: verified and confirmed ones were applied by the posting check (probable ones wait for you unless Production policies say otherwise); Undo puts a video back exactly as it was.</p>
    ${history.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>Video</th><th>Upload</th><th>Confidence</th><th>Source</th><th>State</th></tr></thead><tbody>${history.map(historyRow).join("")}</tbody></table></div>` : `<div class="empty">No decisions yet.</div>`}
    ${opts.next ? `<p><a class="clear" href="/publications?before=${opts.next}">Older →</a></p>` : ""}
  </section>`);
}
