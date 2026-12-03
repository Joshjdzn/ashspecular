/**
 * Narration: the page, each channel's setting, one video's override, and the
 * one-time set-up (a preview first, nothing changed until it's confirmed).
 */
import type { FastifyInstance } from "fastify";
import { CHANNELS } from "../../catalog.js";
import { openStoriesVideos, getRecord } from "../../db/records.js";
import { applySetup, dismissSetup, getSetup, listChannelNarration, narrationCounts, previewSetup, setChannelMode, setOverride } from "../../db/narration.js";
import { narrationChannels, type Override } from "../../narration/rules.js";
import { formId, formText, localPath } from "../http.js";
import { modeMessage, renderNarration, renderSetup, type ChannelLine } from "../pages/narration.js";
import { forgetGaps, shell } from "../shell.js";
import { everyFor } from "../targets.js";


export function registerNarration(app: FastifyInstance): void {
  app.get<{ Querystring: { msg?: string } }>("/narration", async (request, reply) => {
    const now = new Date();
    const [s, settings, videos, counts, setup] = await Promise.all([shell("narration"), listChannelNarration(), openStoriesVideos(), narrationCounts(), getSetup()]);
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
      };
    });
    return reply.type("text/html").send(
      renderNarration(s, {
        now, channels, counts, setup,
        vos: live.filter((r) => r.voOwner === "narrator"),
        kept: live.filter((r) => r.voOwner === "ash" && r.channel && delegated.has(r.channel)),
        msg: formText(request.query.msg).slice(0, 400),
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
