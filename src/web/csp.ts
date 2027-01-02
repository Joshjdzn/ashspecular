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
    // A kept voice recording plays from the board itself.
    "media-src 'self' blob:",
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
    var act = el.getAttribute("data-action");
    if (act === "toggle-rail" && window.toggleRail) window.toggleRail();
    if (act === "open-nav" || act === "close-nav") setNav(act === "open-nav");
    if (act === "palette") openPalette();
  });
  // Pins: a star beside each destination keeps it at the top of the menu (this browser).
  document.addEventListener("click", function (e) {
    var b = e.target instanceof Element ? e.target.closest("[data-pin]") : null;
    if (!b) return;
    e.preventDefault();
    var key = b.getAttribute("data-pin");
    var m = document.cookie.match(/(?:^|; )nav_pins=([^;]*)/);
    var list = m ? decodeURIComponent(m[1]).split(",").filter(Boolean) : [];
    var i = list.indexOf(key);
    if (i >= 0) list.splice(i, 1); else list.push(key);
    document.cookie = "nav_pins=" + encodeURIComponent(list.slice(0, 12).join(",")) + "; path=/; max-age=31536000; samesite=lax";
    location.reload();
  });
  // The phone menu: a drawer over the page, closed with Escape or the scrim.
  function setNav(open) {
    document.documentElement.classList.toggle("nav-open", open);
    var scrim = document.querySelector(".navscrim");
    if (scrim) scrim.hidden = !open;
    if (open) { var f = document.querySelector("#rail a, #rail input"); if (f) f.focus(); }
  }
  // The command palette: Ctrl/⌘-K, "/" or the Search button. Pages you may open, then a search.
  var pal = document.getElementById("palette"), q = document.getElementById("palq"), res = document.getElementById("palres");
  var items = [];
  try { items = JSON.parse((document.getElementById("paldata") || {}).textContent || "[]"); } catch (err) {}
  function render() {
    if (!res) return;
    var term = (q.value || "").trim().toLowerCase();
    var hits = items.filter(function (i) { return !term || (i.l + " " + i.g).toLowerCase().indexOf(term) >= 0; }).slice(0, 9);
    res.innerHTML = "";
    hits.forEach(function (h, n) {
      var li = document.createElement("li"); li.setAttribute("role", "option"); if (n === 0) li.setAttribute("aria-selected", "true");
      var a = document.createElement("a"); a.href = h.h; a.textContent = h.l; var s = document.createElement("small"); s.textContent = h.g; a.appendChild(s);
      li.appendChild(a); res.appendChild(li);
    });
    if (term) { var li2 = document.createElement("li"); li2.setAttribute("role", "option"); var a2 = document.createElement("a"); a2.href = "/search?q=" + encodeURIComponent(term); a2.textContent = "Search everything for “" + term + "”"; li2.appendChild(a2); res.appendChild(li2); }
  }
  function openPalette() { if (!pal || !pal.showModal) return; setNav(false); pal.showModal(); q.value = ""; render(); q.focus(); }
  if (q) {
    q.addEventListener("input", render);
    q.addEventListener("keydown", function (e) {
      var opts = res ? Array.prototype.slice.call(res.querySelectorAll("[role=option]")) : [];
      var cur = opts.findIndex(function (o) { return o.getAttribute("aria-selected") === "true"; });
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (cur >= 0) opts[cur].removeAttribute("aria-selected");
        var next = opts[(cur + (e.key === "ArrowDown" ? 1 : opts.length - 1)) % Math.max(1, opts.length)];
        if (next) next.setAttribute("aria-selected", "true");
      } else if (e.key === "Enter" && cur >= 0 && opts[cur]) { e.preventDefault(); location.href = opts[cur].querySelector("a").href; }
    });
  }
  document.addEventListener("keydown", function (e) {
    var t = e.target && e.target.tagName;
    if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) { e.preventDefault(); openPalette(); }
    else if (e.key === "/" && t !== "INPUT" && t !== "TEXTAREA" && t !== "SELECT") { e.preventDefault(); openPalette(); }
    else if (e.key === "Escape" && document.documentElement.classList.contains("nav-open")) setNav(false);
  });
})();
</script>`;
