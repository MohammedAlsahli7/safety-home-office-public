/* Runtime settings. URL overrides:
   ?s=<session code, the fingerprint of the presenter's key>   ?relay=<relay base URL, e.g. http://localhost:8080 for npm run dev; see relay/worker.js>
   ?demo (simulated players, no network) */
const params = new URLSearchParams(location.search);
const customRelay = (params.get("relay") || "").trim().replace(/\/+$/, "");

export const config = Object.freeze({
  demo: params.has("demo"),
  relay: customRelay || "https://hoc-relay.mohammedalsahli.workers.dev",   /* the game's own relay, relay/worker.js */
  customRelay,
  session: (params.get("s") || "").trim().toLowerCase(),
  topicPrefix: "hoc-",
  /* A chart or number stays hidden until at least this many people have answered it. */
  minGroup: 5,
  /* Seconds the eye break after the 20-second stare lasts. */
  restSeconds: 20
});

/* The published build (scripts/publish.sh stamps the commit here), so the notes window can tell when
   it and the presenter page were loaded from different versions */
export const BUILD = "3d2bb15";

export const isSessionCode = code => /^[a-z0-9]{4,32}$/.test(code || "");
export const topicFor = session => config.topicPrefix + session;
