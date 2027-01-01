/**
 * Channel reset: one channel's preview (a GET, changes nothing), applying it
 * and its Undo (POSTs). See web/channelreset.ts for how the plan is made.
 */
import { voApproved, voStage } from "../../narration/status.js";
import type { FastifyInstance } from "fastify";
import { CHANNELS } from "../../catalog.js";
import { channelUpcoming, clearResetUndo, getResetUndo, lastUploadDay, moveAir, restoreMoves, saveResetUndo, snapshotMoves, type StoredRecord } from "../../db/records.js";
import { inTransaction } from "../../db/pool.js";
import { hasDatabase } from "../../config.js";
import { DEADLINE_TIME, ORG_TZ, dateIn, instantIn, shiftDate, usDate } from "../../parse/derive.js";
import { CHANNEL_RESET_BOUNDS, type ResetVideo, currentOrder, orderOf, planChannelReset, readyFirst } from "../channelreset.js";
import { voFor } from "../moves.js";
import { displayTitle } from "../page.js";
import { formText, safeDate } from "../http.js";
import { forgetGaps, refreshOwnPaces, shell } from "../shell.js";
import { everyFor } from "../targets.js";
import { scriptFor } from "../scriptindex.js";
import { renderChannelReset, type ResetExtra } from "../pages/channelreset.js";

/** Undo stays offered this long after a reset. */
const UNDO_HOURS = 24;
const undoKey = (channel: string) => `channel_reset_undo:${channel}` as const;

/** How far along a video is: its VO in, its VO to record, or no script yet. */
function readiness(r: StoredRecord): ResetVideo["ready"] {
  // Ready to cut = an approved deliverable (narration/status.ts); a submitted VO awaiting approval isn't yet.
  if (voApproved(voStage(r))) return "cut";
  if (r.noScriptAt || !scriptFor({ id: r.id, code: r.code, title: r.title })) return "script";
  return "vo";
}

const ids = (v: unknown): number[] => formText(v).split(",").map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 400);

/** The form's choices, checked: start within a year, every N within bounds, the order and who's left out. */
function choicesOf(q: Record<string, unknown>, today: string, defaults: { start: string; every: number }) {
  const start = safeDate(formText(q.start));
  const n = Number(formText(q.every));
  const { min, max } = CHANNEL_RESET_BOUNDS.every;
  return {
    start: start && start >= today && start <= shiftDate(today, CHANNEL_RESET_BOUNDS.startDays) ? start : defaults.start,
    every: Number.isInteger(n) && n >= min && n <= max ? n : defaults.every,
    order: ids(q.order),
    left: new Set(ids(q.left)),
    sort: formText(q.sort) === "ready" ? "ready" as const : formText(q.sort) === "current" ? "current" as const : null,
    rush: formText(q.rush) === "1",
  };
}

async function makePlan(channel: string, q: Record<string, unknown>) {
  await refreshOwnPaces();
  const today = dateIn(ORG_TZ);
  const [records, lastUp] = await Promise.all([channelUpcoming(channel), lastUploadDay(channel, today)]);
  const every = everyFor(channel) ?? 4;
  const videos: ResetVideo[] = records.map((r) => ({ id: r.id, label: r.code ? `${r.code} · ${displayTitle(r)}` : displayTitle(r), air: r.airDate, ready: readiness(r) }));
  // Start where the channel's next upload is due: its frequency after its last one, never before today.
  const next = lastUp ? shiftDate(lastUp, every) : currentOrder(videos).find((v) => v.air && v.air >= today)?.air ?? shiftDate(today, 1);
  const c = choicesOf(q, today, { start: next < today ? today : next, every });
  const ordered = c.sort === "ready" ? readyFirst(videos) : c.sort === "current" ? currentOrder(videos) : orderOf(videos, c.order);
  const plan = planChannelReset({ today, start: c.start, every: c.every, videos: ordered, left: c.left, readiness: !c.rush, lastUp });
  const extra = new Map<number, ResetExtra>(records.map((r) => [r.id, { narrator: r.voNarrator ?? null, voState: r.voState ?? null, owner: r.voOwner ?? null }]));
  return { today, lastUp, every, choices: c, plan, extra };
}

export function registerChannelReset(app: FastifyInstance): void {
  app.get<{ Params: { name: string }; Querystring: Record<string, string> }>("/channel/:name/reset", async (request, reply) => {
    const name = decodeURIComponent(request.params.name);
    const known = CHANNELS.find((c) => c.name === name);
    const s = await shell(known?.category ?? "calendar");
    if (!known || !hasDatabase) return reply.code(404).type("text/html").send(renderChannelReset(s, name, null));
    const [made, undo] = await Promise.all([makePlan(name, request.query), getResetUndo(undoKey(name))]);
    const undoOpen = undo && Date.now() - undo.at.getTime() < UNDO_HOURS * 3_600_000 ? undo : null;
    return reply.type("text/html").send(renderChannelReset(s, name, {
      ...made,
      undo: undoOpen ? { at: undoOpen.at, text: undoOpen.text } : null,
      done: formText(request.query.done).slice(0, 300),
      undone: request.query.undone === "1",
    }));
  });

  app.post<{ Params: { name: string }; Body: Record<string, string> }>("/channel/:name/reset", async (request, reply) => {
    const name = decodeURIComponent(request.params.name);
    const base = `/channel/${encodeURIComponent(name)}/reset`;
    if (!CHANNELS.some((c) => c.name === name) || !hasDatabase) return reply.redirect("/calendar");
    const { plan, today, choices } = await makePlan(name, request.body ?? {});
    const keep = new URLSearchParams({ start: choices.start, every: String(choices.every), order: plan.rows.map((r) => r.id).join(","), left: [...choices.left].join(","), ...(choices.rush ? { rush: "1" } : {}) });
    if (request.body?.confirm !== "1") return reply.redirect(`${base}?${keep}`);
    const moves = plan.rows.filter((r) => !r.left && r.to && r.to !== r.air);
    if (!moves.length) return reply.redirect(`${base}?${keep}`);
    const snaps = await snapshotMoves(moves.map((m) => m.id));
    // A VO its new day leaves less than the usual buffer for is due today, not on a day already gone.
    const dueToday = instantIn(today, DEADLINE_TIME, ORG_TZ)!;
    await inTransaction(async (db) => {
      for (const m of moves) {
        const vo = voFor(m.to);
        await moveAir(m.id, m.to, vo && vo < dueToday ? dueToday : vo, db, m.shift ?? 0);
      }
    });
    const text = `${moves.length} upload${moves.length === 1 ? "" : "s"} on ${name} reset to every ${choices.every} day${choices.every === 1 ? "" : "s"} from ${plan.first ? usDate(plan.first) : "today"}, in your order; their VO and script deadlines moved with them.`;
    await saveResetUndo(snaps, text, undoKey(name));
    forgetGaps();
    console.log(`[channel reset] ${text}`);
    return reply.redirect(`${base}?${keep}&done=${encodeURIComponent(text)}`);
  });

  app.post<{ Params: { name: string } }>("/channel/:name/reset/undo", async (request, reply) => {
    const name = decodeURIComponent(request.params.name);
    if (!CHANNELS.some((c) => c.name === name) || !hasDatabase) return reply.redirect("/calendar");
    const undo = await getResetUndo(undoKey(name));
    if (undo && Date.now() - undo.at.getTime() < UNDO_HOURS * 3_600_000) {
      await restoreMoves(undo.snaps);
      forgetGaps();
      console.log(`[channel reset] undone: ${undo.text}`);
    }
    await clearResetUndo(undoKey(name));
    return reply.redirect(`/channel/${encodeURIComponent(name)}/reset?undone=1`);
  });
}
