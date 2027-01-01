/**
 * Scripts: the Scripts tab (the scriptwriter's board), and scripts kept on
 * the board — pasted or read from a Google Doc, on a video or in Story Lab.
 */
import { addScript, getScript, hiddenScripts, listScripts, removeScript, setScriptHidden, updateScriptBody } from "../../db/scripts.js";
import { config, hasDatabase } from "../../config.js";
import { displayTitle } from "../page.js";
import { fetchScriptReport } from "../scriptcheck.js";
import { getRecord, scriptTargets, setNoScript } from "../../db/records.js";
import { readDoc } from "../gdoc.js";
import { formId, formText, refererPath } from "../http.js";
import { listCompilations } from "../../db/compilations.js";
import { canWritePackages } from "../../compilations/package.js";
import { missingTexts, startPackage } from "../specular.js";
import { renderScriptBoard, renderScripts } from "../pages/scripts.js";
import { safeUrl } from "../html.js";
import { setBoardScripts } from "../stories/corpus.js";
import { shell } from "../shell.js";
import { type Target, cleanTitle, matchScripts, splitPaste } from "../bulkscripts.js";
import { renderBulkPreview, renderBulkScripts, type BulkPiece } from "../pages/bulkscripts.js";
import { scriptFor } from "../scriptindex.js";
import { listUploads } from "../../jobs/youtube.js";
import { storiesChannels } from "../productiondata.js";
import { norm } from "../stories/lab.js";
import type { FastifyInstance } from "fastify";

// The scriptwriter's board under a Scripts tab. Whether it can sit in a
// frame is the other site's choice (X-Frame-Options, or CSP
// frame-ancestors), so ask it — once every ten minutes — rather than show
// a blank box.
let frameCheck: { at: number; ok: boolean; why: string } | null = null;
async function canFrame(url: string): Promise<{ ok: boolean; why: string }> {
  if (frameCheck && Date.now() - frameCheck.at < 600_000) return frameCheck;
  let result = { ok: true, why: "" };
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(5000) });
    const xfo = (res.headers.get("x-frame-options") ?? "").toLowerCase();
    const csp = (res.headers.get("content-security-policy") ?? "").toLowerCase();
    const ancestors = csp.match(/frame-ancestors([^;]*)/)?.[1]?.trim() ?? "";
    const self = config.publicUrl ? new URL(config.publicUrl).origin.toLowerCase() : "";
    if (xfo.includes("deny") || xfo.includes("sameorigin")) {
      result = { ok: false, why: "Josh's board says it may only be shown on its own (X-Frame-Options)." };
    } else if (ancestors && !ancestors.includes("*") && !(self && ancestors.includes(self))) {
      result = { ok: false, why: "Josh's board only allows itself to be shown on the pages it lists (frame-ancestors)." };
    }
  } catch {
    // Unreachable from here isn't proof it can't be framed; let the browser try.
  }
  frameCheck = { at: Date.now(), ...result };
  return result;
}

// ── scripts: pasted, or read from a Google Doc ──────────────────────────
const reloadScripts = async () => setBoardScripts(await listScripts());
/** The script to keep: what was pasted, else the doc's text. */
async function scriptText(text: string | undefined, url: string | undefined): Promise<{ body: string; url: string | null } | { error: string }> {
  const pasted = (text ?? "").replace(/\r\n?/g, "\n").trim().slice(0, 200_000);
  // Only a web link is kept: it's shown as one on the script's card.
  const link = safeUrl((url ?? "").trim().slice(0, 1000)) || null;
  if (pasted) return { body: pasted, url: link };
  if (!link) return { error: "Paste the script, or give its Google Doc link." };
  const read = await readDoc(link);
  return read.ok ? { body: read.text, url: link } : { error: read.error };
}

/** Scripts removed from the Scripts tab, for the page to hide and list. */
const removed = () => (hasDatabase ? hiddenScripts().catch((err) => (console.error("[scripts] reading removed scripts failed:", err), [])) : Promise.resolve([]));

/** At most this many scripts in one paste, and docs read in one go. */
const BULK_MAX = 40;
const BULK_LIMIT = { bodyLimit: 8 * 1024 * 1024 };

/** Everything a pasted script can go to: the board's videos, then Stories uploads with no script that aren't already one of them. */
async function bulkTargets(): Promise<Target[]> {
  const [videos, uploads] = await Promise.all([scriptTargets(), listUploads(new Date(0)).catch((err) => (console.error("[scripts] reading uploads failed:", err), []))]);
  const stories = storiesChannels();
  const onBoard = new Set(videos.map((v) => norm(v.title)));
  return [
    ...videos.map((v) => ({ kind: "video" as const, ...v, hasScript: Boolean(scriptFor({ id: v.id, code: v.code, title: v.title })) })),
    ...uploads
      .filter((u) => stories.has(u.channel) && !onBoard.has(norm(u.title)) && !scriptFor({ title: u.title }))
      .map((u) => ({ kind: "upload" as const, title: u.title, channel: u.channel })),
  ];
}

export function registerScripts(app: FastifyInstance): void {
  // Bulk add scripts: paste many, see where each goes, save them all.
  app.get<{ Querystring: { done?: string; skipped?: string } }>("/scripts/bulk", async (request, reply) => {
    const n = (v: unknown) => Math.max(0, Math.min(999, Number(formText(v)) || 0));
    return reply.type("text/html").send(renderBulkScripts(await shell("storylab"), { done: n(request.query.done), skipped: n(request.query.skipped) }));
  });

  // The preview: reads the docs and matches, but saves nothing.
  app.post<{ Body: { text?: string } }>("/scripts/bulk/preview", BULK_LIMIT, async (request, reply) => {
    const s = await shell("storylab");
    const text = formText(request.body?.text).slice(0, 4_000_000);
    const { scripts, links } = splitPaste(text);
    if (!scripts.length && !links.length) return reply.type("text/html").send(renderBulkScripts(s, { done: 0, skipped: 0, text, error: "No scripts found in that. Each needs its title on the line above its INTRO, or put a line of --- between them." }));
    const docs: BulkPiece[] = await Promise.all(links.slice(0, BULK_MAX).map(async (l) => {
      const read = await readDoc(l.url);
      if (!read.ok) return { title: l.title, body: "", url: l.url, error: read.error, match: null };
      // The doc's title is the words before its link, else its first line.
      const lines = read.text.split("\n");
      const first = lines.findIndex((x) => x.trim());
      const title = l.title || (first >= 0 ? cleanTitle(lines[first]!) : "");
      const body = (l.title ? read.text : lines.slice(first + 1).join("\n")).trim();
      return { title, body, url: l.url, error: null, match: null };
    }));
    const pieces: BulkPiece[] = [...scripts.map((p) => ({ ...p, url: null, error: null, match: null })), ...docs].slice(0, BULK_MAX);
    const ok = pieces.filter((p) => !p.error);
    const matches = matchScripts(ok.map((p) => p.title), hasDatabase ? await bulkTargets() : []);
    ok.forEach((p, i) => { p.match = matches[i]!; });
    return reply.type("text/html").send(renderBulkPreview(s, pieces));
  });

  // Save what was confirmed: each script on its video (or in Story Lab only); skipped ones aren't.
  app.post<{ Body: Record<string, string> }>("/scripts/bulk/save", BULK_LIMIT, async (request, reply) => {
    if (!hasDatabase) return reply.redirect("/scripts/bulk");
    const b = request.body ?? {};
    const n = Math.max(0, Math.min(BULK_MAX, Number(formText(b.n)) || 0));
    let done = 0, skipped = 0;
    for (let i = 0; i < n; i++) {
      const to = formText(b[`p${i}_to`]);
      const body = String(b[`p${i}_body`] ?? "").replace(/\r\n?/g, "\n").trim().slice(0, 200_000);
      const url = safeUrl(formText(b[`p${i}_url`]).slice(0, 1000)) || null;
      const title = formText(b[`p${i}_title`]).slice(0, 200);
      if (!to || !body) continue;
      if (to === "skip") { skipped++; continue; }
      if (to.startsWith("r:")) {
        const record = await getRecord(Number(to.slice(2)));
        if (!record || record.status === "removed") { skipped++; continue; }
        await addScript({ recordId: record.id, title: displayTitle(record), body, url });
        if (record.noScriptAt) await setNoScript(record.id, false);
      } else if (to.startsWith("u:")) {
        await addScript({ recordId: null, title: to.slice(2).slice(0, 200), body, url });
      } else if (to === "lab" && title) {
        await addScript({ recordId: null, title, body, url });
      } else { skipped++; continue; }
      done++;
    }
    if (done) await reloadScripts();
    console.log(`[scripts] bulk: ${done} added, ${skipped} skipped`);
    return reply.redirect(`/scripts/bulk?done=${done}&skipped=${skipped}`);
  });

  app.get("/scripts", async (_req, reply) => {
    const s = await shell("scripts");
    if (!config.scriptsUrl && !config.scriptsUrlRaw) return reply.redirect("/");
    if (!config.scriptsUrl) {
      return reply.type("text/html").send(renderScriptBoard(s, "#", await fetchScriptReport(), await removed()));
    }
    // With his view-only password, read his data and show it natively. Without
    // one, fall back to showing his page itself, where his site allows it.
    if (config.scriptsToken) {
      const report = await fetchScriptReport();
      return reply.type("text/html").send(renderScriptBoard(s, config.scriptsUrl, report, await removed()));
    }
    const { ok, why } = await canFrame(config.scriptsUrl);
    return reply.type("text/html").send(renderScripts(s, config.scriptsUrl, ok, why));
  });

  app.post<{ Params: { id: string }; Body: { text?: string; url?: string } }>("/r/:id/scripts", async (request, reply) => {
    const record = await getRecord(Number(request.params.id));
    if (!record) return reply.redirect("/");
    const got = await scriptText(request.body?.text, request.body?.url);
    if ("error" in got) return reply.redirect(`/r/${record.id}?scripterr=${encodeURIComponent(got.error)}#script`);
    await addScript({ recordId: record.id, title: displayTitle(record), ...got });
    // The script is here, so the video isn't waiting on it any more.
    if (record.noScriptAt) await setNoScript(record.id, false);
    await reloadScripts();
    return reply.redirect(`/r/${record.id}#script`);
  });

  app.post<{ Body: { title?: string; text?: string; url?: string; from?: string; comp?: string } }>("/story-lab/scripts", async (request, reply) => {
    const title = (request.body?.title ?? "").trim().slice(0, 200);
    // Linked from Unassigned videos: back to that list, open, saying what happened.
    const fromList = request.body?.from === "unassigned";
    // Linked from a compilation's page (a source with no script): back to it.
    const comp = request.body?.from === "compilation" ? formId(request.body?.comp) : null;
    const fail = (why: string) =>
      reply.redirect(
        comp ? `/story-lab/specular/${comp}?linkerr=${encodeURIComponent(`${title}: ${why}`)}#package`
        : fromList ? `/story-lab?open=unassigned&linkerr=${encodeURIComponent(`${title}: ${why}`)}#unassigned` : `/story-lab?scripterr=${encodeURIComponent(why)}#scripts`,
      );
    if (!hasDatabase) return reply.redirect(comp ? `/story-lab/specular/${comp}` : fromList ? "/story-lab?open=unassigned#unassigned" : "/story-lab#scripts");
    if (!title) return fail("Give the script its video title — that's how Story Lab reads its format, hero and world.");
    const got = await scriptText(request.body?.text, request.body?.url);
    if ("error" in got) return fail(got.error);
    await addScript({ recordId: null, title, ...got });
    await reloadScripts();
    if (comp) {
      // The last missing script just came in: write the package now, as Use does.
      const [c] = await listCompilations({ id: comp });
      if (c && c.kind === "movie" && !c.intro && canWritePackages() && !(await missingTexts(c)).length) startPackage(comp);
      return reply.redirect(`/story-lab/specular/${comp}?linked=${encodeURIComponent(title)}#package`);
    }
    return reply.redirect(fromList ? `/story-lab?open=unassigned&linked=${encodeURIComponent(title)}#unassigned` : "/story-lab#scripts");
  });

  // Read a linked doc again, for the latest draft.
  app.post<{ Params: { sid: string } }>("/scripts/:sid/refresh", async (request, reply) => {
    const script = await getScript(Number(request.params.sid));
    const back = refererPath(request.headers.referer, "/story-lab#scripts").replace(/#.*$/, "");
    if (!script?.url) return reply.redirect(back);
    const read = await readDoc(script.url);
    const sep = back.includes("?") ? "&" : "?";
    if (!read.ok) return reply.redirect(`${back}${sep}scripterr=${encodeURIComponent(read.error)}#${script.recordId ? "script" : "scripts"}`);
    await updateScriptBody(script.id, read.text);
    await reloadScripts();
    return reply.redirect(`${back}#${script.recordId ? "script" : "scripts"}`);
  });

  // × on a row of Josh's board (after its confirm): hidden here, never changed there. on=0 brings it back.
  app.post<{ Body: { id?: string; title?: string; on?: string } }>("/scripts/josh/hide", async (request, reply) => {
    const id = formText(request.body?.id).slice(0, 200);
    if (id && hasDatabase) await setScriptHidden(id, formText(request.body?.title), formText(request.body?.on) !== "0");
    return reply.redirect("/scripts");
  });

  app.post<{ Params: { sid: string } }>("/scripts/:sid/remove", async (request, reply) => {
    const script = await getScript(Number(request.params.sid));
    if (script) {
      await removeScript(script.id);
      await reloadScripts();
    }
    return reply.redirect(refererPath(request.headers.referer, "/story-lab#scripts"));
  });
}
