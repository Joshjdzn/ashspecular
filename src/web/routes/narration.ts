/**
 * Narration: the page, each channel's setting, one video's override, and the
 * one-time set-up (a preview first, nothing changed until it's confirmed).
 */
import { pausedChannels } from "../../db/channels.js";
import type { FastifyInstance } from "fastify";
import { CHANNELS } from "../../catalog.js";
import { openStoriesVideos, getRecord } from "../../db/records.js";
import { changeNarrator, removeNarrator,
  activateChannel, addNarrator, applySetup, getCommentTemplate, saveCommentTemplate, approveScript, approveVo, assignVo, assignmentsFor, commentsToPin, dismissSetup, getSetup,
  listChannelNarration, listNarrators, narrationCounts, previewSetup, requestRevisions, saveNarratorProfile, setChannelMode,
  setChannelNarrators, setCommentPinned, setOverride, submitVo, toReview, unapproveVo,
} from "../../db/narration.js";
import { NARRATOR_STAGES, TURNAROUND_BOUNDS, VO_STATE_LABEL, narrationChannels, type NarratorStage, type Override } from "../../narration/rules.js";
import type { Channel } from "../../catalog.js";
import type { StoredRecord } from "../../db/records.js";
import { loadChannelSettings, setChannelEvery } from "../../db/channelsettings.js";
import { pool } from "../../db/pool.js";
import { parseMoney } from "../../finance/money.js";
import { ORG_TZ, dateIn } from "../../parse/derive.js";
import { formId, formText, localPath } from "../http.js";
import { safeUrl } from "../html.js";
import { keepUndo, respaceChannel, respacePreview } from "../moves.js";
import { modeMessage, renderActivation, renderNarration, renderNarrator, renderSetup, type ChannelLine } from "../pages/narration.js";
import { forgetGaps, forgetPaces, refreshOwnPaces, shell } from "../shell.js";
import { canSetEvery, everyFor } from "../targets.js";

/** The upload frequency a channel moves to when its narrator is activated. */
export const ACTIVATED_EVERY = 4;

/**
 * Work committed to its day, which activating a channel never moves: a VO
 * done, one of Ash's, or one a narrator already has (or is anywhere along
 * the way). Only VOs still waiting for a narrator are respaced.
 */
export const committed = (r: StoredRecord) => r.status !== "open" || r.voOwner !== "narrator" || Boolean(r.voNarrator) || (r.voState != null && r.voState !== "unassigned");
const whyKept = (r: StoredRecord) =>
  r.status !== "open" ? "VO done" : r.voOwner !== "narrator" ? "your VO" : r.voNarrator ? `${r.voNarrator} has it (${VO_STATE_LABEL[r.voState ?? "assigned"].toLowerCase()})` : "already under way";

/** What activating a channel would do: who gets its VOs, which waiting VOs move to the every-4-days spacing, and what keeps its day. */
async function activationPlan(ch: Channel) {
  const [settings, narrators] = await Promise.all([listChannelNarration(), listNarrators()]);
  const s = settings.get(ch.name);
  const narrator = s?.primaryId ? narrators.find((n) => n.id === s.primaryId) ?? null : null;
  const why = s?.mode !== "delegated" ? `${ch.name} isn't delegated.` : !narrator ? `Pick ${ch.name}'s narrator first.` : narrator.stage !== "active" || !narrator.active ? `${narrator.name} isn't confirmed yet: set their stage to Active narrator, and make sure they're active in Finance.` : null;
  const respaces = canSetEvery(ch);
  const { plan, videos } = respaces ? await respacePreview(ch.name, ACTIVATED_EVERY, committed) : { plan: [], videos: [] as StoredRecord[] };
  const to = new Map(plan.map((m) => [m.id, m.to]));
  return {
    ch, narrator: narrator?.name ?? "", ready: !why, why, respaces, every: everyFor(ch.name), activeAlready: Boolean(s?.activatedAt),
    rows: videos.map((r) => ({ record: r, to: to.get(r.id) ?? null, kept: committed(r) ? whyKept(r) : null })),
    waiting: videos.filter((r) => !committed(r)).length,
  };
}
export type ActivationPlan = Awaited<ReturnType<typeof activationPlan>>;

/** Back where the form was, with what happened (or why not) as the note on top. */
const goBack = (back: string, msg: string) => {
  const [path, hash] = back.split("#");
  return `${path}${path!.includes("?") ? "&" : "?"}msg=${encodeURIComponent(msg.slice(0, 300))}${hash ? `#${hash}` : ""}`;
};


export function registerNarration(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string; undo?: string } }>("/narration", async (request, reply) => {
    const now = new Date();
    const [s, settings, videos, counts, setup, narrators, review, pins, people, comment, paused] = await Promise.all([
      shell("narration"), listChannelNarration(), openStoriesVideos(), narrationCounts(), getSetup(), listNarrators(), toReview(), commentsToPin(dateIn(ORG_TZ)),
      pool.query("SELECT id, name FROM fin_people WHERE active ORDER BY name").then((r) => r.rows.map((x) => ({ id: Number(x.id), name: String(x.name) }))),
      getCommentTemplate(),
      pausedChannels().catch((err) => (console.error("[narration] reading paused channels failed:", err), new Map<string, Date>())),
    ]);
    const live = videos.filter((r) => !r.pausedAt);
    const delegated = new Set([...settings.values()].filter((x) => x.mode === "delegated").map((x) => x.channel));
    const channels: ChannelLine[] = narrationChannels().map((ch) => {
      const theirs = live.filter((r) => r.channel === ch.name && r.voOwner === "narrator");
      return {
        ch,
        setting: settings.get(ch.name) ?? null,
        every: everyFor(ch.name),
        open: theirs.length,
        late: theirs.filter((r) => r.voDue && r.voDue.getTime() < now.getTime() && r.voState !== "submitted").length,
        next: theirs.find((r) => r.voDue)?.voDue ?? null,
        kept: live.filter((r) => r.channel === ch.name && r.voOwner === "ash" && delegated.has(ch.name)).length,
        paused: paused.has(ch.name),
      };
    });
    return reply.type("text/html").send(
      renderNarration(s, {
        now, channels, counts, setup,
        vos: live.filter((r) => r.voOwner === "narrator"),
        kept: live.filter((r) => r.voOwner === "ash" && r.channel && delegated.has(r.channel)),
        msg: formText(request.query.msg).slice(0, 400),
        narrators, people, review, pins, comment, assignments: await assignmentsFor(live.filter((r) => r.voOwner === "narrator").map((r) => r.id)),
        undo: /^[0-9a-f-]{36}$/.test(formText(request.query.undo)) ? formText(request.query.undo) : undefined,
      }),
    );
  });

  // A channel's narration: Personal or Delegated. Delegating never takes a VO you've started.
  app.post<{ Body: { channel?: string; mode?: string } }>("/narration/channel", async (request, reply) => {
    const ch = narrationChannels().find((c) => c.id === formText(request.body?.channel));
    const mode = formText(request.body?.mode);
    if (!ch || (mode !== "personal" && mode !== "delegated")) return reply.redirect("/narration");
    const r = await setChannelMode(ch.name, mode);
    return reply.redirect(`/narration?msg=${encodeURIComponent(modeMessage(ch.name, mode, r))}`);
  });

  // One video against its channel: yours, a narrator's, or back to following the channel.
  app.post<{ Params: { id: string }; Body: { owner?: string; back?: string } }>("/narration/video/:id/owner", async (request, reply) => {
    const id = formId(request.params.id);
    const raw = formText(request.body?.owner);
    const override: Override | null | undefined = raw === "personal" || raw === "delegated" ? raw : raw === "channel" ? null : undefined;
    const back = localPath(request.body?.back, id ? `/r/${id}#narration` : "/narration");
    if (!id || override === undefined) return reply.redirect(back);
    const record = await getRecord(id);
    if (!record || record.status !== "open") return reply.redirect(back);
    await setOverride(id, override);
    return reply.redirect(back);
  });

  // The pinned comment's wording, for every narrated video.
  app.post<{ Body: { text?: string } }>("/narration/comment", async (request, reply) => {
    await saveCommentTemplate(typeof request.body?.text === "string" ? request.body.text : "");
    return reply.redirect(goBack("/narration#comment", "Pinned comment saved: every narrated video uses it."));
  });

  // ── narrators ──
  app.post<{ Body: { person?: string; name?: string } }>("/narration/narrators", async (request, reply) => {
    const id = await addNarrator({ personId: formId(request.body?.person), name: formText(request.body?.name) });
    return reply.redirect(id ? `/narration/narrators/${id}` : goBack("/narration#narrators", "Pick someone from Finance's People, or type a new name."));
  });
  // × in the Narrators list (after its confirm): off the narrators; their open VOs need one again.
  app.post<{ Params: { id: string } }>("/narration/narrators/:id/remove", async (request, reply) => {
    const id = formId(request.params.id);
    const r = id ? await removeNarrator(id) : null;
    const msg = !r
      ? "That person isn't a narrator any more."
      : `Removed ${r.name} as a narrator.${r.reopened ? ` ${r.reopened} VO${r.reopened === 1 ? " needs" : "s need"} a narrator again.` : ""}${r.channels.length ? ` ${r.channels.join(", ")} ${r.channels.length === 1 ? "has" : "have"} no narrator now where they were one.` : ""} They're still on Finance's People list.`;
    return reply.redirect(goBack("/narration#narrators", msg));
  });

  app.get<{ Params: { id: string }; Querystring: { msg?: string } }>("/narration/narrators/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const n = (await listNarrators()).find((x) => x.id === id);
    if (!n) return reply.redirect("/narration#narrators");
    const { rows } = await pool.query("SELECT record_id FROM vo_assignments WHERE narrator_id = $1 ORDER BY assigned_at DESC NULLS LAST LIMIT 200", [n.id]);
    const ids = rows.map((r) => Number(r.record_id));
    const [s, assignments, records] = await Promise.all([shell("narration"), assignmentsFor(ids), Promise.all(ids.map((rid) => getRecord(rid)))]);
    const vos = records.filter((r): r is NonNullable<typeof r> => Boolean(r) && r!.status !== "removed").map((record) => ({ record, a: assignments.get(record.id)! }));
    return reply.type("text/html").send(renderNarrator(s, n, vos, formText(request.query.msg).slice(0, 300)));
  });
  app.post<{ Params: { id: string }; Body: Record<string, string | undefined> }>("/narration/narrators/:id", async (request, reply) => {
    const id = formId(request.params.id);
    const b = request.body ?? {};
    const stage = NARRATOR_STAGES.find((x) => x === formText(b.stage)) as NarratorStage | undefined;
    const t = Number(formText(b.turnaround));
    if (!id || !stage) return reply.redirect("/narration#narrators");
    await saveNarratorProfile(id, {
      stage, contact: formText(b.contact), credit: formText(b.credit), availability: formText(b.availability),
      turnaroundDays: formText(b.turnaround) !== "" && Number.isInteger(t) && t >= TURNAROUND_BOUNDS.min && t <= TURNAROUND_BOUNDS.max ? t : null,
    });
    return reply.redirect(goBack(`/narration/narrators/${id}`, "Saved."));
  });

  // ── a channel's narrators, and activating them (Phase 3: its uploads move to every 4 days, with Undo) ──
  app.post<{ Body: { channel?: string; primary?: string; backup?: string } }>("/narration/channel/narrators", async (request, reply) => {
    const ch = narrationChannels().find((c) => c.id === formText(request.body?.channel));
    if (ch) await setChannelNarrators(ch.name, formId(request.body?.primary), formId(request.body?.backup));
    return reply.redirect(ch ? goBack("/narration", `${ch.name}'s narrators saved.`) : "/narration");
  });
  // Activating: a preview first (what's given out, what moves and what stays), then the POST that does it.
  app.get<{ Params: { id: string } }>("/narration/channel/:id/activate", async (request, reply) => {
    const ch = narrationChannels().find((c) => c.id === request.params.id);
    if (!ch) return reply.redirect("/narration");
    const [s, plan] = await Promise.all([shell("narration"), activationPlan(ch)]);
    return reply.type("text/html").send(renderActivation(s, plan));
  });
  app.post<{ Body: { channel?: string; on?: string; confirm?: string } }>("/narration/channel/activate", async (request, reply) => {
    const ch = narrationChannels().find((c) => c.id === formText(request.body?.channel));
    if (!ch) return reply.redirect("/narration");
    const on = formText(request.body?.on) === "1";
    // Activating changes a schedule: only from its preview, ticked.
    if (on && formText(request.body?.confirm) !== "1") return reply.redirect(`/narration/channel/${ch.id}/activate`);
    if (!on) {
      const r = await activateChannel(ch.name, false);
      return reply.redirect(goBack("/narration", r.ok ? `${ch.name} deactivated: its new VOs wait for a narrator again. Anything given out stays where it is.` : r.why ?? "Couldn't do that."));
    }
    const plan = await activationPlan(ch);
    if (!plan.ready) return reply.redirect(goBack("/narration", plan.why ?? "Couldn't activate it."));
    // The schedule first, so the VOs given out carry their new deadlines; only the waiting VOs move — committed work keeps its day.
    let undo = "";
    let moved = 0;
    if (plan.respaces) {
      await setChannelEvery(ch.id, ACTIVATED_EVERY);
      await loadChannelSettings();
      forgetPaces();
      await refreshOwnPaces();
      const res = await respaceChannel(ch.name, ACTIVATED_EVERY, committed).catch((err) => (console.error("[narration] respacing failed:", err), null));
      if (res?.moved) {
        moved = res.moved;
        undo = keepUndo(res.snaps, `${ch.name} respaced to every ${ACTIVATED_EVERY} days`);
      }
      forgetGaps();
    }
    const r = await activateChannel(ch.name, true);
    if (!r.ok) return reply.redirect(goBack("/narration", r.why ?? "Couldn't activate it."));
    const msg = `${ch.name} activated: its waiting VOs went to ${plan.narrator}, and it posts every ${ACTIVATED_EVERY} days${moved ? ` — ${moved} upcoming upload${moved === 1 ? "" : "s"} moved, their VO and script deadlines with them; committed work kept its days` : ""}.`;
    return reply.redirect(`/narration?msg=${encodeURIComponent(msg)}${undo ? `&undo=${undo}` : ""}`);
  });

  // ── a narrator's VO, step by step ──
  const voStep = (path: string, run: (id: number, b: Record<string, string | undefined>) => Promise<{ ok: boolean; why?: string; note?: string }>) =>
    app.post<{ Params: { id: string }; Body: Record<string, string | undefined> }>(`/narration/video/:id/${path}`, async (request, reply) => {
      const id = formId(request.params.id);
      const b = request.body ?? {};
      const back = localPath(b.back, id ? `/r/${id}#narration` : "/narration");
      if (!id) return reply.redirect(back);
      const r = await run(id, b);
      forgetGaps();
      return reply.redirect(goBack(back, r.ok ? `${r.note ?? "Done"}.` : r.why ?? "Couldn't do that."));
    });
  voStep("assign", (id, b) => assignVo(id, formId(b.narrator), { trial: formText(b.trial) === "1" }));
  voStep("script", (id, b) => approveScript(id, formText(b.on) !== "0"));
  voStep("submit", (id, b) => submitVo(id, safeUrl(formText(b.url).slice(0, 500)) || null));
  voStep("revisions", (id, b) => requestRevisions(id, formText(b.notes)));
  voStep("approve", (id, b) => {
    const raw = formText(b.amount);
    const cents = raw ? parseMoney(raw) : null;
    if (raw && cents === null) return Promise.resolve({ ok: false, why: "That amount didn't read — try 25 or 25.50." });
    return approveVo(id, cents);
  });
  voStep("unapprove", (id) => unapproveVo(id));
  voStep("reassign", (id, b) => {
    const to = formId(b.narrator);
    return to ? changeNarrator(id, to) : Promise.resolve({ ok: false, why: "Pick who recorded it." });
  });
  voStep("pinned", async (id, b) => (await setCommentPinned(id, formText(b.on) !== "0"), { ok: true, note: formText(b.on) !== "0" ? "Marked pinned" : "Unmarked" }));

  // The set-up: a preview that changes nothing, then one POST that does it.
  app.get<{ Querystring: { piece?: string; doom?: string } }>("/narration/setup", async (request, reply) => {
    const pieceId = CHANNELS.some((c) => c.id === formText(request.query.piece)) ? formText(request.query.piece) : null;
    const doomId = formId(request.query.doom);
    const [s, p] = await Promise.all([shell("narration"), previewSetup({ pieceId, doomId })]);
    return reply.type("text/html").send(renderSetup(s, p, new Date(), { pieceId, doomId }));
  });
  app.post<{ Body: { piece?: string; doom?: string; handoff?: string | string[] } }>("/narration/setup", async (request, reply) => {
    const pieceId = CHANNELS.some((c) => c.id === formText(request.body?.piece)) ? formText(request.body?.piece) : null;
    const doomId = formId(request.body?.doom);
    const raw = request.body?.handoff;
    const handOff = new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0));
    await applySetup({ pieceId, doomId, handOff });
    forgetGaps();
    return reply.redirect("/narration");
  });
  app.post("/narration/setup/dismiss", async (_request, reply) => {
    await dismissSetup();
    return reply.redirect("/narration");
  });
}
