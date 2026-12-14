import { StrictMode, useReducer } from "react";
import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock, MockInstance } from "vitest";
import { ApiError, SLIDESHOW_ITEMS_CHANGED, SLIDESHOW_STALE, api } from "@/api/client";
import { droppedMediaIds, editorReducer, initialEditor, toSaveInput } from "@/lib/slideshowEdit";
import type { EditorAction, EditorDoc } from "@/lib/slideshowEdit";
import type { SavedSlideshow, SlideshowItemDetails, SlideshowSaveInput, SlideshowSaveResult } from "@/types";
import { AUTOSAVE_DELAY_MS, SAVE_FAILED, SAVE_FORBIDDEN, SAVE_GONE, useAutosave } from "./useAutosave";

function item(id: string): SlideshowItemDetails {
  return {
    id,
    filename: `${id}.jpg`,
    media_type: "photo",
    lat: null,
    lng: null,
    taken_at: null,
    owner_id: "u1",
    owner_name: "Alice",
    gps_confidence: null,
    initial_yaw: null,
    initial_pitch: null,
    initial_fov: null,
    duration_sec: null,
    width_px: null,
    height_px: null,
  };
}

const ITEMS = new Map(["a", "b", "c"].map((id) => [id, item(id)]));

function show(version = 3, name = "Summer", ids = ["a", "b", "c"]): SavedSlideshow {
  return {
    id: "s1",
    album_id: "al1",
    name,
    owner_id: "u1",
    owner_name: "Alice",
    is_author: true,
    can_delete: true,
    entry_count: ids.length,
    length_s: 15,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    photo_s: 5,
    transition: "fade",
    auto_motion: true,
    video_sound: true,
    trail: true,
    album_name: "Album",
    version,
    entries: ids.map((id) => ({
      media_id: id,
      duration_s: null,
      clip_start_s: null,
      clip_end_s: null,
      sound: null,
      motion: null,
      item: ITEMS.get(id)!,
    })),
  };
}

// What the server answers to a PUT body: the body as stored, its version raised by one, without
// the entries of the items in `gone` (they left the album meanwhile).
function storedAs(input: SlideshowSaveInput, gone: string[] = []): SlideshowSaveResult {
  const kept = input.entries.filter((e) => !gone.includes(e.media_id));
  return {
    ...show(input.version + 1, input.name),
    photo_s: input.photo_s,
    transition: input.transition,
    auto_motion: input.auto_motion,
    video_sound: input.video_sound,
    trail: input.trail,
    entry_count: kept.length,
    entries: kept.map((e) => ({
      media_id: e.media_id,
      duration_s: e.duration_s ?? null,
      clip_start_s: e.clip_start_s ?? null,
      clip_end_s: e.clip_end_s ?? null,
      sound: e.sound ?? null,
      motion: e.motion ?? null,
      item: ITEMS.get(e.media_id)!,
    })),
    dropped: input.entries.length - kept.length,
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// The editor as far as saving goes: its reducer, the hook, and onSaved dropping the entries the
// save dropped, as SlideshowEditor does.
function useEditor({ initial, onSaved, delayMs }: { initial: SavedSlideshow; onSaved: (r: SlideshowSaveResult, sent: EditorDoc) => void; delayMs?: number }) {
  const [state, dispatch] = useReducer(editorReducer, initial, initialEditor);
  const autosave = useAutosave({
    slideshowId: initial.id,
    version: initial.version,
    doc: state.doc,
    delayMs,
    onSaved: (result, sent) => {
      const gone = droppedMediaIds(sent, result);
      if (gone.length > 0) dispatch({ type: "dropMedia", mediaIds: gone });
      onSaved(result, sent);
    },
  });
  return { state, dispatch, autosave };
}

describe("useAutosave", () => {
  let puts: Deferred<SlideshowSaveResult>[];
  let save: MockInstance<typeof api.saveSlideshow>;
  let onSaved: Mock<(r: SlideshowSaveResult, sent: EditorDoc) => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    puts = [];
    save = vi.spyOn(api, "saveSlideshow").mockImplementation(() => {
      const d = deferred<SlideshowSaveResult>();
      puts.push(d);
      return d.promise;
    });
    onSaved = vi.fn<(r: SlideshowSaveResult, sent: EditorDoc) => void>();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mount(opts: { delayMs?: number; wrapper?: (props: { children: ReactNode }) => ReactNode; initial?: SavedSlideshow } = {}) {
    const hook = renderHook(() => useEditor({ initial: opts.initial ?? show(), onSaved, delayMs: opts.delayMs }), {
      wrapper: opts.wrapper,
    });
    const edit = (...actions: EditorAction[]) =>
      act(() => {
        for (const a of actions) hook.result.current.dispatch(a);
      });
    return { ...hook, edit };
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  // Lets the answers to the PUTs and what follows them run.
  async function settle() {
    await act(async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }

  // The body of the PUT numbered n (from 0).
  function body(n: number): SlideshowSaveInput {
    return save.mock.calls[n][1];
  }

  async function answer(n: number, gone: string[] = []) {
    puts[n].resolve(storedAs(body(n), gone));
    await settle();
  }

  async function refuse(n: number, err: unknown) {
    puts[n].reject(err);
    await settle();
  }

  it("sends the doc a second after the last change, the wait starting again on each change", async () => {
    const { result, edit } = mount();
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    expect(result.current.autosave.dirty).toBe(false);

    edit({ type: "rename", name: "A" });
    expect(result.current.autosave.status).toEqual({ kind: "pending" });
    expect(result.current.autosave.dirty).toBe(true);
    await advance(600);
    edit({ type: "rename", name: "AB" });
    await advance(AUTOSAVE_DELAY_MS - 1);
    expect(save).not.toHaveBeenCalled();
    await advance(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith("s1", toSaveInput(result.current.state.doc, 3));
    expect(result.current.autosave.status).toEqual({ kind: "saving" });
    expect(result.current.autosave.dirty).toBe(true);

    await answer(0);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    expect(result.current.autosave.dirty).toBe(false);
    expect(result.current.autosave.version).toBe(4);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved.mock.calls[0][0].version).toBe(4);
    expect(onSaved.mock.calls[0][1]).toBe(result.current.state.doc);

    await advance(10_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("waits delayMs when given another", async () => {
    const { edit } = mount({ delayMs: 250 });
    edit({ type: "rename", name: "A" });
    await advance(249);
    expect(save).not.toHaveBeenCalled();
    await advance(1);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a change back to what is stored", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(500);
    edit({ type: "undo" });
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    expect(result.current.autosave.dirty).toBe(false);
    edit({ type: "rename", name: " Summer " });
    expect(result.current.autosave.dirty).toBe(false);
    await advance(5000);
    expect(save).not.toHaveBeenCalled();
  });

  it("sends one save at a time: a change made meanwhile goes once it answers, its wait over, with the new version", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(1);

    edit({ type: "rename", name: "B" });
    expect(result.current.autosave.status).toEqual({ kind: "saving" });
    await advance(5000);
    expect(save).toHaveBeenCalledTimes(1);

    await answer(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(body(1)).toEqual(toSaveInput(result.current.state.doc, 4));
    expect(result.current.autosave.status).toEqual({ kind: "saving" });

    await answer(1);
    expect(result.current.autosave.version).toBe(5);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
  });

  it("a change made during a save still waits out its own second", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    edit({ type: "rename", name: "B" });
    await advance(300);
    await answer(0);
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.autosave.status).toEqual({ kind: "pending" });
    await advance(699);
    expect(save).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(body(1).name).toBe("B");
  });

  it("a change undone during a save is sent once the save answers", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    edit({ type: "undo" }); // back to the doc stored before the save in flight
    await advance(1000);
    await answer(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(body(1).name).toBe("Summer");
    await answer(1);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
  });

  it("stops at a stale version until reset with the slideshow loaded again", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    await refuse(0, new ApiError("PUT failed: 409", 409, SLIDESHOW_STALE));
    expect(result.current.autosave.status).toEqual({ kind: "conflict" });
    expect(result.current.autosave.dirty).toBe(true);

    edit({ type: "rename", name: "AB" });
    await advance(5000);
    act(() => result.current.autosave.retry());
    await settle();
    let flushed: boolean | undefined;
    await act(async () => {
      flushed = await result.current.autosave.flush();
    });
    expect(flushed).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(result.current.autosave.status).toEqual({ kind: "conflict" });

    // Reload: the editor starts again from the slideshow as stored elsewhere.
    const loaded = show(9, "From elsewhere", ["c", "a"]);
    act(() => {
      result.current.dispatch({ type: "reset", show: loaded });
      result.current.autosave.reset(loaded);
    });
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    expect(result.current.autosave.dirty).toBe(false);
    expect(result.current.autosave.version).toBe(9);
    await advance(5000);
    expect(save).toHaveBeenCalledTimes(1);

    edit({ type: "rename", name: "Mine" });
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(2);
    expect(body(1)).toMatchObject({ version: 9, name: "Mine" });
    expect(body(1).entries.map((e) => e.media_id)).toEqual(["c", "a"]);
  });

  it("sends again by itself when an item left the album during the save, twice in a row at most", async () => {
    const itemsChanged = () => new ApiError("PUT failed: 409", 409, SLIDESHOW_ITEMS_CHANGED);
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    await refuse(0, itemsChanged());
    expect(result.current.autosave.status).toEqual({ kind: "pending" });
    await advance(999);
    expect(save).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(save).toHaveBeenCalledTimes(2);
    await refuse(1, itemsChanged());
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(3);
    await refuse(2, itemsChanged());
    expect(result.current.autosave.status).toEqual({ kind: "failed", message: SAVE_FAILED });
    await advance(10_000);
    expect(save).toHaveBeenCalledTimes(3);

    // The next change sends again, and a success counts the resends from nothing.
    edit({ type: "rename", name: "AB" });
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(4);
    await answer(3);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    edit({ type: "rename", name: "ABC" });
    await advance(1000);
    await refuse(4, itemsChanged());
    await advance(1000);
    await refuse(5, itemsChanged());
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(7);
    await answer(6);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
  });

  it.each([
    [404, SAVE_GONE],
    [403, SAVE_FORBIDDEN],
  ])("stops for good on a %i", async (status, message) => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    await refuse(0, new ApiError(`PUT failed: ${status}`, status));
    expect(result.current.autosave.status).toEqual({ kind: "gone", message });
    expect(result.current.autosave.dirty).toBe(true);
    edit({ type: "rename", name: "AB" });
    await advance(5000);
    act(() => result.current.autosave.retry());
    await settle();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("says a 400's reason, and sends again with the next change or Retry", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    await refuse(0, new ApiError("PUT failed: 400", 400, "entry 3: duration_s must be 0.5 to 600 seconds"));
    expect(result.current.autosave.status).toEqual({ kind: "failed", message: "entry 3: duration_s must be 0.5 to 600 seconds" });
    await advance(10_000);
    expect(save).toHaveBeenCalledTimes(1);

    act(() => result.current.autosave.retry());
    expect(save).toHaveBeenCalledTimes(2);
    expect(result.current.autosave.status).toEqual({ kind: "saving" });
    await refuse(1, new ApiError("PUT failed: 400", 400));
    expect(result.current.autosave.status).toEqual({ kind: "failed", message: SAVE_FAILED });

    edit({ type: "rename", name: "AB" });
    expect(result.current.autosave.status).toEqual({ kind: "pending" });
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(3);
    await answer(2);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
  });

  it.each([
    ["a 500", new ApiError("PUT failed: 500", 500)],
    ["a 409 without a known code", new ApiError("PUT failed: 409", 409, null)],
    ["no answer", new TypeError("Failed to fetch")],
  ])("keeps the change after %s, and says so", async (_name, err) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    await refuse(0, err);
    expect(result.current.autosave.status).toEqual({ kind: "failed", message: SAVE_FAILED });
    expect(result.current.autosave.dirty).toBe(true);
    expect(result.current.state.doc.name).toBe("A");
    await advance(10_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("a change undone after a failure is stored, and says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    await refuse(0, new ApiError("PUT failed: 500", 500));
    edit({ type: "undo" });
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
  });

  it("drops the entries a save dropped, and sends nothing more for them", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    const sent = result.current.state.doc;
    await answer(0, ["b"]);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved.mock.calls[0][0].dropped).toBe(1);
    expect(onSaved.mock.calls[0][1]).toBe(sent);
    expect(result.current.state.doc.entries.map((e) => e.media_id)).toEqual(["a", "c"]);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    expect(result.current.autosave.dirty).toBe(false);
    await advance(10_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("a change made during a save that dropped entries is sent without them", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    edit({ type: "rename", name: "AB" });
    await advance(1000);
    await answer(0, ["b"]);
    expect(save).toHaveBeenCalledTimes(2);
    expect(body(1).name).toBe("AB");
    expect(body(1).entries.map((e) => e.media_id)).toEqual(["a", "c"]);
    expect(result.current.state.doc.entries.map((e) => e.media_id)).toEqual(["a", "c"]);
  });

  it("refuses an empty name without asking the server, and sends once there is one", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "  " });
    await advance(1000);
    expect(save).not.toHaveBeenCalled();
    expect(result.current.autosave.status).toEqual({ kind: "failed", message: "A slideshow needs a name." });
    edit({ type: "rename", name: "Winter" });
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(body(0).name).toBe("Winter");
  });

  describe("flush", () => {
    async function flushNow(result: { current: ReturnType<typeof useEditor> }): Promise<{ done: () => boolean | undefined }> {
      let value: boolean | undefined;
      await act(async () => {
        void result.current.autosave.flush().then((v) => {
          value = v;
        });
      });
      return { done: () => value };
    }

    it("sends at once, without waiting the second, and resolves once stored", async () => {
      const { result, edit } = mount();
      edit({ type: "rename", name: "A" });
      const flushed = await flushNow(result);
      expect(save).toHaveBeenCalledTimes(1);
      expect(flushed.done()).toBeUndefined();
      await answer(0);
      expect(flushed.done()).toBe(true);
      await advance(5000);
      expect(save).toHaveBeenCalledTimes(1);
    });

    it("resolves at once when everything is stored", async () => {
      const { result } = mount();
      const flushed = await flushNow(result);
      expect(flushed.done()).toBe(true);
      expect(save).not.toHaveBeenCalled();
    });

    it("waits for the save in flight, then sends what changed meanwhile", async () => {
      const { result, edit } = mount();
      edit({ type: "rename", name: "A" });
      await advance(1000);
      edit({ type: "rename", name: "AB" });
      const flushed = await flushNow(result);
      expect(save).toHaveBeenCalledTimes(1);
      await answer(0);
      expect(save).toHaveBeenCalledTimes(2);
      expect(flushed.done()).toBeUndefined();
      await answer(1);
      expect(flushed.done()).toBe(true);
      expect(result.current.autosave.version).toBe(5);
    });

    it("resolves false when the save fails", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { result, edit } = mount();
      edit({ type: "rename", name: "A" });
      const flushed = await flushNow(result);
      await refuse(0, new ApiError("PUT failed: 500", 500));
      expect(flushed.done()).toBe(false);
    });

    it("sends again at once when an item left the album, and gives up after the resends", async () => {
      const { result, edit } = mount();
      edit({ type: "rename", name: "A" });
      const flushed = await flushNow(result);
      await refuse(0, new ApiError("PUT failed: 409", 409, SLIDESHOW_ITEMS_CHANGED));
      expect(save).toHaveBeenCalledTimes(2);
      await refuse(1, new ApiError("PUT failed: 409", 409, SLIDESHOW_ITEMS_CHANGED));
      expect(save).toHaveBeenCalledTimes(3);
      await refuse(2, new ApiError("PUT failed: 409", 409, SLIDESHOW_ITEMS_CHANGED));
      expect(flushed.done()).toBe(false);
      expect(save).toHaveBeenCalledTimes(3);
    });
  });

  it("sends nothing more once unmounted during a save, and tells nobody", async () => {
    const { result, edit, unmount } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    edit({ type: "rename", name: "AB" });
    unmount();
    await advance(5000);
    puts[0].resolve(storedAs(body(0)));
    await settle();
    await advance(5000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    expect(result.current.autosave.status).toEqual({ kind: "saving" });
  });

  it("sends nothing once unmounted while a change waits", async () => {
    const { edit, unmount } = mount();
    edit({ type: "rename", name: "A" });
    unmount();
    await advance(5000);
    expect(save).not.toHaveBeenCalled();
  });

  it("asks before the page is left while a change is not stored", async () => {
    const { edit } = mount();
    const leave = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(leave()).toBe(false);
    edit({ type: "rename", name: "A" });
    expect(leave()).toBe(true);
    await advance(1000);
    // Sent, not stored yet.
    expect(leave()).toBe(true);
    await answer(0);
    expect(leave()).toBe(false);
  });

  it("ignores the answer to a save sent before a reset, and sends nothing alongside it", async () => {
    const { result, edit } = mount();
    edit({ type: "rename", name: "A" });
    await advance(1000);
    const loaded = show(9, "Loaded");
    act(() => {
      result.current.dispatch({ type: "reset", show: loaded });
      result.current.autosave.reset(loaded);
    });
    edit({ type: "rename", name: "Mine" });
    await advance(1000);
    // The first save is still in flight: the change waits for it.
    expect(save).toHaveBeenCalledTimes(1);
    await answer(0);
    expect(onSaved).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(2);
    expect(body(1)).toMatchObject({ version: 9, name: "Mine" });
  });

  it("sends once under StrictMode", async () => {
    const { result, edit } = mount({ wrapper: StrictMode });
    edit({ type: "rename", name: "A" });
    await advance(1000);
    expect(save).toHaveBeenCalledTimes(1);
    await answer(0);
    expect(result.current.autosave.status).toEqual({ kind: "saved" });
    await advance(5000);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
