/* Message transport over one session topic on the game's own relay (relay/worker.js, a Cloudflare Worker;
   dev/server.mjs is the local stand-in). ntfy.sh was used until it refused messages from web pages
   (16 Dec 2026); the message shape is still ntfy's.
   - Subscribe: a WebSocket to <topic>/ws?since=all, so a reloaded page replays the whole session; after a
     drop it reconnects with since=<last id> and gets only what it missed. "ping" every 20 s is answered
     "pong" (without waking the relay); silence for 50 s means a dead connection, so it reconnects.
     It also reconnects at once when the phone comes back online or the page comes back into view.
   - Publish:   plain POST to the topic URL (a "simple" CORS request, no preflight).
   - Messages are de-duplicated by id, in case a replay repeats one.
   - Failed publishes go to an outbox and are retried, so a flaky phone connection loses nothing.
   - Receiving and sending can fail apart: the relay can refuse a page's messages (HTTP 403 or 429) while
     its stream still comes in. The status says so ("refused" on a 429, "unsent" after two failures in a
     row), so a presenter whose moves aren't getting out isn't shown "Live". */
import { config, topicFor } from "./config.js";

class Relay {
  constructor({ session, onMessage, onStatus }) {
    this.url = `${config.relay}/${encodeURIComponent(topicFor(session))}`;
    this.onMessage = onMessage || (() => {});
    this.onStatus = onStatus || (() => {});
    this.seen = new Set();
    this.status = "idle";
    this.recv = "idle";      /* the stream: connecting, live, reconnecting, offline */
    this.sendFail = null;    /* null, "refused" (HTTP 429) or "unsent" */
    this.sendCode = null;    /* the relay's last refusal: an HTTP status, or 0 for no answer */
    this.fails = 0;
    this.outbox = [];
    this.ws = null;
    this.lastId = null;      /* the newest message seen, to resume after a drop */
    this.tries = 0;
    this.heard = 0;
    this.stopped = true;
    this.retryTimer = null;
    this.pingTimer = null;
    this.flushTimer = null;
  }

  connect() {
    this.close();
    this.stopped = false;
    /* Back online, or back in view (a phone that was locked): send what's waiting and reconnect now */
    if (!this.onOnline && typeof addEventListener === "function") {
      addEventListener("online", this.onOnline = () => { this._flush(); this._wake(); });
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") this._wake(); });
    }
    if (typeof WebSocket === "undefined") { this._recv("offline"); return; }
    if (this.recv === "idle") this._recv("connecting");
    let ws;
    try { ws = new WebSocket(`${this.url.replace(/^http/, "ws")}/ws?since=${encodeURIComponent(this.lastId || "all")}`); }
    catch (_) { this._recv("offline"); this._later(); return; }
    this.ws = ws;
    ws.onopen = () => { if (this.ws !== ws) return; this.tries = 0; this.heard = Date.now(); this._recv("live"); };
    ws.onmessage = e => { if (this.ws !== ws) return; this.heard = Date.now(); if (e.data !== "pong") this._handle(e.data); };
    ws.onclose = () => { if (this.ws !== ws) return; this._drop(); };
    this.pingTimer = setInterval(() => this._ping(), 20000);
  }

  _ping() {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return;
    if (Date.now() - this.heard > 50000) { this._drop(); return; }   /* silently dead (a phone that changed network) */
    try { ws.send("ping"); } catch (_) { /* closing */ }
  }

  /* The connection is gone: try again, sooner at first (1, 2, 4, 8, then every 15 s) */
  _drop() {
    const ws = this.ws;
    this.ws = null;
    clearInterval(this.pingTimer);
    if (ws) { ws.onclose = null; try { ws.close(); } catch (_) { /* already closed */ } }
    if (this.stopped) return;
    this._recv(this.tries >= 3 ? "offline" : "reconnecting");
    this._later();
  }

  _later(ms) {
    clearTimeout(this.retryTimer);
    const wait = ms ?? Math.min(15000, 1000 * 2 ** Math.min(this.tries, 4));
    this.tries++;
    this.retryTimer = setTimeout(() => { if (!this.stopped) this.connect(); }, wait);
  }

  _wake() {
    if (this.stopped || (this.ws && this.ws.readyState <= 1)) return;
    this.tries = 0;
    this._later(0);
  }

  /* Fire and forget: queues on failure and retries every few seconds. Only the newest stage matters to
     a phone, so a stage replaces any older one still waiting and goes ahead of everything else waiting
     (the head may be on its way already): a move never queues behind the demo players' joins. */
  send(payload) {
    if (payload && payload.t === "stage") {
      const busy = this.flushing ? 1 : 0;
      this.outbox = this.outbox.filter((m, i) => i < busy || !(m && m.t === "stage"));
      this.outbox.splice(busy, 0, payload);
    } else {
      this.outbox.push(payload);
    }
    this._flush();
  }

  async _flush() {
    if (this.flushing) return;
    this.flushing = true;
    clearTimeout(this.flushTimer);
    while (this.outbox.length) {
      const head = this.outbox[0];
      let code = 0, retry = NaN;
      try {
        const res = await fetch(this.url, { method: "POST", body: JSON.stringify(head), cache: "no-store" });
        if (res.ok || res.status === 400 || res.status === 413) {
          /* Sent, or a message the relay will never take (malformed, too big): it mustn't hold up the rest */
          if (this.outbox[0] === head) this.outbox.shift();
          this.fails = 0;
          this._sending(null, null);
          continue;
        }
        code = res.status;
        retry = Number(res.headers.get("Retry-After"));
      } catch (_) { /* no answer: offline, blocked, or the relay is down */ }
      this.fails++;
      if (code === 429) this._sending("refused", 429);
      else if (this.fails >= 2) this._sending("unsent", code);
      /* Too many requests: wait as long as the relay asks (10 s if it doesn't say), at most 30 s, so the
         retries don't use up the allowance as it comes back */
      const wait = code === 429 ? Math.min(30, retry > 0 ? Math.max(4, retry) : 10) * 1000 : 4000;
      this.flushTimer = setTimeout(() => this._flush(), wait);
      break;
    }
    this.flushing = false;
  }

  close() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onclose = null; try { ws.close(); } catch (_) { /* already closed */ } }
  }

  _handle(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || msg.event !== "message" || typeof msg.message !== "string") return;
    if (msg.id) {
      if (this.seen.has(msg.id)) return;
      this.seen.add(msg.id);
      this.lastId = msg.id;
    }
    let payload;
    try { payload = JSON.parse(msg.message); } catch (_) { return; }
    if (payload && typeof payload === "object") this.onMessage(payload, { id: msg.id, time: msg.time });
    this._recv("live");
  }

  _recv(s) { this.recv = s; this._emit(); }
  _sending(fail, code) { this.sendFail = fail; this.sendCode = code; this._emit(); }
  /* A refusal to send outranks a live stream: what matters is whether the phones get the moves */
  _emit() {
    const status = this.sendFail || this.recv;
    if (status === this.status) return;
    this.status = status;
    this.onStatus(status);
  }
}

export const STATUS_LABEL = { live: "Live", connecting: "Connecting", reconnecting: "Reconnecting", offline: "Offline", idle: "Starting", refused: "Not sending", unsent: "Not sending" };
/* What the presenter sees in the tools when moves aren't getting out */
export function statusWhy(status, code) {
  if (status === "refused") return "Your moves aren’t reaching the phones: the relay is refusing messages from this connection for now (too many; HTTP 429). It clears after a while, and the page keeps retrying. Phones stay where they are until then.";
  if (status === "unsent") return `Your moves aren’t reaching the phones: ${code === 403 ? "the relay refused this page (HTTP 403: it only takes messages from the game’s own site)" : code ? `the relay answered HTTP ${code}` : "the relay can’t be reached from this connection"}. Check the connection; the page keeps retrying.`;
  return "";
}

/* Demo mode uses the real relay too, so real phones can join a demo; its simulated players stay local. */
export const createRelay = opts => new Relay(opts);
