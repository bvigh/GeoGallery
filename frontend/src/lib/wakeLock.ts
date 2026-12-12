import { useEffect } from "react";

// Keeps the screen on while `active`, where the browser has a screen wake lock (navigator.wakeLock:
// secure pages only, and not in every browser). Without one the hook does nothing, and the screen
// dims as the device's settings say.
//
// A browser gives the lock to a visible page only and takes it back when the tab is hidden. So it
// is asked for while the page is visible, and again each time the page is shown while still
// active. A refused request (a battery saver, a page not allowed one) is ignored.
export function useWakeLock(active: boolean): void {
  useEffect(() => {
    // Undefined over plain http and in a browser without the API, whatever the DOM types say.
    const wakeLock: WakeLock | undefined = navigator.wakeLock;
    if (!active || !wakeLock) return;

    // Set by the cleanup: a request that is answered after it gives its lock back at once.
    let stopped = false;
    let held: WakeLockSentinel | null = null;

    // `released` as well as the event below: a lock the browser took back is not held, whichever
    // of the two is read first.
    const holds = () => held !== null && !held.released;

    async function ask(api: WakeLock) {
      if (stopped || document.hidden || holds()) return;
      let lock: WakeLockSentinel;
      try {
        lock = await api.request("screen");
      } catch {
        return;
      }
      // Two requests can be out at once (the page was hidden and shown again before the first was
      // answered): the lock that comes second goes back, as one is enough.
      if (stopped || holds()) {
        void giveBack(lock);
        return;
      }
      held = lock;
      lock.addEventListener(
        "release",
        () => {
          if (held === lock) held = null;
        },
        { once: true },
      );
    }

    const onVisibility = () => void ask(wakeLock);
    document.addEventListener("visibilitychange", onVisibility);
    void ask(wakeLock);

    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (held) void giveBack(held);
      held = null;
    };
  }, [active]);
}

// A lock the browser already took back has nothing left to release, so a failure here is no news.
async function giveBack(lock: WakeLockSentinel) {
  try {
    await lock.release();
  } catch {
    // Nothing to do: the lock is gone either way.
  }
}
