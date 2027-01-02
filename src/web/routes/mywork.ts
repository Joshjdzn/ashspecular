/**
 * Ash's own work: My Day and its switches, the timers, the VO Queue and
 * recording mode, and Forgotten work.
 */
import { productionView } from "../productiondata.js";
import { type QueueItem, type Slot, assignDue } from "../production.js";
import { LOG_RANGES, type LogRange, type LoggedEntry, MYDAY_GROUPS, dayLoads, doAhead, isRequired, isVo, logByDay, logDays, nextDays, projectBatches, remaining, repeatToday, shownTypes, typeOf, voQueue, whatNext, workdayOf } from "../work.js";
import { ORG_TZ, dateIn, instantIn, shiftDate } from "../../parse/derive.js";
import { type StoredRecord, getRecord, setStatus, setVoWorkDay } from "../../db/records.js";
import { clearTime, forgetUntracked, getDayEnd, loggedBetween, minutesSince, runningTimer, setDayEnd, startTaskTimer, startTimer, stopTimer } from "../../db/timers.js";
import { hasDatabase } from "../../config.js";
import { formText, localPath } from "../http.js";
import { inboxFor } from "./inbox.js";
import { renderForgotten, renderMyDay, renderRecording, renderVoQueue } from "../pages/mywork.js";
import { titleOnDay } from "../page.js";
import { repeatTask, setTaskStatus } from "../../db/tasks.js";
import { openMyDayBatches } from "../../jobs/batches.js";
import { loadWork, shell } from "../shell.js";
import { listNarrators, narrationCounts, toReview } from "../../db/narration.js";
import type { FastifyInstance } from "fastify";

// ── My Day, timers, the VO Queue, recording mode, forgotten work ──────

/** Time logged over a range, each stretch labelled with its kind of work. */
async function timeLog(range: LogRange, today: string, shown?: Set<string>) {
  const days = logDays(range, today);
  const from = instantIn(days[0]!, "00:00", ORG_TZ)!;
  const to = instantIn(shiftDate(days[days.length - 1]!, 1), "00:00", ORG_TZ)!;
  const rows = hasDatabase ? await loggedBetween(from, to).catch(() => []) : [];
  const entries: LoggedEntry[] = [];
  for (const r of rows) {
    const type = r.taskId ? "task" : typeOf({ kind: r.kind, batchNo: r.batchNo, channel: r.channel, category: r.category, status: r.status, voOwner: r.voOwner, voState: r.voState } as StoredRecord);
    if (!type || (shown && !shown.has(type))) continue;
    const title = r.batchNo && r.channel ? r.channel : r.title ?? r.code ?? "(untitled)";
    entries.push({ start: r.start, end: r.end, type, title });
  }
  return logByDay(entries, days);
}

/** The batches just removed with × (one, or a whole group), for its note with Undo (only those still removed). */
async function removedNote(raw: string | undefined): Promise<{ ids: number[]; title: string } | null> {
  const ids = idsOf(raw);
  if (!hasDatabase || !ids.length) return null;
  const records = (await Promise.all(ids.map((id) => getRecord(id).catch(() => null)))).filter((r): r is StoredRecord => r?.status === "removed" && Boolean(r.batchNo));
  if (!records.length) return null;
  return { ids: records.map((r) => r.id), title: records.length === 1 ? titleOnDay(records[0]!) : `${records.length} batches` };
}

/** Record ids from a form or address: "12" or "12,13,14" (at most 60). */
const idsOf = (raw: unknown) =>
  [...new Set(String(raw ?? "").split(",").map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 60);

// My Day's switches, kept in this browser: which kinds of work show, and batches as one row each upload.
const keepYear = { path: "/", sameSite: "lax" as const, httpOnly: true, maxAge: 60 * 60 * 24 * 365 };

/** A batch group's key as kept in the explode cookie: its kind and day ("bits-20261107"). */
const GROUP_KEY = /^(bits|reading)-\d{8}$/;
const explodedGroups = (raw: string | undefined) => (raw ?? "").split(".").filter((k) => GROUP_KEY.test(k));

/**
 * What's to assign today, from the production plan (the dashboard's): each
 * upload past its recommended assign-by day, and each narrator VO with nobody
 * on it past the day it has to be given out, and each video whose VO is in
 * and that needs an editor. They're in My Day by themselves
 * until they're done; What should I do next weighs the uploads against the work.
 */
async function toAssignNow(now: Date): Promise<{ slots: Slot[]; due: QueueItem[]; editors: string[] }> {
  const v = await productionView(now).catch((err) => (console.error("[production] plan failed:", err), null));
  const queue = v?.plan.queue ?? [];
  const slots = queue.filter((q): q is Slot => q.kind === "slot");
  const due = queue.filter((q) => (q.kind === "slot" ? assignDue(q) : q.kind === "edit" ? q.voIn || q.health === "overdue" || q.health === "now" : q.issues.includes("Needs a narrator") && (q.health === "overdue" || q.health === "now")));
  return { slots, due, editors: v?.editors ?? [] };
}

/** Set while a recording session is on (a session cookie: it ends with the browser). */
const REC_SESSION = "rec_session";

export function registerMyWork(app: FastifyInstance): void {
  // ×: a daily batch, or a whole group of them (`id` a list), taken off the day (they go to Removed, where Restore puts them back).
  app.post<{ Body: { id?: string; back?: string } }>("/my-day/remove", async (request, reply) => {
    const back = localPath(request.body?.back, "/my-day");
    const removed: number[] = [];
    if (hasDatabase) {
      const running = await runningTimer();
      for (const id of idsOf(request.body?.id)) {
        const record = await getRecord(id);
        if (!record?.batchNo || record.status !== "open") continue;
        if (running?.recordId === id) await stopTimer();
        await setStatus(id, "removed");
        removed.push(id);
      }
    }
    return reply.redirect(removed.length ? `${back}${back.includes("?") ? "&" : "?"}removed=${removed.join(",")}` : back);
  });
  // Undo for ×: the batches back on the day.
  app.post<{ Body: { ids?: string } }>("/my-day/restore", async (request, reply) => {
    for (const id of hasDatabase ? idsOf(request.body?.ids) : []) {
      const record = await getRecord(id);
      if (record?.batchNo && record.status === "removed") await setStatus(id, "open");
    }
    return reply.redirect("/my-day");
  });

  app.get<{ Querystring: { next?: string; budget?: string; log?: string; removed?: string } }>("/my-day", async (request, reply) => {
    const now = new Date();
    // The day My Day is on: it turns over when Ash presses End my day, not at midnight.
    const ended = hasDatabase ? await getDayEnd() : null;
    const workday = workdayOf(now, ended);
    const today = workday.day;
    const [s, loaded, tracked, narration, review, assigning, narrators] = await Promise.all([
      shell("myday"), loadWork(now, { today, since: workday.startedAt }), hasDatabase ? minutesSince(workday.startedAt) : Promise.resolve(0),
      hasDatabase ? narrationCounts().catch(() => null) : Promise.resolve(null),
      hasDatabase ? toReview().catch((err) => (console.error("[my day] couldn't read the VOs to review:", err), [])) : Promise.resolve([]),
      toAssignNow(now),
      hasDatabase ? listNarrators().catch((err) => (console.error("[my day] couldn't read the narrators:", err), [])) : Promise.resolve([]),
    ]);
    const days = nextDays(7, now, today);
    const offs = new Set(s.daysOff ?? []);
    // The category switches: only the kinds of work left on count anywhere on the page.
    const hidden = (request.cookies.myday_hide ?? "").split(".").filter((g) => MYDAY_GROUPS.some((x) => x.id === g));
    const shown = shownTypes(hidden);
    const exploded = explodedGroups(request.cookies.myday_explode);
    const logRange: LogRange = LOG_RANGES.find((r) => r.id === request.query.log)?.id ?? "week";
    const work = { ...loaded, items: loaded.items.filter((i) => shown.has(i.type)), doneItems: loaded.doneItems.filter((i) => shown.has(i.type)) };
    const projected = projectBatches(days.slice(1), work.open, { paused: new Set(work.paused.keys()), daysOff: offs }).filter((i) => shown.has(i.type));
    const all = [...work.items, ...projected];
    const budget = [15, 30, 60, 120].includes(Number(request.query.budget)) ? Number(request.query.budget) : null;
    const asked = request.query.next !== undefined;
    // A narrator's submission waits on Ash now, past midnight too: it's in To review, never Do ahead.
    const reviewing = (i: (typeof work.items)[number]) => i.type === "narration" && i.record?.status === "open";
    const required = work.items.filter((i) => isRequired(i, today) || reviewing(i)).sort((a, b) => (a.due?.getTime() ?? Infinity) - (b.due?.getTime() ?? Infinity));
    const vos = work.items.filter((i) => isVo(i.type));
    const inbox = await inboxFor(request).catch((err) => (console.error("[my day] inbox failed:", err), { shown: [], hidden: 0 }));
    return reply.type("text/html").send(
      renderMyDay(s, {
        now, today, needsYou: { items: inbox.shown.slice(0, 3), total: inbox.shown.length }, workday, lastEnd: ended, required, removed: await removedNote(request.query.removed),
        // Still on the day before past midnight: the next day's batches (opened by the clock) wait for End my day.
        ahead: doAhead(work.items.filter((i) => !reviewing(i) && !(workday.carried && i.record?.batchNo && i.airDate && i.airDate > today)), now, 10, today),
        done: work.doneItems,
        loads: dayLoads(all, days, today), trackedToday: tracked, running: work.timer,
        focus: asked ? whatNext(work.items, now, budget, today, assigning.slots) : null, budget, asked,
        toAssign: assigning.due, narrators, editors: assigning.editors,
        voLeft: { n: vos.length, minutes: vos.reduce((n, i) => n + remaining(i), 0) },
        hidden, exploded, narration, review: shown.has("narration") ? review : [],
        log: { range: logRange, days: await timeLog(logRange, workday.calendar, shown), daysOff: s.daysOff ?? [] },
      }),
    );
  });
  app.post<{ Body: { show?: string | string[] } }>("/my-day/show", async (request, reply) => {
    const raw = request.body?.show;
    const show = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const hide = MYDAY_GROUPS.map((g) => g.id).filter((g) => !show.includes(g));
    reply.setCookie("myday_hide", hide.join("."), keepYear);
    return reply.redirect("/my-day");
  });
  // End my day: My Day moves on to the next day now, however late (or early) it is.
  app.post("/my-day/end", async (_request, reply) => {
    const now = new Date();
    const ended = await getDayEnd();
    const w = workdayOf(now, ended);
    // A day not begun yet can't be ended: once today's ended, tomorrow waits for tomorrow.
    if (!w.ahead) {
      await setDayEnd({ day: w.day, at: now, prev: ended ? { day: ended.day, at: ended.at } : null });
      // The next day's batches, now rather than at their opening time, so My Day has them.
      await openMyDayBatches(now).catch((err) => console.error("[my day] couldn't open the next day's batches:", err));
    }
    return reply.redirect("/my-day");
  });
  app.post("/my-day/end/undo", async (_request, reply) => {
    const ended = await getDayEnd();
    if (ended) await setDayEnd(ended.prev ? { ...ended.prev, prev: null } : null);
    return reply.redirect("/my-day");
  });
  // Getting ahead on VOs: one added to today's list (or taken back off it), or the next few from Do ahead.
  app.post<{ Body: { id?: string; off?: string; back?: string } }>("/my-day/ahead", async (request, reply) => {
    const id = Number(request.body?.id);
    if (hasDatabase && Number.isSafeInteger(id) && id > 0) {
      const day = workdayOf(new Date(), await getDayEnd()).day;
      await setVoWorkDay(id, request.body?.off === "1" ? null : day);
    }
    return reply.redirect(localPath(request.body?.back, "/my-day"));
  });
  app.post<{ Body: { n?: string } }>("/my-day/ahead-vos", async (request, reply) => {
    const n = [1, 3, 5].includes(Number(request.body?.n)) ? Number(request.body?.n) : 1;
    if (hasDatabase) {
      const now = new Date();
      const w = workdayOf(now, await getDayEnd());
      const work = await loadWork(now, { today: w.day, since: w.startedAt });
      // The same order Do ahead shows them in: the soonest due first.
      const next = doAhead(work.items.filter((i) => isVo(i.type)), now, n, w.day);
      for (const i of next) await setVoWorkDay(i.id!, w.day);
    }
    return reply.redirect("/my-day");
  });

  // One batch group (a kind and a day) ungrouped into rows, or grouped again.
  app.post<{ Body: { on?: string; group?: string } }>("/my-day/explode", async (request, reply) => {
    const group = formText(request.body?.group);
    const keys = explodedGroups(request.cookies.myday_explode).filter((k) => k !== group);
    if (GROUP_KEY.test(group) && request.body?.on === "1") keys.push(group);
    // Days gone by drop off, and the cookie stays small.
    const since = shiftDate(dateIn(ORG_TZ), -2).replace(/-/g, "");
    reply.setCookie("myday_explode", keys.filter((k) => k.slice(-8) >= since).slice(-30).join("."), keepYear);
    return reply.redirect("/my-day");
  });
  // Clear the time tracked on a piece that's already done — someone else did it.
  app.post<{ Body: { id?: string; kind?: string; back?: string } }>("/timer/clear", async (request, reply) => {
    const id = Number(request.body?.id);
    if (hasDatabase && id) await clearTime(request.body?.kind === "task" ? { taskId: id } : { recordId: id });
    return reply.redirect(localPath(request.body?.back, "/my-day"));
  });

  app.post<{ Body: { id?: string; kind?: string; back?: string } }>("/timer/start", async (request, reply) => {
    const id = Number(request.body?.id);
    if (hasDatabase && id) await forgetUntracked(`${request.body?.kind === "task" ? "t" : "r"}${id}`);
    if (hasDatabase && id) await (request.body?.kind === "task" ? startTaskTimer(id) : startTimer(id));
    return reply.redirect(localPath(request.body?.back, "/my-day"));
  });
  app.post<{ Body: { back?: string } }>("/timer/stop", async (request, reply) => {
    if (hasDatabase) await stopTimer();
    return reply.redirect(localPath(request.body?.back, "/my-day"));
  });
  // Done: the timer stops and the work is cleared.
  app.post<{ Body: { id?: string; kind?: string; back?: string; notime?: string } }>("/timer/done", async (request, reply) => {
    const id = Number(request.body?.id);
    // Done with no time: someone else did it, so nothing tracked on it counts as yours.
    if (hasDatabase && id && request.body?.notime === "1") await clearTime(request.body?.kind === "task" ? { taskId: id } : { recordId: id });
    if (hasDatabase && id && request.body?.kind === "task") {
      // Clearing a task stops its timer too; a repeating one opens its next.
      await setTaskStatus(id, true);
      await repeatTask(id, repeatToday(workdayOf(new Date(), await getDayEnd())));
    } else if (hasDatabase && id) {
      // A narrator's VO is finished by approving it, on its own page, never by ✓.
      if ((await getRecord(id))?.voOwner === "narrator") return reply.redirect(`/r/${id}#narration`);
      const running = await runningTimer();
      if (running?.recordId === id) await stopTimer();
      await setStatus(id, "done");
    }
    return reply.redirect(localPath(request.body?.back, "/my-day"));
  });

  app.get("/vo", async (_request, reply) => {
    const now = new Date();
    const [s, work] = await Promise.all([shell("vo"), loadWork(now)]);
    return reply.type("text/html").send(renderVoQueue(s, { now, queue: voQueue(work.items, now), running: work.timer }));
  });

  // Recording mode: the first VO not skipped. Opening it changes nothing. The
  // owner starts a recording SESSION deliberately (POST /vo/record/session);
  // within a session each VO's timer starts as soon as it's shown (by a POST
  // from the page), so ordinary recording needs no extra clicks — but a
  // visit, reload, prefetch or crawler outside a session never starts one.
  app.get<{ Querystring: { skip?: string; started?: string } }>("/vo/record", async (request, reply) => {
    const now = new Date();
    const skipped = (request.query.skip ?? "").split(",").map(Number).filter((n) => n > 0);
    const [s, work] = await Promise.all([shell("vo"), loadWork(now)]);
    const queue = voQueue(work.items, now);
    const left = queue.filter((i) => !skipped.includes(i.id!));
    const current = left[0] ?? null;
    const running = current?.id && work.timer?.recordId === current.id ? work.timer : null;
    const inSession = request.cookies[REC_SESSION] === "1";
    return reply.type("text/html").send(
      renderRecording(s, {
        now, current, position: current ? queue.indexOf(current) + 1 : 0, total: queue.length,
        next: left.slice(1, 4), running, skipped, brief: current?.record?.brief ?? null,
        // Start it on arrival, once: back here with started=<id> and still not running means it didn't take.
        autoStart: hasDatabase && inSession && Boolean(current?.id) && !running && request.query.started !== String(current?.id),
        inSession,
      }),
    );
  });
  // Start a recording session: from now, each VO shown starts its own timer; ends with the browser session or End session.
  app.post("/vo/record/session", async (request, reply) => {
    reply.setCookie(REC_SESSION, "1", { path: "/vo", httpOnly: true, sameSite: "lax", secure: request.protocol === "https" });
    return reply.redirect("/vo/record");
  });
  app.post("/vo/record/end", async (_request, reply) => {
    if (hasDatabase) await stopTimer();
    reply.clearCookie(REC_SESSION, { path: "/vo" });
    return reply.redirect("/vo");
  });
  app.post<{ Body: { id?: string; skip?: string } }>("/vo/record/done", async (request, reply) => {
    const id = Number(request.body?.id);
    if (hasDatabase && id && (await getRecord(id))?.voOwner !== "narrator") {
      await stopTimer();
      await setStatus(id, "done");
    }
    const skip = (request.body?.skip ?? "").replace(/[^0-9,]/g, "");
    return reply.redirect(`/vo/record${skip ? `?skip=${skip}` : ""}`);
  });

  app.get("/forgotten", async (_request, reply) => {
    const [s, work] = await Promise.all([shell("forgotten"), loadWork()]);
    return reply.type("text/html").send(renderForgotten(s, { gaps: s.gaps ?? [], flags: work.forgotten }));
  });
}
