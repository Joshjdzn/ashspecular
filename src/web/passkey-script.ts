import { SCRIPT_OPEN } from "./csp.js";

/**
 * The browser half: forms marked data-passkey="signin" or "register" call the
 * server for options, ask the device, and post the answer back. Binary fields
 * travel as base64url, as WebAuthn's JSON form defines.
 */
const PASSKEY_JS = `
(() => {
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const bin = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const post = (url, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body || {}), credentials: "same-origin" });
  for (const form of document.querySelectorAll("form[data-passkey]")) {
    if (!window.PublicKeyCredential) { form.hidden = true; continue; }
    form.hidden = false;
    const say = (msg) => { const out = form.querySelector("[data-passkey-msg]"); if (out) out.textContent = msg; };
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const kind = form.dataset.passkey;
      const base = kind === "signin" ? "/login/passkey" : "/account/passkeys";
      try {
        const res = await post(base + "/options");
        if (res.status === 403) { location.href = "/account/reauth?next=/account"; return; }
        const { ok, options, error } = await res.json();
        if (!ok) { say(error); return; }
        options.challenge = bin(options.challenge);
        let cred;
        if (kind === "signin") {
          options.allowCredentials = (options.allowCredentials || []).map((c) => ({ ...c, id: bin(c.id) }));
          cred = await navigator.credentials.get({ publicKey: options });
        } else {
          options.user.id = bin(options.user.id);
          options.excludeCredentials = (options.excludeCredentials || []).map((c) => ({ ...c, id: bin(c.id) }));
          cred = await navigator.credentials.create({ publicKey: options });
        }
        const r = cred.response;
        const response = { id: cred.id, rawId: b64(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(), authenticatorAttachment: cred.authenticatorAttachment || undefined,
          response: kind === "signin"
            ? { clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData), signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : undefined }
            : { clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject), transports: r.getTransports ? r.getTransports() : [] } };
        const label = form.querySelector("[name=label]");
        const next = form.querySelector("[name=next]");
        const done = await post(base, { response, label: label ? label.value : "", next: next ? next.value : "" });
        const out = await done.json();
        if (out.ok) location.href = out.next; else say(out.error);
      } catch (err) {
        say(err && err.name === "NotAllowedError" ? "Cancelled. Try again when you're ready." : "Your device couldn't use a passkey here.");
      }
    });
  }
})();`;


export const PASSKEY_SCRIPT = `${SCRIPT_OPEN}${PASSKEY_JS}</script>`;
