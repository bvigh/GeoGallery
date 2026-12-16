import { StrictMode, useLayoutEffect } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import type { OrientationKeyframe, SlideshowItemDetails } from "@/types";
import { makeItem } from "./editorTestUtils";
import type { ItemKeyframes } from "./pathStage";
import { useItemKeyframes } from "./useItemKeyframes";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ApiError: actual.ApiError, api: { getKeyframes: vi.fn() } };
});

const getKeyframes = vi.mocked(api.getKeyframes);

const KEYFRAMES: OrientationKeyframe[] = [
  { time: 0, yaw: 0.4, pitch: 0.1, fov: 60 },
  { time: 10, yaw: 1.4, pitch: 0.1, fov: 60 },
];
const OTHER: OrientationKeyframe[] = [{ time: 2, yaw: -1, pitch: 0, fov: 80 }];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// An answer the test lets in when it chooses, at once: a promise's answer would wait until act()
// has run the effects.
function manualAnswer() {
  const callbacks: { ok?: (list: OrientationKeyframe[]) => void; fail?: (e: unknown) => void } = {};
  const answer = {
    then(ok: (list: OrientationKeyframe[]) => void, fail: (e: unknown) => void) {
      callbacks.ok = ok;
      callbacks.fail = fail;
    },
  } as unknown as Promise<OrientationKeyframe[]>;
  return {
    answer,
    resolve: (list: OrientationKeyframe[]) => callbacks.ok?.(list),
    reject: (e: unknown) => callbacks.fail?.(e),
  };
}

// Lets the answers and what follows them run.
async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

const video360 = (id: string, keyframes?: OrientationKeyframe[]): SlideshowItemDetails => ({
  ...makeItem(id, { type: "video_360", length: 20 }),
  ...(keyframes ? { keyframes } : {}),
});

// What the hook gave, as the tests compare it.
function keyframesOf(state: ItemKeyframes): readonly OrientationKeyframe[] | null {
  return state.status === "ready" ? state.keyframes : null;
}

// The hook on an item, with every render's answer kept, and the item shown next. `between` runs
// once the render that shows it has committed (after the hook's own layout effect) and before its
// effects run: where, after a render no click or key caused, a browser can bring in an answer.
function mount(first: SlideshowItemDetails | null, wrapper?: typeof StrictMode) {
  const seen: ItemKeyframes[] = [];
  let queued: (() => void) | null = null;
  const hook = renderHook(
    ({ item }: { item: SlideshowItemDetails | null }) => {
      const state = useItemKeyframes(item);
      seen.push(state);
      useLayoutEffect(() => {
        const run = queued;
        queued = null;
        run?.();
      });
      return state;
    },
    { initialProps: { item: first }, wrapper },
  );
  return {
    ...hook,
    seen,
    show: (item: SlideshowItemDetails | null, between?: () => void) => {
      seen.length = 0;
      queued = between ?? null;
      hook.rerender({ item });
    },
  };
}

beforeEach(() => {
  getKeyframes.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useItemKeyframes", () => {
  it.each(["photo", "video", "photo_360"] as const)("is none for a %s, even with keyframes of its own, and asks for nothing", async (type) => {
    const { result } = mount({ ...makeItem("x", { type }), keyframes: KEYFRAMES });
    await settle();
    expect(result.current).toEqual({ status: "none" });
    expect(getKeyframes).not.toHaveBeenCalled();
  });

  it("is none without an item, the same object for every item that has none", async () => {
    const { result, show } = mount(null);
    const none = result.current;
    expect(none).toEqual({ status: "none" });
    show(makeItem("p1"));
    expect(result.current).toBe(none);
    await settle();
    expect(getKeyframes).not.toHaveBeenCalled();
  });

  it("gives a 360° video's own keyframes when the item has them, without a request", async () => {
    const { result, show } = mount(video360("v1", KEYFRAMES));
    expect(result.current).toEqual({ status: "ready", mediaId: "v1", keyframes: KEYFRAMES });
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
    // None of its own is an answer too.
    const none: OrientationKeyframe[] = [];
    show(video360("v2", none));
    expect(keyframesOf(result.current)).toBe(none);
    await settle();
    expect(getKeyframes).not.toHaveBeenCalled();
  });

  it("asks the server once, and gives its answer as one array and one object on every render", async () => {
    const answer = deferred<OrientationKeyframe[]>();
    getKeyframes.mockReturnValue(answer.promise);
    const { result, show } = mount(video360("v1"));
    expect(result.current).toEqual({ status: "loading", mediaId: "v1" });
    expect(getKeyframes.mock.calls).toEqual([["v1"]]);

    answer.resolve(KEYFRAMES);
    await settle();
    expect(result.current).toEqual({ status: "ready", mediaId: "v1", keyframes: KEYFRAMES });
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
    const ready = result.current;
    // The item copied (a renewed tile), and renders for anything else.
    show(video360("v1"));
    show(video360("v1"));
    expect(result.current).toBe(ready);
    expect(getKeyframes).toHaveBeenCalledTimes(1);
  });

  it("keeps an answer, so an item shown again is ready in the render that shows it", async () => {
    getKeyframes.mockImplementation(async (id) => (id === "v1" ? KEYFRAMES : OTHER));
    const { result, seen, show } = mount(video360("v1"));
    await settle();
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
    show(video360("v2"));
    await settle();
    expect(keyframesOf(result.current)).toBe(OTHER);
    show(makeItem("p1"));
    show(video360("v1"));
    expect(seen.map(keyframesOf)).toEqual([KEYFRAMES]);
    expect(keyframesOf(seen[0])).toBe(KEYFRAMES);
    await settle();
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"]]);
  });

  it("says a request failed, and asks again on retry until it is answered", async () => {
    const error = new Error("offline");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    getKeyframes.mockRejectedValueOnce(error);
    const { result, show } = mount(video360("v1"));
    await settle();
    expect(result.current).toMatchObject({ status: "failed", mediaId: "v1" });
    expect(logged).toHaveBeenCalledWith("Failed to load the video's keyframes:", error);
    const failed = result.current;
    show(video360("v1"));
    expect(result.current).toBe(failed);
    // Still failed when it comes back; only retry asks again.
    getKeyframes.mockResolvedValue(OTHER);
    show(video360("v2"));
    await settle();
    show(video360("v1"));
    expect(result.current).toMatchObject({ status: "failed", mediaId: "v1" });
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"]]);

    const answer = deferred<OrientationKeyframe[]>();
    getKeyframes.mockReturnValue(answer.promise);
    const current = result.current;
    act(() => {
      if (current.status === "failed") current.retry();
    });
    expect(result.current).toEqual({ status: "loading", mediaId: "v1" });
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"], ["v1"]]);
    answer.resolve(KEYFRAMES);
    await settle();
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
  });

  it("never gives the item it left, and keeps a late answer for when the item comes back", async () => {
    const first = deferred<OrientationKeyframe[]>();
    const second = deferred<OrientationKeyframe[]>();
    getKeyframes.mockImplementation((id) => (id === "v1" ? first.promise : second.promise));
    const { result, seen, show } = mount(video360("v1"));
    show(video360("v2"));
    expect(seen).toEqual([{ status: "loading", mediaId: "v2" }]);

    // The item left is answered: it is kept, and the item on show is still loading.
    first.resolve(KEYFRAMES);
    await settle();
    expect(seen.every((s) => s.status === "loading" && s.mediaId === "v2")).toBe(true);
    second.resolve(OTHER);
    await settle();
    expect(result.current).toEqual({ status: "ready", mediaId: "v2", keyframes: OTHER });
    expect(seen.some((s) => keyframesOf(s) === KEYFRAMES)).toBe(false);

    show(video360("v1"));
    expect(keyframesOf(seen[0])).toBe(KEYFRAMES);
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"]]);
  });

  it("asks once per item at a time, also when it comes back to one whose answer is still out", async () => {
    const answer = deferred<OrientationKeyframe[]>();
    getKeyframes.mockImplementation((id) => (id === "v1" ? answer.promise : new Promise(() => {})));
    const { result, show } = mount(video360("v1"));
    show(video360("v2"));
    show(video360("v1"));
    await settle();
    expect(result.current).toEqual({ status: "loading", mediaId: "v1" });
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"]]);
    answer.resolve(KEYFRAMES);
    await settle();
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
  });

  it("does not say an item it left failed, and asks for it again when it comes back", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = deferred<OrientationKeyframe[]>();
    getKeyframes.mockImplementation((id) => (id === "v1" ? first.promise : new Promise(() => {})));
    const { result, seen, show } = mount(video360("v1"));
    show(video360("v2"));
    first.reject(new Error("offline"));
    await settle();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(seen.every((s) => s.status === "loading" && s.mediaId === "v2")).toBe(true);

    getKeyframes.mockResolvedValue(KEYFRAMES);
    show(video360("v1"));
    expect(result.current).toEqual({ status: "loading", mediaId: "v1" });
    await settle();
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"], ["v1"]]);
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
  });

  it("gives the item it is given in the render that shows it, whatever was shown before", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    getKeyframes.mockImplementation(async (id) => {
      if (id === "v2") throw new Error("offline");
      return KEYFRAMES;
    });
    const { seen, show } = mount(video360("v1"));
    await settle();
    // From a ready item: loading, not the list it had.
    show(video360("v2"));
    expect(seen[0]).toEqual({ status: "loading", mediaId: "v2" });
    await settle();
    expect(seen[seen.length - 1]).toMatchObject({ status: "failed", mediaId: "v2" });
    // From a failed item: none for a photo, and the failure kept for the item, not passed on.
    show(makeItem("p1"));
    expect(seen[0]).toEqual({ status: "none" });
    show(video360("v1"));
    expect(seen[0]).toEqual({ status: "ready", mediaId: "v1", keyframes: KEYFRAMES });
    show(video360("v2"));
    expect(seen[0]).toMatchObject({ status: "failed", mediaId: "v2" });
    show(video360("v3"));
    expect(seen[0]).toEqual({ status: "loading", mediaId: "v3" });
  });

  it("asks nothing twice for an item answered after the render that shows it again, before its effects", async () => {
    const first = manualAnswer();
    getKeyframes.mockImplementation((id) => (id === "v1" ? first.answer : new Promise(() => {})));
    const { result, show } = mount(video360("v1"));
    show(video360("v2"));
    show(video360("v1"), () => first.resolve(KEYFRAMES));
    await settle();
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"]]);
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
  });

  it("does not say an item failed whose answer came after the render that left it, before its effects", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = manualAnswer();
    getKeyframes.mockImplementation((id) => (id === "v1" ? first.answer : new Promise(() => {})));
    const { result, seen, show } = mount(video360("v1"));
    show(video360("v2"), () => first.reject(new Error("offline")));
    await settle();
    expect(logged).toHaveBeenCalledTimes(1);
    expect(seen.every((s) => s.status === "loading" && s.mediaId === "v2")).toBe(true);

    getKeyframes.mockResolvedValue(KEYFRAMES);
    show(video360("v1"));
    expect(result.current).toEqual({ status: "loading", mediaId: "v1" });
    await settle();
    expect(getKeyframes.mock.calls).toEqual([["v1"], ["v2"], ["v1"]]);
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
  });

  it("takes an answer that is not a list as no keyframes, the same empty list on every render", async () => {
    getKeyframes.mockResolvedValue(null as unknown as OrientationKeyframe[]);
    const { result, show } = mount(video360("v1"));
    await settle();
    expect(result.current).toEqual({ status: "ready", mediaId: "v1", keyframes: [] });
    const empty = keyframesOf(result.current);
    show(video360("v1"));
    expect(keyframesOf(result.current)).toBe(empty);
  });

  it("asks once under StrictMode", async () => {
    getKeyframes.mockResolvedValue(KEYFRAMES);
    const { result } = mount(video360("v1"), StrictMode);
    await settle();
    expect(getKeyframes).toHaveBeenCalledTimes(1);
    expect(keyframesOf(result.current)).toBe(KEYFRAMES);
  });
});
