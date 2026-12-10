import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWakeLock } from "./wakeLock";

// A browser's WakeLockSentinel, as far as the hook reads it.
class FakeSentinel extends EventTarget {
  released = false;
  release = vi.fn(async () => {
    this.end();
  });

  // The lock ends, by release() or because the browser took it back (the tab was hidden): the
  // browser marks it and says so once.
  end() {
    if (this.released) return;
    this.released = true;
    this.dispatchEvent(new Event("release"));
  }
}

// navigator.wakeLock for one test: every request is granted a new sentinel, unless the test
// answers it itself.
function defineWakeLock() {
  const sentinels: FakeSentinel[] = [];
  const request = vi.fn((_type?: WakeLockType): Promise<FakeSentinel> => {
    const sentinel = new FakeSentinel();
    sentinels.push(sentinel);
    return Promise.resolve(sentinel);
  });
  Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
  return { request, sentinels };
}

// Lets the hook's awaits run: nothing in it waits for more than a settled promise.
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("useWakeLock", () => {
  let hidden: boolean;

  // The tab is hidden or shown again, as a browser reports it.
  function setHidden(value: boolean) {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  function mount(active: boolean) {
    return renderHook(({ on }: { on: boolean }) => useWakeLock(on), { initialProps: { on: active } });
  }

  beforeEach(() => {
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "wakeLock");
  });

  it("asks for a screen wake lock when active, once", async () => {
    const { request, sentinels } = defineWakeLock();
    const { rerender } = mount(true);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("screen");

    rerender({ on: true });
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    expect(sentinels[0].release).not.toHaveBeenCalled();
  });

  it("asks for nothing while inactive, and asks once it turns active", async () => {
    const { request } = defineWakeLock();
    const { rerender } = mount(false);
    setHidden(false);
    await settle();
    expect(request).not.toHaveBeenCalled();

    rerender({ on: true });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("releases the lock when it turns inactive", async () => {
    const { request, sentinels } = defineWakeLock();
    const { rerender } = mount(true);
    await settle();

    rerender({ on: false });
    expect(sentinels[0].release).toHaveBeenCalledTimes(1);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);

    // Active again is a new lock, and the unmount gives that one back.
    rerender({ on: true });
    await settle();
    expect(request).toHaveBeenCalledTimes(2);
    expect(sentinels[1].release).not.toHaveBeenCalled();
  });

  it("releases the lock on unmount", async () => {
    const { sentinels } = defineWakeLock();
    const { unmount } = mount(true);
    await settle();

    unmount();
    expect(sentinels[0].release).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["it turned inactive", (h: ReturnType<typeof mount>) => h.rerender({ on: false })],
    ["the unmount", (h: ReturnType<typeof mount>) => h.unmount()],
  ])("releases at once a lock that is given after %s", async (_name, stopIt) => {
    const { request } = defineWakeLock();
    let grant: (sentinel: FakeSentinel) => void = () => {};
    request.mockImplementationOnce(() => new Promise<FakeSentinel>((resolve) => (grant = resolve)));
    const hook = mount(true);
    expect(request).toHaveBeenCalledTimes(1);

    stopIt(hook);
    const late = new FakeSentinel();
    grant(late);
    await settle();
    expect(late.release).toHaveBeenCalledTimes(1);
    expect(late.released).toBe(true);
  });

  it("keeps the lock of the second run when the first run's request is answered late", async () => {
    const { request, sentinels } = defineWakeLock();
    let grant: (sentinel: FakeSentinel) => void = () => {};
    request.mockImplementationOnce(() => new Promise<FakeSentinel>((resolve) => (grant = resolve)));
    const { rerender } = mount(true);
    rerender({ on: false });
    rerender({ on: true });
    await settle();
    expect(request).toHaveBeenCalledTimes(2);

    const late = new FakeSentinel();
    grant(late);
    await settle();
    expect(late.release).toHaveBeenCalledTimes(1);
    expect(sentinels[0].release).not.toHaveBeenCalled();
  });

  it("ignores a rejected request", async () => {
    const { request, sentinels } = defineWakeLock();
    request.mockImplementationOnce(() =>
      Promise.reject(new DOMException("The request is not allowed by the user agent", "NotAllowedError")),
    );
    const { unmount } = mount(true);
    // An unhandled rejection would fail the run.
    await settle();
    expect(request).toHaveBeenCalledTimes(1);

    // Nothing is held, so the next time the page is shown it asks again.
    setHidden(true);
    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(2);

    unmount();
    expect(sentinels[0].release).toHaveBeenCalledTimes(1);
  });

  it("ignores a request that throws instead of rejecting", async () => {
    const { request } = defineWakeLock();
    request.mockImplementationOnce(() => {
      throw new DOMException("Not supported here", "NotSupportedError");
    });
    const { unmount } = mount(true);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("ignores a release that is refused", async () => {
    const { sentinels } = defineWakeLock();
    const { unmount } = mount(true);
    await settle();
    sentinels[0].release.mockRejectedValueOnce(new DOMException("Gone", "InvalidStateError"));

    unmount();
    // An unhandled rejection would fail the run.
    await settle();
    expect(sentinels[0].release).toHaveBeenCalledTimes(1);
  });

  it("does nothing without navigator.wakeLock", async () => {
    expect("wakeLock" in navigator).toBe(false);
    const { rerender, unmount } = mount(true);
    setHidden(true);
    setHidden(false);
    rerender({ on: false });
    rerender({ on: true });
    await settle();
    unmount();
  });

  it("does not ask while the document is hidden, and asks once it is shown", async () => {
    hidden = true;
    const { request } = defineWakeLock();
    mount(true);
    await settle();
    expect(request).not.toHaveBeenCalled();

    setHidden(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("asks again when the page is shown after the browser took the lock back, while active", async () => {
    const { request, sentinels } = defineWakeLock();
    const { unmount } = mount(true);
    await settle();

    // A browser releases the lock as the tab is hidden, then reports the tab hidden.
    sentinels[0].end();
    setHidden(true);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);

    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith("screen");

    // The lock it holds now is the new one: the old one is not released a second time.
    unmount();
    expect(sentinels[1].release).toHaveBeenCalledTimes(1);
    expect(sentinels[0].release).not.toHaveBeenCalled();
  });

  it("does not ask again when the page is shown after it turned inactive", async () => {
    const { request, sentinels } = defineWakeLock();
    const { rerender, unmount } = mount(true);
    await settle();
    sentinels[0].end();
    setHidden(true);

    rerender({ on: false });
    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);

    unmount();
    setHidden(true);
    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not ask again when the page is shown while it still holds the lock", async () => {
    const { request } = defineWakeLock();
    mount(true);
    await settle();

    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("asks again for a lock the browser marked released without saying so", async () => {
    const { request, sentinels } = defineWakeLock();
    mount(true);
    await settle();
    sentinels[0].released = true;

    setHidden(true);
    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps one lock when the page was hidden and shown again before the first request was answered", async () => {
    const { request, sentinels } = defineWakeLock();
    let grant: (sentinel: FakeSentinel) => void = () => {};
    request.mockImplementationOnce(() => new Promise<FakeSentinel>((resolve) => (grant = resolve)));
    const { unmount } = mount(true);

    setHidden(true);
    setHidden(false);
    await settle();
    expect(request).toHaveBeenCalledTimes(2);
    const second = sentinels[0];

    const first = new FakeSentinel();
    grant(first);
    await settle();
    expect(first.release).toHaveBeenCalledTimes(1);
    expect(second.release).not.toHaveBeenCalled();

    unmount();
    expect(second.release).toHaveBeenCalledTimes(1);
  });
});
