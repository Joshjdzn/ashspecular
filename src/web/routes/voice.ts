/**
 * Voice Intelligence (pages/voice.ts, voice/*). A recording is its author's:
 * only they and the owner can open, change or delete it. Saving never waits
 * for Claude: the recording is stored first, then organised in the
 * background, and the review page follows along. Each approval checks the
 * permission of the area it would touch (voice/apply.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Principal } from "../../auth/permissions.js";
import { channelScope, seesChannel } from "../../auth/scope.js";
import { hasDatabase } from "../../config.js";
import { audit } from "../../db/audit.js";
import { openValue, sealValue } from "../../db/crypto.js";
import { pool } from "../../db/pool.js";
import * as vdb from "../../db/voice.js";
import { ORG_TZ, dateIn } from "../../parse/derive.js";
import { MODES, bulkApprovable, matchName, type Mode } from "../../voice/analysis.js";
import { approvalRefusal, approve, undo } from "../../voice/apply.js";
import { analyseRecording, autoFileOn, voiceReady } from "../../voice/run.js";
import { formId, formText, localPath, safeDate } from "../http.js";
import { renderRecap, renderRecorder, renderReview, renderVoiceHome } from "../pages/voice.js";
import { renderError } from "../page.js";
import { shell } from "../shell.js";
import { inboxOf } from "./inbox.js";

const AUDIO_TYPES = new Set(["audio/webm", "audio/ogg", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-m4a", "audio/aac"]);
/** Kept audio up to 64 MB (about four hours at the recorder's 32 kbps): the recording itself never stops by itself. */
const MAX_AUDIO = 64 * 1024 * 1024;
const SAVE_LIMIT = { bodyLimit: 96 * 1024 * 1024 };
const isMode = (m: unknown): m is Mode => MODES.some((x) => x.id === m);

/** What the page a recording was started from is about, if it's something this person may see. */
export async function contextOf(p: Principal, path: string): Promise<{ kind: "video" | "channel" | "person" | "area"; ref: string; label: string } | null> {
  const clean = path.split(/[?#]/)[0] ?? "";
  const video = /^\/r\/(\d+)$/.exec(clean);
  if (video && p.permissions.has("production.view")) {
    const { rows } = await pool.query("SELECT id, code, title, channel FROM records WHERE id = $1", [Number(video[1])]);
    const r = rows[0];
    if (r && seesChannel(channelScope(p), r.channel)) return { kind: "video", ref: String(r.id), label: `${r.code ? `${r.code} · ` : ""}${String(r.title ?? "").slice(0, 100)}` };
    return null;
  }
  const channel = /^\/channel\/([^/]+)$/.exec(clean);
  if (channel) {
    let name = "";
    try { name = decodeURIComponent(channel[1]!); } catch { return null; }
    return seesChannel(channelScope(p), name) ? { kind: "channel", ref: name, label: name.slice(0, 100) } : null;
  }
  const person = /^\/(?:people|team\/people)\/(\d+)$/.exec(clean);
  if (person && p.permissions.has("people.view")) {
    const { rows } = await pool.query("SELECT id, display_name FROM people WHERE id = $1", [Number(person[1])]);
    return rows[0] ? { kind: "person", ref: String(rows[0].id), label: String(rows[0].display_name).slice(0, 100) } : null;
  }
  const areas: Array<[RegExp, string]> = [[/^\/finance/, "Finance"], [/^\/production/, "Production"], [/^\/team/, "Team"], [/^\/people/, "People"], [/^\/ideas|^\/story-lab|^\/competitors/, "Research"], [/^\/network|^\/analytics/, "Analytics"], [/^\/settings\/policies/, "Policies"], [/^\/calendar|^\/recurring/, "Schedule"]];
  const area = areas.find(([re]) => re.test(clean));
  return area ? { kind: "area", ref: clean.slice(0, 200), label: area[1] } : null;
}

const mayOpen = (p: Principal, r: vdb.Recording) => p.isOwner || (r.accountId !== null && r.accountId === p.accountId);

export function registerVoice(app: FastifyInstance): void {
  const back = (reply: FastifyReply, path: string, msg: string) => reply.redirect(`${path}${path.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg)}`);
  /** The recording, if it exists and this person may open it (else null: answer with notFound). */
  const load = async (request: FastifyRequest<{ Params: { id: string } }>, _reply?: FastifyReply) => {
    const id = formId(request.params.id);
    const got = id ? await vdb.getRecording(id) : null;
    return got && mayOpen(request.principal!, got.recording) ? got : null;
  };
  const notFound = (reply: FastifyReply) => reply.code(404).type("text/html").send(renderError(404, "That recording isn't here, or it isn't yours."));
  /** Analyse after the response: the recording is already safe. */
  const organise = (id: number, p: Principal) => void analyseRecording(id, p).catch((err) => console.error("[voice] analysis crashed:", err));

  app.get<{ Querystring: { q?: string; msg?: string } }>("/voice", async (request, reply) => {
    const p = request.principal!;
    const q = formText(request.query.q).slice(0, 100);
    const items = hasDatabase ? await vdb.listRecordings({ accountId: p.accountId, owner: p.isOwner, q, limit: 60 }) : [];
    return reply.type("text/html").header("Cache-Control", "no-store").send(renderVoiceHome(await shell("voice"), { items, q, msg: formText(request.query.msg).slice(0, 200), ready: await voiceReady(), owner: p.isOwner, autoFile: await autoFileOn() }));
  });

  app.get<{ Querystring: { mode?: string; from?: string } }>("/voice/record", async (request, reply) => {
    const from = localPath(request.query.from, "");
    const ctx = from ? await contextOf(request.principal!, from) : null;
    return reply.type("text/html").header("Cache-Control", "no-store").send(renderRecorder(await shell("voice"), { mode: isMode(request.query.mode) ? request.query.mode : "update", from, context: ctx, ready: await voiceReady() }));
  });

  app.post<{ Body: Record<string, unknown> }>("/voice/save", SAVE_LIMIT, async (request, reply) => {
    const p = request.principal!;
    const b = request.body ?? {};
    const json = /application\/json/.test(String(request.headers["content-type"] ?? ""));
    const fail = (status: number, error: string) => (json ? reply.code(status).send({ error }) : back(reply, "/voice/record", error));
    const mode: Mode = isMode(b.mode) ? b.mode : "update";
    // Imported or typed text is data, never instructions: it's only ever read as a transcript.
    const transcript = formText(b.transcript).slice(0, 40_000);
    const source = b.source === "device" ? "device" : b.source === "imported" ? "imported" : "typed";
    const durationMs = Math.min(Math.max(Math.round(Number(b.durationMs) || 0), 0), 4 * 3600_000);
    let audio: { sealed: string; type: string; bytes: number } | null = null;
    let notice = "";
    const keep = b.keepAudio === true || b.keepAudio === "1";
    if (keep && typeof b.audio === "string" && b.audio) {
      const type = formText(b.audioType).split(";")[0]!.trim();
      if (!AUDIO_TYPES.has(type)) return fail(400, "That audio format isn't supported.");
      if (!/^[A-Za-z0-9+/=]+$/.test(b.audio)) return fail(400, "The audio didn't arrive intact.");
      const bytes = Math.floor((b.audio.length * 3) / 4);
      // Sealed with the board's data key, like stored credentials: readable only by the board, in every backup.
      if (bytes > MAX_AUDIO) notice = "The audio was longer than the board keeps (about four hours), so the transcript is saved without it.";
      else audio = { sealed: sealValue(b.audio), type, bytes };
    }
    if (!transcript.trim() && !audio) return fail(400, notice || "Nothing was recorded or typed.");
    const from = localPath(b.from, "");
    const ctx = from ? await contextOf(p, from) : null;
    const id = await vdb.createRecording({
      accountId: p.accountId, author: p.label, mode, contextPath: ctx ? from : null, contextKind: ctx?.kind ?? null, contextRef: ctx?.ref ?? null, contextLabel: ctx?.label ?? null,
      durationMs, transcript, transcriptSource: source, othersConsented: mode === "meeting" && (b.othersConsented === true || b.othersConsented === "1"), audio,
    });
    await audit({ action: "voice.recorded", entityType: "voice_recording", entityId: id, after: { mode, seconds: Math.round(durationMs / 1000), audioKept: Boolean(audio), context: ctx?.kind ?? null } });
    if (transcript.trim()) organise(id, p);
    const url = `/voice/${id}${notice ? `?msg=${encodeURIComponent(notice)}` : ""}`;
    return json ? reply.send({ id, url }) : reply.redirect(url);
  });

  app.get<{ Querystring: { range?: string; msg?: string } }>("/voice/recap", async (request, reply) => {
    const p = request.principal!;
    const range = request.query.range === "week" ? "week" : "day";
    const today = dateIn(ORG_TZ);
    const startDay = range === "week" ? new Date(Date.parse(`${today}T12:00:00Z`) - ((new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7) * 86_400_000).toISOString().slice(0, 10) : today;
    const { instantIn } = await import("../../parse/derive.js");
    const since = instantIn(startDay, "00:00", ORG_TZ) ?? new Date(`${startDay}T05:00:00Z`);
    const until = new Date((instantIn(today, "00:00", ORG_TZ) ?? new Date(`${today}T05:00:00Z`)).getTime() + 86_400_000);
    const [recordings, props] = await Promise.all([vdb.listRecordings({ accountId: p.accountId, owner: p.isOwner, since, until, limit: 100 }), vdb.proposalsBetween(since, until, { accountId: p.accountId, owner: p.isOwner })]);
    let upcoming: Array<{ id: number; title: string; channel: string | null; due: Date }> = [];
    if (p.permissions.has("production.view")) {
      const { rows } = await pool.query("SELECT id, title, channel, deadline FROM records WHERE status = 'open' AND deadline BETWEEN now() AND now() + interval '3 days' ORDER BY deadline LIMIT 40").catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
      upcoming = rows.filter((r) => seesChannel(channelScope(p), r.channel as string)).slice(0, 15).map((r) => ({ id: Number(r.id), title: String(r.title), channel: (r.channel as string) ?? null, due: r.deadline as Date }));
    }
    const inbox = await inboxOf(p).catch(() => ({ shown: [] as Array<{ title: string; why: string; tone: string; actions: Array<{ href: string }> }> }));
    const attention = inbox.shown.filter((i) => i.tone === "late" || i.tone === "block").slice(0, 8).map((i) => ({ title: i.title, why: i.why, href: i.actions[0]?.href ?? "/inbox" }));
    return reply.type("text/html").header("Cache-Control", "no-store").send(renderRecap(await shell("voice"), { range, day: today, recordings, approved: props.filter((x) => x.status === "approved"), open: props.filter((x) => x.status === "proposed"), upcoming, attention }));
  });

  app.post<{ Body: { autofile?: string } }>("/voice/settings", async (request, reply) => {
    const p = request.principal!;
    if (!p.isOwner) return reply.code(403).send("Only the owner can change this.");
    const on = request.body?.autofile === "on";
    await pool.query("INSERT INTO app_settings (key, value, secret) VALUES ('voice.autofile', $1, false) ON CONFLICT (key) DO UPDATE SET value = $1", [on ? "on" : "off"]);
    await audit({ action: "voice.autofile", entityType: "setting", entityId: "voice.autofile", after: { on } });
    return back(reply, "/voice", on ? "Settled, low-risk notes will file themselves." : "Everything waits for your approval.");
  });

  app.get<{ Params: { id: string }; Querystring: { msg?: string } }>("/voice/:id", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    const p = request.principal!;
    return reply.type("text/html").header("Cache-Control", "no-store").send(renderReview(await shell("voice"), { ...got, msg: formText(request.query.msg).slice(0, 300), canApprove: (x) => approvalRefusal(p, x), mine: true }));
  });

  app.get<{ Params: { id: string } }>("/voice/:id/status", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    return reply.header("Cache-Control", "no-store").send({ status: got.recording.status });
  });

  app.get<{ Params: { id: string } }>("/voice/:id/audio", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    const a = await vdb.audioOf(got.recording.id);
    const plain = a ? openValue(a.sealed) : null;
    if (!a || !plain) return reply.code(404).send("No audio kept for this recording.");
    const type = AUDIO_TYPES.has(a.type) ? a.type : "application/octet-stream";
    return reply.header("Cache-Control", "no-store").header("Content-Disposition", "inline").type(type).send(Buffer.from(plain, "base64"));
  });

  app.post<{ Params: { id: string }; Body: { transcript?: string } }>("/voice/:id/transcript", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    const text = formText(request.body?.transcript).slice(0, 40_000);
    await vdb.setTranscript(got.recording.id, text);
    organise(got.recording.id, request.principal!);
    return back(reply, `/voice/${got.recording.id}`, "Saved. Organising it again…");
  });

  app.post<{ Params: { id: string } }>("/voice/:id/analyse", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    organise(got.recording.id, request.principal!);
    return back(reply, `/voice/${got.recording.id}`, "Organising…");
  });

  app.post<{ Params: { id: string } }>("/voice/:id/approve-low", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    const p = request.principal!;
    let n = 0;
    for (const prop of got.proposals) if (prop.status === "proposed" && bulkApprovable(prop) && !approvalRefusal(p, prop)) { if ((await approve(p, prop)).ok) n++; }
    return back(reply, `/voice/${got.recording.id}`, `Approved ${n} low-risk note${n === 1 ? "" : "s"}. The rest wait for you one by one.`);
  });

  app.post<{ Params: { id: string } }>("/voice/:id/delete-audio", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    await vdb.deleteAudio(got.recording.id);
    await audit({ action: "voice.audio.deleted", entityType: "voice_recording", entityId: got.recording.id });
    return back(reply, `/voice/${got.recording.id}`, "The audio is deleted; the transcript stays.");
  });

  app.post<{ Params: { id: string } }>("/voice/:id/delete", async (request, reply) => {
    const got = await load(request, reply);
    if (!got) return notFound(reply);
    await vdb.deleteRecording(got.recording.id);
    await audit({ action: "voice.deleted", entityType: "voice_recording", entityId: got.recording.id, before: { mode: got.recording.mode, author: got.recording.author } });
    return back(reply, "/voice", "Recording deleted.");
  });

  // ── one proposal ──
  const loadProposal = async (request: FastifyRequest<{ Params: { pid: string } }>, _reply?: FastifyReply) => {
    const pid = formId(request.params.pid);
    const prop = pid ? await vdb.getProposal(pid) : null;
    const rec = prop ? await vdb.getRecording(prop.recordingId) : null;
    return prop && rec && mayOpen(request.principal!, rec.recording) ? prop : null;
  };

  app.post<{ Params: { pid: string } }>("/voice/p/:pid/approve", async (request, reply) => {
    const prop = await loadProposal(request, reply);
    if (!prop) return notFound(reply);
    const r = await approve(request.principal!, prop);
    return back(reply, `/voice/${prop.recordingId}`, r.message);
  });

  app.post<{ Params: { pid: string } }>("/voice/p/:pid/dismiss", async (request, reply) => {
    const prop = await loadProposal(request, reply);
    if (!prop) return notFound(reply);
    if (prop.status === "proposed") await vdb.decideProposal(prop.id, { status: "dismissed", by: request.principal!.label, outcome: "dismissed" });
    return back(reply, `/voice/${prop.recordingId}`, "Dismissed.");
  });

  app.post<{ Params: { pid: string } }>("/voice/p/:pid/undo", async (request, reply) => {
    const prop = await loadProposal(request, reply);
    if (!prop) return notFound(reply);
    const r = await undo(request.principal!, prop);
    return back(reply, `/voice/${prop.recordingId}`, r.message);
  });

  app.post<{ Params: { pid: string }; Body: { title?: string; detail?: string; due?: string; people?: string } }>("/voice/p/:pid/edit", async (request, reply) => {
    const prop = await loadProposal(request, reply);
    if (!prop) return notFound(reply);
    const title = formText(request.body?.title).slice(0, 160).trim();
    if (!title) return back(reply, `/voice/${prop.recordingId}`, "A proposal needs a title.");
    const due = request.body?.due ? safeDate(request.body.due) : null;
    if (request.body?.due && !due) return back(reply, `/voice/${prop.recordingId}`, "That isn't a date.");
    // People must be on the board: names that match nobody are dropped rather than invented.
    const { rows } = await pool.query("SELECT display_name FROM people WHERE status = 'active'").catch(() => ({ rows: [] as Array<{ display_name: string }> }));
    const dir = rows.map((r) => ({ name: String(r.display_name) }));
    const people = formText(request.body?.people).split(",").map((s) => matchName(s, dir)).filter((x): x is string => Boolean(x)).slice(0, 8);
    await vdb.editProposal(prop.id, { title, detail: formText(request.body?.detail).slice(0, 800), due, people: [...new Set(people)] });
    return back(reply, `/voice/${prop.recordingId}`, "Changes saved. Approve when it's right.");
  });
}
