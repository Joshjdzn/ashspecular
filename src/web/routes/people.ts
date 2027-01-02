/**
 * Team & workload (/people), the Shorts reserve (/production/shorts) and
 * production policies (/settings/policies). Permissions come from
 * ROUTE_RULES (people.view / people.manage, production.*, settings.manage).
 */
import type { FastifyInstance } from "fastify";
import { CATEGORY_IDS, CHANNELS } from "../../catalog.js";
import { hasDatabase } from "../../config.js";
import { addPolicy, addShort, addWindow, endPolicy, listShorts, loadPeople, loadPolicies, loadWindows, loadWork, removeWindow, setShortState, shortsReserveFacts, ownerDaysOff } from "../../db/people.js";
import { ORG_TZ, dateIn, shiftDate } from "../../parse/derive.js";
import { editingDeadlines, deadlineFor, resolvePolicy, type PolicyRow } from "../../production/policy.js";
import { personCapacityOf } from "../../production/schedule.js";
import { formId, formText, safeDate } from "../http.js";
import { findConflicts, suggestMatches, workload } from "../people.js";
import { activePeople, aliasRows, decideAlias, undecideAlias, unknownChannelNames } from "../../db/identity.js";
import { renderPeople, renderPolicies, renderReconcile, renderShorts } from "../pages/people.js";
import { shell } from "../shell.js";
import { createBatch, dailyCapacity, listBatches, setBatchState, setPersonCapacity, setShortBatch, teamDirectory } from "../../db/deliverables.js";
import { channelScope, seesChannel } from "../../auth/scope.js";
import { SHORT_STATES, reserve } from "../shorts.js";

const channelNames = () => CHANNELS.map((c) => c.name);
const to = (path: string, msg: string) => `${path}?msg=${encodeURIComponent(msg)}`;

export function registerPeople(app: FastifyInstance): void {
  // Who's who (§8): names typed on the board → people, linked only when someone decides. Studio-wide only (it lists every editor name).
  app.get<{ Querystring: { msg?: string } }>("/people/reconcile", async (request, reply) => {
    if (request.principal && request.principal.channels !== null) return reply.code(403).type("text/html").send("This page covers the whole studio.");
    const s = await shell("people");
    const [rows, people, channels] = hasDatabase ? await Promise.all([aliasRows(), activePeople(), unknownChannelNames()]) : [[], [], []];
    const label = new Map(people.map((p) => [p.id, p.label]));
    return reply.type("text/html").send(renderReconcile(s, {
      rows: rows.map((r) => ({ ...r, ...suggestMatches(r.alias, people), personLabel: r.personId ? label.get(r.personId) ?? null : null })),
      people, channels,
      canManage: request.principal?.permissions.has("people.manage") ?? true,
      msg: request.query.msg ? formText(request.query.msg).slice(0, 200) : undefined,
    }));
  });
  app.post<{ Body: { alias?: string; person?: string } }>("/people/reconcile/decide", async (request, reply) => {
    if (request.principal && request.principal.channels !== null) return reply.code(403).send();
    const alias = formText(request.body?.alias).slice(0, 200);
    const person = request.body?.person === "none" ? null : formId(request.body?.person);
    if (!alias || (person === null && request.body?.person !== "none")) return reply.redirect(to("/people/reconcile", "Choose who it is, or \"Not someone on the team\"."));
    if (person !== null && !(await activePeople()).some((p) => p.id === person)) return reply.redirect(to("/people/reconcile", "That person isn't on the team list."));
    await decideAlias(alias, "editor", person, request.principal?.label ?? "board");
    return reply.redirect(to("/people/reconcile", `${alias}: saved. Undo it under Decided if that's wrong.`));
  });
  app.post<{ Body: { alias?: string } }>("/people/reconcile/reopen", async (request, reply) => {
    if (request.principal && request.principal.channels !== null) return reply.code(403).send();
    const alias = formText(request.body?.alias).slice(0, 200);
    if (alias) await undecideAlias(alias, "editor", request.principal?.label ?? "board");
    return reply.redirect(to("/people/reconcile", `${alias}: back in the list to match.`));
  });

  app.get<{ Querystring: { msg?: string } }>("/people", async (request, reply) => {
    const today = dateIn(ORG_TZ);
    const s = await shell("people");
    const [{ people, directory }, windows, items, off] = hasDatabase
      ? await Promise.all([loadPeople(), loadWindows(shiftDate(today, -1)), loadWork(today), ownerDaysOff(today)])
      : [{ people: [], directory: [] }, [], [], new Set<string>()];
    const scope = channelScope(request.principal);
    const visible = items.filter((i) => seesChannel(scope, i.channel));
    // A channel-limited manager sees only the people with work on their channels, and only those people's windows.
    const shownPeople = scope.kind === "all" ? people : people.filter((p) => visible.some((i) => i.who === p.who));
    const shownWindows = scope.kind === "all" ? windows : windows.filter((w) => shownPeople.some((p) => p.who === w.who));
    const upcoming = visible.filter((i) => i.due >= today);
    return reply.type("text/html").send(renderPeople(s, {
      today,
      loads: workload(shownPeople, visible, shownWindows, today, shiftDate(today, 7), shiftDate(today, 14)),
      conflicts: findConflicts(upcoming, shownWindows, scope.kind === "all" ? off : new Set<string>()),
      windows: shownWindows,
      directory: scope.kind === "all" ? directory : [],
      ...(scope.kind === "all" && hasDatabase ? { capacities: await teamDirectory({ kind: "all" }), studioCapacity: await dailyCapacity() } : {}),
      canManage: request.principal?.permissions.has("people.manage") ?? true,
      msg: request.query.msg ? formText(request.query.msg) : undefined,
    }));
  });

  // A person's own capacity and whether they take new work (S03 §14/§16). Studio-wide managers only.
  app.post<{ Params: { id: string }; Body: { capacity?: string; accepting?: string } }>("/people/:id/capacity", async (request, reply) => {
    if (request.principal && request.principal.channels !== null) return reply.code(403).send();
    const id = formId(request.params.id);
    const capacity = personCapacityOf(String(request.body?.capacity ?? "").slice(0, 10));
    if (!id || capacity === undefined) return reply.redirect(to("/people", "Capacity is ½ to 10 units a day, in halves, or empty for the studio's."));
    const ok = await setPersonCapacity(id, capacity, request.body?.accepting === "1", request.principal?.label ?? "board");
    return reply.redirect(to("/people", ok ? "Capacity saved." : "That person isn't on the team list.") + "#capacity");
  });

  app.post<{ Body: Record<string, string> }>("/people/availability", async (request, reply) => {
    const b = request.body ?? {};
    const startsOn = safeDate(b.startsOn), endsOn = safeDate(b.endsOn);
    const kind = ["time_off", "unavailable"].includes(b.kind ?? "") ? b.kind! : null;
    const confidence = b.confidence === "tentative" ? "tentative" : "confirmed";
    const personId = b.personId ? formId(b.personId) : null;
    if (!startsOn || !endsOn || !kind || (b.personId && personId === null)) return reply.redirect(to("/people", "Choose who, what and real dates."));
    if (endsOn < startsOn) return reply.redirect(to("/people", "The end is before the start."));
    if (shiftDate(startsOn, 366) < endsOn) return reply.redirect(to("/people", "Keep a window under a year."));
    if (personId !== null) {
      const { directory } = await loadPeople();
      if (!directory.some((d) => d.id === personId)) return reply.redirect(to("/people", "That person isn't on the team list."));
    }
    await addWindow({ personId, kind, startsOn, endsOn, confidence });
    return reply.redirect(to("/people", "Added. Any work it overlaps shows under Conflicts."));
  });

  app.post<{ Params: { id: string } }>("/people/availability/:id/remove", async (request, reply) => {
    const id = formId(request.params.id);
    const ok = id !== null && (await removeWindow(id));
    return reply.redirect(to("/people", ok ? "Removed." : "That window was already gone."));
  });

  // ---- Shorts reserve ----
  app.get<{ Querystring: { channel?: string; msg?: string } }>("/production/shorts", async (request, reply) => {
    const s = await shell("shorts");
    const allowed = channelNames().filter((c) => !request.principal?.channels || request.principal.channels.includes(c));
    const channel = request.query.channel && allowed.includes(request.query.channel) ? request.query.channel : null;
    const [facts, items, policies, batches] = hasDatabase ? await Promise.all([shortsReserveFacts(), listShorts(channel), loadPolicies(), listBatches(channelScope(request.principal))]) : [{ rows: [], posted28: new Map<string, number>() }, [], [] as PolicyRow[], []];
    const warnDays = resolvePolicy<number>(policies, "shorts.reserve_days_warn", { day: dateIn(ORG_TZ) }).value;
    const keep = (c: string) => allowed.includes(c);
    const rows = reserve(facts.rows.filter((r) => keep(r.channel)), new Map([...facts.posted28].filter(([c]) => keep(c))), warnDays);
    return reply.type("text/html").send(renderShorts(s, { reserve: rows, items: items.filter((i) => keep(i.channel)), batches: batches.filter((b) => keep(b.channel) && (!channel || b.channel === channel)), channels: allowed, warnDays, channel, msg: request.query.msg ? formText(request.query.msg) : undefined }));
  });

  app.post<{ Body: Record<string, string> }>("/production/shorts", async (request, reply) => {
    const b = request.body ?? {};
    const channel = formText(b.channel);
    const state = formText(b.state);
    const ok = channelNames().includes(channel) && (!request.principal?.channels || request.principal.channels.includes(channel)) && (SHORT_STATES as readonly string[]).includes(state);
    if (channelNames().includes(channel) && request.principal?.channels && !request.principal.channels.includes(channel)) return reply.code(403).send("That channel isn't one you have access to.");
    if (!ok) return reply.redirect(to("/production/shorts", "Choose a channel and a state."));
    await addShort({ channel, title: formText(b.title).slice(0, 200), state });
    return reply.redirect(`/production/shorts?channel=${encodeURIComponent(channel)}&msg=${encodeURIComponent("Short added.")}`);
  });

  app.post<{ Params: { id: string }; Body: { state?: string } }>("/production/shorts/:id/state", async (request, reply) => {
    const id = formId(request.params.id);
    const state = formText(request.body?.state);
    if (id === null || !(SHORT_STATES as readonly string[]).includes(state)) return reply.redirect(to("/production/shorts", "Unknown state."));
    if (request.principal?.channels) {
      const mine = await listShorts(null, 2000);
      const row = mine.find((r) => r.id === id);
      if (row && !request.principal.channels.includes(row.channel)) return reply.code(403).send("Not yours");
    }
    const changed = await setShortState(id, state);
    return reply.redirect(to("/production/shorts", changed ? "Updated." : "That Short is gone."));
  });

  // ---- Shorts batches (Sprint 02 §13) ----
  app.post<{ Body: Record<string, string> }>("/production/shorts/batches", async (request, reply) => {
    const b = request.body ?? {};
    const channel = formText(b.channel);
    if (!channelNames().includes(channel)) return reply.redirect(to("/production/shorts", "Choose a channel."));
    if (!seesChannel(channelScope(request.principal), channel)) return reply.code(403).send("That channel isn't one you have access to.");
    const format = ["reading", "bits", "gaming", "other"].includes(b.format ?? "") ? String(b.format) : "other";
    const target = Math.min(500, Math.max(1, Math.round(Number(b.target) || 0)));
    await createBatch({ channel, format, title: formText(b.title).slice(0, 120), target, dueDate: safeDate(b.due) });
    return reply.redirect(`/production/shorts?channel=${encodeURIComponent(channel)}&msg=${encodeURIComponent("Batch planned.")}#batches`);
  });
  app.post<{ Params: { id: string }; Body: { state?: string } }>("/production/shorts/batches/:id/state", async (request, reply) => {
    const id = formId(request.params.id);
    const state = formText(request.body?.state);
    if (!id || !["planned", "active", "done", "cancelled"].includes(state)) return reply.redirect(to("/production/shorts", "Unknown state."));
    const ok = await setBatchState(id, state);
    return reply.redirect(to("/production/shorts", ok ? "Batch updated." : "That batch is gone."));
  });
  app.post<{ Params: { id: string }; Body: { batch?: string } }>("/production/shorts/:id/batch", async (request, reply) => {
    const id = formId(request.params.id);
    if (!id) return reply.redirect(to("/production/shorts", "That Short is gone."));
    const batchId = formId(request.body?.batch);
    if (batchId && request.principal?.channels) {
      const own = (await listBatches(channelScope(request.principal))).some((b) => b.id === batchId);
      if (!own) return reply.code(403).send("Not yours");
    }
    const problem = await setShortBatch(id, batchId);
    return reply.redirect(to("/production/shorts", problem ?? "Batch set."));
  });

  // ---- Production policies ----
  app.get<{ Querystring: { channel?: string; upload?: string; msg?: string } }>("/settings/policies", async (request, reply) => {
    const today = dateIn(ORG_TZ);
    const s = await shell("settings");
    const policies = hasDatabase ? await loadPolicies() : [];
    const channel = request.query.channel && channelNames().includes(request.query.channel) ? request.query.channel : null;
    const upload = safeDate(request.query.upload);
    let preview = null;
    if (channel && upload) {
      const category = CHANNELS.find((c) => c.name === channel)?.category ?? null;
      const ctx = { channel, category, day: upload };
      preview = { channel, upload, deadlines: [
        ...editingDeadlines(policies, upload, { channel, category }),
        deadlineFor("Thumbnail", upload, resolvePolicy<{ daysBefore: number; time: string }>(policies, "thumbnail.deadline", ctx).value),
        deadlineFor("QA", upload, resolvePolicy<{ daysBefore: number; time: string }>(policies, "qa.deadline", ctx).value),
      ] };
    }
    return reply.type("text/html").send(renderPolicies(s, { today, policies, channels: channelNames(), preview, msg: request.query.msg ? formText(request.query.msg) : undefined }));
  });

  app.post<{ Body: Record<string, string> }>("/settings/policies", async (request, reply) => {
    const b = request.body ?? {};
    const today = dateIn(ORG_TZ);
    const scope = (["studio", "channel", "category"] as const).find((x) => x === b.scope);
    const effectiveFrom = safeDate(b.effectiveFrom);
    if (!scope || !effectiveFrom) return reply.redirect(to("/settings/policies", "Choose what it applies to and a start date."));
    if (effectiveFrom < today) return reply.redirect(to("/settings/policies", "A policy can start today or later: past deadlines aren't rewritten."));
    const scopeKey = formText(b.scopeKey).slice(0, 80);
    if (scope === "channel" && !channelNames().includes(scopeKey)) return reply.redirect(to("/settings/policies", "That isn't a channel on the board."));
    if (scope === "category" && !(CATEGORY_IDS as string[]).includes(scopeKey)) return reply.redirect(to("/settings/policies", "That isn't a category."));
    const key = formText(b.key);
    const raw = formText(b.value);
    const value = key.endsWith("_deadline") || key === "thumbnail.deadline" || key === "qa.deadline"
      ? { daysBefore: Number(b.daysBefore), time: formText(b.time) }
      : /^\d+$/.test(raw) ? Number(raw) : raw;
    const problem = await addPolicy({ scope, scopeKey, key, value, effectiveFrom, note: "" });
    return reply.redirect(to("/settings/policies", problem ? `Not saved: ${problem}.` : "Policy saved. It applies from its start date."));
  });

  app.post<{ Params: { id: string } }>("/settings/policies/:id/end", async (request, reply) => {
    const id = formId(request.params.id);
    const ok = id !== null && (await endPolicy(id, dateIn(ORG_TZ)));
    return reply.redirect(to("/settings/policies", ok ? "Ended. It stays in the history." : "Already ended."));
  });
}
