/* Phone remote for the speaker notes. The presenter's phone pairs with the presenter page by scanning a
   QR code shown only in the notes window on the laptop. The QR code carries a secret (in the link's #hash,
   which never reaches a server). After that, over the same relay as the game:
   - the laptop sends "pos": which screen it's on (screen ids, the Next label, timers; never any text);
   - the phone sends "cmd": Back, Next or the introduction.
   Both are signed with the secret (HMAC-SHA256), so nobody else can move the slides or fake the position,
   and a command is obeyed once only (its number must be higher than the last one). The script and the
   private slide data stay on each device: the phone imports its own copy; the team's numbers it works out
   itself from the anonymous answers already on the relay. Unpaired, the laptop sends nothing extra. */

const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

export const newRemoteKey = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
export const isRemoteKey = k => typeof k === "string" && /^[A-Za-z0-9_-]{43}$/.test(k);

const keys = new Map();
function hmacKey(secret) {
  if (!keys.has(secret)) keys.set(secret, crypto.subtle.importKey("raw", unb64url(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]));
  return keys.get(secret);
}
/* What is signed: the kind, the session and the body exactly as sent (JSON keeps its key order) */
const text = (kind, session, body) => enc.encode(`hoc-remote|${kind}|${session}|${JSON.stringify(body)}`);

export async function signRemote(secret, kind, session, body) {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), text(kind, session, body));
  return b64url(new Uint8Array(sig));
}
export async function verifyRemote(secret, kind, session, body, mac) {
  if (!isRemoteKey(secret) || typeof mac !== "string" || !body || typeof body !== "object") return false;
  try { return await crypto.subtle.verify("HMAC", await hmacKey(secret), unb64url(mac), text(kind, session, body)); } catch (_) { return false; }
}

/* The pairing link: notes.html in remote mode, for this session, with the secret in the #hash */
export function pairingUrl(base, session, secret, customRelay) {
  const u = new URL("notes.html", base);
  u.search = "";
  if (customRelay) u.searchParams.set("relay", customRelay);
  u.hash = `remote=${session}&k=${secret}`;
  return u.toString();
}
export function readPairing(hash) {
  const m = /(?:^#|&)remote=([a-z0-9]{4,32})&k=([A-Za-z0-9_-]{43})/.exec(hash || "");
  return m ? { session: m[1], key: m[2] } : null;
}

/* The phone's presses; "sync" moves nothing: it asks the laptop to send where it is now (the relay keeps
   messages for 12 h, so a phone opened after a long pause may find no position to follow) */
export const REMOTE_ACTIONS = ["next", "back", "intro", "sync"];
