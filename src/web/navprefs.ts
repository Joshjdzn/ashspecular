/**
 * Per-browser navigation preferences (pinned destinations), kept in a cookie
 * the menu's script writes. Read through the request's cookies (shell.ts's
 * requestCookies) so the page renders with them, no flash.
 */
import { requestCookies } from "./shell.js";

/** The keys in a comma-separated cookie, each a short word (anything else is ignored). */
export function cookieNames(name: string): string[] {
  const raw = requestCookies.getStore()?.[name] ?? "";
  return raw.split(",").map((s) => s.trim()).filter((s) => /^[a-z0-9-]{1,30}$/.test(s)).slice(0, 12);
}
