/* Keeps the screen on while the page is in front (Screen Wake Lock: Chrome and Edge on Windows and Android,
   Safari 16.4+). Used by the presenter page and the phone remote: when the presenter drives from the phone,
   the laptop gets no keyboard or mouse for the whole talk, and the phone's screen would go dark mid-script.
   The browser drops the lock whenever the page is hidden, so it's asked for again when the page comes back,
   and on a tap, for browsers that only grant it after one. Without the API, nothing happens. */
let started = false;
export function keepAwake() {
  if (started || typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
  started = true;
  let lock = null, asking = false;
  const ask = async () => {
    if (lock || asking || document.visibilityState !== "visible") return;
    asking = true;
    try {
      lock = await navigator.wakeLock.request("screen");
      lock.addEventListener("release", () => { lock = null; });
    } catch (_) { lock = null; }
    asking = false;
  };
  document.addEventListener("visibilitychange", ask);
  addEventListener("pointerdown", ask, { passive: true });
  ask();
}
