/**
 * Voice Intelligence pages: the recorder, the review of what a recording
 * proposes, the history with search, and the daily recap. Server-rendered;
 * the recorder's script uses the browser's own microphone, waveform (Web
 * Audio) and speech recognition, with typing as the fallback.
 */
import type { Recording, StoredProposal } from "../../db/voice.js";
import { DEPARTMENT, KIND, MODES, bulkApprovable, type Mode } from "../../voice/analysis.js";
import { ORG_TZ, renderIn, usDate } from "../../parse/derive.js";
import { esc } from "../html.js";
import { SCRIPT_OPEN } from "../csp.js";
import { layout, pageHeader, timeAgo, type Shell } from "../page.js";

const when = (d: Date) => esc(renderIn(d, ORG_TZ, "ET"));
const dur = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const MODE_LABEL: Record<string, string> = Object.fromEntries(MODES.map((m) => [m.id, m.label]));
const CERTAINTY: Record<string, { label: string; cls: string; hint: string }> = {
  instruction: { label: "Instruction", cls: "vc-ins", hint: "Something you said must be done" },
  decision: { label: "Decision", cls: "vc-dec", hint: "Something you settled" },
  idea: { label: "Idea", cls: "vc-idea", hint: "Tentative — worth considering" },
  observation: { label: "Observation", cls: "vc-obs", hint: "Something you noticed or reported" },
};

const MIC = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;

// ── the recorder ───────────────────────────────────────────────────────────

export function renderRecorder(shell: Shell, d: { mode: Mode; from: string; context: { kind: string; label: string } | null; ready: { ok: boolean; why: string } }): string {
  return layout("Record", shell, `
  <div class="vrec" id="vrec" data-state="idle">
    <div class="vrec-top">
      <a class="clear secondary" href="/voice">← Voice</a>
      <span class="vrec-live" id="vlive" hidden><i></i> Recording</span>
    </div>
    <div class="vmodes" role="radiogroup" aria-label="What are you recording?">
      ${MODES.map((m) => `<label class="vmode${m.id === d.mode ? " on" : ""}"><input type="radio" name="vmode" value="${m.id}"${m.id === d.mode ? " checked" : ""}><b>${esc(m.label)}</b><span>${esc(m.hint)}</span></label>`).join("")}
    </div>
    ${d.context ? `<p class="vctx">Linked to ${esc(d.context.kind)}: <b>${esc(d.context.label)}</b> — anything you say is read with it in mind.</p>` : ""}
    <div class="vstage">
      <canvas id="vwave" class="vwave" width="900" height="180" aria-hidden="true"></canvas>
      <div class="vtime" id="vtime" aria-live="off">0:00</div>
      <div class="vcontrols">
        <button type="button" class="vbtn vbtn-main" id="vstart" aria-label="Start recording" title="Start (M or Space)">${MIC}</button>
        <button type="button" class="vbtn" id="vpause" aria-label="Pause" title="Pause / resume (Space)" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="5" width="4" height="14" rx="1.3" fill="currentColor"/><rect x="13.5" y="5" width="4" height="14" rx="1.3" fill="currentColor"/></svg></button>
        <button type="button" class="vbtn vbtn-stop" id="vstop" aria-label="Finish" title="Finish (Enter)" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor"/></svg></button>
      </div>
      <p class="vhint" id="vhint">Tap the microphone and talk. <kbd>Space</kbd> pauses, <kbd>Enter</kbd> finishes.</p>
    </div>
    <form method="post" action="/voice/save" id="vform" class="vform">
      <input type="hidden" name="mode" id="vmodeval" value="${esc(d.mode)}">
      <input type="hidden" name="from" value="${esc(d.from)}">
      <input type="hidden" name="durationMs" id="vdur" value="0">
      <input type="hidden" name="source" id="vsource" value="typed">
      <label class="vtlabel" for="vtext">Transcript <span class="sub" id="vsrnote"></span></label>
      <textarea id="vtext" name="transcript" rows="7" maxlength="40000" placeholder="Your words appear here as you speak. You can also type or paste — it's all editable before you save."></textarea>
      <div class="vopts">
        <label class="check"><input type="checkbox" id="vkeep" name="keepAudio" value="1"> Keep the audio with the transcript</label>
        <label class="check" id="vconsentrow"${d.mode === "meeting" ? "" : " hidden"}><input type="checkbox" id="vconsent" name="othersConsented" value="1"> Everyone recorded agreed to it (leave off for your own recap)</label>
      </div>
      <div class="vsave">
        <button class="btn" id="vsave" type="submit">Save and organise</button>
        <span class="sub">${d.ready.ok ? "Your transcript is sent to Claude to sort into departments and proposals (audio never is). Nothing is filed until you approve it." : esc(d.ready.why)}</span>
      </div>
    </form>
  </div>
  ${SCRIPT_OPEN}
  (function () {
    var $ = function (id) { return document.getElementById(id); };
    var root = $("vrec"), canvas = $("vwave"), g = canvas.getContext("2d"), text = $("vtext");
    var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    var state = "idle", media = null, rec = null, chunks = [], ac = null, analyser = null, data = null, sr = null;
    // Standing rule: nothing ends a recording but you. No time limit; transcription restarts whenever the browser pauses it.
    var startAt = 0, elapsed = 0, finalText = "", raf = 0, lock = null, retry = 0;
    var note = $("vsrnote");
    note.textContent = SR ? "(transcribed by your browser as you speak)" : "(this browser can't transcribe: type the gist — the audio can still be kept)";
    document.querySelectorAll('input[name="vmode"]').forEach(function (r) {
      r.addEventListener("change", function () {
        document.querySelectorAll(".vmode").forEach(function (l) { l.classList.toggle("on", l.querySelector("input").checked); });
        $("vmodeval").value = r.value; $("vconsentrow").hidden = r.value !== "meeting";
      });
    });
    function fmt(ms) { var s = Math.floor(ms / 1000); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); }
    function now() { return elapsed + (state === "recording" ? Date.now() - startAt : 0); }
    function keepAwake(on) {
      try {
        if (on && !lock && navigator.wakeLock) navigator.wakeLock.request("screen").then(function (l) { lock = l; lock.addEventListener("release", function () { lock = null; }); }).catch(function () {});
        if (!on && lock) { lock.release(); lock = null; }
      } catch (err) {}
    }
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      if (state === "recording" || state === "paused") keepAwake(true);
      if (state === "recording" && SR && sr) { try { sr.start(); } catch (err) {} }
    });
    function set(s) {
      state = s; root.setAttribute("data-state", s);
      keepAwake(s === "recording" || s === "paused");
      $("vlive").hidden = s !== "recording" && s !== "paused";
      $("vlive").lastChild.textContent = s === "paused" ? " Paused" : " Recording";
      $("vstart").hidden = s !== "idle"; $("vpause").hidden = s === "idle" || s === "done"; $("vstop").hidden = s === "idle" || s === "done";
      $("vpause").setAttribute("aria-label", s === "paused" ? "Resume" : "Pause");
      $("vpause").classList.toggle("is-paused", s === "paused");
      document.title = (s === "recording" ? "● Recording · " : s === "paused" ? "Ⅱ Paused · " : "") + "Record · Specular";
      text.readOnly = s === "recording" && !!SR;
      $("vhint").textContent = s === "recording" ? "Listening… Space pauses, Enter finishes." : s === "paused" ? "Paused. Space resumes, Enter finishes." : s === "done" ? "Check the transcript, then save." : "Tap the microphone and talk. Space pauses, Enter finishes.";
    }
    function draw() {
      var w = canvas.width, h = canvas.height, bars = 64, gap = 4, bw = (w - gap * (bars - 1)) / bars;
      g.clearRect(0, 0, w, h);
      if (analyser && state === "recording") analyser.getByteFrequencyData(data);
      var t = Date.now() / 700;
      for (var i = 0; i < bars; i++) {
        var v = analyser && state === "recording" ? data[Math.floor(i * data.length / bars / 1.6)] / 255 : (state === "paused" ? 0.06 : 0.05 + (reduce ? 0 : 0.04 * Math.sin(t + i / 4)));
        var bh = Math.max(6, v * h * 0.92), x = i * (bw + gap), y = (h - bh) / 2;
        var grad = g.createLinearGradient(0, y, 0, y + bh);
        grad.addColorStop(0, state === "recording" ? "#F3E96C" : "#4A4A55"); grad.addColorStop(1, state === "recording" ? "#F2A79C" : "#34343B");
        g.fillStyle = grad; g.beginPath();
        if (g.roundRect) g.roundRect(x, y, bw, bh, bw / 2); else g.rect(x, y, bw, bh);
        g.fill();
      }
      $("vtime").textContent = fmt(now());
      if (!reduce || state === "recording") raf = requestAnimationFrame(draw);
    }
    function listen() {
      if (!SR) return;
      try {
        sr = new SR(); sr.continuous = true; sr.interimResults = true; sr.lang = navigator.language || "en-US";
        sr.onresult = function (e) {
          var interim = "";
          for (var i = e.resultIndex; i < e.results.length; i++) {
            var r = e.results[i];
            if (r.isFinal) finalText += r[0].transcript.trim() + " "; else interim += r[0].transcript;
          }
          text.value = (finalText + interim).trimStart(); text.scrollTop = text.scrollHeight;
          $("vsource").value = "device";
        };
        sr.onresult = (function (handle) { return function (e) { retry = 0; handle(e); }; })(sr.onresult);
        // Only a refusal stops transcription (the audio keeps recording); silence, network blips and the browser's own pauses restart it.
        sr.onerror = function (e) { if (e.error === "not-allowed" || e.error === "service-not-allowed" || e.error === "language-not-supported") { SR = null; note.textContent = "(transcription isn't available here: type the gist — the audio is still recording)"; text.readOnly = false; } };
        sr.onend = function () {
          if (state !== "recording" || !SR) return;
          var wait = Math.min(250 * Math.pow(2, retry++), 5000);
          setTimeout(function () { if (state === "recording" && SR) { try { sr.start(); } catch (err) { listen(); } } }, retry > 1 ? wait : 0);
        };
        sr.start();
      } catch (err) { SR = null; }
    }
    async function start() {
      if (state !== "idle") return;
      try { media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
      catch (err) { note.textContent = "(the microphone isn't available — allow it in the browser, or type below)"; text.focus(); return; }
      var types = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
      var type = window.MediaRecorder ? types.find(function (t) { return MediaRecorder.isTypeSupported(t); }) : null;
      if (window.MediaRecorder) { rec = new MediaRecorder(media, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined); rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); }; rec.start(1000); }
      try { ac = new (window.AudioContext || window.webkitAudioContext)(); var src = ac.createMediaStreamSource(media); analyser = ac.createAnalyser(); analyser.fftSize = 256; analyser.smoothingTimeConstant = 0.75; src.connect(analyser); data = new Uint8Array(analyser.frequencyBinCount); } catch (err) {}
      finalText = text.value ? text.value.trim() + " " : "";
      startAt = Date.now(); set("recording"); listen(); cancelAnimationFrame(raf); draw();
    }
    function pause() {
      if (state === "recording") { elapsed += Date.now() - startAt; if (rec && rec.state === "recording") rec.pause(); if (sr) { try { sr.stop(); } catch (e) {} } set("paused"); }
      else if (state === "paused") { startAt = Date.now(); if (rec && rec.state === "paused") rec.resume(); set("recording"); listen(); cancelAnimationFrame(raf); draw(); }
    }
    function finish() {
      if (state !== "recording" && state !== "paused") return;
      if (state === "recording") elapsed += Date.now() - startAt;
      set("done");
      if (sr) { try { sr.stop(); } catch (e) {} }
      if (rec && rec.state !== "inactive") rec.stop();
      if (media) media.getTracks().forEach(function (t) { t.stop(); });
      if (ac) ac.close();
      $("vdur").value = String(Math.round(elapsed));
      text.readOnly = false; text.focus();
    }
    $("vstart").addEventListener("click", start);
    $("vpause").addEventListener("click", pause);
    $("vstop").addEventListener("click", finish);
    document.addEventListener("keydown", function (e) {
      var t = e.target && e.target.tagName;
      if (t === "TEXTAREA" || t === "INPUT" || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.key === " " || e.key === "m" || e.key === "M") && state === "idle") { e.preventDefault(); start(); }
      else if (e.key === " " && (state === "recording" || state === "paused")) { e.preventDefault(); pause(); }
      else if (e.key === "Enter" && (state === "recording" || state === "paused")) { e.preventDefault(); finish(); }
    });
    window.addEventListener("beforeunload", function (e) { if (state === "recording" || state === "paused") { e.preventDefault(); e.returnValue = ""; } });
    $("vform").addEventListener("submit", async function (e) {
      if (state === "recording" || state === "paused") finish();
      if (!text.value.trim() && !chunks.length) { e.preventDefault(); note.textContent = "(nothing recorded or typed yet)"; return; }
      e.preventDefault();
      var btn = $("vsave"); btn.disabled = true; btn.textContent = "Saving…";
      var body = { mode: $("vmodeval").value, from: this.from.value, durationMs: Number($("vdur").value) || 0, source: $("vsource").value, transcript: text.value, keepAudio: $("vkeep").checked, othersConsented: $("vconsent").checked };
      if ($("vkeep").checked && chunks.length) {
        var blob = new Blob(chunks, { type: (rec && rec.mimeType) || "audio/webm" });
        body.audioType = blob.type.split(";")[0];
        body.audio = await new Promise(function (ok) { var r = new FileReader(); r.onload = function () { ok(String(r.result).split(",")[1] || ""); }; r.readAsDataURL(blob); });
      }
      try {
        var res = await fetch("/voice/save", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
        var out = await res.json();
        if (!res.ok || !out.url) throw new Error(out.error || "The recording couldn't be saved.");
        root.setAttribute("data-state", "saved"); location.href = out.url;
      } catch (err) { btn.disabled = false; btn.textContent = "Save and organise"; note.textContent = "(" + err.message + " Your transcript is still here.)"; }
    });
    set("idle"); draw();
  })();
  </script>`);
}

// ── the review ─────────────────────────────────────────────────────────────

interface Analysed { departments?: Array<{ id: string; why: string }>; people?: Array<{ said: string; matched: string | null }>; channels?: Array<{ said: string; matched: string | null }>; meeting?: { points: string[]; decisions: string[]; actions: Array<{ what: string; who: string | null; due: string | null }>; questions: string[]; followUps: string[] } | null; recap?: { problems: string[]; risks: string[]; ideas: string[]; pendingDecisions: string[]; nextSteps: string[] } | null; ambiguities?: string[] }

const list = (title: string, items: string[] | undefined, cls = "") => items?.length ? `<div class="vlist ${cls}"><h3>${esc(title)}</h3><ul>${items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul></div>` : "";

function proposalCard(p: StoredProposal, canApprove: (p: StoredProposal) => string | null): string {
  const kind = KIND.get(p.kind);
  const c = CERTAINTY[p.certainty]!;
  const refusal = p.status === "proposed" ? canApprove(p) : null;
  const target = p.targetKind === "task" ? `<a href="/tasks">Open tasks →</a>` : p.targetKind === "record" && p.targetId ? `<a href="/r/${esc(p.targetId)}">Open the video →</a>` : p.targetKind === "knowledge" ? `<a href="/team">Open Team → Knowledge →</a>` : "";
  return `<article class="vprop vprop-${esc(p.status)}${p.risk === "restricted" ? " vprop-restricted" : ""}" id="p${p.id}">
    <header>
      <span class="vcert ${c.cls}" title="${esc(c.hint)}">${esc(c.label)}</span>
      <span class="vkind">${esc(kind?.label ?? p.kind)}</span>
      <span class="vdept">${esc(DEPARTMENT.get(p.department) ?? p.department)}</span>
      ${p.risk === "restricted" ? `<span class="vrisk" title="Approving makes a task for you to decide on; nothing changes by itself">Needs your decision</span>` : ""}
    </header>
    <h3>${esc(p.title)}</h3>
    ${p.detail ? `<p class="vdetail">${esc(p.detail)}</p>` : ""}
    <p class="vmeta">${[
      p.people.length ? `👤 ${p.people.map(esc).join(", ")}` : "",
      p.channel ? `📺 ${esc(p.channel)}` : "",
      p.recordId ? `🎬 <a href="/r/${p.recordId}">the video in production</a>` : "",
      p.due ? `📅 ${esc(usDate(p.due))}` : "",
    ].filter(Boolean).join(" · ")}</p>
    ${p.duplicateOf ? `<p class="vwarn">Looks like something that already exists${p.duplicateOf.startsWith("task:") ? " (an open task)" : ""}: it's linked rather than duplicated.</p>` : ""}
    ${p.ambiguity ? `<p class="vwarn">Unclear: ${esc(p.ambiguity)}</p>` : ""}
    ${p.status === "proposed" ? `<div class="vactions">
      ${refusal ? `<span class="sub">${esc(refusal)}</span>` : `<form method="post" action="/voice/p/${p.id}/approve" class="inline"><button class="btn small">Approve</button></form>`}
      <details class="vedit"><summary class="linkbtn">Edit</summary>
        <form method="post" action="/voice/p/${p.id}/edit" class="vedit-form">
          <label>Title <input name="title" maxlength="160" value="${esc(p.title)}" required></label>
          <label>Details <textarea name="detail" rows="3" maxlength="800">${esc(p.detail)}</textarea></label>
          <label>Due <input type="date" name="due" value="${esc(p.due ?? "")}"></label>
          <label>People <input name="people" maxlength="300" value="${esc(p.people.join(", "))}" placeholder="names, comma-separated"></label>
          <button class="btn small secondary">Save changes</button>
        </form>
      </details>
      <form method="post" action="/voice/p/${p.id}/dismiss" class="inline"><button class="linkbtn">Dismiss</button></form>
    </div>` : `<p class="vdone">${p.status === "approved" ? "✓ Approved" : p.status === "dismissed" ? "Dismissed" : "Undone"}${p.outcome ? ` — ${esc(p.outcome)}` : ""}${p.decidedBy ? ` · ${esc(p.decidedBy)}` : ""} ${target}
      ${p.status === "approved" && p.undo ? `<form method="post" action="/voice/p/${p.id}/undo" class="inline"><button class="linkbtn">Undo</button></form>` : ""}</p>`}
  </article>`;
}

export function renderReview(shell: Shell, d: { recording: Recording; proposals: StoredProposal[]; msg: string; canApprove: (p: StoredProposal) => string | null; mine: boolean }): string {
  const r = d.recording;
  const a = r.analysis as Analysed;
  const open = d.proposals.filter((p) => p.status === "proposed");
  const bulk = open.filter((p) => bulkApprovable(p) && !d.canApprove(p));
  const busy = r.status === "new" || r.status === "analysing";
  const groups: Array<[string, StoredProposal[]]> = [["instruction", []], ["decision", []], ["idea", []], ["observation", []]];
  for (const p of d.proposals) groups.find(([k]) => k === p.certainty)![1].push(p);
  return layout(MODE_LABEL[r.mode] ?? "Recording", shell, `
  ${pageHeader(MODE_LABEL[r.mode] ?? "Recording", `<a class="clear secondary" href="/voice">← Voice</a>`)}
  ${d.msg ? `<p class="flash" role="status">${esc(d.msg)}</p>` : ""}
  <p class="vsubhead">${when(r.createdAt)} · ${dur(r.durationMs)} · ${esc(r.author)}${r.contextLabel ? ` · linked to ${r.contextPath ? `<a href="${esc(r.contextPath)}">${esc(r.contextLabel)}</a>` : esc(r.contextLabel)}` : ""}${r.transcriptSource === "device" ? " · transcribed by the browser" : r.transcriptSource === "edited" ? " · transcript edited" : " · typed"}${r.mode === "meeting" ? (r.othersConsented ? " · others consented" : " · your own recap") : ""}</p>
  ${busy ? `<section class="panel vbusy" aria-live="polite"><div class="vspin"></div><div><b>Organising…</b><p class="sub">Reading it against your channels, people and videos in production. This takes a few seconds.</p></div></section>` : ""}
  ${r.status === "failed" ? `<section class="panel"><p class="seterr" role="alert">${esc(r.analysisError ?? "It couldn't be organised.")}</p><form method="post" action="/voice/${r.id}/analyse" class="inline"><button class="btn small">Try again</button></form></section>` : ""}
  ${r.status === "analysed" ? `
  <section class="panel vsummary"><h2>Summary</h2><p>${esc(r.summary)}</p>
    ${a.departments?.length ? `<div class="vchips" aria-label="Departments">${a.departments.map((x) => `<span class="vchip" title="${esc(x.why)}">${esc(DEPARTMENT.get(x.id) ?? x.id)}</span>`).join("")}</div>` : ""}
    ${(a.people?.length || a.channels?.length) ? `<div class="vchips vrecog" aria-label="Recognised">${[...(a.people ?? []).map((x) => ({ ...x, icon: "👤" })), ...(a.channels ?? []).map((x) => ({ ...x, icon: "📺" }))].map((x) => `<span class="vchip ${x.matched ? "ok" : "unk"}" title="${x.matched ? `Matched to ${esc(x.matched)}` : "Not matched to anyone on the board"}">${x.icon} ${esc(x.matched ?? x.said)}${x.matched ? "" : " ?"}</span>`).join("")}</div>` : ""}
  </section>
  ${a.meeting ? `<section class="panel vmeeting"><h2>Meeting</h2><div class="vgrid">${list("Key points", a.meeting.points)}${list("Decisions", a.meeting.decisions)}${a.meeting.actions.length ? `<div class="vlist"><h3>Action items</h3><ul>${a.meeting.actions.map((x) => `<li>${esc(x.what)}${x.who ? ` — <b>${esc(x.who)}</b>` : ""}${x.due ? ` · ${esc(x.due)}` : ""}</li>`).join("")}</ul></div>` : ""}${list("Open questions", a.meeting.questions)}${list("Follow-ups", a.meeting.followUps)}</div><p class="hint">Speakers are never guessed: only names you said are shown.</p></section>` : ""}
  ${a.recap ? `<section class="panel vmeeting"><h2>Your day</h2><div class="vgrid">${list("Needs attention", a.recap.problems, "bad")}${list("Risks", a.recap.risks, "warn")}${list("Decisions to make", a.recap.pendingDecisions)}${list("Ideas", a.recap.ideas)}${list("Next steps", a.recap.nextSteps)}</div></section>` : ""}
  ${a.ambiguities?.length ? `<section class="panel">${list("Unclear — check before approving", a.ambiguities, "warn")}</section>` : ""}
  <section class="panel"><div class="vprops-head"><h2>Proposals <span class="sub">${open.length} to review</span></h2>
    ${bulk.length > 1 ? `<form method="post" action="/voice/${r.id}/approve-low" class="inline"><button class="btn small secondary" title="Settled, unambiguous, low-risk notes only">Approve ${bulk.length} low-risk notes</button></form>` : ""}</div>
    ${d.proposals.length ? groups.filter(([, ps]) => ps.length).map(([k, ps]) => `<h3 class="vgroup">${esc(CERTAINTY[k]!.label)}s <span class="sub">${esc(CERTAINTY[k]!.hint.toLowerCase())}</span></h3><div class="vprops">${ps.map((p) => proposalCard(p, d.canApprove)).join("")}</div>`).join("") : `<div class="empty">Nothing to act on — it's kept as a note in your history.</div>`}
    <p class="hint">Nothing is assigned, rescheduled, paid, published or sent to anyone by an approval. Assignments, deadlines, schedules, money, people matters and policies become a task or a draft for you to decide on.</p>
  </section>` : ""}
  <section class="panel"><h2>Transcript</h2>
    ${r.hasAudio ? `<audio class="vaudio" controls preload="none" src="/voice/${r.id}/audio"></audio>` : ""}
    <form method="post" action="/voice/${r.id}/transcript" class="vtform">
      <textarea name="transcript" rows="8" maxlength="40000">${esc(r.transcript)}</textarea>
      <button class="btn small secondary">Save and organise again</button>
      <span class="sub">Open proposals are replaced; approved ones stay.</span>
    </form>
  </section>
  ${d.mine ? `<section class="panel vdanger"><h2>Delete</h2>
    ${r.hasAudio ? `<form method="post" action="/voice/${r.id}/delete-audio" class="inline"><button class="btn small secondary">Delete the audio only</button></form>` : ""}
    <form method="post" action="/voice/${r.id}/delete" class="inline"><button class="btn small danger">Delete this recording</button></form>
    <p class="hint">Deletes the transcript${r.hasAudio ? ", the audio" : ""} and open proposals. Tasks, notes and drafts already approved stay where they are. Copies in backups expire with backup retention.</p>
  </section>` : ""}
  ${busy ? `${SCRIPT_OPEN}(function(){var n=0;function poll(){fetch("/voice/${r.id}/status",{headers:{accept:"application/json"}}).then(function(x){return x.json()}).then(function(s){if(s.status!=="new"&&s.status!=="analysing")location.reload();else if(++n<90)setTimeout(poll,2000)}).catch(function(){if(++n<90)setTimeout(poll,4000)})}setTimeout(poll,1500)})();</script>` : ""}`);
}

// ── history and search ─────────────────────────────────────────────────────

export function renderVoiceHome(shell: Shell, d: { items: Array<Recording & { proposed: number; approved: number }>; q: string; msg: string; ready: { ok: boolean; why: string }; owner: boolean; autoFile: boolean }): string {
  return layout("Voice", shell, `
  ${pageHeader("Voice", `<a class="clear secondary" href="/voice/recap">Daily recap →</a>`)}
  ${d.msg ? `<p class="flash" role="status">${esc(d.msg)}</p>` : ""}
  <section class="vhero">
    <a class="vhero-mic" href="/voice/record" aria-label="Start a quick update">${MIC}<span class="vhero-ring"></span></a>
    <div class="vhero-copy"><h2>Talk it through</h2><p>Say what happened — production, people, money, ideas. Specular sorts it into departments and drafts tasks, notes and decisions for you to approve.</p>
      <div class="vhero-modes">${MODES.map((m) => `<a class="btn small ${m.id === "update" ? "" : "secondary"}" href="/voice/record?mode=${m.id}">${esc(m.label)}</a>`).join("")}</div>
      ${d.ready.ok ? "" : `<p class="sub">${esc(d.ready.why)}</p>`}
    </div>
  </section>
  <section class="panel">
    <form class="filters" method="get" action="/voice" role="search"><input type="search" name="q" value="${esc(d.q)}" placeholder="Search what you've said…" aria-label="Search transcripts"><button class="btn small">Search</button>${d.q ? ` <a class="linkbtn" href="/voice">Clear</a>` : ""}</form>
    ${d.items.length ? `<div class="vhist">${d.items.map((r) => `<a class="vhist-i" href="/voice/${r.id}">
      <span class="vhist-mode vm-${esc(r.mode)}">${esc(MODE_LABEL[r.mode] ?? r.mode)}</span>
      <span class="vhist-body"><b>${esc((r.summary || r.transcript || "No transcript yet").slice(0, 140))}</b><span class="sub">${esc(timeAgo(r.createdAt))} · ${dur(r.durationMs)}${r.contextLabel ? ` · ${esc(r.contextLabel)}` : ""}${d.owner ? ` · ${esc(r.author)}` : ""}</span></span>
      <span class="vhist-n">${r.status === "analysed" ? (r.proposed ? `<span class="pill warn">${r.proposed} to review</span>` : r.approved ? `<span class="pill ok">${r.approved} approved</span>` : `<span class="pill unknown">note</span>`) : r.status === "failed" ? `<span class="pill late">needs attention</span>` : `<span class="pill soft">organising</span>`}</span>
    </a>`).join("")}</div>` : `<div class="empty">${d.q ? "Nothing matches." : "No recordings yet. The microphone button is on every page — or press M."}</div>`}
  </section>
  ${d.owner ? `<section class="panel"><h2>Automatic filing</h2>
    <form method="post" action="/voice/settings" class="dp-form"><label class="check"><input type="checkbox" name="autofile" value="on"${d.autoFile ? " checked" : ""}> File settled, unambiguous, low-risk notes (decisions, meeting and strategy notes) by themselves</label><button class="btn small">Save</button></form>
    <p class="hint">Off by default. Even when on, tasks, assignments, deadlines, schedules, money, people matters and policies always wait for you.</p></section>` : ""}`);
}

// ── the daily recap ────────────────────────────────────────────────────────

export function renderRecap(shell: Shell, d: { range: "day" | "week"; day: string; recordings: Recording[]; approved: Array<StoredProposal & { author: string }>; open: Array<StoredProposal & { author: string }>; upcoming: Array<{ id: number; title: string; channel: string | null; due: Date }>; attention: Array<{ title: string; why: string; href: string }> }): string {
  const by = (kinds: string[]) => d.approved.filter((p) => kinds.includes(p.kind));
  const li = (ps: StoredProposal[]) => ps.length ? `<ul>${ps.map((p) => `<li><a href="/voice/${p.recordingId}#p${p.id}">${esc(p.title)}</a></li>`).join("")}</ul>` : `<p class="sub">None.</p>`;
  return layout("Daily recap", shell, `
  ${pageHeader(d.range === "week" ? "Weekly recap" : "Daily recap", `<a class="clear secondary" href="/voice">← Voice</a>`)}
  <div class="vrange"><a class="btn small ${d.range === "day" ? "" : "secondary"}" href="/voice/recap">Today</a><a class="btn small ${d.range === "week" ? "" : "secondary"}" href="/voice/recap?range=week">This week</a>
    <a class="btn small vrange-rec" href="/voice/record?mode=recap">${MIC} Record today's recap</a></div>
  <div class="vrecap">
    <section class="panel"><h2>What you said</h2>${d.recordings.length ? `<ul class="vrecap-sum">${d.recordings.map((r) => `<li><a href="/voice/${r.id}"><span class="sub">${esc(renderIn(r.createdAt, ORG_TZ, "ET"))} · ${esc(MODE_LABEL[r.mode] ?? r.mode)}</span><br>${esc((r.summary || r.transcript).slice(0, 220))}</a></li>`).join("")}</ul>` : `<div class="empty">Nothing recorded ${d.range === "week" ? "this week" : "today"} yet.</div>`}</section>
    <section class="panel"><h2>Needs attention</h2>${d.attention.length ? `<ul>${d.attention.map((a) => `<li><a href="${esc(a.href)}">${esc(a.title)}</a> <span class="sub">${esc(a.why)}</span></li>`).join("")}</ul>` : `<p class="sub">Nothing urgent on the board.</p>`}</section>
    <section class="panel"><h2>Waiting for your decision</h2>${li(d.open)}</section>
    <section class="panel"><h2>Decisions</h2>${li(by(["decision"]))}</section>
    <section class="panel"><h2>Follow-ups and tasks</h2>${li(by(["follow_up", "task", "research_request", "qc_issue", "recruitment"]))}</section>
    <section class="panel"><h2>Strategy and ideas</h2>${li(by(["idea", "channel_strategy", "business_update"]))}</section>
    <section class="panel"><h2>Financial review</h2>${li(d.approved.filter((p) => p.kind === "financial_review").concat(d.open.filter((p) => p.kind === "financial_review")))}</section>
    <section class="panel"><h2>Upcoming deadlines</h2>${d.upcoming.length ? `<ul>${d.upcoming.map((u) => `<li><a href="/r/${u.id}">${esc(u.title)}</a> <span class="sub">${esc(u.channel ?? "")} · ${when(u.due)}</span></li>`).join("")}</ul>` : `<p class="sub">Nothing due in the next three days.</p>`}</section>
  </div>
  <p class="hint">Built from your approved voice notes and the board's own records. Weekly and monthly reports can draw on approved items.</p>`);
}

