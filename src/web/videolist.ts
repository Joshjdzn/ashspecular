/**
 * The every-video list's sorting, filtering and paging, done on the server
 * (F12): the page carries one page of rows instead of every video. Sort and
 * filter are query parameters, so a link or the back button keeps them.
 */
export type Sort = "t" | "v" | "m" | "w";
export type Only = "all" | "up" | "down";
export const PAGE_SIZE = 100;

export interface ListQuery {
  sort: Sort;
  only: Only;
  page: number;
  /** Channel indexes left out, or null when the query doesn't say (use the remembered choice). */
  off: Set<number> | null;
}

export function parseListQuery(q: Record<string, unknown>): ListQuery {
  const sort = (["t", "v", "m", "w"] as const).find((s) => s === q.sort) ?? "t";
  const only = (["all", "up", "down"] as const).find((s) => s === q.f) ?? "all";
  const page = Math.min(10_000, Math.max(1, Number.parseInt(String(q.page ?? "1"), 10) || 1));
  // `ch` is what the Channels form sends: the ticked channels, plus "-" so that none ticked still says so.
  const list = q.ch === undefined ? null : ([] as unknown[]).concat(q.ch).map(String);
  const off = list === null ? null : new Set<number>();
  if (list && off) {
    const on = new Set(list.filter((x) => /^\d{1,3}$/.test(x)).map(Number));
    for (let i = 0; i < 200; i++) if (!on.has(i)) off.add(i);
  }
  return { sort, only, page, off };
}

/** Channel indexes left out, from the remembered cookie value ("1,4,7"). */
export function offFromCookie(raw: string | undefined): Set<number> {
  return new Set((raw ?? "").split(",").filter((x) => /^\d{1,3}$/.test(x)).map(Number));
}

export interface ListRow {
  /** Published, epoch ms. */
  t: number;
  /** Views, or -1 when unknown. */
  v: number;
  /** Multiple of the channel's usual, or -1 when not scored. */
  m: number;
  /** up / down / mid / soft / none. */
  k: string;
  /** Channel index, -1 when the list is one channel. */
  c: number;
}

export function pickVideos<T extends ListRow>(rows: T[], q: { sort: Sort; only: Only; page: number; off: Set<number> | null }): { rows: T[]; total: number; page: number; pages: number } {
  const picked = rows.filter((r) => (q.only === "all" || r.k === q.only) && !(q.off && r.c >= 0 && q.off.has(r.c)));
  picked.sort((a, b) => {
    if (q.sort === "w") {
      if (a.m < 0 && b.m < 0) return b.t - a.t;
      if (a.m < 0) return 1;
      if (b.m < 0) return -1;
      return a.m - b.m || b.t - a.t;
    }
    const key = q.sort;
    return b[key] - a[key] || b.t - a.t;
  });
  const pages = Math.max(1, Math.ceil(picked.length / PAGE_SIZE));
  const page = Math.min(q.page, pages);
  return { rows: picked.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), total: picked.length, page, pages };
}
