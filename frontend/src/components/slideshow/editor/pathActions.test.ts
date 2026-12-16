import { describe, expect, it, vi, type Mock } from "vitest";
import type { StoreAt } from "@/lib/pathEdit";
import { pathProblem, type EditorEntry } from "@/lib/slideshowEdit";
import type {
  CameraPath,
  FlatKeyframe,
  OrientationKeyframe,
  SavedSlideshowEntry,
  SlideshowItemDetails,
  SlideshowSettings,
  SphereKeyframe,
} from "@/types";
import {
  fakeStage,
  makeItem,
  makeSavedEntry,
  type FakeStage,
  type FakeStageOptions as StageOptions,
} from "./editorTestUtils";
import {
  END_UNKNOWN,
  OWN_KEYFRAMES_FAILED,
  OWN_KEYFRAMES_LOADING,
  OWN_NONE,
  PATH_FULL,
  PATH_FULL_SEEDED,
  PATH_LOADING,
  PATH_NO_VIEW,
  PICTURE_FAILED,
} from "./editorText";
import {
  clearPath,
  copyOwnKeyframes,
  deleteKeyframe,
  goToKeyframe,
  itemKeyframesOf,
  ownCopy,
  photoSecondsOf,
  spanOf,
  stageRefusal,
  storeContext,
  storeRefusalFor,
  storeView,
  updateKeyframe,
  videoKeyframesOf,
  type PathActionContext,
} from "./pathActions";
import type { ItemKeyframes, PathStage } from "./pathStage";

const SETTINGS: SlideshowSettings = { photo_s: 5, transition: "fade", auto_motion: true, video_sound: true, trail: true };
const NONE: ItemKeyframes = { status: "none" };

const fk = (t: number, x = 0.5, y = 0.5, zoom = 1): FlatKeyframe => ({ t, x, y, zoom });
const sk = (t: number, yaw = 0, pitch = 0, fov = 75): SphereKeyframe => ({ t, yaw, pitch, fov });
const ok = (time: number, yaw = 0, pitch = 0, fov = 75): OrientationKeyframe => ({ time, yaw, pitch, fov });

// A path the editor's state holds: frozen, so an action that changed it in place would throw.
function frozen<T extends FlatKeyframe | SphereKeyframe>(path: T[]): T[] {
  const keyframes = path.map((k) => ({ ...k }));
  for (const k of keyframes) Object.freeze(k);
  return Object.freeze(keyframes) as T[];
}

function entryOf(item: SlideshowItemDetails, fields: Partial<SavedSlideshowEntry> = {}, key = "e1"): EditorEntry {
  return { key, ...makeSavedEntry(item, fields) };
}

const photo = (fields: Partial<SavedSlideshowEntry> = {}) => entryOf(makeItem("p1"), fields);
const video = (fields: Partial<SavedSlideshowEntry> = {}) => entryOf(makeItem("v1", { type: "video", length: 12 }), fields);
const video360 = (fields: Partial<SavedSlideshowEntry> = {}) =>
  entryOf(makeItem("v360", { type: "video_360", length: 20 }), fields);

const ready = (keyframes: readonly OrientationKeyframe[], mediaId = "v360"): ItemKeyframes => ({
  status: "ready",
  mediaId,
  keyframes,
});

function contextOf(
  entry: EditorEntry,
  stage: PathStage | null,
  opts: { settings?: SlideshowSettings; itemKeyframes?: ItemKeyframes } = {},
) {
  const onMotion = vi.fn<(key: string, motion: CameraPath | null) => void>();
  const announce = vi.fn<(text: string) => void>();
  const ctx: PathActionContext = {
    entry,
    settings: opts.settings ?? SETTINGS,
    stage,
    itemKeyframes: opts.itemKeyframes ?? NONE,
    onMotion,
    announce,
  };
  return { ctx, onMotion, announce };
}

// The path the action sent: the one array that went to setMotion.
function sentPath(onMotion: Mock<(key: string, motion: CameraPath | null) => void>): CameraPath | null {
  expect(onMotion).toHaveBeenCalledTimes(1);
  return onMotion.mock.calls[0][1];
}

function times(path: CameraPath | null): number[] {
  return (path ?? []).map((k) => k.t);
}

// 32 keyframes evenly from `from` to `to`.
function fullPath(from: number, to: number): FlatKeyframe[] {
  return Array.from({ length: 32 }, (_, i) => fk(from + ((to - from) * i) / 31));
}

describe("storeContext", () => {
  it("reads the entry, its photo's time and the stage's video length", () => {
    const path = frozen([fk(0), fk(1)]);
    const entry = photo({ duration_s: 8, motion: path });
    const store = storeContext({ entry, settings: SETTINGS, stage: fakeStage(entry), itemKeyframes: NONE }, 0.4);
    expect(store).toEqual({
      mediaType: "photo",
      motion: path,
      clip: { clip_start_s: null, clip_end_s: null },
      videoLength: null,
      photoSeconds: 8,
      playhead: 0.4,
      itemKeyframes: NONE,
    });
    expect(store.motion).toBe(path);
  });

  it("takes a video's clip and its length from the stage that shows it, and only from that one", () => {
    const entry = video({ clip_start_s: 2, clip_end_s: 8 });
    const state = { entry, settings: SETTINGS, itemKeyframes: NONE };
    const store = storeContext({ ...state, stage: fakeStage(entry, { videoLength: 12 }) }, 3);
    expect(store.clip).toEqual({ clip_start_s: 2, clip_end_s: 8 });
    expect(store.videoLength).toBe(12);
    expect(store.playhead).toBe(3);
    expect(storeContext({ ...state, stage: fakeStage(entry, { videoLength: 12, entryKey: "e9" }) }, 3).videoLength).toBeNull();
    expect(storeContext({ ...state, stage: null }, 3).videoLength).toBeNull();
  });

  it.each([
    ["the photo's own time", 8, 5, 8],
    ["the show's time", null, 5, 5],
    ["the show's time, another", null, 2, 2],
    ["at most 600 s", 900, 5, 600],
    ["at least half a second", 0.1, 5, 0.5],
  ])("counts a photo's path in its time: %s", (_, duration, photoS, seconds) => {
    expect(photoSecondsOf(photo({ duration_s: duration }), { ...SETTINGS, photo_s: photoS })).toBe(seconds);
  });

  it("reads another item's keyframes as still loading, and the entry's own as they are", () => {
    const entry = video360();
    const own = ready([ok(0)]);
    expect(itemKeyframesOf({ entry, itemKeyframes: own })).toBe(own);
    expect(itemKeyframesOf({ entry, itemKeyframes: NONE })).toBe(NONE);
    const other = ready([ok(0)], "someone-else");
    expect(itemKeyframesOf({ entry, itemKeyframes: other })).toEqual({ status: "loading", mediaId: "v360" });
    expect(itemKeyframesOf({ entry, itemKeyframes: { status: "failed", mediaId: "x", retry: () => {} } })).toEqual({
      status: "loading",
      mediaId: "v360",
    });
    expect(storeContext({ entry, settings: SETTINGS, stage: null, itemKeyframes: other }, 0).itemKeyframes).toEqual({
      status: "loading",
      mediaId: "v360",
    });
  });

  it("gives the span a path runs over, with the length the stage knows", () => {
    expect(spanOf({ entry: photo(), stage: null })).toEqual({ start: 0, end: 1 });
    const entry = video({ clip_start_s: 2 });
    expect(spanOf({ entry, stage: null })).toEqual({ start: 2, end: Infinity });
    expect(spanOf({ entry, stage: fakeStage(entry, { videoLength: 12 }) })).toEqual({ start: 2, end: 12 });
    expect(spanOf({ entry, stage: fakeStage(entry, { videoLength: 12, entryKey: "e9" }) })).toEqual({ start: 2, end: Infinity });
  });
});

describe("stageRefusal", () => {
  it.each<[string, (entry: EditorEntry) => PathStage | null, string | null]>([
    ["a ready stage", (e) => fakeStage(e), null],
    ["no stage", () => null, PATH_LOADING],
    ["a picture still loading", (e) => fakeStage(e, { ready: false, blocked: "loading" }), PATH_LOADING],
    ["no view to give", (e) => fakeStage(e, { ready: false, blocked: "no-view" }), PATH_NO_VIEW],
    ["a picture that could not be loaded", (e) => fakeStage(e, { ready: false, blocked: "failed" }), PICTURE_FAILED],
    ["a stage not ready that says no more", (e) => fakeStage(e, { ready: false, blocked: null }), PATH_LOADING],
    ["another entry's stage", (e) => fakeStage(e, { entryKey: "e9" }), PATH_LOADING],
  ])("%s", (_, stageFor, refusal) => {
    const entry = photo();
    expect(stageRefusal({ entry, stage: stageFor(entry) })).toBe(refusal);
  });
});

describe("storeRefusalFor", () => {
  interface Case {
    name: string;
    entry: EditorEntry;
    stage: (entry: EditorEntry) => PathStage | null;
    itemKeyframes?: ItemKeyframes;
    playhead?: number;
    // Set start view, Add or Replace keyframe, Set end view.
    want: [string | null, string | null, string | null];
  }
  const all = (reason: string | null): Case["want"] => [reason, reason, reason];

  it.each<Case>([
    { name: "no stage", entry: photo(), stage: () => null, want: all(PATH_LOADING) },
    {
      name: "the picture still loading",
      entry: photo(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "loading" }),
      want: all(PATH_LOADING),
    },
    {
      name: "no 360° view to store",
      entry: entryOf(makeItem("s1", { type: "photo_360" })),
      stage: (e) => fakeStage(e, { ready: false, blocked: "no-view" }),
      want: all(PATH_NO_VIEW),
    },
    {
      name: "a picture that could not be loaded",
      entry: photo(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "failed" }),
      want: all(PICTURE_FAILED),
    },
    { name: "another entry's stage", entry: photo(), stage: (e) => fakeStage(e, { entryKey: "e9" }), want: all(PATH_LOADING) },
    { name: "a ready photo", entry: photo(), stage: (e) => fakeStage(e), playhead: 0.5, want: all(null) },
    {
      name: "a video whose length is not known: only its end",
      entry: video(),
      stage: (e) => fakeStage(e),
      playhead: 3,
      want: [null, null, END_UNKNOWN],
    },
    {
      name: "a video with a clip end, its length not known",
      entry: video({ clip_end_s: 6 }),
      stage: (e) => fakeStage(e),
      want: all(null),
    },
    {
      name: "a 360° video whose keyframes are loading",
      entry: video360(),
      stage: (e) => fakeStage(e, { videoLength: 20 }),
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(OWN_KEYFRAMES_LOADING),
    },
    {
      name: "a 360° video whose keyframes are loading, its end not known either: the keyframes first",
      entry: video360(),
      stage: (e) => fakeStage(e),
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(OWN_KEYFRAMES_LOADING),
    },
    {
      name: "a 360° video whose keyframes could not be loaded",
      entry: video360(),
      stage: (e) => fakeStage(e, { videoLength: 20 }),
      itemKeyframes: { status: "failed", mediaId: "v360", retry: () => {} },
      want: all(OWN_KEYFRAMES_FAILED),
    },
    {
      name: "a 360° video given another item's keyframes",
      entry: video360(),
      stage: (e) => fakeStage(e, { videoLength: 20 }),
      itemKeyframes: ready([ok(0)], "someone-else"),
      want: all(OWN_KEYFRAMES_LOADING),
    },
    {
      name: "a 360° video with a path of its own, its video's keyframes still loading",
      entry: video360({ motion: [sk(0), sk(5)] }),
      stage: (e) => fakeStage(e, { videoLength: 20 }),
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(null),
    },
    {
      // A 360° video's stage draws nothing until its video's keyframes are in: they are why.
      name: "the video's keyframes loading, the picture waiting for them",
      entry: video360(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "loading" }),
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(OWN_KEYFRAMES_LOADING),
    },
    {
      name: "the video's keyframes loading, no stage yet",
      entry: video360(),
      stage: () => null,
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(OWN_KEYFRAMES_LOADING),
    },
    {
      name: "the video's keyframes failed, the picture still loading",
      entry: video360(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "loading" }),
      itemKeyframes: { status: "failed", mediaId: "v360", retry: () => {} },
      want: all(OWN_KEYFRAMES_FAILED),
    },
    {
      name: "no 360° view before the video's keyframes, which would not help",
      entry: video360(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "no-view" }),
      itemKeyframes: { status: "failed", mediaId: "v360", retry: () => {} },
      want: all(PATH_NO_VIEW),
    },
    {
      name: "a picture that could not be loaded before the video's keyframes, which would not help",
      entry: video360(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "failed" }),
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(PICTURE_FAILED),
    },
    {
      name: "the picture still loading, the video's keyframes in",
      entry: video360(),
      stage: (e) => fakeStage(e, { ready: false, blocked: "loading", videoLength: 20 }),
      itemKeyframes: ready([ok(0), ok(5)]),
      want: all(PATH_LOADING),
    },
    {
      name: "the picture still loading on an entry with a path of its own, the video's keyframes loading",
      entry: video360({ motion: [sk(0), sk(5)] }),
      stage: (e) => fakeStage(e, { ready: false, blocked: "loading" }),
      itemKeyframes: { status: "loading", mediaId: "v360" },
      want: all(PATH_LOADING),
    },
    {
      // Keyframes 1/31 of the slide apart (0.16 s of 5 s): 0.5 is 0.08 s from the nearest, past the
      // 0.05 s a keyframe spans.
      name: "a full path: only a store that adds",
      entry: photo({ motion: fullPath(0, 1) }),
      stage: (e) => fakeStage(e),
      playhead: 0.5,
      want: [null, PATH_FULL, null],
    },
    {
      name: "a full path, the playhead on a keyframe",
      entry: photo({ motion: fullPath(0, 1) }),
      stage: (e) => fakeStage(e),
      playhead: 10 / 31,
      want: all(null),
    },
    {
      // 32 keyframes of the video's own a second apart, 0 to 31 s, in a video of 40 s: the first
      // store would start from all of them, and 10.5 s is on none.
      name: "a 360° video whose own keyframes make a full path: said apart",
      entry: video360(),
      stage: (e) => fakeStage(e, { videoLength: 40 }),
      itemKeyframes: ready(Array.from({ length: 32 }, (_, i) => ok(i))),
      playhead: 10.5,
      want: [null, PATH_FULL_SEEDED, PATH_FULL_SEEDED],
    },
    {
      name: "a full path without keyframes at its ends",
      entry: photo({ motion: fullPath(0.1, 0.9) }),
      stage: (e) => fakeStage(e),
      playhead: 0.1,
      want: [PATH_FULL, null, PATH_FULL],
    },
  ])("$name", ({ entry, stage, itemKeyframes, playhead, want }) => {
    const state = { entry, settings: SETTINGS, stage: stage(entry), itemKeyframes: itemKeyframes ?? NONE };
    const got = (["start", "playhead", "end"] as const).map((at) => storeRefusalFor(at, state, playhead ?? 0));
    expect(got).toEqual(want);
  });
});

describe("storeView", () => {
  // The flat stage's view (FAKE_FLAT_VIEW) as a keyframe at t.
  const viewAt = (t: number): FlatKeyframe => ({ t, x: 0.3, y: 0.6, zoom: 2 });

  it.each<[string, StoreAt, FlatKeyframe[] | null, FlatKeyframe[], number, string]>([
    ["the start of a photo's slide", "start", null, [viewAt(0)], 0, "Keyframe added at 0 s. 1 keyframe."],
    ["the playhead", "playhead", [fk(0)], [fk(0), viewAt(0.5)], 0.5, "Keyframe added at 2.5 s. 2 keyframes."],
    ["the end", "end", [fk(0), fk(0.5)], [fk(0), fk(0.5), viewAt(1)], 1, "Keyframe added at 5 s. 3 keyframes."],
  ])("stores the view at %s, in seconds of the slide", (_, at, motion, want, t, words) => {
    const entry = photo({ motion: motion && frozen(motion) });
    const stage = fakeStage(entry, { time: 0.5 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(storeView(at, ctx)).toBe(true);
    const path = sentPath(onMotion);
    expect(onMotion.mock.calls[0][0]).toBe("e1");
    expect(path).toEqual(want);
    // The stage follows the very path sent, from the keyframe's time.
    expect(stage.goTo).toHaveBeenCalledTimes(1);
    expect(stage.goTo.mock.calls[0][0]).toBe(t);
    expect(stage.goTo.mock.calls[0][1]).toBe(path);
    expect(announce).toHaveBeenCalledWith(words);
    expect(pathProblem("photo", path)).toBeNull();
  });

  it("counts a photo's path in the photo's own time", () => {
    const entry = photo({ duration_s: 8 });
    const { ctx, announce } = contextOf(entry, fakeStage(entry, { time: 0.25 }));
    storeView("playhead", ctx);
    expect(announce).toHaveBeenCalledWith("Keyframe added at 2 s. 1 keyframe.");
  });

  it("replaces the keyframe at the playhead, which keeps its time", () => {
    const old = frozen([fk(0), fk(0.5, 0.5, 0.5, 1)]);
    const entry = photo({ motion: old });
    // 0.025 s of a 5 s slide from the keyframe: within the 0.05 s a keyframe spans.
    const stage = fakeStage(entry, { time: 0.505 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(storeView("playhead", ctx)).toBe(true);
    const path = sentPath(onMotion);
    expect(path).toEqual([fk(0), { t: 0.5, x: 0.3, y: 0.6, zoom: 2 }]);
    expect(path).not.toBe(old);
    expect(stage.goTo).toHaveBeenCalledWith(0.5, path);
    expect(announce).toHaveBeenCalledWith("Keyframe at 2.5 s replaced.");
    // Frozen, so unchanged: the undo history keeps the path as it was.
    expect(old[1]).toEqual(fk(0.5));
  });

  it("reads the stage's view and time at the press", () => {
    const entry = photo();
    const stage = fakeStage(entry, { time: 0.1 });
    const { ctx, onMotion } = contextOf(entry, stage);
    stage.timeNow = 0.7;
    stage.viewNow = { kind: "flat", view: { x: 0.9, y: 0.1, zoom: 4 } };
    storeView("playhead", ctx);
    expect(sentPath(onMotion)).toEqual([{ t: 0.7, x: 0.9, y: 0.1, zoom: 4 }]);
  });

  it.each<[string, Partial<SavedSlideshowEntry>, StoreAt, number, string]>([
    ["the playhead", {}, "playhead", 6, "Keyframe added at 0:06.0. 1 keyframe."],
    ["the clip's start", { clip_start_s: 2 }, "start", 2, "Keyframe added at 0:02.0. 1 keyframe."],
    ["the video's end", {}, "end", 12, "Keyframe added at 0:12.0. 1 keyframe."],
    ["the clip's end", { clip_start_s: 2, clip_end_s: 8 }, "end", 8, "Keyframe added at 0:08.0. 1 keyframe."],
  ])("stores a video's keyframe in its own seconds: %s", (_, fields, at, t, words) => {
    const entry = video(fields);
    const stage = fakeStage(entry, { videoLength: 12, time: 6 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    storeView(at, ctx);
    const path = sentPath(onMotion);
    expect(path).toEqual([{ t, x: 0.3, y: 0.6, zoom: 2 }]);
    expect(stage.goTo).toHaveBeenCalledWith(t, path);
    expect(announce).toHaveBeenCalledWith(words);
    expect(pathProblem("video", path)).toBeNull();
  });

  it("starts a 360° video's path from the video's keyframes within the clip", () => {
    const keyframes = Object.freeze([ok(0, 0), ok(5, 1), ok(10, 2)].map((k) => Object.freeze(k)));
    const entry = video360({ clip_start_s: 2, clip_end_s: 8 });
    const stage = fakeStage(entry, { videoLength: 20, time: 4 });
    const { ctx, onMotion, announce } = contextOf(entry, stage, { itemKeyframes: ready(keyframes) });
    expect(storeView("playhead", ctx)).toBe(true);
    const path = sentPath(onMotion);
    // The clip's start and end where the video moves before and after it, its keyframe at 5, and
    // the view stored at 4.
    expect(times(path)).toEqual([2, 4, 5, 8]);
    expect((path as SphereKeyframe[])[1]).toEqual({ t: 4, yaw: 0.5, pitch: 0.1, fov: 60 });
    expect((path as SphereKeyframe[])[2]).toEqual(sk(5, 1));
    expect(stage.goTo).toHaveBeenCalledWith(4, path);
    expect(announce).toHaveBeenCalledWith("Keyframe added at 0:04.0. The path starts from the video's keyframes: 4 keyframes.");
    expect(pathProblem("video_360", path)).toBeNull();
    expect(keyframes).toEqual([ok(0, 0), ok(5, 1), ok(10, 2)]);
  });

  it("starts a 360° video's path with the one keyframe when the video's are too many to copy", () => {
    const keyframes = Array.from({ length: 40 }, (_, i) => ok(i, i / 10));
    const entry = video360();
    const stage = fakeStage(entry, { videoLength: 40, time: 10.5 });
    const { ctx, onMotion, announce } = contextOf(entry, stage, { itemKeyframes: ready(keyframes) });
    storeView("playhead", ctx);
    expect(sentPath(onMotion)).toEqual([{ t: 10.5, yaw: 0.5, pitch: 0.1, fov: 60 }]);
    expect(announce).toHaveBeenCalledWith(
      "Keyframe added at 0:10.5. The video's keyframes are too many to copy, so the path starts with this one.",
    );
  });

  it("says when a replaced keyframe's path started from the video's keyframes", () => {
    // Set start view on a 360° video whose keyframes begin at the clip's start: the store copies
    // them first, then replaces the one at 0:00 with the view on the stage.
    const keyframes = Object.freeze([ok(0, 0), ok(5, 1), ok(10, 2)].map((k) => Object.freeze(k)));
    const entry = video360();
    const stage = fakeStage(entry, { videoLength: 20, time: 3 });
    const { ctx, onMotion, announce } = contextOf(entry, stage, { itemKeyframes: ready(keyframes) });
    expect(storeView("start", ctx)).toBe(true);
    const path = sentPath(onMotion);
    expect(times(path)).toEqual([0, 5, 10]);
    expect((path as SphereKeyframe[])[0]).toEqual({ t: 0, yaw: 0.5, pitch: 0.1, fov: 60 });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(
      "Keyframe at 0:00.0 replaced. The path starts from the video's keyframes: 3 keyframes.",
    );
    expect(keyframes).toEqual([ok(0, 0), ok(5, 1), ok(10, 2)]);
  });

  it.each<[string, EditorEntry, StageOptions, StoreAt, ItemKeyframes, string]>([
    ["a stage still loading", photo(), { ready: false }, "start", NONE, PATH_LOADING],
    [
      "a stage without a 360° view",
      entryOf(makeItem("s1", { type: "photo_360" })),
      { ready: false, blocked: "no-view" },
      "start",
      NONE,
      PATH_NO_VIEW,
    ],
    ["a picture that could not be loaded", photo(), { ready: false, blocked: "failed" }, "start", NONE, PICTURE_FAILED],
    // The slide gone since the render: the next render's line says why.
    ["no slide to read", photo(), { view: null }, "start", NONE, PATH_LOADING],
    ["another entry's stage", photo(), { entryKey: "e9" }, "start", NONE, PATH_LOADING],
    [
      "the video's keyframes loading",
      video360(),
      { videoLength: 20 },
      "start",
      { status: "loading", mediaId: "v360" },
      OWN_KEYFRAMES_LOADING,
    ],
    [
      "the video's keyframes failed",
      video360(),
      { videoLength: 20 },
      "start",
      { status: "failed", mediaId: "v360", retry: () => {} },
      OWN_KEYFRAMES_FAILED,
    ],
    ["a video's end not known", video(), {}, "end", NONE, END_UNKNOWN],
    ["a full path", photo({ motion: fullPath(0, 1) }), { time: 0.5 }, "playhead", NONE, PATH_FULL],
    [
      "a 360° video whose own keyframes make a full path",
      video360(),
      { videoLength: 40, time: 10.5 },
      "playhead",
      ready(Array.from({ length: 32 }, (_, i) => ok(i))),
      PATH_FULL_SEEDED,
    ],
  ])("stores nothing while the store is refused, and says why: %s", (_, entry, opts, at, itemKeyframes, why) => {
    const stage = fakeStage(entry, opts);
    const { ctx, onMotion, announce } = contextOf(entry, stage, { itemKeyframes });
    expect(storeView(at, ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(why);
  });

  it("stores nothing without a stage, and says the picture is still loading", () => {
    const { ctx, onMotion, announce } = contextOf(photo(), null);
    expect(storeView("start", ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(PATH_LOADING);
  });

  it("says why a press its render allowed is refused at the press: a full path's video played on", () => {
    // 32 keyframes a second apart. The render's playhead is on the one at 5 s, so the middle button
    // reads Replace keyframe and nothing refuses it; by the press the video has played on to 5.5 s,
    // where a store would add a 33rd.
    const entry = video({ motion: frozen(Array.from({ length: 32 }, (_, i) => fk(i))) });
    const stage = fakeStage(entry, { videoLength: 40, time: 5 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(storeRefusalFor("playhead", ctx, 5)).toBeNull();
    stage.timeNow = 5.5;
    expect(storeView("playhead", ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledWith(PATH_FULL);
  });
});

describe("goToKeyframe", () => {
  it("moves the playhead to the keyframe on the path the stage follows, and shows the stage", () => {
    const entry = photo({ motion: [fk(0), fk(0.5)] });
    const stage = fakeStage(entry);
    expect(goToKeyframe(0.5, { entry, stage })).toBe(true);
    // No path: the stage stays on the entry's.
    expect(stage.goTo.mock.calls).toEqual([[0.5]]);
    expect(stage.reveal).toHaveBeenCalledTimes(1);
  });

  it.each<[string, StageOptions]>([
    ["a stage still loading", { ready: false }],
    ["another entry's stage", { entryKey: "e9" }],
  ])("does nothing with %s", (_, opts) => {
    const entry = photo({ motion: [fk(0)] });
    const stage = fakeStage(entry, opts);
    expect(goToKeyframe(0, { entry, stage })).toBe(false);
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(stage.reveal).not.toHaveBeenCalled();
    expect(goToKeyframe(0, { entry, stage: null })).toBe(false);
  });
});

describe("updateKeyframe", () => {
  it("gives the keyframe the stage's view and keeps its time", () => {
    const old = frozen([fk(0), fk(0.5)]);
    const entry = photo({ motion: old });
    const stage = fakeStage(entry, { time: 0.2 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(updateKeyframe(1, ctx)).toBe(true);
    const path = sentPath(onMotion) as FlatKeyframe[];
    expect(path).toEqual([fk(0), { t: 0.5, x: 0.3, y: 0.6, zoom: 2 }]);
    // The other keyframe is the same object: the path shares what did not change.
    expect(path[0]).toBe(old[0]);
    expect(old[1]).toEqual(fk(0.5));
    expect(stage.goTo).toHaveBeenCalledWith(0.5, path);
    expect(stage.reveal).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith("Keyframe at 2.5 s updated.");
    expect(pathProblem("photo", path)).toBeNull();
  });

  it("updates a 360° video's keyframe, in the video's seconds", () => {
    const entry = video360({ motion: frozen([sk(1), sk(4)]) });
    const stage = fakeStage(entry, { videoLength: 20, time: 9 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    updateKeyframe(1, ctx);
    expect(sentPath(onMotion)).toEqual([sk(1), { t: 4, yaw: 0.5, pitch: 0.1, fov: 60 }]);
    expect(announce).toHaveBeenCalledWith("Keyframe at 0:04.0 updated.");
  });

  it.each<[string, EditorEntry, StageOptions, number]>([
    ["a stage still loading", photo({ motion: [fk(0)] }), { ready: false }, 0],
    ["another entry's stage", photo({ motion: [fk(0)] }), { entryKey: "e9" }, 0],
    ["no view", photo({ motion: [fk(0)] }), { view: null }, 0],
    ["an index outside the path", photo({ motion: [fk(0)] }), {}, 1],
    ["no path", photo(), {}, 0],
    ["a path of the other kind", photo({ motion: [sk(0)] }), {}, 0],
  ])("does nothing with %s", (_, entry, opts, index) => {
    const stage = fakeStage(entry, opts);
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(updateKeyframe(index, ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(stage.reveal).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  });
});

describe("deleteKeyframe", () => {
  it("takes the keyframe out, and the stage follows the new path where its playhead is", () => {
    const old = frozen([fk(0), fk(0.5), fk(1)]);
    const entry = photo({ motion: old });
    const stage = fakeStage(entry, { time: 0.3 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(deleteKeyframe(1, ctx)).toBe(true);
    const path = sentPath(onMotion);
    expect(path).toEqual([fk(0), fk(1)]);
    expect(old).toHaveLength(3);
    expect(stage.goTo).toHaveBeenCalledWith(0.3, path);
    expect(stage.reveal).not.toHaveBeenCalled();
    expect(announce).toHaveBeenCalledWith("Keyframe at 2.5 s deleted. 2 left.");
  });

  it("leaves the default motion after the only keyframe", () => {
    const entry = video({ motion: [fk(3)] });
    const stage = fakeStage(entry, { videoLength: 12, time: 5 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(deleteKeyframe(0, ctx)).toBe(true);
    expect(sentPath(onMotion)).toBeNull();
    expect(stage.goTo).toHaveBeenCalledWith(5, null);
    expect(announce).toHaveBeenCalledWith("Keyframe deleted. The entry plays the default motion again.");
  });

  it.each<[string, (entry: EditorEntry) => PathStage | null]>([
    ["without a stage", () => null],
    ["while the stage is still loading", (e) => fakeStage(e, { ready: false })],
    ["with no view to give", (e) => fakeStage(e, { ready: false, blocked: "no-view" })],
  ])("deletes %s, which needs no view", (_, stageFor) => {
    const entry = photo({ motion: [fk(0), fk(0.5)] });
    const stage = stageFor(entry);
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(deleteKeyframe(0, ctx)).toBe(true);
    expect(sentPath(onMotion)).toEqual([fk(0.5)]);
    expect(announce).toHaveBeenCalledWith("Keyframe at 0 s deleted. 1 left.");
    if (stage) expect((stage as FakeStage).goTo).not.toHaveBeenCalled();
  });

  it.each<[string, EditorEntry, number]>([
    ["no path", photo(), 0],
    ["a path of the other kind", photo({ motion: [sk(0)] }), 0],
    ["an index past the path", photo({ motion: [fk(0)] }), 1],
    ["a negative index", photo({ motion: [fk(0)] }), -1],
    ["an index that is not whole", photo({ motion: [fk(0), fk(1)] }), 0.5],
  ])("does nothing with %s", (_, entry, index) => {
    const stage = fakeStage(entry);
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(deleteKeyframe(index, ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  });
});

describe("clearPath", () => {
  it("leaves the default motion, the stage following it where its playhead is", () => {
    const entry = photo({ motion: [fk(0), fk(1)] });
    const stage = fakeStage(entry, { time: 0.4 });
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(clearPath(ctx)).toBe(true);
    expect(onMotion).toHaveBeenCalledWith("e1", null);
    expect(stage.goTo).toHaveBeenCalledWith(0.4, null);
    expect(announce).toHaveBeenCalledWith("Path cleared. The entry plays the default motion again.");
  });

  it("clears without a stage, which it does not need", () => {
    const { ctx, onMotion, announce } = contextOf(video360({ motion: [sk(0)] }), null);
    expect(clearPath(ctx)).toBe(true);
    expect(onMotion).toHaveBeenCalledWith("e1", null);
    expect(announce).toHaveBeenCalledWith("Path cleared. The entry plays the default motion again.");
  });

  it.each<[string, EditorEntry]>([
    ["no path", photo()],
    ["a path of the other kind", photo({ motion: [sk(0)] })],
  ])("does nothing with %s", (_, entry) => {
    const stage = fakeStage(entry);
    const { ctx, onMotion, announce } = contextOf(entry, stage);
    expect(clearPath(ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  });
});

describe("the video's keyframes", () => {
  it("lists a 360° video's keyframes in time order, as a copy", () => {
    const keyframes = Object.freeze([ok(10), ok(0), ok(5)]);
    const listed = videoKeyframesOf({ entry: video360(), itemKeyframes: ready(keyframes) });
    expect(listed).toEqual([ok(0), ok(5), ok(10)]);
    expect(keyframes).toEqual([ok(10), ok(0), ok(5)]);
  });

  it.each<[string, EditorEntry, ItemKeyframes]>([
    ["a 360° video with a path of its own", video360({ motion: [sk(0)] }), ready([ok(0)])],
    ["keyframes still loading", video360(), { status: "loading", mediaId: "v360" }],
    ["keyframes that could not be loaded", video360(), { status: "failed", mediaId: "v360", retry: () => {} }],
    ["no keyframes", video360(), ready([])],
    ["another item's keyframes", video360(), ready([ok(0)], "someone-else")],
    ["a flat video", video(), NONE],
    ["a 360° photo", entryOf(makeItem("s1", { type: "photo_360" })), NONE],
  ])("lists none for %s", (_, entry, itemKeyframes) => {
    expect(videoKeyframesOf({ entry, itemKeyframes })).toBeNull();
    expect(ownCopy({ entry, settings: SETTINGS, stage: null, itemKeyframes })).toBeNull();
  });

  it("copies the video's keyframes within the clip into the entry", () => {
    const keyframes = Object.freeze([ok(0, 0), ok(5, 1), ok(10, 2)].map((k) => Object.freeze(k)));
    const entry = video360({ clip_start_s: 2, clip_end_s: 8 });
    const stage = fakeStage(entry, { videoLength: 20, time: 6 });
    const { ctx, onMotion, announce } = contextOf(entry, stage, { itemKeyframes: ready(keyframes) });
    const copy = ownCopy(ctx);
    expect(copy !== null && "path" in copy && times(copy.path)).toEqual([2, 5, 8]);
    expect(copyOwnKeyframes(ctx)).toBe(true);
    const path = sentPath(onMotion);
    expect(times(path)).toEqual([2, 5, 8]);
    expect((path as SphereKeyframe[])[1]).toEqual(sk(5, 1));
    expect(pathProblem("video_360", path)).toBeNull();
    // The stage goes to the clip's start, on the copy.
    expect(stage.goTo).toHaveBeenCalledWith(2, path);
    expect(announce).toHaveBeenCalledWith("Copied the video's keyframes: 3 keyframes.");
    expect(keyframes).toEqual([ok(0, 0), ok(5, 1), ok(10, 2)]);
  });

  it("copies without a stage, over the clip as far as it is known", () => {
    const { ctx, onMotion, announce } = contextOf(video360(), null, { itemKeyframes: ready([ok(0), ok(5), ok(10)]) });
    expect(copyOwnKeyframes(ctx)).toBe(true);
    expect(times(sentPath(onMotion))).toEqual([0, 5, 10]);
    expect(announce).toHaveBeenCalledWith("Copied the video's keyframes: 3 keyframes.");
  });

  it.each<[string, OrientationKeyframe[], string]>([
    [
      "more than a path holds",
      Array.from({ length: 40 }, (_, i) => ok(i)),
      "A path for this clip needs 40 keyframes; a path holds at most 32.",
    ],
    ["none it can use", [ok(3, NaN)], OWN_NONE],
  ])("refuses to copy %s", (_, keyframes, refusal) => {
    const entry = video360();
    const stage = fakeStage(entry, { videoLength: 40 });
    const { ctx, onMotion, announce } = contextOf(entry, stage, { itemKeyframes: ready(keyframes) });
    expect(ownCopy(ctx)).toEqual({ refusal });
    expect(copyOwnKeyframes(ctx)).toBe(false);
    expect(onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(announce).not.toHaveBeenCalled();
  });
});
