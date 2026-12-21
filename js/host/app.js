/* Presenter, Kahoot style: join (QR) → one screen per card → wrap-up → 10 talk slides.
   The introduction sits behind the join screen: the Introduction button, or the I key.
   The presenter drives the pace: every screen change is published as a `stage`, and phones
   show exactly that card (or the lobby, the report, a confession, the vote). Phones never move on
   by themselves. Share this tab in Teams.
   The presenter can play along: the lamp cord on the join screen and the card on each card screen work
   like a phone's, show-only. Nothing the presenter does there is sent or counted.
   Only the browser that started the session can move the phones: every stage is signed with a key
   that never leaves it (see ../sign.js). Anyone else who opens host.html with the session code gets a
   locked page, and phones ignore unsigned or replayed stages.
   Buttons on screen, or keys: → Space PageDown next · ← PageUp back · I introduction · F full screen ·
   N speaker notes · P presenter tools */
import { config, isSessionCode, BUILD } from "../config.js";
import { store, randomCode } from "../store.js";
import { createRelay, STATUS_LABEL, statusWhy } from "../relay.js";
import { newRemoteKey, signRemote, verifyRemote, pairingUrl, REMOTE_ACTIONS } from "../remote.js";
import { keepAwake } from "../wake.js";
import { teamStats, applyMessage } from "../aggregate.js";
import { CARDS, POSES, poseIndex, lightName, fmtSteps } from "../content.js";
import { SLIDES } from "./slides.js";
import { agendaFrame, introFrame, joinFrame, joinNames, questionFrame, questionResults, questionSide, questionMoment, wrapScreen, statusChip } from "./screens.js";
import { renderCard } from "../phone/cards.js";
import { roomPalette, roomBg } from "../phone/theme.js";
import { startDemo } from "./demo.js";
import { esc, pullLamp, CORD } from "./parts.js";
import { rawKpis, saveKpis, encodeKpis, importKpisFromHash, loadKpis } from "../kpis.js";
import { canSign, newHostKey, signer, verifier, stageText, fingerprint, b64url, fromB64url } from "../sign.js";

const stageEl = document.getElementById("stage");
const toolsEl = document.getElementById("tools");
const hintEl = document.getElementById("hint");
stageEl.innerHTML = `<div id="screen"></div><div id="controls"></div><button type="button" id="corner" aria-label="Presenter tools"></button>`;
const screenEl = document.getElementById("screen");
const controlsEl = document.getElementById("controls");
const cornerEl = document.getElementById("corner");

/* The parts of the meeting this presenter runs, read once: changing them in the private data reloads the page */
const PARTS_ON = loadKpis().parts;
const DECK = SLIDES.filter(s => !s.part || PARTS_ON[s.part]);
const SCREENS = [
  ...(PARTS_ON.agenda ? [{ id: "agenda", stage: "lobby" }] : []),   /* the opening, before anyone scans; phones that already joined wait in the lobby */
  { id: "join", stage: "lobby" },
  ...CARDS.map((c, i) => ({ id: "q" + (i + 1), card: i, stage: "q" + (i + 1) })),
  { id: "wrap", stage: "end" },
  ...DECK.map(s => ({ id: s.id, slide: s, stage: s.stage || "talk" }))
];
const FIRST_SLIDE = SCREENS.findIndex(s => s.slide);
/* Where a saved position lands: the same screen, or, if its part was switched off, the next screen that's still on */
const ORDER = ["agenda", "join", ...CARDS.map((_, i) => "q" + (i + 1)), "wrap", ...SLIDES.map(s => s.id)];
function screenFor(id) {
  const i = SCREENS.findIndex(s => s.id === id);
  if (i >= 0) return i;
  const at = ORDER.indexOf(id), j = SCREENS.findIndex(s => ORDER.indexOf(s.id) >= at);
  return at < 0 || j < 0 ? 0 : j;
}

/* ---------- Session and presenter key ---------- */
let session = null, hostKey = null, sign = null, verifyOwn = null;
const keyFor = s => { const k = store.get("host.key." + s); return k && k.priv && k.pub ? k : null; };

/* The meeting's session is saved as host.session; a demo's as host.demo, so neither replaces the other */
const SAVED = config.demo ? "host.demo" : "host.session";
async function freshSession() {
  hostKey = await newHostKey();
  session = await fingerprint(hostKey.pub);   /* the session code is the key's fingerprint */
  store.set("host.key." + session, hostKey);
  store.set(SAVED, session);
  store.set("host.at." + session, SCREENS[0].id);
}

/* The private presenter link carries the key in its #hash: host.html?s=…#key=… */
function importKeyFromHash() {
  const m = location.hash.match(/(?:^#|&)key=([A-Za-z0-9_-]+)/);
  if (!m || !isSessionCode(config.session)) return;
  try {
    const k = JSON.parse(new TextDecoder().decode(fromB64url(m[1])));
    if (k && k.priv && k.pub) { store.set("host.key." + config.session, k); store.set("host.session", config.session); }
  } catch (_) { /* a damaged link: ignore it */ }
}

/* Returns true when this browser may present this session */
async function claimSession() {
  if (!canSign()) return false;
  /* A demo is a real, signed session too (so real phones can join), saved apart from the meeting's */
  const matches = async s => { const k = keyFor(s); return k && (await fingerprint(k.pub)) === s ? k : null; };
  if (isSessionCode(config.session) && !config.demo) {
    session = config.session;
    hostKey = await matches(session);
    if (!hostKey) return false;
  } else {
    const saved = store.get(SAVED);
    const k = isSessionCode(saved) ? await matches(saved) : null;
    if (k) { session = saved; hostKey = k; }
    else await freshSession();   /* also replaces sessions from before the short links */
  }
  sign = await signer(hostKey.priv);
  verifyOwn = await verifier(hostKey.pub);
  return true;
}

/* The attendees' link: the site, then ?s=<16-character code>. It carries no data. */
function joinUrl() {
  const u = new URL("./", location.href);
  u.search = "";
  u.hash = "";
  u.searchParams.set("s", session);
  if (config.customRelay) u.searchParams.set("relay", config.customRelay);
  return u.toString();
}

/* ---------- State ---------- */
let state, feed, newest, screen, relay, demo, lastStage, status = "idle", renderTimer = null, cardStarted = 0;
let lastAt = 0, sendChain = Promise.resolve(), revealed = new Set(), lastStats = null;
let animUntil = 0, animTimer = null, gameStartedAt = 0, talkStartedAt = 0, introOn = false;

/* ---------- The presenter plays along, show-only ----------
   The lamp cord and the cards on the shared screen work like a phone's, but nothing is sent and
   nothing counts: the presenter is never a player, so their stare can't win an award and the results
   never wait for them. Their light and taps are kept per session in this browser, so a reload keeps them. */
let me = null, handsOn = false, handsTimer = null;
function loadMe() {
  const saved = store.get("host.me." + session) || {};
  me = { L: typeof saved.L === "number" ? saved.L : 80, answers: saved.answers && typeof saved.answers === "object" ? saved.answers : {} };
  handsOn = false;
}
const saveMe = () => store.set("host.me." + session, me);
/* While the presenter is mid-play on the card (staring, say), the automatic results wait, so the
   screen isn't swapped under them. Pressing Show answers still works at any time. */
function meAnswer(key, v, now) {
  me.answers[key] = v;
  saveMe();
  clearTimeout(handsTimer);
  handsTimer = setTimeout(() => { handsOn = false; scheduleRender(); }, now ? 0 : 700);
}
function meLight(L) {
  me.L = Math.max(0, Math.min(100, Math.round(L)));
  saveMe();
}

/* Speaker notes: a separate window (notes.html) in this same browser. It follows the screens,
   shows the script with live numbers, can press Back and Next, and has the presenter tools, so the
   P panel never has to open over the shared screen. Nothing here is shared on screen. */
const notesChannel = (() => { try { return new BroadcastChannel("hoc-notes"); } catch (_) { return null; } })();
/* Every presenter tab has its own id (kept across reloads of that tab). The notes window follows the
   one tab that opened it (N opens notes.html#tab=<id>), and a tab obeys only notes messages addressed
   to it, so a second presenter tab in the same browser can never be moved, or speak, by mistake. */
const NONCE = randomCode(10);
let TAB = (() => { try { const t = sessionStorage.getItem("hoc.tab") || randomCode(10); sessionStorage.setItem("hoc.tab", t); return t; } catch (_) { return randomCode(10); } })();
/* A duplicated tab copies sessionStorage, and with it the id: ask, and take a new id if it's in use */
if (notesChannel) notesChannel.postMessage({ type: "tab-check", tab: TAB, nonce: NONCE });
let notesWin = null;
function openNotes() {
  notesWin = window.open("notes.html#tab=" + TAB, "hoc-notes", "width=560,height=820");
  if (notesWin) notesWin.focus();
}
/* Where the presenter is, as the notes window and the phone remote show it (screen ids and labels only) */
function position() {
  const sc = SCREENS[screen], nx = SCREENS[screen + 1];
  const nextBtn = controlsEl.querySelector('[data-go="next"]');
  return {
    id: introOn ? "intro" : sc.id, nextId: introOn ? "join" : nx ? nx.id : null, index: screen, total: SCREENS.length,
    prevId: introOn ? "join" : screen > 0 ? SCREENS[screen - 1].id : null,
    shown: sc.card !== undefined && revealed.has(sc.card),
    nextLabel: sc.slide ? (nx ? "Next slide →" : "Last slide") : nextBtn ? nextBtn.textContent.trim() : "Next →", firstSlide: FIRST_SLIDE
  };
}
function postNotes() {
  queuePos();
  if (!notesChannel || !relay) return;
  notesChannel.postMessage({
    type: "state", tab: TAB, build: BUILD, ...position(),
    screenStartedAt: cardStarted, gameStartedAt, talkStartedAt, stats: lastStats,
    tools: { session, status, why: statusWhy(status, relay && relay.sendCode), demo: !!config.demo, join: joinUrl(), motion: motionOn(), paired: !!remoteKey }
  });
}

/* ---------- Phone remote (see js/remote.js) ----------
   Paired from the notes window only (the pairing code is never on the shared screen). While paired, a
   signed position goes out when the screen, the answers step or the Next label changes; signed Back,
   Next and introduction presses from the phone are obeyed once each, and a phone that asks where the
   presentation is (sync) gets a fresh position. Unpaired, nothing extra is sent. */
let remoteKey = null, posSig = "", posTimer = null, posForce = false, bootAt = 0, cmdChain = Promise.resolve();
function queuePos(force = false) {
  if (!remoteKey || !relay || passive) return;
  posForce = posForce || force;
  clearTimeout(posTimer);
  posTimer = setTimeout(() => { const f = posForce; posForce = false; sendPos(f); }, 100);   /* a quick run of presses sends only where it lands */
}
async function sendPos(force) {
  const key = remoteKey;
  if (!key || !relay || passive) return;
  const p = position(), sig = JSON.stringify(p);
  if (!force && sig === posSig) return;
  posSig = sig;
  const now = Date.now(), ago = t => (t ? Math.max(0, now - t) : null);
  const b = { ...p, el: { screen: ago(cardStarted), game: ago(gameStartedAt), talk: ago(talkStartedAt) }, at: now };
  relay.send({ t: "pos", p: "host", b, mac: await signRemote(key, "pos", session, b) });
}
function onCmd(m, meta) {
  const key = remoteKey;
  if (!key || passive || !m.b || !REMOTE_ACTIONS.includes(m.b.a) || !Number.isSafeInteger(m.b.n)) return;
  /* The relay replays the whole session on load: a press from before this page loaded is never obeyed */
  if (!meta || !Number.isFinite(meta.time) || meta.time * 1000 < bootAt - 15000) return;
  cmdChain = cmdChain.then(async () => {
    if (!(await verifyRemote(key, "cmd", session, m.b, m.mac))) return;
    if (m.b.n <= store.get("host.remote.n." + session, 0)) return;   /* each press once */
    store.set("host.remote.n." + session, m.b.n);
    if (remoteKey !== key || passive || !relay) return;
    if (m.b.a === "next") advance();
    else if (m.b.a === "back") back();
    else if (m.b.a === "intro") toggleIntro();
    else queuePos(true);   /* sync: the phone asks where the presentation is */
  }).catch(() => {});
}
function pair() {
  if (!remoteKey) { remoteKey = newRemoteKey(); store.set("host.remote." + session, remoteKey); posSig = ""; }
  queuePos(true);
  return pairingUrl(location.href, session, remoteKey, config.customRelay);
}
function unpair() {
  remoteKey = null;
  store.set("host.remote." + session, null);
  postNotes();
}
if (notesChannel) notesChannel.onmessage = async e => {
  const d = e.data || {};
  if (d.type === "tab-check" && d.tab === TAB && d.nonce !== NONCE) { notesChannel.postMessage({ type: "tab-taken", nonce: d.nonce }); return; }
  if (d.type === "tab-taken" && d.nonce === NONCE) { TAB = randomCode(10); try { sessionStorage.setItem("hoc.tab", TAB); } catch (_) { /* memory only */ } return; }
  if (!relay || passive) return;
  /* A notes window that hasn't picked a tab yet says hello to everyone; everything else is addressed */
  if (d.type === "hello" && (!d.to || d.to === TAB)) { postNotes(); return; }
  if (d.to !== TAB) return;
  if (d.type === "intro") toggleIntro();
  else if (d.type === "go") { if (d.dir > 0) advance(); else back(); }
  else if (d.type === "tool" && d.a === "kpilink") notesChannel.postMessage({ type: "kpilink", tab: TAB, url: privateLink() });
  else if (d.type === "tool" && d.a === "pair") { notesChannel.postMessage({ type: "pairlink", tab: TAB, url: pair() }); postNotes(); }
  else if (d.type === "tool" && d.a === "unpair") unpair();
  else if (d.type === "tool" && TOOLS.includes(d.a)) await runTool(d.a);
};

/* ---------- One presenter tab per session ----------
   Two tabs on the same session would both sign stages and pull the phones back and forth. A Web Lock
   per session lets only one tab present; another tab on the same session stands by, with a button to
   take over (the first tab then stands by). The lock goes with the tab when it closes. */
let releaseStage = null, passive = false;
function holdStage(steal = false) {
  if (!navigator.locks) return Promise.resolve(true);
  const name = "hoc-present-" + session;
  return new Promise(resolve => {
    navigator.locks.request(name, steal ? { steal: true } : { ifAvailable: true }, lock => {
      if (!lock) { resolve(false); return undefined; }
      resolve(true);
      return new Promise(release => { releaseStage = release; });
    }).catch(() => { if (releaseStage) { releaseStage = null; standBy(); } });   /* another tab took over */
  });
}
function letGoOfStage() {
  const r = releaseStage;
  releaseStage = null;
  if (r) r();
}
function standBy() {
  passive = true;
  if (notesChannel) notesChannel.postMessage({ type: "standby", tab: TAB });   /* a notes window following this tab says so */
  clearTimeout(renderTimer); renderTimer = null;
  if (relay) { relay.close(); relay = null; }
  if (demo) { demo.stop(); demo = null; }
  toolsEl.hidden = true;
  controlsEl.innerHTML = "";
  screenEl.innerHTML = `
  <div class="slide">
    <div class="s-body" style="justify-content: center; max-width: 900px; gap: 24px">
      <h1 class="h">This presentation is open in another tab</h1>
      <p style="margin: 0; font-size: var(--t-head); line-height: 1.4; color: var(--sub)">The phones and the speaker notes follow that tab. Close this one, or present from here instead.</p>
      <div><button type="button" class="ctl primary" data-take>Present from this tab</button></div>
    </div>
  </div>`;
}
screenEl.addEventListener("click", async e => {
  if (!passive || !e.target.closest("[data-take]")) return;
  if (await holdStage(true)) { passive = false; boot(); }
});

/* Animations play on the presenter page even when the laptop asks for reduced motion (it's a
   presentation); P → Animations turns them off. */
const motionOn = () => store.get("host.motion", true) !== false;
const applyMotion = () => document.documentElement.classList.toggle("calm", !motionOn());
applyMotion();

/* Plays an animation class on the screen container; live updates wait until it ends */
function animate(cls) {
  screenEl.classList.remove("enter", "reveal");
  void screenEl.offsetWidth;
  screenEl.classList.add(cls);
  const ms = motionOn() ? 1300 : 0;
  animUntil = Date.now() + ms;
  clearTimeout(animTimer);
  animTimer = setTimeout(() => screenEl.classList.remove(cls), ms);
}

function boot() {
  keepAwake();   /* driven from the phone, the laptop gets no keyboard or mouse for the whole talk */
  state = { players: {}, taps: {}, votes: {} };
  feed = [];
  newest = null;
  lastStage = null;
  lastAt = 0;
  revealed = new Set();
  introOn = false;
  frameKey = null;
  whole = { id: null, html: null };
  remoteKey = store.get("host.remote." + session, null);
  posSig = "";
  bootAt = Date.now();
  screen = screenFor(store.get("host.at." + session));
  store.set("host.at." + session, SCREENS[screen].id);
  loadMe();
  if (relay) relay.close();
  if (demo) demo.stop();
  relay = createRelay({
    session,
    onMessage,
    onStatus: s => { status = s; scheduleRender(); renderTools(); }
  });
  relay.connect();
  /* Simulated players play on this laptop only. Their names go out once per session, as one message
     (the relay counts messages), so real phones skip them. After a reload they catch up at once on every
     screen already shown. */
  if (config.demo) {
    const announce = !store.get("host.demoJoined." + session);
    store.set("host.demoJoined." + session, true);
    /* The first time, they join over a few minutes as a real room does; after a reload, all at once */
    demo = startDemo(m => onMessage(m), { instant: !announce || screen > SCREENS.findIndex(s => s.id === "join") });
    if (announce) relay.send({ t: "joins", p: "host", list: demo.roster });
    demo.catchUp(SCREENS.slice(0, screen).map(s => s.stage));
  }
  show();
}

function onMessage(m, meta) {
  if (m && m.t === "cmd") { onCmd(m, meta); return; }
  if (m && m.t === "pos") return;
  if (m && m.t === "stage") {
    /* Our own earlier stages (after a reload or on a second device) keep the clock moving forward */
    if (verifyOwn && Number.isFinite(m.at) && m.at > lastAt) verifyOwn(stageText(session, m.s, m.at), m.sig).then(ok => { if (ok) lastAt = Math.max(lastAt, m.at); });
    return;
  }
  const known = m && typeof m.p === "string" ? state.players[m.p] : null;
  const first = m && ((m.t === "ans" && known?.answers?.[m.k] === undefined) || (m.t === "join" && !known));
  if (!applyMessage(state, m)) return;
  if (m.t === "join") newest = state.players[m.p];
  /* A moment per player per card, read after a random delay so it can't be matched to whoever just answered */
  if (first) {
    setTimeout(() => {
      const line = moment(m.t, m.k, state.players[m.p]);
      if (!line || feed.slice(0, 4).includes(line)) return;
      feed.unshift(line);
      feed = feed.slice(0, 12);
      scheduleRender();
    }, 2000 + Math.random() * 6000);
  }
  scheduleRender();
}

function moment(t, k, p) {
  if (!p) return null;
  const a = p.answers || {};
  if (t === "join") return typeof a.light === "number" && (a.light < 10 || a.light > 90) ? `Someone set the light to ${lightName(a.light)}.` : null;
  const v = a[k];
  switch (k) {
    case "posture": return `Someone turned the dial to ${POSES[poseIndex(v)]}.`;
    case "fuel": return v.coffee >= 4 ? `Someone stacked ${v.coffee} cups of coffee yesterday.` : v.water >= 5 ? `Someone drank ${v.water} glasses of water yesterday.` : null;
    case "steps": return v.office - v.home >= 5000 ? `Someone walks ${fmtSteps(v.office - v.home)} fewer steps a day at home.` : v.home > v.office ? "Someone walks more at home than at the office." : null;
    case "stare": return Math.abs(v - 20) <= 0.3 ? `Someone stopped the clock at ${v.toFixed(1)} seconds.` : null;
    case "coworker": return { cat: "Someone’s most frequent coworker is the cat.", kids: "Someone’s most frequent coworker is the kids.", door: "Someone’s most frequent coworker is the doorbell.", chat: "Someone’s most frequent coworker is the family group chat." }[v];
    case "laptop": return v === "bed" ? "Someone’s laptop lives in bed with them." : v === "lap" ? "Someone works from the sofa office." : null;
    case "lunch": return v === "none" ? "Someone skipped lunch yesterday." : null;
    case "news": return v === "refresh" ? "Someone refreshes the news before the alerts arrive." : null;
    case "logoff": return v === "open" || v === "meeting" ? "Someone’s laptop is still open at 5:00." : null;
    case "verdict": return v === 10 ? "Someone is never going back to the office." : v === 0 ? "Someone wants the office back." : null;
    default: return null;
  }
}

/* ---------- Rendering ---------- */
function scheduleRender() {
  if (renderTimer || passive) return;
  renderTimer = setTimeout(() => { renderTimer = null; render(); }, Math.max(250, animUntil - Date.now()));
}

/* The join, introduction and card screens keep a fixed frame while their live parts ([data-live])
   update, so the lamp cord and the card on screen can be played without being redrawn mid-drag.
   The other screens redraw whole. */
let frameKey = null, unmount = () => {}, liveHtml = {};
function setFrame(key, html) {
  if (key && key === frameKey) return false;
  unmount();
  unmount = () => {};
  document.body.style.background = "";
  screenEl.innerHTML = html;
  frameKey = key;
  liveHtml = {};
  return true;
}
/* The wrap-up and the slides redraw whole, but only when something on them changed. While the
   presenter has text selected on the same slide, new numbers wait until the selection is cleared,
   so a highlight isn't wiped by an incoming tap. Moving to another screen always redraws. */
let whole = { id: null, html: null }, waitingForDeselect = false;
function setWhole(id, html) {
  const same = frameKey === null && whole.id === id;
  if (same && whole.html === html) return;
  const sel = getSelection();
  if (same && sel && !sel.isCollapsed && screenEl.contains(sel.anchorNode)) {
    if (!waitingForDeselect) {
      waitingForDeselect = true;
      const check = () => { if (getSelection().isCollapsed) { document.removeEventListener("selectionchange", check); waitingForDeselect = false; scheduleRender(); } };
      document.addEventListener("selectionchange", check);
    }
    return;
  }
  setFrame(null, html);
  whole = { id, html };
}
function live(name, html) {
  if (liveHtml[name] === html) return false;
  const el = screenEl.querySelector(`[data-live="${name}"]`);
  if (!el) return false;
  el.innerHTML = html;
  liveHtml[name] = html;
  return true;
}

function render() {
  if (passive || !relay) return;
  const sc = SCREENS[screen];
  const stats = lastStats = teamStats(state);
  const card = sc.card !== undefined ? CARDS[sc.card] : null;
  const answered = card ? stats.answered[card.key] || 0 : 0;
  const everyone = stats.joined > 0 && answered >= stats.joined;
  /* Results appear by themselves once everyone has finished (a tap, Done on a drag card, Stop on the
     stare), or when the presenter asks */
  const autoReveal = card && everyone && answered >= config.minGroup && !revealed.has(sc.card) && !handsOn;
  if (autoReveal) revealed.add(sc.card);
  if (sc.id === "agenda") {
    setFrame("agenda", agendaFrame(loadKpis().agenda));
  } else if (sc.id === "join" && introOn) {
    setFrame("intro", introFrame(loadKpis().intro, joinUrl()));
    live("count", String(stats.joined));
  } else if (sc.id === "join") {
    if (setFrame("join", joinFrame(joinUrl()))) mountLamp();
    live("count", String(stats.joined));
    if (live("names", joinNames(state.players, newest))) fitNames();
  } else if (card) {
    const shown = revealed.has(sc.card);
    if (setFrame(`${sc.id}:${shown ? "results" : "play"}`, questionFrame(sc.card, shown)) && !shown) mountPlay(card);
    live("side", questionSide(sc.card, stats, state.players, shown));
    /* No moments during the 20-second stare until its results are up: a changing line distracts from
       counting, and "someone stopped at 19.8" would give the time away */
    live("moment", card.kind === "stare" && !shown ? "" : questionMoment(feed));
    if (shown) live("results", questionResults(sc.card, stats));
  } else if (sc.id === "wrap") {
    setWhole("wrap", wrapScreen({ reports: stats.done, feed, status }));
  } else {
    setWhole(sc.id, sc.slide.render(DECK.indexOf(sc.slide) + 1, DECK.length, stats));
  }
  live("status", statusChip(status));
  if (autoReveal) animate("reveal");
  if (notesChannel && !render.notesTimer) render.notesTimer = setTimeout(() => { render.notesTimer = null; postNotes(); }, 600);
  /* The main button: "Show answers" first, then "Next card". Only its text changes here, never the element */
  const next = controlsEl.querySelector('[data-go="next"]');
  if (next && card) {
    const label = canReveal() ? "Show answers" : sc.card === CARDS.length - 1 ? "Finish and send reports →" : "Next card →";
    if (next.textContent !== label) next.textContent = label;
    next.classList.toggle("ready", everyone);
  }
}

/* Every name that joined stays on the join screen: the name tags shrink until they all fit */
function fitNames() {
  const box = document.getElementById("names");
  if (!box) return;
  let size = 17;
  box.style.setProperty("--chip", size + "px");
  while (box.scrollHeight > box.clientHeight + 1 && size > 9) {
    size -= 1;
    box.style.setProperty("--chip", size + "px");
  }
}

/* The card on screen, playable like a phone's (same renderers), show-only: see meAnswer */
function mountPlay(card) {
  const el = document.getElementById("play");
  if (!el) return;
  handsOn = false;
  const stop = renderCard(el, card, me.answers[card.key], (v, now) => meAnswer(card.key, v, now));
  el.addEventListener("pointerdown", () => { handsOn = true; clearTimeout(handsTimer); });
  /* A picked button lets go of the focus, so Space and Enter still move the presentation on.
     The 20-second stare's button keeps it: Space is a handy Stop. */
  el.addEventListener("click", e => { const b = e.target.closest("button"); if (b && !b.matches("[data-act]")) b.blur(); });
  unmount = stop;
}

/* The join screen's lamp: pull the cord (or focus it and press ↑ ↓) to set the presenter's room light.
   The screen takes that light, like a phone's landing page: the same three palettes, and a background
   that brightens smoothly with the cord. The slides stay in daylight. */
const HOST_VARS = { bg: "bg", panel: "panel", panel2: "panel2", line: "line", line2: "line", ink: "ink", sub: "sub", muted: "muted", deco: "deco", accent: "accent", "accent-text": "accentText", tint: "tint", "tint-ink": "tintInk" };
function lightRoom(slide, L) {
  const p = roomPalette(L);
  Object.entries(HOST_VARS).forEach(([v, k]) => slide.style.setProperty("--" + v, p[k]));
  slide.style.setProperty("--bg", roomBg(L));
  document.body.style.background = roomBg(L);   /* any space around the stage follows the room too */
}
function mountLamp() {
  const box = document.getElementById("pull-lamp"), cord = document.getElementById("cord");
  if (!box || !cord) return;
  const slide = box.closest(".slide");
  const draw = () => {
    lightRoom(slide, me.L);
    box.innerHTML = pullLamp(me.L, lightName(me.L));
    cord.setAttribute("aria-valuenow", String(me.L));
    cord.setAttribute("aria-valuetext", lightName(me.L));
  };
  const toY = y => { meLight((y - CORD.top) / CORD.run * 100); draw(); };
  let pulling = false;
  const fromPointer = e => { const r = box.getBoundingClientRect(); toY((e.clientY - r.top) / r.height * 720); };
  cord.addEventListener("pointerdown", e => { e.preventDefault(); pulling = true; try { cord.setPointerCapture(e.pointerId); } catch (_) { /* older browsers */ } fromPointer(e); });
  cord.addEventListener("pointermove", e => { if (pulling) fromPointer(e); });
  ["pointerup", "pointercancel"].forEach(ev => cord.addEventListener(ev, () => { pulling = false; cord.blur(); }));
  cord.addEventListener("keydown", e => {
    const d = { ArrowDown: 5, ArrowUp: -5 }[e.key];
    if (d === undefined) return;
    e.preventDefault();
    meLight(me.L + d);
    draw();
  });
  draw();
}

/* The control bar is rebuilt only when the screen changes, so a click is never lost to a live update */
function renderControls() {
  const sc = SCREENS[screen];
  const backBtn = `<button type="button" class="ctl ghost" data-go="back" aria-label="Back">← Back</button>`;
  if (sc.slide) {
    controlsEl.className = "controls quiet";
    controlsEl.innerHTML = `<button type="button" class="ctl round" data-go="back" aria-label="Previous slide">‹</button><button type="button" class="ctl round" data-go="next" aria-label="Next slide" ${screen === SCREENS.length - 1 ? "disabled" : ""}>›</button>`;
    return;
  }
  controlsEl.className = "controls";
  if (sc.id === "agenda") {
    controlsEl.innerHTML = `<span class="ctl-note"></span><button type="button" class="ctl primary" data-go="next">QR code →</button>`;
  } else if (sc.id === "join") {
    /* The introduction leads back to the QR code screen; the game starts from there */
    controlsEl.innerHTML = introOn
      ? `<span class="ctl-note"></span><button type="button" class="ctl primary" data-go="next">QR code →</button>`
      : `<button type="button" class="ctl ghost small" data-go="intro">Introduction</button><span class="ctl-note"></span><button type="button" class="ctl primary" data-go="next">Start the game →</button>`;
  } else if (sc.card !== undefined) {
    const last = sc.card === CARDS.length - 1;
    controlsEl.innerHTML = `${backBtn}<span class="ctl-note"></span><button type="button" class="ctl primary" data-go="next">${last ? "Finish and send reports →" : "Next card →"}</button>`;
  } else {
    controlsEl.innerHTML = `${backBtn}<span class="ctl-note"></span><button type="button" class="ctl primary" data-go="next">Start the talk →</button>`;
  }
}

function show() {
  if (passive || !relay) return;
  cardStarted = Date.now();
  const sc = SCREENS[screen];
  if (sc.card !== undefined && !gameStartedAt) gameStartedAt = cardStarted;
  if (sc.slide && !talkStartedAt) talkStartedAt = cardStarted;
  renderControls();
  render();
  animate("enter");
  publishStage();
  postNotes();
}

function fit() {
  const s = Math.min(innerWidth / 1280, innerHeight / 720);
  stageEl.style.transform = `translate(-50%, -50%) scale(${s})`;
}

/* ---------- Navigation and phone stages ---------- */
/* Every card gets a "Show answers" step. Below the minimum group the screen says how many more are
   needed, and the counts fill in by themselves when the 5th answer arrives. */
/* Next shows a card's answers first, but only when there's something to show: below config.minGroup
   answers the counts stay hidden anyway, so Next goes straight to the next card. When the 5th answer
   arrives the button turns back into Show answers (render() relabels it, and the notes window follows). */
function canReveal() {
  const sc = SCREENS[screen];
  if (sc.card === undefined || revealed.has(sc.card)) return false;
  return (teamStats(state).answered[CARDS[sc.card].key] || 0) >= config.minGroup;
}

/* Next: on a card, show its answers first (like Kahoot's results), then move on */
function advance() {
  if (introOn) { toggleIntro(false); return; }   /* the introduction's next screen is the QR code screen */
  if (canReveal()) { revealed.add(SCREENS[screen].card); render(); animate("reveal"); postNotes(); return; }
  go(screen + 1);
}

function go(i) {
  const to = Math.max(0, Math.min(SCREENS.length - 1, i));
  if (to === screen) return;
  handsOn = false;
  screen = to;
  introOn = false;
  store.set("host.at." + session, SCREENS[screen].id);
  show();
}

/* Back closes the introduction first */
const back = () => (introOn ? toggleIntro(false) : go(screen - 1));

/* The introduction: shown over the join screen (Introduction button, or I), phones stay in the lobby */
function toggleIntro(on = !introOn) {
  if (SCREENS[screen].id !== "join" || on === introOn) return;
  introOn = on;
  renderControls();
  render();
  animate("enter");
  postNotes();
}

/* Tells phones on this session that it's over, so they ask for the new QR code instead of waiting */
function closeSession() {
  sendChain = sendChain.then(async () => {
    const at = lastAt = Math.max(Date.now(), lastAt + 1);
    const msg = { t: "stage", p: "host", s: "closed", at };
    if (sign) { msg.pk = hostKey.pub; msg.sig = await sign(stageText(session, "closed", at)); }
    relay.send(msg);
  }).catch(() => {});
  return sendChain;
}

function publishStage() {
  const s = SCREENS[screen].stage;
  if (s === lastStage) return;
  lastStage = s;
  if (demo) demo.onStage(s);
  /* Signed and sent in order; `at` only ever grows, so phones can drop replays */
  sendChain = sendChain.then(async () => {
    const at = lastAt = Math.max(Date.now(), lastAt + 1);
    const msg = { t: "stage", p: "host", s, at };
    if (sign) { msg.pk = hostKey.pub; msg.sig = await sign(stageText(session, s, at)); }
    relay.send(msg);
  }).catch(() => { /* never block later stages */ });
}

controlsEl.addEventListener("click", e => {
  const b = e.target.closest("[data-go]");
  if (!b) return;
  const g = b.dataset.go;
  b.blur();
  if (g === "next") advance(); else if (g === "intro") toggleIntro(); else back();
});

document.addEventListener("keydown", e => {
  if (!relay || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;   /* the dial and the lamp cord use the arrows */
  const t = e.target.closest ? e.target : null;
  if (t && t.closest("input, textarea") && e.key !== "Escape") return;
  if (t && t.closest("button") && (e.key === " " || e.key === "Enter")) return;   /* the button handles it */
  const k = e.key;
  if (k === "ArrowRight" || k === " " || k === "PageDown" || k === "Enter") { e.preventDefault(); advance(); }
  else if (k === "ArrowLeft" || k === "PageUp") { e.preventDefault(); back(); }
  else if (k === "Home") go(0);
  else if (k === "i" || k === "I") toggleIntro();
  else if (k === "f" || k === "F") toggleFullscreen();
  else if (k === "p" || k === "P") toggleTools();
  else if (k === "n" || k === "N") openNotes();
  else if (k === "Escape") { if (!toolsEl.hidden) toolsEl.hidden = true; else toggleIntro(false); }
});

function toggleFullscreen() {
  try {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  } catch (_) { /* not allowed here */ }
}

/* ---------- Presenter tools (P) ---------- */
/* Which copy of the private data this browser has, so an old one is easy to spot */
function savedLine() {
  const k = loadKpis(), has = Object.keys(rawKpis()).length > 0;
  const text = !has ? "Saved here: nothing yet."
    : k.updated ? `Saved here: the copy dated ${esc(k.updated)}${k.intro.name ? `, for ${esc(k.intro.name)}` : ""}. If docs/kpis.json has a later date, paste it again.`
    : "Saved here: an older copy with no date. Paste the latest docs/kpis.json.";
  return `<span style="font-size: 12px; font-weight: 700; color: ${k.updated || !has ? "#1E7F55" : "#A15C00"}">${text}</span>`;
}
function toggleTools() { toolsEl.hidden = !toolsEl.hidden; renderTools(); }
/* On a phone or tablet there is no P key: the top-right corner of the stage (where Live sits on the game
   screens) is an invisible button that opens the tools, on every screen; their Close button puts them away */
cornerEl.addEventListener("click", e => { e.preventDefault(); toggleTools(); });

function renderTools() {
  if (toolsEl.hidden) return;
  if (toolsEl.contains(document.activeElement) && ["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
  toolsEl.innerHTML = `
    <div class="tools-head"><h2>Presenter tools</h2><button type="button" data-a="close" aria-label="Close the presenter tools">Close</button></div>
    <span style="color: #5F6A6B; font-size: 12px">The same tools are in the speaker notes window (N), so during the meeting you never need to open this panel on the shared screen. On a phone or tablet, tap the slide’s top-right corner (where Live shows on the game screens) to open this panel, and Close to put it away.</span>
    <span>Session <code>${esc(session)}</code> · relay <b>${esc(STATUS_LABEL[status] || status)}</b>${config.demo ? " · demo" : ""}</span>
    ${statusWhy(status, relay && relay.sendCode) ? `<span class="why">${esc(statusWhy(status, relay && relay.sendCode))}</span>` : ""}
    <span>Join link</span><code>${esc(joinUrl())}</code>
    <button type="button" data-a="copy">Copy join link</button>
    <button type="button" data-a="notes">Open speaker notes (N): a separate window only you see</button>
    <button type="button" data-a="full">Full screen (F)</button>
    <button type="button" data-a="talk">Skip to the talk${PARTS_ON.kpis ? " (KPI slides)" : ""}</button>
    <button type="button" data-a="motion">Animations: ${motionOn() ? "on" : "off"}</button>
    <button type="button" data-a="reset" class="strong">Reset for the meeting: no demo players, no answers, new QR code, opens on ${PARTS_ON.agenda ? "the agenda" : "the QR code screen"}</button>
    <button type="button" data-a="new">${config.demo ? "Start a new demo (new QR code)" : "Start a new session (clears rehearsal answers)"}</button>
    <button type="button" data-a="demo">${config.demo ? "Leave demo mode" : "Demo: add 14 simulated players (real phones can join too)"}</button>
    <form id="kpiform" style="display: flex; flex-direction: column; gap: 6px; padding-top: 8px; border-top: 1px solid #DDD3C2">
      <b>Private slide data: your introduction and the KPIs</b>
      <span style="color: #5F6A6B; font-size: 12px">Paste the JSON from docs/kpis.json. It stays in this browser only and is never published.</span>
      ${savedLine()}
      <textarea name="kpi" rows="9" spellcheck="false">${esc(JSON.stringify(rawKpis(), null, 2))}</textarea>
      <button type="submit">Save</button>
      <button type="button" data-a="kpilink">Copy a private presenter link (this session, its key and these KPIs)</button>
    </form>
    <ul class="keys"><li>→ Space PageDown: next</li><li>← PageUp: back</li><li>I: your introduction (on the QR code screen)</li><li>F: full screen</li><li>N: speaker notes</li><li>P or Esc: close this panel</li></ul>
    <span style="color: #5F6A6B; font-size: 12px">You can play along on the shared screen: pull the lamp cord on the QR code screen, or do the 20-second stare with everyone. It’s show-only: nothing you do there is sent or counted.</span>`;
}

toolsEl.addEventListener("submit", async e => {
  e.preventDefault();
  const btn = e.target.querySelector('[type="submit"]');
  try {
    saveKpis(JSON.parse(e.target.elements.kpi.value));
  } catch (_) {
    btn.textContent = "That isn't valid JSON. Check commas and quotes.";
    return;
  }
  await runTool("kpis");   /* redraw the introduction and slides with the new details */
  const again = toolsEl.querySelector('#kpiform [type="submit"]');
  if (again) again.textContent = "Saved";
});

/* The private presenter link: this session, its key and the saved slide data, in the #hash */
function privateLink() {
  const u = new URL("host.html", location.href);
  u.search = "";
  if (!config.demo) u.searchParams.set("s", session);
  if (config.customRelay) u.searchParams.set("relay", config.customRelay);
  u.hash = "kpi=" + encodeKpis(rawKpis()) + (hostKey ? "&key=" + b64url(new TextEncoder().encode(JSON.stringify(hostKey))) : "");
  return u.toString();
}

/* The tools' actions, shared by this panel and the speaker notes window (which asks first where a
   question is needed, so these don't) */
const RESET_ASK = `Reset for the meeting? Simulated players and all answers are cleared, a new QR code is made, and the presenter opens on ${PARTS_ON.agenda ? "the agenda" : "the QR code screen"}. Phones on the old code are told to scan the new one.`;
const TOOLS = ["talk", "motion", "new", "reset", "demo", "kpis"];
/* A new session: a new key and QR code, no answers, back on the agenda. Phones on the old code are
   told to scan the new one. */
async function newSession() {
  await closeSession();
  letGoOfStage();
  await freshSession();
  await holdStage();
  sign = await signer(hostKey.priv);
  verifyOwn = await verifier(hostKey.pub);
  const u = new URL(location.href); u.searchParams.delete("s"); history.replaceState(null, "", u);
  boot();
}
/* Before leaving the page, give the "closed" stage a moment to reach the relay */
const sent = () => new Promise(done => {
  const t0 = Date.now();
  const tick = () => ((!relay.outbox.length && !relay.flushing) || Date.now() - t0 > 2500 ? done() : setTimeout(tick, 100));
  tick();
});
async function runTool(a) {
  if (a === "motion") {
    store.set("host.motion", !motionOn());
    applyMotion();
  } else if (a === "talk") {
    toolsEl.hidden = true;
    go(FIRST_SLIDE);
  } else if (a === "new") {
    await newSession();
  } else if (a === "reset") {
    /* Reset for the meeting: no simulated players, no rehearsal answers, a new QR code, on the agenda.
       From a demo, the demo's phones are told to scan the new code, and the meeting page (opened
       without ?demo) picks up the reset flag and starts its own new session. */
    toolsEl.hidden = true;
    if (config.demo) {
      await closeSession();
      await sent();
      store.remove("host.demo");
      store.set("host.reset", true);
      const u = new URL(location.href);
      u.searchParams.delete("demo"); u.searchParams.delete("s"); u.hash = "";
      location.href = u.toString();
      return;
    }
    await newSession();
  } else if (a === "demo") {
    const u = new URL(location.href);
    if (config.demo) u.searchParams.delete("demo"); else u.searchParams.set("demo", "");
    location.href = u.toString().replace("demo=", "demo");
    return;
  } else if (a === "kpis") {   /* the slide data was saved in this browser: redraw what uses it */
    if (JSON.stringify(loadKpis().parts) !== JSON.stringify(PARTS_ON)) { location.reload(); return; }   /* parts added or removed: rebuild the screens */
    frameKey = null; whole = { id: null, html: null };
    render();
  }
  renderTools();
  postNotes();
}

toolsEl.addEventListener("click", async e => {
  const a = e.target.closest("[data-a]")?.dataset.a;
  if (a === "close") { toolsEl.hidden = true; return; }
  if (a === "full") { toolsEl.hidden = true; toggleFullscreen(); return; }
  if (a === "kpilink") {
    try { await navigator.clipboard.writeText(privateLink()); e.target.textContent = "Copied. Share it privately only."; } catch (_) { e.target.textContent = "Copy failed"; }
  } else if (a === "copy") {
    try { await navigator.clipboard.writeText(joinUrl()); e.target.textContent = "Copied"; } catch (_) { e.target.textContent = "Copy failed. Select the link above."; }
  } else if (a === "notes") {
    openNotes();
  } else if (a === "new") {
    if (confirm("Start a new session? Phones on the old QR code will be told to scan the new one.")) await runTool("new");
  } else if (a === "reset") {
    if (confirm(RESET_ASK)) await runTool("reset");
  } else if (TOOLS.includes(a)) {
    await runTool(a);
  }
});

/* Someone else's session: a locked page that sends nothing */
function locked() {
  screenEl.innerHTML = `
  <div class="slide">
    <div class="s-body" style="justify-content: center; max-width: 900px; gap: 24px">
      <h1 class="h">This presenter view is locked</h1>
      <p style="margin: 0; font-size: 26px; line-height: 1.4; color: var(--sub)">${canSign()
        ? "The game is run from the presenter’s own browser, and phones only follow that one. Opening this page changes nothing for anyone."
        : "This browser can’t sign the presenter’s moves here. Open the presenter page over https (GitHub Pages) or on localhost."}</p>
      <p style="margin: 0; font-size: 19px; line-height: 1.5; color: var(--muted)">Presenting? Open host.html without a session code to start your own session, or use your private presenter link.</p>
    </div>
  </div>`;
}

addEventListener("resize", fit);
/* A private link opened in a tab that already shows this page only changes the #hash, which doesn't
   reload anything: reload, so the link's data (and key) are read like on a fresh open */
addEventListener("hashchange", () => { if (/(?:^#|&)(kpi|key)=/.test(location.hash)) location.reload(); });
importKeyFromHash();
importKpisFromHash();
if (location.hash) history.replaceState(null, "", location.pathname + location.search);
fit();
claimSession().then(async ok => {
  if (!ok) { locked(); return; }
  if (!(await holdStage())) { standBy(); return; }
  boot();   /* the key hints live in the tools panel (P) and the notes window, not on the shared screen */
  /* Reset for the meeting, pressed in a demo: this meeting page finishes it with a new session */
  if (!config.demo && store.get("host.reset")) { store.remove("host.reset"); await runTool("reset"); }
  if (config.demo) document.body.insertAdjacentHTML("beforeend", `<div class="demo-badge" title="Simulated players are playing. Before the meeting: P → Reset for the meeting.">Demo · simulated players</div>`);
});
