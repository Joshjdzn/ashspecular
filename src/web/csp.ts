/**
 * Content-Security-Policy with a fresh nonce per response.
 *
 * Templates open every inline script with SCRIPT_OPEN, which carries a
 * random placeholder chosen when the process starts (never sent, never in the
 * source). When a page is sent, the placeholder is replaced with the
 * response's nonce and the policy names that nonce: only scripts the board's
 * own templates wrote run. Text from outside goes through esc(), so it can't
 * contain a script tag, and even if an escape were ever missed an injected
 * <script> wouldn't carry the nonce. Inline event handlers (onclick="…") are
 * not allowed at all; pages use data- attributes handled by BEHAVIOUR_SCRIPT.
 *
 * Styles still allow inline style attributes ('unsafe-inline' for style-src):
 * the pages use them widely and they can't run code.
 */
import { randomBytes } from "node:crypto";

const PLACEHOLDER = `csp-${randomBytes(18).toString("base64url")}`;
export const SCRIPT_OPEN = `<script nonce="${PLACEHOLDER}">`;

export const newNonce = () => randomBytes(16).toString("base64");

export function applyNonce(html: string, nonce: string): string {
  return html.split(PLACEHOLDER).join(nonce);
}

/** The policy for an HTML page. `frames`: origins the page may embed (the scriptwriter's board). */
export function policy(nonce: string, frames: string[] = []): string {
  return [
    "default-src 'self'",
    `script-src 'nonce-${nonce}'`,
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: https:",
    "connect-src 'self'",
    `frame-src ${frames.length ? frames.join(" ") : "'none'"}`,
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    "manifest-src 'self'",
  ].join("; ");
}

/**
 * The board's shared behaviours, delegated from the document instead of
 * inline handlers: data-autosubmit (submit the form on change),
 * data-confirm="…" (ask before submitting or following), data-select (select
 * on click), data-copy="text" / data-copy-from="id" (copy to the clipboard),
 * data-clear="field" (empty a field on change), data-action="toggle-rail".
 */
export const BEHAVIOUR_SCRIPT = `${SCRIPT_OPEN}
(function () {
  document.addEventListener("change", function (e) {
    var el = e.target;
    if (!(el instanceof Element)) return;
    var clear = el.getAttribute("data-clear");
    if (clear && el.form) { var f = el.form.querySelector("[name=" + clear + "]"); if (f) f.value = ""; }
    if (el.hasAttribute("data-autosubmit") && el.form) { if (el.form.requestSubmit) el.form.requestSubmit(); else el.form.submit(); }
  });
  document.addEventListener("submit", function (e) {
    var form = e.target;
    var msg = form instanceof Element ? form.getAttribute("data-confirm") : null;
    var btn = e.submitter && e.submitter.getAttribute ? e.submitter.getAttribute("data-confirm") : null;
    if ((btn || msg) && !window.confirm(btn || msg)) e.preventDefault();
  }, true);
  document.addEventListener("click", function (e) {
    var el = e.target instanceof Element ? e.target.closest("[data-confirm],[data-select],[data-copy],[data-copy-from],[data-action]") : null;
    if (!el) return;
    if (el.matches("a[data-confirm]") && !window.confirm(el.getAttribute("data-confirm"))) { e.preventDefault(); return; }
    if (el.hasAttribute("data-select") && el.select) el.select();
    var text = el.getAttribute("data-copy");
    var from = el.getAttribute("data-copy-from");
    if (from) { var src = document.getElementById(from); text = src ? src.innerText : null; }
    if (text !== null && text !== undefined && navigator.clipboard) navigator.clipboard.writeText(text).then(function () { el.textContent = "✓ Copied"; });
    if (el.getAttribute("data-action") === "toggle-rail" && window.toggleRail) window.toggleRail();
  });
})();
</script>`;
