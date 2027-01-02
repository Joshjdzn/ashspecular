/**
 * Settings → Ecosystem Bridge (owner only, auth/permissions.ts) and the
 * signed inbound endpoint peers would call. Connections start disabled; the
 * endpoint answers 503 unless ECOSYSTEM_BRIDGE_LIVE=on and the connection is
 * active. Foundation only: no live peer has been connected.
 */
import type { FastifyInstance } from "fastify";
import { hasDatabase } from "../../config.js";
import { bridgeLive, buildExport, getConnection, handleInbound, listConnections, recentMessages, rotateCredential, setConnection, setRetention, type Connection } from "../../ecosystem/bridge.js";
import { PEERS, PROTOCOL, SCOPES, type Peer } from "../../ecosystem/contracts.js";
import { pool } from "../../db/pool.js";
import { ORG_TZ, dateIn, renderIn } from "../../parse/derive.js";
import { formText } from "../http.js";
import { esc, jsonForScript } from "../html.js";
import { layout, pageHeader, timeAgo } from "../page.js";
import { shell } from "../shell.js";

const isPeer = (p: string): p is Peer => (PEERS as readonly string[]).includes(p);
const STATUS_TONE: Record<string, string> = { disabled: "unknown", active: "ok", paused: "warn", revoked: "late" };

export function registerEcosystem(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string } }>("/settings/ecosystem", async (request, reply) => {
    const conns = hasDatabase ? await listConnections() : [];
    const msgs = hasDatabase ? await recentMessages(30) : [];
    const { rows: sugg } = hasDatabase ? await pool.query("SELECT count(*) FILTER (WHERE status = 'new')::int AS n FROM eco_suggestions") : { rows: [{ n: 0 }] };
    const once = request.cookies.sq_ecosecret ? (JSON.parse(Buffer.from(request.cookies.sq_ecosecret, "base64url").toString()) as { peer: string; keyId: string; secret: string }) : null;
    if (once) reply.clearCookie("sq_ecosecret", { path: "/settings/ecosystem" });
    const live = bridgeLive();
    const card = (c: Connection) => `<section class="panel" id="${esc(c.peer)}">
      <h2>${esc(c.label)} <span class="pill ${STATUS_TONE[c.status]}">${esc(c.status)}</span></h2>
      <p class="hint">${c.peer === "ash-hq" ? "Your private command centre. It may receive summaries you choose and send approved availability (dates only). Nothing personal ever comes into Specular HQ, and no employee or contractor can reach Ash HQ through it." : "Research and topic discovery. It may send suggestions, which land here for a person to accept; entertainment activity never creates assignments."}</p>
      <p class="sub">Protocol: ${esc(c.protocolVersion)} (provisional, not yet agreed with the other applications) · credential v${c.credentialVersion}${c.keyId ? ` (${esc(c.keyId)})` : " — none issued"} · last sync ${c.lastSyncAt ? esc(timeAgo(c.lastSyncAt)) : "never"}${c.lastError ? ` · last error: ${esc(c.lastError)}` : ""}</p>
      ${once && once.peer === c.peer ? `<div class="newlink"><p class="hint">New credential — shown once. Give it to ${esc(c.label)}'s owner settings; it isn't stored readable here.</p><input class="copylink" readonly value="${esc(`${once.keyId}:${once.secret}`)}" data-select aria-label="New credential"></div>` : ""}
      <form method="post" action="/settings/ecosystem/${esc(c.peer)}/scopes" class="acctform">
        <fieldset class="chips"><legend>What it may share (each is one direction)</legend>${SCOPES[c.peer].map((s) => `<label><input type="checkbox" name="scopes" value="${s.id}"${c.scopes.includes(s.id) ? " checked" : ""}> ${s.direction === "out" ? "→" : "←"} ${esc(s.label)}</label>`).join("")}</fieldset>
        <label>Peer address (https) <input name="baseUrl" value="${esc(c.baseUrl ?? "")}" placeholder="https://…" size="30"></label>
        <button class="btn small">Save</button></form>
      <div class="acctacts">
        ${c.status !== "active" ? `<form method="post" action="/settings/ecosystem/${esc(c.peer)}/status" data-confirm="Enable this connection? It only exchanges data once ECOSYSTEM_BRIDGE_LIVE is on and the other application is configured."><input type="hidden" name="status" value="active"><button class="btn small">Enable</button></form>` : `<form method="post" action="/settings/ecosystem/${esc(c.peer)}/status"><input type="hidden" name="status" value="paused"><button class="linkbtn">Pause</button></form>`}
        ${c.status !== "disabled" ? `<form method="post" action="/settings/ecosystem/${esc(c.peer)}/status"><input type="hidden" name="status" value="disabled"><button class="linkbtn">Disable</button></form>` : ""}
        <form method="post" action="/settings/ecosystem/${esc(c.peer)}/retention" class="acctform"><label>When disconnected or a scope is removed, what it imported is <select name="mode">${(["archive", "remove", "keep"] as const).map((m) => `<option value="${m}"${c.retention === m ? " selected" : ""}>${m === "archive" ? "archived (kept, not used)" : m === "remove" ? "removed" : "kept as it is"}</option>`).join("")}</select></label><button class="clear secondary">Save</button></form>
        <form method="post" action="/settings/ecosystem/${esc(c.peer)}/rotate" data-confirm="Issue a new credential? The old one stops working at once."><button class="linkbtn">${c.keyId ? "Rotate credential" : "Issue credential"}</button></form>
        ${c.status !== "revoked" ? `<form method="post" action="/settings/ecosystem/${esc(c.peer)}/status" data-confirm="Disconnect and revoke? Its credential is deleted. Data it already sent stays (availability can be removed below)."><input type="hidden" name="status" value="revoked"><button class="linkbtn">Disconnect</button></form>` : ""}
        <a class="linkbtn" href="/settings/ecosystem/${esc(c.peer)}/preview">Preview what would be shared</a>
      </div></section>`;
    return reply.type("text/html").send(layout("Ecosystem Bridge", await shell("settings"), `${pageHeader("Ecosystem Bridge", `<a class="clear secondary" href="/settings">← Settings</a>`)}
      ${request.query.msg ? `<p class="flash" role="status">${esc(formText(request.query.msg).slice(0, 200))}</p>` : ""}
      <section class="panel"><h2>Kill switch: <span class="pill ${live ? "warn" : "ok"}">${live ? "live traffic allowed" : "off — nothing is sent or accepted"}</span></h2>
        <p class="hint">Live exchange needs ECOSYSTEM_BRIDGE_LIVE=on on the server as well as an enabled connection. It is ${live ? "on" : "off"}. Status: <b>foundation only</b> — contracts are provisional (${esc(PROTOCOL)}), tested against mock peers; no real Ash HQ or Entertainment OS connection has been made. Specular HQ keeps working with every connection off or a peer down.</p>
        ${sugg[0]?.n ? `<p>${sugg[0].n} research suggestion(s) waiting. <a href="/settings/ecosystem/suggestions">Review →</a></p>` : ""}</section>
      ${conns.map(card).join("")}
      <section class="panel"><h2>Sync history</h2>${msgs.length ? `<div class="tablewrap"><table class="tbl"><thead><tr><th>When</th><th>Peer</th><th>Direction</th><th>Kind</th><th>Outcome</th></tr></thead><tbody>${msgs.map((m) => `<tr><td title="${esc(renderIn(m.receivedAt, ORG_TZ, "ET"))}">${esc(timeAgo(m.receivedAt))}</td><td>${esc(m.peer)}</td><td>${esc(m.direction)}</td><td>${esc(m.kind)}</td><td><span class="pill ${m.status === "accepted" || m.status === "sent" ? "ok" : m.status === "duplicate" || m.status === "stale" ? "soft" : "late"}">${esc(m.status)}</span> <span class="sub">${esc(m.reason ?? "")}</span></td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No messages: nothing has been exchanged.</div>`}</section>`));
  });

  const back = (msg: string, peer = "") => `/settings/ecosystem?msg=${encodeURIComponent(msg)}${peer ? `#${peer}` : ""}`;
  app.post<{ Params: { peer: string }; Body: { status?: string } }>("/settings/ecosystem/:peer/status", async (request, reply) => {
    const peer = request.params.peer;
    const status = formText(request.body?.status) as Connection["status"];
    if (!isPeer(peer) || !["active", "paused", "disabled", "revoked"].includes(status)) return reply.redirect(back("Unknown connection or state."));
    await listConnections();
    await setConnection(peer, { status }, request.principal?.label ?? "owner");
    return reply.redirect(back(status === "active" ? `Enabled. ${bridgeLive() ? "Live traffic is allowed." : "Nothing is exchanged while the kill switch is off."}` : status === "revoked" ? "Disconnected: the credential is revoked." : `Connection ${status}.`, peer));
  });
  app.post<{ Params: { peer: string }; Body: { scopes?: string | string[]; baseUrl?: string } }>("/settings/ecosystem/:peer/scopes", async (request, reply) => {
    const peer = request.params.peer;
    if (!isPeer(peer)) return reply.redirect(back("Unknown connection."));
    const scopes = ([] as string[]).concat(request.body?.scopes ?? []).map(String);
    const baseUrl = formText(request.body?.baseUrl).slice(0, 300);
    await listConnections();
    const problem = await setConnection(peer, { scopes, baseUrl: baseUrl || null }, request.principal?.label ?? "owner");
    return reply.redirect(back(problem ? `Not saved: ${problem}.` : "Saved.", peer));
  });
  app.post<{ Params: { peer: string }; Body: { mode?: string } }>("/settings/ecosystem/:peer/retention", async (request, reply) => {
    const peer = request.params.peer;
    const mode = formText(request.body?.mode);
    if (!isPeer(peer) || !["keep", "archive", "remove"].includes(mode)) return reply.redirect(back("Unknown connection or choice."));
    await listConnections();
    await setRetention(peer, mode as "keep", request.principal?.label ?? "owner");
    return reply.redirect(back("Saved: applies the next time it's disconnected or a scope is removed.", peer));
  });
  app.post<{ Params: { peer: string } }>("/settings/ecosystem/:peer/rotate", async (request, reply) => {
    const peer = request.params.peer;
    if (!isPeer(peer)) return reply.redirect(back("Unknown connection."));
    await listConnections();
    const cred = await rotateCredential(peer, request.principal?.label ?? "owner");
    reply.setCookie("sq_ecosecret", Buffer.from(JSON.stringify({ peer, ...cred })).toString("base64url"), { path: "/settings/ecosystem", httpOnly: true, sameSite: "strict", maxAge: 120, secure: request.protocol === "https" });
    return reply.redirect(back("New credential issued (shown once below).", peer));
  });
  app.get<{ Params: { peer: string } }>("/settings/ecosystem/:peer/preview", async (request, reply) => {
    const peer = request.params.peer;
    if (!isPeer(peer)) return reply.code(404).send("Unknown");
    const conn = await getConnection(peer);
    const out = await Promise.all(SCOPES[peer].filter((s) => s.direction === "out").map(async (s) => ({ scope: s.id, result: await buildExport(peer, s.id, conn ? { ...conn, status: "active", scopes: [s.id] } : null, { today: dateIn(ORG_TZ) }) })));
    return reply.type("text/html").send(layout("Preview", await shell("settings"), `${pageHeader(`What ${esc(peer)} would receive`, `<a class="clear secondary" href="/settings/ecosystem">← Ecosystem Bridge</a>`)}
      <p class="hint">A preview, computed now and sent nowhere. Only scopes you enable would ever be shared.</p>
      ${out.map((o) => `<section class="panel"><h2>${esc(o.scope)}</h2><pre class="auditjson">${esc(JSON.stringify(o.result.envelope?.payload ?? o.result.reason, null, 1))}</pre></section>`).join("")}
      <script type="application/json" id="preview-data">${jsonForScript({ peer })}</script>`));
  });
  app.get("/settings/ecosystem/suggestions", async (_request, reply) => {
    const { rows } = await pool.query("SELECT id, kind, title, body, source_url, status, received_at FROM eco_suggestions ORDER BY id DESC LIMIT 100");
    return reply.type("text/html").send(layout("Research suggestions", await shell("settings"), `${pageHeader("Research suggestions", `<a class="clear secondary" href="/settings/ecosystem">← Ecosystem Bridge</a>`)}
      <p class="hint">From Entertainment OS, as suggestions only: nothing becomes an assignment unless you make it one.</p>
      ${rows.length ? `<ul class="inbox">${rows.map((r) => `<li class="${r.status === "new" ? "warn" : "ok"}"><div><div class="t">${esc(r.title)}</div><div class="why">${esc(r.body)}</div><div class="meta">${esc(r.kind)} · ${esc(r.status)}</div></div><div class="acts">${r.status === "new" ? `<form method="post" action="/settings/ecosystem/suggestions/${r.id}/accepted"><button class="btn small">Keep for Story Lab</button></form><form method="post" action="/settings/ecosystem/suggestions/${r.id}/dismissed"><button class="btn small ghost">Dismiss</button></form>` : ""}</div></li>`).join("")}</ul>` : `<div class="empty">No suggestions.</div>`}`));
  });
  app.post<{ Params: { id: string; to: string } }>("/settings/ecosystem/suggestions/:id/:to", async (request, reply) => {
    const to = request.params.to === "accepted" ? "accepted" : "dismissed";
    await pool.query("UPDATE eco_suggestions SET status = $2, decided_at = now() WHERE id = $1 AND status = 'new'", [Number(request.params.id) || 0, to]);
    return reply.redirect("/settings/ecosystem/suggestions");
  });

  // The signed inbound endpoint (public path; the signature is the credential). Raw body kept for the signature.
  void app.register(async (sub) => {
    sub.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));
    sub.post<{ Params: { peer: string } }>("/bridge/v1/:peer/inbound", async (request, reply) => {
      if (!hasDatabase) return reply.code(503).send({ ok: false, error: "no database" });
      const r = await handleInbound(request.params.peer, request.headers, typeof request.body === "string" ? request.body : "", request.url.split("?")[0] ?? "");
      return reply.code(r.status).header("Cache-Control", "no-store").send(r.body);
    });
  });
}
