/* Demo mode (host.html?demo): 14 simulated players with the sample answers used in the
   proposal PDF. They follow the presenter like real phones: join in the lobby, answer the card
   on screen, tap the confessions and vote during the talk. They run on the presenter's laptop
   only, alongside any real phones that scan the QR code.

   Their timing comes from the two real sessions (15 Nov, 40 players; 2 Dec, 236 players): seconds
   from a screen appearing to each answer, as quantiles p0, p10, p25, p50, p75, p90, p98. Each player
   draws its own time from these, spread over the whole curve, so the answered count climbs like a real
   room's: a quick few, most between 10 and 30 seconds, a slow tail. Joins are the exception: the real
   rooms took minutes (people scanned while the presenter talked), which is too slow to rehearse with,
   so they come in over about 20 seconds instead, half in the first 6. A player who joins after a card
   was shown starts from the card on screen, like a real phone. */
import { NICKNAMES, CARDS } from "../content.js";

const QUANT = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 0.98];
const TIMING = {
  cards: {
    posture: [2, 13, 16, 22, 31, 40, 51], laptop: [3, 7, 9, 11, 15, 20, 25], morning: [3, 12, 16, 19, 23, 29, 38],
    fuel: [8, 13, 15, 19, 25, 30, 36], stand: [4, 7, 9, 12, 15, 21, 29], steps: [3, 12, 15, 20, 28, 42, 48],
    coworker: [3, 5, 8, 11, 17, 24, 34], lunch: [5, 9, 11, 14, 19, 26, 34], news: [5, 10, 13, 17, 22, 26, 33],
    logoff: [7, 10, 13, 16, 21, 26, 32], verdict: [3, 5, 6, 10, 15, 21, 38]
  },
  stareStart: [5.1, 7.9, 9.8, 15.5, 20.5, 29.8, 50.1],   /* before pressing Start; the stop adds the player's own count */
  taps: { c1: [2, 8, 10, 15, 25, 33, 45], c2: [3, 4, 6, 9, 15, 23, 28], c3: [3, 5, 6, 8, 14, 38, 64], vote: [4, 7, 9, 14, 18, 20, 22] },
  join: [0, 1.5, 3, 6, 10, 15, 20],   /* after the demo opens: half in about 6 s, all in about 20 s (the real rooms took minutes) */
  done: [0, 0, 0, 0, 1, 15, 30]          /* the private report, after the wrap-up */
};
/* The cards you drag or count send their draft when the presenter moves on, like a real phone's */
const DRAFTS = new Set(["posture", "fuel", "steps"]);

/* Inverse of the quantile curve, by straight lines between the points */
function draw(q, u) {
  for (let i = 1; i < QUANT.length; i++) {
    if (u <= QUANT[i]) return q[i - 1] + (u - QUANT[i - 1]) / (QUANT[i] - QUANT[i - 1]) * (q[i] - q[i - 1]);
  }
  return q[q.length - 1];
}

const SAMPLE = {
  light: [8, 12, 15, 20, 25, 28, 32, 40, 44, 48, 55, 62, 75, 92],
  posture: [0.02, 0.1, 0.3, 0.35, 0.28, 0.4, 0.62, 0.66, 0.7, 0.64, 0.68, 0.72, 0.95, 1],
  laptop: ["stand", "stand", "desk", "desk", "desk", "desk", "desk", "desk", "desk", "lap", "lap", "lap", "bed", "bed"],
  morning: ["pillow", "pillow", "pillow", "pillow", "coffee", "coffee", "coffee", "coffee", "coffee", "coffee", "straight", "straight", "straight", "routine"],
  coffee: [9, 6, 5, 4, 4, 4, 3, 3, 3, 3, 3, 2, 2, 1],
  water: [1, 2, 3, 2, 3, 2, 2, 3, 1, 2, 4, 3, 2, 1],
  stand: ["30m", "30m", "30m", "1h", "1h", "1h", "1h", "1h", "2h", "2h", "2h", "2h", "fridge", "fridge"],
  coworker: ["cat", "cat", "cat", "cat", "cat", "kids", "kids", "kids", "kids", "door", "door", "chat", "chat", "chat"],
  lunch: ["table", "table", "table", "table", "table", "keyboard", "keyboard", "keyboard", "keyboard", "meeting", "meeting", "meeting", "none", "none"],
  office: [3000, 4500, 5000, 6000, 6000, 6500, 7000, 7500, 8000, 8000, 9000, 10000, 11000, 12500],
  home: [1500, 2000, 2000, 2500, 3000, 3000, 3500, 4000, 4000, 4500, 5000, 6000, 7500, 9000],
  stare: [14.6, 16.2, 17.1, 17.9, 18.4, 18.8, 19.3, 19.7, 20.2, 20.6, 21.3, 22.1, 23.8, 26.4],
  news: ["off", "off", "few", "few", "few", "few", "few", "few", "all", "all", "all", "all", "refresh", "refresh"],
  logoff: ["packed", "packed", "closed", "closed", "closed", "closed", "closed", "open", "open", "open", "open", "open", "meeting", "meeting"],
  verdict: [3, 4, 5, 5, 6, 6, 7, 7, 7, 7, 8, 8, 8, 9]
};
const GUILTY = { c1: 11, c2: 5, c3: 4 };
const VOTES = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2];

/* Shuffle each column independently so no simulated player is "the rough one" */
function shuffled(list) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/* One time per player, one from each fourteenth of the curve (jittered, in random order), so every
   demo shows the real spread instead of fourteen random clumps */
function spread(q, n = 14) { return shuffled([...Array(n).keys()].map(i => draw(q, (i + Math.random()) / n))); }

export function startDemo(send, { instant = false } = {}) {
  const cols = Object.fromEntries(Object.entries(SAMPLE).map(([k, v]) => [k, shuffled(v)]));
  const fuelOrder = shuffled([...Array(14).keys()]);
  /* Office and home stay paired by rank, so most players walk less at home; a few are shifted up */
  const stepsOrder = shuffled([...Array(14).keys()]);
  const players = Array.from({ length: 14 }, (_, i) => ({ p: "demo" + i, n: NICKNAMES[i], joined: false }));
  const timers = [];
  const later = (ms, fn) => { const t = setTimeout(fn, ms); timers.push(t); return t; };
  const value = (key, i) => (key === "fuel" ? { coffee: SAMPLE.coffee[fuelOrder[i]], water: SAMPLE.water[fuelOrder[i]] }
    : key === "steps" ? { office: SAMPLE.office[stepsOrder[i]], home: SAMPLE.home[Math.min(13, stepsOrder[i] + (i % 5 === 0 ? 4 : 0))] }
    : cols[key][i]);

  let current = null, now = false;
  const handled = new Set();
  const pending = new Map();   /* card stage → [{ i, timer, due }] still to answer */
  const keyOf = stage => { const q = /^q(\d+)$/.exec(stage || ""); return q ? CARDS[Number(q[1]) - 1].key : null; };
  const answer = (stage, i) => send({ t: "ans", p: players[i].p, k: keyOf(stage), v: value(keyOf(stage), i) });
  /* Seconds this player takes on this card: on the stare, the time to press Start plus their own count */
  const takes = (key, i, start) => (key === "stare" ? start + value(key, i) : null);

  function schedule(stage, i, secs) {
    const list = pending.get(stage) || [];
    const due = Date.now() + Math.max(2.5, secs) * 1000;
    const item = { i, due };
    item.timer = later(due - Date.now(), () => {
      pending.set(stage, (pending.get(stage) || []).filter(x => x !== item));
      if (current === stage) answer(stage, i);
    });
    list.push(item); pending.set(stage, list);
  }
  /* A card closes: drafts on the drag cards go in if the player was nearly done; the rest missed it */
  function close(stage) {
    const key = keyOf(stage), list = pending.get(stage) || [];
    list.forEach(item => { clearTimeout(item.timer); if (DRAFTS.has(key) && item.due - Date.now() < 10000) answer(stage, item.i); });
    pending.delete(stage);
  }

  /* Joins come in over a few minutes; after a reload they are all back at once */
  const joinAt = spread(TIMING.join);
  const join = i => { const pl = players[i]; if (pl.joined) return false; pl.joined = true; send({ t: "join", p: pl.p, n: pl.n, L: cols.light[i] }); return true; };
  players.forEach((pl, i) => later(instant ? 0 : 500 + joinAt[i] * 1000, () => {
    if (!join(i)) return;
    /* Joined mid-game: start from the card on screen */
    const key = keyOf(current);
    if (key && !now) schedule(current, i, key === "stare" ? takes(key, i, draw(TIMING.stareStart, Math.random())) : draw(TIMING.cards[key], Math.random()));
  }));

  return {
    /* Who they are, so real phones skip their names: sent over the relay as one message, not fourteen */
    roster: players.map(({ p, n }) => ({ p, n })),
    /* After a reload: answer every screen already shown, straight away */
    catchUp(stages) {
      now = true;
      /* Anything already shown to answer: everyone is back in first, so each answer follows its join */
      if (stages.some(st => keyOf(st) || st === "end" || st in GUILTY || st === "vote")) players.forEach((_, i) => join(i));
      stages.forEach(stage => {
        if (!stage || handled.has(stage)) return;
        handled.add(stage);
        if (keyOf(stage)) players.forEach((_, i) => answer(stage, i));
        else if (stage === "end") players.forEach(pl => send({ t: "done", p: pl.p }));
        else if (stage in GUILTY || stage === "vote") shuffled([...Array(14).keys()]).forEach((i, k) => tapOrVote(stage, i, k));
      });
      now = false;
    },
    onStage(stage) {
      if (stage === current) return;
      if (keyOf(current)) close(current);
      current = stage;
      if (!stage || handled.has(stage)) return;
      const key = keyOf(stage);
      if (key) {
        handled.add(stage);
        const times = key === "stare" ? spread(TIMING.stareStart).map((start, i) => takes(key, i, start)) : spread(TIMING.cards[key]);
        players.forEach((pl, i) => { if (pl.joined) schedule(stage, i, times[i]); });
      } else if (stage === "end") {
        handled.add(stage);
        const times = spread(TIMING.done);
        players.forEach((pl, i) => { if (pl.joined) later(300 + times[i] * 1000, () => send({ t: "done", p: pl.p })); });
      } else if (stage in GUILTY || stage === "vote") {
        handled.add(stage);
        const times = spread(TIMING.taps[stage]), order = shuffled([...Array(14).keys()]);
        /* The sheet closes when the presenter moves on: a tap that comes later is lost, like a real phone's */
        order.forEach((i, k) => { if (players[i].joined) later(Math.max(2, times[k]) * 1000, () => { if (current === stage) tapOrVote(stage, i, k); }); });
      }
    },
    stop() { timers.forEach(clearTimeout); }
  };

  function tapOrVote(stage, i, k) {
    if (stage === "vote") send({ t: "vote", p: players[i].p, v: VOTES[k] });
    else send({ t: "tap", p: players[i].p, q: stage, v: k < GUILTY[stage] ? 1 : 0 });
  }
}
