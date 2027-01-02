/** The unified inbox (web/inbox.ts, pages/inbox.ts). */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Principal } from "../../auth/permissions.js";
import { channelScope } from "../../auth/scope.js";
import { hasDatabase } from "../../config.js";
import { ORG_TZ, dateIn } from "../../parse/derive.js";
import { decisions, visibleTo } from "../executive.js";
import { deliverableItems, invoiceItems, keyed, protectionItems, ruleItems, setItemState, visible, type InboxItem } from "../inbox.js";
import { formText } from "../http.js";
import { renderInbox } from "../pages/inbox.js";
import { productionView } from "../productiondata.js";
import { shell } from "../shell.js";

/** Everything for this person: studio-wide decisions only for unrestricted accounts; scoped items for everyone. */
export async function inboxFor(request: FastifyRequest): Promise<{ shown: InboxItem[]; hidden: number }> {
  return request.principal ? inboxOf(request.principal) : { shown: [], hidden: 0 };
}

export async function inboxOf(p: Principal): Promise<{ shown: InboxItem[]; hidden: number }> {
  if (!hasDatabase) return { shown: [], hidden: 0 };
  const today = dateIn(ORG_TZ);
  const scope = channelScope(p);
  let items: InboxItem[];
  if (scope.kind === "all") {
    const view = await productionView().catch((err) => (console.error("[inbox] production plan failed:", err), null));
    // decisions() already includes the deliverable and scheduling items for an unrestricted account.
    items = (await decisions(view?.plan ?? null, today)).map((d) => ("key" in d ? (d as InboxItem) : keyed(d)));
    if (p.permissions.has("finance.view")) items.push(...(await invoiceItems(today).catch((err) => (console.error("[inbox] invoices failed:", err), []))));
  } else {
    items = await deliverableItems(scope, today);
  }
  items.push(...(await ruleItems(p.permissions, scope).catch((err) => (console.error("[inbox] rule notices failed:", err), []))));
  items.push(...(await protectionItems(p.permissions).catch((err) => (console.error("[inbox] data protection status failed:", err), []))));
  // Each item only for people who can open its module (S03-F06).
  items = items.filter(visibleTo(p));
  const seen = new Set<string>();
  items = items.filter((i) => (seen.has(i.key) ? false : (seen.add(i.key), true))).sort((a, b) => a.rank - b.rank);
  return visible(p.accountId, items);
}

export function registerInbox(app: FastifyInstance): void {
  app.get<{ Querystring: { area?: string } }>("/inbox", async (request, reply) => {
    const { shown, hidden } = await inboxFor(request);
    const areas = [...new Set(shown.map((i) => i.area))].sort();
    const area = areas.includes(formText(request.query.area)) ? formText(request.query.area) : "";
    return reply.type("text/html").send(renderInbox(await shell("inbox"), area ? shown.filter((i) => i.area === area) : shown, hidden, area, areas));
  });

  app.post<{ Params: { key: string; action: string } }>("/inbox/:key/:action", async (request, reply) => {
    const key = request.params.key;
    const action = request.params.action;
    const id = request.principal?.accountId;
    if (id && hasDatabase && /^[A-Za-z0-9_-]{24}$/.test(key) && ["done", "snooze", "clear"].includes(action)) {
      await setItemState(id, key, action === "snooze" ? "snoozed" : (action as "done" | "clear"));
    }
    return reply.redirect("/inbox");
  });
}
