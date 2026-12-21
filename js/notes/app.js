/* Speaker notes window. Opened from the presenter page (key N); it lives in its own window, so it
   is never part of the shared Teams window. It follows the presenter over a BroadcastChannel in
   this browser, shows the script for the current screen with live team numbers filled in, lets the
   presenter edit it (saved in this browser), can press Back and Next, and holds the presenter tools
   (P), so that panel never has to open over the shared screen. */
import { store } from "../store.js";
import { BUILD } from "../config.js";
import { loadKpis, rawKpis, saveKpis } from "../kpis.js";
import { CARDS } from "../content.js";
import { TITLES, TARGETS, DEFAULTS, kpiDefault, tokens, TOKEN_HELP } from "../notes-data.js";
import { createRelay, STATUS_LABEL } from "../relay.js";
import { applyMessage, teamStats } from "../aggregate.js";
import { signRemote, verifyRemote, readPairing, isRemoteKey } from "../remote.js";
import { canSign, fingerprint, verifier, stageText } from "../sign.js";
import { qrSVG } from "../host/parts.js";
import { keepAwake } from "../wake.js";

const root = document.getElementById("notes");
const channel = (() => { try { return new BroadcastChannel("hoc-notes"); } catch (_) { return null; } })();
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const KPI_IDS = ["intro", "courses", "phishing", "incidents", "close", "next", "discuss", "closing"];   /* written from the private slide data */

let st = null, editing = false, size = store.get("notes.size", 22), saveTimer = null;
const edits = () => store.get("notes", {});

/* Saved script edits for the cards are keyed by screen (q1, q2…). When a card is added or moved, they
   move with their card: the card order they were saved under is kept beside them, and edits from
   before it was kept used the original eleven-card order. */
const LEGACY_ORDER = ["posture", "laptop", "morning", "fuel", "stand", "coworker", "lunch", "stare", "news", "logoff", "verdict"];
function inCardOrder(notes, was) {
  const now = CARDS.map(c => c.key), out = {};
  Object.entries(notes).forEach(([id, text]) => {
    if (typeof text !== "string") return;
    const m = /^q(\d+)$/.exec(id);
    if (!m) { out[id] = text; return; }
    const j = now.indexOf(was[Number(m[1]) - 1]);
    if (j >= 0) out["q" + (j + 1)] = text;
  });
  return out;
}
(() => {
  const now = CARDS.map(c => c.key), was = store.get("notes.order", LEGACY_ORDER);
  if (was.join() === now.join()) return;
  store.set("notes", inCardOrder(edits(), was));
  store.set("notes.order", now);
})();

/* Export and import: the edited script and the private slide data in one file, to move them to
   another browser or keep a copy. Never the presenter key. */
function exportCopy() {
  const copy = { kind: "home-office-check-up", exported: new Date().toISOString().slice(0, 16).replace("T", " "), order: CARDS.map(c => c.key), notes: edits(), data: rawKpis() };
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(copy, null, 2)], { type: "application/json" }));
  a.download = `home-office-check-up-private-${copy.exported.slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
/* Takes an exported copy (script and data), or plain slide data like docs/kpis.json */
function importCopy(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("not a copy");
  const notes = obj.notes && typeof obj.notes === "object" && !Array.isArray(obj.notes) ? obj.notes : null;
  const plain = ["intro", "courses", "phishing", "safety", "close", "agenda", "reminder"].some(k => k in obj);
  const data = obj.data && typeof obj.data === "object" ? obj.data : !notes && plain ? obj : null;
  if (!notes && !data) throw new Error("not a copy");
  if (data) saveKpis(data);   /* checks it first: throws on data it can't read */
  if (notes) {
    store.set("notes", inCardOrder(notes, Array.isArray(obj.order) ? obj.order : CARDS.map(c => c.key)));
    store.set("notes.order", CARDS.map(c => c.key));
  }
  if (data) tool("kpis");   /* the presenter redraws the introduction and slides */
  return [notes && "your script", data && "the slide data"].filter(Boolean).join(" and ");
}
const defaultFor = id => (KPI_IDS.includes(id) ? kpiDefault(id, loadKpis()) : DEFAULTS[id] || "");
const scriptFor = id => (id in edits() ? edits()[id] : defaultFor(id));
const clock = ms => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/* Plain text → paragraphs; {token} → live number; (line) → stage direction; **x** → bold */
function toHtml(text, live) {
  return text.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean).map(p => {
    let h = esc(p).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/\n/g, "<br>");
    h = h.replace(/\{(\w+)\}/g, (m, k) => (k in live ? (live[k] === null ? `<mark class="wait" title="Shows at 5 answers">[${k}: not enough answers yet]</mark>` : `<mark>${esc(live[k])}</mark>`) : m));
    return /^\(.*\)$/s.test(p) ? `<p class="dir">${h}</p>` : `<p>${h}</p>`;
  }).join("");
}

function frame() {
  root.innerHTML = `
    <header class="bar">
      <div class="where"><span id="pos"></span><b id="title"></b></div>
      <div class="clocks"><span id="c-screen" title="Time on this screen"></span><span id="c-total"></span><span id="target"></span><span id="relay" class="relay"></span></div>
    </header>
    <p class="link-warn" id="link" role="alert" hidden></p>
    <nav class="drive">
      <button type="button" class="ghost" data-go="-1">← Back</button>
      <button type="button" class="primary" data-go="1" id="next">Next →</button>
      <button type="button" class="ghost" id="intro" hidden></button>
    </nav>
    <section class="script" id="script" style="font-size: ${size}px"></section>
    <textarea id="editor" hidden spellcheck="true" aria-label="Script for this screen"></textarea>
    <div class="row">
      <button type="button" id="toggle">Edit this script</button>
      <button type="button" id="reset">Reset to the default</button>
      <span class="size"><button type="button" data-size="-2" aria-label="Smaller text">A−</button><button type="button" data-size="2" aria-label="Larger text">A+</button></span>
    </div>
    <section class="help" id="help" hidden></section>
    <footer class="up-next"><span>Next</span><b id="next-title"></b><div id="next-first"></div></footer>
${REMOTE ? `    <details class="tools" id="tools"${store.get("notes.tools", false) ? " open" : ""}>
      <summary>Phone remote</summary>
      <p class="t-line">Session <code id="t-session"></code> · relay <b id="t-status"></b></p>
      <span class="t-fine">Back and Next here move the presentation on your laptop. Your script and slide data stay on this phone: import your file once to see your own script, and export it to keep the edits you make here.</span>
      <div class="io">
        <div class="row">
          <button type="button" data-tool="export">Export to a file</button>
          <button type="button" data-tool="import">Import a file…</button>
          <input type="file" id="t-file" accept=".json,application/json" hidden>
          <button type="button" data-tool="unpairme">Unpair this phone</button>
        </div>
        <span id="t-io" class="t-saved" role="status"></span>
      </div>
    </details>` : `    <details class="tools" id="tools"${store.get("notes.tools", false) ? " open" : ""}>
      <summary>Presenter tools <span>(P)</span></summary>
      <p class="t-line">Session <code id="t-session"></code> · relay <b id="t-status"></b><span id="t-demo"></span></p>
      <p class="t-line">Join link <code id="t-join"></code></p>
      <div class="row">
        <button type="button" data-tool="copy">Copy join link</button>
        <button type="button" data-tool="talk">Skip to the talk${loadKpis().parts.kpis ? " (KPI slides)" : ""}</button>
        <button type="button" data-tool="motion" id="t-motion"></button>
      </div>
      <div class="row">
        <button type="button" data-tool="reset" class="strong">Reset for the meeting</button>
        <span class="t-fine">No demo players, no answers, a new QR code, and it opens on ${loadKpis().parts.agenda ? "the agenda" : "the QR code screen"}.</span>
      </div>
      <div class="row">
        <button type="button" data-tool="new" id="t-new"></button>
        <button type="button" data-tool="demo" id="t-demotoggle"></button>
      </div>
      <form id="kpiform" class="kpi">
        <b>Private slide data: your introduction and the KPIs</b>
        <span class="t-fine">Paste the JSON from docs/kpis.json. It stays in this browser only and is never published.</span>
        <span id="t-saved"></span>
        <textarea name="kpi" rows="8" spellcheck="false" aria-label="Private slide data (JSON)"></textarea>
        <div class="row">
          <button type="submit">Save</button>
          <button type="button" data-tool="kpilink">Copy a private presenter link (this session, its key and these KPIs)</button>
        </div>
      </form>
      <div class="io">
        <b>Your script and slide data, as a file</b>
        <span class="t-fine">Export saves your edited script and the private slide data to a file; Import loads one (or a plain docs/kpis.json) into this browser. The file has names in it, but never your presenter key. Keep it private.</span>
        <div class="row">
          <button type="button" data-tool="export">Export to a file</button>
          <button type="button" data-tool="import">Import a file…</button>
          <input type="file" id="t-file" accept=".json,application/json" hidden>
        </div>
        <span id="t-io" class="t-saved" role="status"></span>
      </div>
      <div class="pair">
        <b>Phone remote: your script and Back / Next on your phone</b>
        <span class="t-fine">Scan the code with your own phone. Your phone then follows the presentation and can move it. Import your file on the phone too, so it shows your own script. Only scan it from this window, and never share this window. A new session (or Reset for the meeting) needs pairing again.</span>
        <div class="row">
          <button type="button" data-tool="pair" id="t-pair">Pair my phone</button>
          <button type="button" data-tool="unpair" id="t-unpair" hidden>Forget the paired phone</button>
        </div>
        <div class="qr" id="t-pairqr" hidden></div>
      </div>
      <p class="t-fine">Keys here: → and ← move the presenter, I shows your introduction on the QR code screen, P opens or closes these tools.</p>
    </details>`}`;
  fillKpiBox();
}

/* ---------- Presenter tools: the same as the P panel on the presenter page ---------- */
/* ---------- Which presenter tab this window follows ----------
   Exactly one: the tab that opened it (N opens notes.html#tab=<id>). Every message to the presenter
   is addressed to that tab, and states from any other presenter tab are ignored, with a warning. A
   window opened by hand follows the first presenter tab that answers. */
const tabFromHash = () => (location.hash.match(/(?:^#|&)tab=([a-z0-9]+)/) || [])[1] || null;
let follow = tabFromHash(), lastHeard = 0, build = BUILD, standingBy = false;
const others = new Map();   /* other presenter tabs heard lately: id → when */

/* ---------- Phone remote (js/remote.js) ----------
   Opened from the pairing code (notes.html#remote=<session>&k=<secret>): the pairing is kept on this
   phone and the secret is taken out of the address bar. The phone follows the signed positions from the
   laptop, works out the team's numbers itself from the anonymous answers on the relay, and sends signed
   Back, Next and introduction presses. Its script and slide data are its own (Import a file…). */
const pairing = (() => {
  if (tabFromHash()) return null;
  const p = readPairing(location.hash);
  if (p) { store.set("notes.remote", p); history.replaceState(null, "", location.pathname + location.search); return p; }
  const saved = store.get("notes.remote", null);
  return saved && isRemoteKey(saved.key) && typeof saved.session === "string" ? saved : null;
})();
const REMOTE = !!pairing;
let remoteRelay = null, rState = { players: {}, taps: {}, votes: {} }, rStatus = "connecting", posAt = 0, lastN = 0, statsTimer = null;
let posChain = Promise.resolve(), cmdChain = Promise.resolve();
let confirmed = null, pendingSince = 0, revertTimer = null, remoteNote = "", noteUntil = 0;
/* Before the first position: the phone asks the laptop where it is (once per connection, or "Ask again"),
   says what to check if no answer comes, and stops if the laptop closed this session (a new pairing is needed) */
let askTimer = null, noAnswer = false, pairingClosed = false;
/* What a press will do on the laptop, from what the phone already knows (the same rules as the laptop:
   the introduction's Next and Back return to the QR code screen, a card with "Show answers" shows them
   on the same screen, otherwise the next or previous screen). null: nothing to predict (the last slide). */
function predict(a, s) {
  if (!s) return null;
  const at = (id, index, more = {}) => ({ ...s, id, index, shown: false, nextId: undefined, prevId: undefined, nextLabel: "Next →", screenStartedAt: Date.now(), predicted: true, ...more });
  if (a === "intro") return s.id === "join" ? at("intro", s.index, { nextId: "join", prevId: "join" }) : s.id === "intro" ? at("join", s.index) : null;
  if (s.id === "intro") return at("join", s.index);
  if (a === "next") {
    if (!s.shown && /Show answers/.test(s.nextLabel || "")) return { ...s, shown: true, nextLabel: "Next →", predicted: true };
    return s.nextId ? at(s.nextId, s.index + 1, { prevId: s.id }) : null;
  }
  return s.prevId ? at(s.prevId, Math.max(0, s.index - 1), { nextId: s.id }) : null;
}
function revert() {
  if (!pendingSince) return;
  pendingSince = 0;
  if (st && st.predicted && confirmed) accept({ ...confirmed, stats: st.stats });
  confirmed = null;
  remoteNote = "That press didn’t reach your laptop. Press again, or use the laptop or the clicker.";
  noteUntil = Date.now() + 6000;
  paintLink();
}
const okId = v => typeof v === "string" && /^[a-z0-9]{1,24}$/.test(v);
const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
/* "closed" is sent, signed with the presenter's key, when the laptop starts a new session */
async function closedByLaptop(m) {
  if (!canSign()) return true;   /* plain http: local testing only, like the phones */
  if (typeof m.pk !== "string" || m.pk.length > 200 || !Number.isFinite(m.at)) return false;
  try {
    if ((await fingerprint(m.pk)) !== pairing.session) return false;
    return await (await verifier(m.pk))(stageText(pairing.session, m.s, m.at), m.sig);
  } catch (_) { return false; }
}
function onRemote(m, meta) {
  if (!m || typeof m !== "object") return;
  if (m.t === "stage" && m.s === "closed") {
    posChain = posChain.then(async () => {
      if (pairingClosed || !(await closedByLaptop(m))) return;
      pairingClosed = true;
      st = null; pendingSince = 0; confirmed = null;
      clearTimeout(revertTimer); clearTimeout(askTimer);
      waiting();
      paintLink();
    }).catch(() => {});
    return;
  }
  if (m.t === "pos") {
    posChain = posChain.then(async () => {
      const b = m.b;
      if (pairingClosed || !b || !Number.isFinite(b.at) || b.at <= posAt || !okId(b.id) || !(b.nextId === null || okId(b.nextId))) return;
      if (!(await verifyRemote(pairing.key, "pos", pairing.session, b, m.mac)) || b.at <= posAt) return;
      posAt = b.at;
      clearTimeout(askTimer); noAnswer = false;
      pendingSince = 0; confirmed = null; clearTimeout(revertTimer);   /* the laptop's word is final */
      /* Timers: the laptop says how long ago each started; the relay says when it sent that */
      const sent = Number.isFinite(meta && meta.time) ? meta.time * 1000 : Date.now(), el = b.el || {};
      const since = v => (Number.isFinite(v) ? sent - v : 0);
      accept({
        tab: "phone", build: BUILD, id: b.id, nextId: b.nextId, prevId: okId(b.prevId) ? b.prevId : null, index: num(b.index), total: num(b.total, 1), shown: !!b.shown,
        nextLabel: typeof b.nextLabel === "string" ? b.nextLabel.slice(0, 40) : "Next →", firstSlide: num(b.firstSlide),
        screenStartedAt: since(el.screen) || Date.now(), gameStartedAt: since(el.game), talkStartedAt: since(el.talk),
        stats: teamStats(rState), tools: { session: pairing.session, status: rStatus }
      });
    }).catch(() => {});
    return;
  }
  if (!applyMessage(rState, m)) return;
  clearTimeout(statsTimer);
  statsTimer = setTimeout(() => { if (st) { st.stats = teamStats(rState); if (!editing) paint(); } }, 400);
}
function sendCmd(a) {
  cmdChain = cmdChain.then(async () => {
    lastN = Math.max(Date.now(), lastN + 1);
    const b = { a, n: lastN };
    remoteRelay.send({ t: "cmd", p: "remote", b, mac: await signRemote(pairing.key, "cmd", pairing.session, b) });
    const btn = a === "sync" ? null : a === "intro" ? document.getElementById("intro") : document.querySelector(`[data-go="${a === "next" ? 1 : -1}"]`);
    if (btn) { btn.classList.remove("sent"); void btn.offsetWidth; btn.classList.add("sent"); }
  }).catch(() => {});
}
function remoteCmd(a) {
  if (!remoteRelay || pairingClosed) return;
  /* Move at once to where the press will land; the laptop's next position confirms it or puts it right */
  if (!pendingSince && st && !st.predicted) {
    const p = predict(a, st);
    if (p) { confirmed = st; accept(p); pendingSince = Date.now(); }
  }
  if (pendingSince) { clearTimeout(revertTimer); revertTimer = setTimeout(revert, 5000); }
  sendCmd(a);
}
/* No position yet: ask the laptop for one. The relay keeps messages for 12 h and the laptop sends a
   position only when it moves, so a phone opened later may find none. No answer in 6 s: say what to check. */
function askPosition() {
  if (!remoteRelay || st || pairingClosed) return;
  noAnswer = false;
  waiting();
  sendCmd("sync");
  clearTimeout(askTimer);
  askTimer = setTimeout(() => { if (!st && !pairingClosed) { noAnswer = true; waiting(); } }, 6000);
}
const send = msg => {
  if (REMOTE) {
    if (msg.type === "go") remoteCmd(msg.dir > 0 ? "next" : "back");
    else if (msg.type === "intro") remoteCmd("intro");
    return;   /* the laptop's tools stay on the laptop */
  }
  if (channel && follow) channel.postMessage({ ...msg, to: follow });
};
function followTab(t) {
  follow = t;
  history.replaceState(null, "", "#tab=" + t);
}
addEventListener("hashchange", () => {
  const t = tabFromHash();
  if (!t || t === follow) return;
  follow = t; st = null; lastHeard = 0; standingBy = false; others.clear();
  waiting();
  hello();
});
/* What's wrong with the link, if anything: shown under the header */
function linkWarning() {
  if (REMOTE && (rStatus === "refused" || rStatus === "unsent")) return "This phone’s Back and Next aren’t reaching your laptop: the relay is refusing messages from this phone’s connection. It clears after a while; the phone keeps retrying.";
  if (REMOTE) return rStatus !== "live" ? "Not connected. Check this phone’s mobile data: the game doesn’t open on the office Wi-Fi." : Date.now() < noteUntil ? remoteNote : "";
  const now = Date.now();
  [...others].forEach(([t, at]) => { if (now - at > 10000) others.delete(t); });
  if (standingBy) return "The presenter tab this window follows is standing by: another tab took over the presentation. Press N in the tab you’re sharing to open its notes, and close this window.";
  if (st && now - lastHeard > 5000) return "Not connected to the presenter tab. If you closed or reloaded it, press N there to reconnect this window.";
  if (st && st.tools && st.tools.why) return st.tools.why;
  if (others.size) return "Another presenter tab is open in this browser. This window follows only the tab that opened it; press N in the tab you’re sharing to follow that one. Better: close the other tab.";
  if (st && build !== BUILD) return "This window and the presenter page are different versions. Reload both (Ctrl+Shift+R).";
  return "";
}
function paintLink() {
  const el = document.getElementById("link");
  if (!el) return;
  const w = linkWarning();
  el.hidden = !w;
  el.textContent = w;
}
const hello = () => channel && channel.postMessage(follow ? { type: "hello", to: follow } : { type: "hello" });

const tool = a => send({ type: "tool", a });
function savedLine() {
  const k = loadKpis(), has = Object.keys(rawKpis()).length > 0;
  const el = document.getElementById("t-saved");
  if (!el) return;
  el.className = "t-saved" + (k.updated || !has ? "" : " old");
  el.textContent = !has ? "Saved here: nothing yet."
    : k.updated ? `Saved here: the copy dated ${k.updated}${k.intro.name ? `, for ${k.intro.name}` : ""}. If docs/kpis.json has a later date, paste it again.`
    : "Saved here: an older copy with no date. Paste the latest docs/kpis.json.";
}
function fillKpiBox() {
  const box = document.querySelector("#kpiform textarea");
  if (box && document.activeElement !== box) box.value = JSON.stringify(rawKpis(), null, 2);
  savedLine();
}
function paintTools() {
  const t = st && st.tools;
  if (!t || !document.getElementById("tools")) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  set("t-session", t.session);
  const s = document.getElementById("t-status");
  s.textContent = STATUS_LABEL[t.status] || t.status;
  s.className = t.status === "live" ? "ok" : "warn";
  set("t-demo", t.demo ? " · demo" : "");
  set("t-join", t.join || "");
  set("t-motion", `Animations: ${t.motion ? "on" : "off"}`);
  set("t-new", t.demo ? "Start a new demo (new QR code)" : "Start a new session (clears rehearsal answers)");
  set("t-demotoggle", t.demo ? "Leave demo mode" : "Demo: add 14 simulated players (real phones can join too)");
  const un = document.getElementById("t-unpair");
  if (un) un.hidden = !t.paired;
  const pb = document.getElementById("t-pair"), qr = document.getElementById("t-pairqr");
  if (pb && qr && qr.hidden) pb.textContent = t.paired ? "Show the pairing code again" : "Pair my phone";
  if (qr && !t.paired && !qr.hidden) { qr.hidden = true; qr.innerHTML = ""; }
  const r = document.getElementById("relay");
  r.textContent = `● ${STATUS_LABEL[t.status] || t.status}`;
  r.classList.toggle("warn", t.status !== "live");
}

function waiting() {
  if (REMOTE) {
    const code = `<code>${esc(pairing.session)}</code>`;
    if (pairingClosed) {
      root.innerHTML = `<div class="wait-box"><b>Your laptop started a new session</b><p>This phone was paired for session ${code}, which has ended (Reset for the meeting or a new session). On the laptop: notes window → Presenter tools → <b>Pair my phone</b>, then scan the new code with this phone.</p></div>`;
      return;
    }
    const none = !Object.keys(edits()).length && !Object.keys(rawKpis()).length;
    const script = none ? `<p class="t-fine">No script on this phone yet: once it connects, open Phone remote at the bottom and use Import a file…</p>` : "";
    root.innerHTML = noAnswer
      ? `<div class="wait-box"><b>No answer from your laptop yet</b><p>On the laptop, check that the presenter page is open, awake and online, and that its session (notes window → Presenter tools) is ${code}. If it’s a different one, press <b>Pair my phone</b> there and scan the new code.</p><p><button type="button" class="ask" data-sync>Ask again</button></p>${script}<p class="t-fine" id="w-status"></p></div>`
      : `<div class="wait-box"><b>Paired with your laptop</b><p>Session ${code}. Asking your laptop where the presentation is; this phone then follows it by itself.</p>${script}<p class="t-fine" id="w-status"></p></div>`;
    const w = document.getElementById("w-status");
    if (w) w.textContent = rStatus === "live" ? "Connected to the relay." : `Relay: ${STATUS_LABEL[rStatus] || rStatus}. Check this phone’s mobile data.`;
    return;
  }
  root.innerHTML = `<div class="wait-box"><b>Waiting for the presenter page…</b><p>Open host.html in this browser and press N there: this window then follows that tab. It connects by itself.</p></div>`;
}

function paint() {
  if (!st) return waiting();
  if (!document.getElementById("script")) frame();
  const live = tokens(st.stats);
  /* On a card, Show answers keeps the same screen: say so, so the press visibly did something */
  document.getElementById("pos").textContent = `${st.index + 1} / ${st.total}${st.shown ? " · answers on screen" : ""}${st.predicted ? " · sending…" : ""}`;
  document.getElementById("title").textContent = TITLES[st.id] || st.id;
  document.getElementById("next").textContent = st.nextLabel || "Next →";
  const intro = document.getElementById("intro");
  intro.hidden = st.id !== "join" && st.id !== "intro";
  intro.textContent = st.id === "intro" ? "← Back to the QR code" : "Show my introduction (I)";
  document.getElementById("target").textContent = TARGETS[st.id] ? `aim ${TARGETS[st.id]}` : "";
  /* Right after a press the phone doesn't know the screen after next yet: it fills in when the laptop confirms */
  document.getElementById("next-title").textContent = st.nextId === undefined ? "…" : st.nextId ? TITLES[st.nextId] || st.nextId : "The end";
  const nextText = st.nextId ? scriptFor(st.nextId).split(/\n/)[0] : "";
  document.getElementById("next-first").innerHTML = nextText ? toHtml(nextText.length > 160 ? nextText.slice(0, 160) + "…" : nextText, live) : "";
  document.getElementById("reset").disabled = !(st.id in edits());
  if (!editing) document.getElementById("script").innerHTML = toHtml(scriptFor(st.id), live) || `<p class="dir">(No script for this screen. Press Edit to write one.)</p>`;
  paintTools();
  tick();
}

function tick() {
  paintLink();
  if (!st) return;
  const now = Date.now();
  const cs = document.getElementById("c-screen"), ct = document.getElementById("c-total");
  if (!cs) return;
  cs.textContent = `${clock(now - st.screenStartedAt)} here`;
  ct.textContent = st.talkStartedAt ? `talk ${clock(now - st.talkStartedAt)}` : st.gameStartedAt ? `game ${clock(now - st.gameStartedAt)}` : "";
}

function startEdit() {
  editing = true;
  const ed = document.getElementById("editor");
  ed.value = scriptFor(st.id);
  ed.style.fontSize = Math.max(15, size - 4) + "px";
  ed.hidden = false;
  document.getElementById("script").hidden = true;
  document.getElementById("toggle").textContent = "Done";
  const live = tokens(st.stats);
  const help = document.getElementById("help");
  help.hidden = false;
  help.innerHTML = `<b>Live numbers you can type</b><p>Write <code>{c1}</code> and it shows as the live number. Put a stage direction in (parentheses). Wrap words in **double stars** for bold. Saved in this browser as you type.</p>
    <dl>${Object.entries(TOKEN_HELP).map(([k, t]) => `<dt><code>{${k}}</code></dt><dd>${esc(t)}${live[k] ? ` · now <mark>${esc(live[k])}</mark>` : ""}</dd>`).join("")}</dl>`;
  ed.focus();
}

function stopEdit() {
  editing = false;
  save();
  document.getElementById("editor").hidden = true;
  document.getElementById("script").hidden = false;
  document.getElementById("help").hidden = true;
  document.getElementById("toggle").textContent = "Edit this script";
  paint();
}

function save() {
  clearTimeout(saveTimer);
  if (!st) return;
  const ed = document.getElementById("editor");
  if (!ed || ed.hidden) return;
  const all = edits();
  if (ed.value.trim() === defaultFor(st.id).trim()) delete all[st.id]; else all[st.id] = ed.value;
  store.set("notes", all);
}

root.addEventListener("change", async e => {
  if (e.target.id !== "t-file" || !e.target.files.length) return;
  const file = e.target.files[0], out = document.getElementById("t-io");
  e.target.value = "";
  let obj;
  try { obj = JSON.parse(await file.text()); } catch (_) { out.className = "t-saved old"; out.textContent = "That file isn't valid JSON."; return; }
  const what = obj && obj.notes ? "your script edits and the slide data" : "the slide data";
  if (!confirm(`Replace ${what} in this browser with the ones in ${file.name}?`)) return;
  try {
    if (editing) stopEdit();
    const done = importCopy(obj);
    out.className = "t-saved";
    out.textContent = `Imported ${done} from ${file.name}.`;
  } catch (_) { out.className = "t-saved old"; out.textContent = "That file isn't a copy of the script or the slide data."; return; }
  fillKpiBox();
  paint();
});
root.addEventListener("input", e => {
  if (e.target.id === "editor") { clearTimeout(saveTimer); saveTimer = setTimeout(save, 400); }
});
root.addEventListener("toggle", e => { if (e.target.id === "tools") store.set("notes.tools", e.target.open); }, true);
root.addEventListener("submit", e => {
  if (e.target.id !== "kpiform") return;
  e.preventDefault();
  const btn = e.target.querySelector('[type="submit"]');
  try { saveKpis(JSON.parse(e.target.elements.kpi.value)); } catch (_) { btn.textContent = "That isn't valid JSON. Check commas and quotes."; return; }
  tool("kpis");   /* the presenter redraws the introduction and slides */
  btn.textContent = "Saved";
  e.target.elements.kpi.blur();
  fillKpiBox();
  paint();
});
let linkButton = null;
root.addEventListener("click", async e => {
  if (e.target.closest("[data-sync]")) { askPosition(); return; }
  const t = e.target.closest("[data-tool]");
  if (t) {
    const a = t.dataset.tool;
    if (a === "copy") {
      try { await navigator.clipboard.writeText(st.tools.join); t.textContent = "Copied"; } catch (_) { t.textContent = "Copy failed. Select the link above."; }
    } else if (a === "kpilink") {
      linkButton = t;
      tool("kpilink");   /* the presenter page builds it (it holds the key) and sends it back */
    } else if (a === "new") {
      if (confirm(st.tools.demo ? "Start a new demo? Phones on the old QR code will be told to scan the new one." : "Start a new session? Phones on the old QR code will be told to scan the new one.")) tool("new");
    } else if (a === "reset") {
      if (confirm(`Reset for the meeting? Simulated players and all answers are cleared, a new QR code is made, and the presenter opens on ${loadKpis().parts.agenda ? "the agenda" : "the QR code screen"}. Phones on the old code are told to scan the new one.`)) tool("reset");
    } else if (a === "export") {
      exportCopy();
      document.getElementById("t-io").textContent = "Exported. Keep the file private.";
    } else if (a === "import") {
      document.getElementById("t-file").click();
    } else if (a === "pair") {
      const qr = document.getElementById("t-pairqr");
      if (qr && !qr.hidden) { qr.hidden = true; qr.innerHTML = ""; delete qr.dataset.url; paintTools(); }
      else tool("pair");   /* the presenter page makes the secret (or reuses it) and sends the link back */
    } else if (a === "unpair") {
      if (confirm("Forget the paired phone? It stops following and can’t move the presentation. You can pair again later (a new code).")) tool("unpair");
    } else if (a === "unpairme") {
      if (!confirm("Unpair this phone? It stops following your laptop. Your imported script stays on this phone.")) return;
      store.set("notes.remote", null);
      if (remoteRelay) remoteRelay.close();
      root.innerHTML = `<div class="wait-box"><b>This phone is unpaired</b><p>To pair again, open the notes window on your laptop, then Presenter tools → Pair my phone, and scan the code.</p></div>`;
    } else tool(a);
    return;
  }
  const go = e.target.closest("[data-go]");
  if (go) { if (editing) stopEdit(); send({ type: "go", dir: Number(go.dataset.go) }); return; }
  if (e.target.id === "intro") { send({ type: "intro" }); return; }
  const sz = e.target.closest("[data-size]");
  if (sz) {
    size = Math.max(14, Math.min(40, size + Number(sz.dataset.size)));
    store.set("notes.size", size);
    document.getElementById("script").style.fontSize = size + "px";
    return;
  }
  if (e.target.id === "toggle") { if (editing) stopEdit(); else startEdit(); }
  if (e.target.id === "reset" && st && confirm("Go back to the default script for this screen? Your edit for it will be removed.")) {
    const all = edits(); delete all[st.id]; store.set("notes", all);
    if (editing) document.getElementById("editor").value = defaultFor(st.id);
    paint();
  }
});
document.addEventListener("keydown", e => {
  if (editing || e.metaKey || e.ctrlKey || e.altKey || e.target.closest("textarea, button")) return;
  if (e.key === "i" || e.key === "I") { send({ type: "intro" }); return; }
  if (e.key === "p" || e.key === "P") { const d = document.getElementById("tools"); if (d) { d.open = !d.open; if (d.open) d.scrollIntoView({ block: "start" }); } return; }
  const dir = { ArrowRight: 1, PageDown: 1, " ": 1, ArrowLeft: -1, PageUp: -1 }[e.key];
  if (dir) { e.preventDefault(); send({ type: "go", dir }); }
});

function accept(d) {
  lastHeard = Date.now();
  standingBy = false;
  build = d.build || "dev";
  const moved = !st || st.id !== d.id;
  if (moved && editing) stopEdit();
  st = d;
  paint();
  paintLink();
  if (moved) { const sc = document.getElementById("script"); if (sc) { sc.classList.remove("in"); void sc.offsetWidth; sc.classList.add("in"); } window.scrollTo(0, 0); }
}
/* The pairing code, on the laptop only: the link in it carries the secret */
function showPairing(url) {
  const qr = document.getElementById("t-pairqr"), pb = document.getElementById("t-pair");
  if (!qr) return;
  qr.innerHTML = `${qrSVG(url, 220)}<span class="t-fine">Scan with your phone’s camera, on mobile data. The code stays until you hide it.</span>`;
  qr.dataset.url = url;
  qr.hidden = false;
  if (pb) pb.textContent = "Hide the pairing code";
}

if (REMOTE) {
  document.body.classList.add("remote");
  keepAwake();   /* the script stays readable while you talk without touching the phone */
  remoteRelay = createRelay({
    session: pairing.session,
    onMessage: onRemote,
    onStatus: s => {
      /* Just connected and still no position after the relay's replay: ask the laptop for one */
      if (s === "live" && rStatus !== "live") setTimeout(() => { if (!st) askPosition(); }, 1500);
      rStatus = s;
      if (st) { st.tools.status = s; paintTools(); }
      const w = document.getElementById("w-status");
      if (w) w.textContent = s === "live" ? "Connected to the relay." : `Relay: ${STATUS_LABEL[s] || s}. Check this phone’s mobile data.`;
      paintLink();
    }
  });
  remoteRelay.connect();
} else if (channel) {
  channel.onmessage = async e => {
    const d = e.data || {};
    if (d.type === "kpilink" && linkButton && d.tab === follow) {
      try { await navigator.clipboard.writeText(d.url); linkButton.textContent = "Copied. Share it privately only."; } catch (_) { linkButton.textContent = "Copy failed. Click this window first, then try again."; }
      linkButton = null;
      return;
    }
    if (d.type === "standby" && d.tab === follow) { standingBy = true; paintLink(); return; }
    if (d.type === "pairlink" && d.tab === follow) { showPairing(d.url); return; }
    if (d.type !== "state") return;
    if (!follow && d.tab) followTab(d.tab);
    if (d.tab !== follow) { others.set(d.tab, Date.now()); paintLink(); return; }
    accept(d);
  };
  /* Always ping the followed tab: its answer keeps the link fresh, and silence means it's gone */
  hello();
  setInterval(hello, 1500);
} else {
  root.innerHTML = `<div class="wait-box"><b>This browser can’t link the notes window to the presenter page.</b></div>`;
}
addEventListener("beforeunload", save);
setInterval(tick, 1000);
waiting();
