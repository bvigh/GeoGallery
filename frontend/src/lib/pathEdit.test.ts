// Every export of lib/pathEdit.ts (#104). Every input a test passes is frozen all the way down
// (frozen()), so a function that writes into a path, a keyframe, a view or a context it was given
// throws; and every path a function returns is checked against pathProblem, the server's rules, for
// its kind of item.
import { describe, expect, it } from "vitest";
import {
  KEYFRAME_TOLERANCE_S,
  basePath,
  entryPathOf,
  flatKeyframe,
  flatPanned,
  flatPinched,
  flatZoomed,
  keyframeIndexAt,
  keyframeOf,
  pathFromItemKeyframes,
  pathSpan,
  secondsPerUnit,
  sphereKeyframe,
  storeKeyframe,
  storeTime,
  turnedSphere,
  upsertKeyframe,
  withKeyframeView,
  withoutKeyframe,
  wouldReplace,
  type OwnPath,
  type StoreAt,
  type StoreContext,
} from "@/lib/pathEdit";
import { flatTransform, interpolateKeyframes, sphereViewAt, type FlatView, type StageView } from "@/lib/cameraPath";
import { isVideo, slideKind, type MediaType } from "@/lib/slideshow";
import { MAX_KEYFRAMES, editorReducer, initialEditor, pathProblem } from "@/lib/slideshowEdit";
import { fitRect, type PinchFrame, type Point, type Size } from "@/lib/zoom";
import type { ItemKeyframes } from "@/components/slideshow/editor/pathStage";
import type { CameraPath, FlatKeyframe, OrientationKeyframe, SavedSlideshow, SphereKeyframe } from "@/types";

const TYPES: readonly MediaType[] = ["photo", "video", "photo_360", "video_360"];
const AT: readonly StoreAt[] = ["start", "playhead", "end"];
const POLE = Math.PI / 2;

// ── Fixtures ─────────────────────────────────────────────────────────────────

// The value, frozen all the way down. Writing into it throws: ES modules run in strict mode.
function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value)) frozen(inner);
    Object.freeze(value);
  }
  return value;
}

const flat = (t: number, x = 0.5, y = 0.5, zoom = 1): FlatKeyframe => ({ t, x, y, zoom });
const sphere = (t: number, yaw = 0, pitch = 0, fov = 75): SphereKeyframe => ({ t, yaw, pitch, fov });
// A 360° video's own keyframe, as GET /api/media/{id}/keyframes gives it.
const itemKf = (time: number, yaw = 0, pitch = 0, fov = 75): OrientationKeyframe => ({ time, yaw, pitch, fov });
const flatView = (x: number, y: number, zoom: number): StageView => frozen({ kind: "flat", view: { x, y, zoom } });
const sphereView = (yaw: number, pitch: number, fov: number): StageView =>
  frozen({ kind: "sphere", view: { yaw, pitch, fov } });

// The same direction: a and b a whole number of turns apart, give or take floating point.
function expectSameDirection(a: number, b: number) {
  const arc = ((b - a) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
  expect(Math.abs(arc)).toBeLessThan(1e-9);
}

// A path the server takes on this kind of item.
function expectValid(type: MediaType, path: CameraPath | null): asserts path is CameraPath {
  expect(path).not.toBeNull();
  expect(pathProblem(type, path)).toBeNull();
}

function strictlyAscending(path: readonly { t: number }[]): boolean {
  return path.every((k, i) => i === 0 || k.t > path[i - 1].t);
}

const timesOf = (path: readonly { t: number }[] | null) => (path ?? []).map((k) => k.t);

// An editor holding one entry of this kind with this motion.
function editorOf(type: MediaType, motion: CameraPath | null) {
  const show: SavedSlideshow = {
    id: "s1",
    album_id: "a1",
    album_name: "Album",
    name: "Show",
    owner_id: "u1",
    owner_name: "Alice",
    is_author: true,
    can_delete: true,
    entry_count: 1,
    length_s: 5,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    version: 1,
    photo_s: 5,
    transition: "fade",
    auto_motion: true,
    video_sound: true,
    trail: true,
    entries: [
      {
        media_id: "m1",
        duration_s: null,
        clip_start_s: null,
        clip_end_s: null,
        sound: null,
        motion,
        item: {
          id: "m1",
          filename: "m1",
          media_type: type,
          lat: null,
          lng: null,
          taken_at: null,
          owner_id: "u1",
          owner_name: "Alice",
          gps_confidence: null,
          initial_yaw: null,
          initial_pitch: null,
          initial_fov: null,
          duration_sec: isVideo(type) ? 20 : null,
          width_px: 1600,
          height_px: 900,
        },
      },
    ],
  };
  return initialEditor(show);
}

// What the editor does with a path made here, on an entry whose own path was `before`: setMotion
// takes it, the very array, as one undo step. Never the same state back, which would be a store
// that changed nothing without a word.
function expectTaken(type: MediaType, before: CameraPath | null, path: CameraPath) {
  expectValid(type, path);
  const state = editorOf(type, before);
  const next = editorReducer(state, { type: "setMotion", key: state.doc.entries[0].key, motion: path });
  expect(next).not.toBe(state);
  expect(next.doc.entries[0].motion).toBe(path);
  expect(next.past).toHaveLength(1);
}

// A store context of this kind: a photo of 5 s, a video of 20 s without a clip, the playhead at 0,
// and a 360° video's own keyframes loaded and empty. Frozen with whatever the fields bring.
function context(type: MediaType, fields: Partial<StoreContext> = {}): StoreContext {
  return frozen({
    mediaType: type,
    motion: null,
    clip: { clip_start_s: null, clip_end_s: null },
    videoLength: isVideo(type) ? 20 : null,
    photoSeconds: 5,
    playhead: 0,
    itemKeyframes: type === "video_360" ? readyKeyframes([]) : { status: "none" },
    ...fields,
  });
}

function readyKeyframes(keyframes: readonly OrientationKeyframe[]): ItemKeyframes {
  return { status: "ready", mediaId: "m1", keyframes };
}

const LOADING: ItemKeyframes = frozen({ status: "loading", mediaId: "m1" });
const FAILED: ItemKeyframes = frozen({ status: "failed", mediaId: "m1", retry: () => {} });

function made(r: ReturnType<typeof storeKeyframe>) {
  if ("problem" in r) throw new Error(`the store was refused: ${r.problem}`);
  return r;
}

function upserted(r: ReturnType<typeof upsertKeyframe>) {
  if (r === "full") throw new Error("the path is full");
  return r;
}

function ownPath(r: OwnPath): SphereKeyframe[] {
  if (!("path" in r)) throw new Error(`no path: ${JSON.stringify(r)}`);
  return r.path;
}

// The view of each kind a store's tests store, with the keyframe it makes at t.
const FLAT_VIEW = flatView(0.3, 0.6, 2.5);
const SPHERE_VIEW = sphereView(0.4, -0.2, 60);
const viewFor = (type: MediaType) => (slideKind(type) === "flat" ? FLAT_VIEW : SPHERE_VIEW);
const keyframeFor = (type: MediaType, t: number) =>
  slideKind(type) === "flat" ? { t, x: 0.3, y: 0.6, zoom: 2.5 } : { t, yaw: 0.4, pitch: -0.2, fov: 60 };

const FLAT_PATH = frozen([flat(0), flat(1, 0.3, 0.4, 2)]);
const SPHERE_PATH = frozen([sphere(0), sphere(1, 0.5, 0.1, 60)]);

// ── Reading a path ───────────────────────────────────────────────────────────

describe("entryPathOf", () => {
  it.each([
    { type: "photo", name: "a flat path", motion: FLAT_PATH, kept: true },
    { type: "video", name: "a flat path", motion: FLAT_PATH, kept: true },
    { type: "photo_360", name: "a 360° path", motion: SPHERE_PATH, kept: true },
    { type: "video_360", name: "a 360° path", motion: SPHERE_PATH, kept: true },
    { type: "photo", name: "a 360° path", motion: SPHERE_PATH, kept: false },
    { type: "video", name: "a 360° path", motion: SPHERE_PATH, kept: false },
    { type: "photo_360", name: "a flat path", motion: FLAT_PATH, kept: false },
    { type: "video_360", name: "a flat path", motion: FLAT_PATH, kept: false },
  ] as const)("on a $type, $name is its path: $kept", ({ type, motion, kept }) => {
    expect(entryPathOf(type, motion)).toBe(kept ? motion : null);
  });

  it.each(TYPES)("gives none for no motion and an empty path on a %s", (type) => {
    expect(entryPathOf(type, null)).toBeNull();
    expect(entryPathOf(type, undefined)).toBeNull();
    expect(entryPathOf(type, frozen([]))).toBeNull();
  });
});

describe("pathSpan", () => {
  const clip = (start: number | null, end: number | null) => ({ clip_start_s: start, clip_end_s: end });
  it.each([
    { name: "a photo's slide", type: "photo", clip: clip(null, null), length: null, want: { start: 0, end: 1 } },
    { name: "a 360° photo's slide", type: "photo_360", clip: clip(null, null), length: null, want: { start: 0, end: 1 } },
    { name: "a photo with clip fields, which it does not take", type: "photo", clip: clip(3, 9), length: 20, want: { start: 0, end: 1 } },
    { name: "a video of a known length", type: "video", clip: clip(null, null), length: 20, want: { start: 0, end: 20 } },
    { name: "a clip of a known video", type: "video", clip: clip(5, 15), length: 20, want: { start: 5, end: 15 } },
    { name: "a clip end before the length is known", type: "video", clip: clip(null, 12), length: null, want: { start: 0, end: 12 } },
    { name: "a clip before the length is known", type: "video_360", clip: clip(3, 12), length: null, want: { start: 3, end: 12 } },
    { name: "no clip end and no length", type: "video", clip: clip(null, null), length: null, want: { start: 0, end: Infinity } },
    { name: "a clip start and no length", type: "video_360", clip: clip(4, null), length: null, want: { start: 4, end: Infinity } },
    { name: "a clip end past the video's end", type: "video", clip: clip(null, 30), length: 20, want: { start: 0, end: 20 } },
    { name: "a clip that starts past the video's end", type: "video_360", clip: clip(25, 40), length: 20, want: { start: 0, end: 20 } },
  ] as const)("is $name as the player plays it", ({ type, clip, length, want }) => {
    expect(pathSpan(frozen({ item: { media_type: type }, ...clip }), length)).toEqual(want);
  });
});

describe("secondsPerUnit", () => {
  it.each([
    { type: "photo", photoSeconds: 5, want: 5 },
    { type: "photo_360", photoSeconds: 7.5, want: 7.5 },
    { type: "video", photoSeconds: 5, want: 1 },
    { type: "video_360", photoSeconds: 600, want: 1 },
  ] as const)("is $want on a $type of $photoSeconds s", ({ type, photoSeconds, want }) => {
    expect(secondsPerUnit(type, photoSeconds)).toBe(want);
  });
});

describe("keyframeIndexAt", () => {
  // Seconds on a video, fractions of the slide on a photo.
  const SECONDS = frozen([flat(0), flat(5), flat(10)]);
  const FRACTIONS = frozen([flat(0), flat(0.5), flat(1)]);

  it("takes keyframes within 0.05 s as one, as the 360° view editor's Add keyframe does", () => {
    expect(KEYFRAME_TOLERANCE_S).toBe(0.05);
  });

  it.each([
    { name: "no path", path: null, t: 0, unit: 1, want: -1 },
    { name: "an empty path", path: frozen([]), t: 0, unit: 1, want: -1 },
    { name: "a keyframe's own time", path: SECONDS, t: 5, unit: 1, want: 1 },
    { name: "0.04 s after a video's keyframe", path: SECONDS, t: 5.04, unit: 1, want: 1 },
    { name: "0.04 s before a video's keyframe", path: SECONDS, t: 4.96, unit: 1, want: 1 },
    { name: "0.06 s after a video's keyframe", path: SECONDS, t: 5.06, unit: 1, want: -1 },
    { name: "0.04 s after a keyframe of a 600 s photo", path: FRACTIONS, t: 0.5 + 0.04 / 600, unit: 600, want: 1 },
    { name: "0.06 s after a keyframe of a 600 s photo", path: FRACTIONS, t: 0.5 + 0.06 / 600, unit: 600, want: -1 },
    { name: "0.03 s after a keyframe of a 0.5 s photo", path: FRACTIONS, t: 0.5 + 0.03 / 0.5, unit: 0.5, want: 1 },
    { name: "0.06 s after a keyframe of a 0.5 s photo", path: FRACTIONS, t: 0.5 + 0.06 / 0.5, unit: 0.5, want: -1 },
    // 0.02 of the path's time: a tenth of a second on a 5 s photo, 0.02 s on a video.
    { name: "0.02 of a 5 s photo's slide away", path: FRACTIONS, t: 0.52, unit: 5, want: -1 },
    { name: "0.02 s of a video away", path: FRACTIONS, t: 0.52, unit: 1, want: 1 },
    { name: "two keyframes within it, the nearer", path: frozen([flat(1), flat(1.06)]), t: 1.04, unit: 1, want: 1 },
    // 0.03125 from both, exactly: binary fractions, so no rounding breaks the tie.
    { name: "an exact tie, the earlier", path: frozen([flat(0.5), flat(0.5625)]), t: 0.53125, unit: 1, want: 0 },
    // A unit of 0.05 s makes the tolerance exactly 1 in t.
    { name: "the tolerance's edge itself", path: frozen([flat(0)]), t: 1, unit: KEYFRAME_TOLERANCE_S, want: 0 },
    { name: "just past the edge", path: frozen([flat(0)]), t: 1 + Number.EPSILON, unit: KEYFRAME_TOLERANCE_S, want: -1 },
    { name: "a unit of no size, at the keyframe's time", path: SECONDS, t: 5, unit: 0, want: 1 },
    { name: "a unit of no size, beside it", path: SECONDS, t: 5.001, unit: 0, want: -1 },
    { name: "a unit that is no number, beside it", path: SECONDS, t: 5.001, unit: NaN, want: -1 },
    { name: "a time that is no number", path: SECONDS, t: NaN, unit: 1, want: -1 },
  ])("finds $want for $name", ({ path, t, unit, want }) => {
    expect(keyframeIndexAt(path, t, unit)).toBe(want);
  });
});

// ── Making keyframes ─────────────────────────────────────────────────────────

describe("flatKeyframe", () => {
  it("is exactly t, x, y and zoom, in that order, holding the view unrounded", () => {
    const k = flatKeyframe(0.25, frozen({ x: 0.123456789012345, y: 0.987654321098765, zoom: 2.718281828459045 }));
    expect(Object.keys(k)).toEqual(["t", "x", "y", "zoom"]);
    expect(k).toEqual({ t: 0.25, x: 0.123456789012345, y: 0.987654321098765, zoom: 2.718281828459045 });
  });

  it("is a new object with nothing else of the view", () => {
    const view = frozen({ x: 0.4, y: 0.6, zoom: 3, extra: "kept out" } as FlatView);
    const k = flatKeyframe(1, view);
    expect(k).not.toBe(view);
    expect(Object.keys(k)).toEqual(["t", "x", "y", "zoom"]);
  });

  it.each([
    { name: "x below 0", view: { x: -0.2, y: 0.5, zoom: 2 }, want: { x: 0, y: 0.5, zoom: 2 } },
    { name: "x above 1", view: { x: 1.3, y: 0.5, zoom: 2 }, want: { x: 1, y: 0.5, zoom: 2 } },
    { name: "y below 0", view: { x: 0.5, y: -4, zoom: 2 }, want: { x: 0.5, y: 0, zoom: 2 } },
    { name: "y above 1", view: { x: 0.5, y: 1.0001, zoom: 2 }, want: { x: 0.5, y: 1, zoom: 2 } },
    { name: "zoom below 1", view: { x: 0.5, y: 0.5, zoom: 0.5 }, want: { x: 0.5, y: 0.5, zoom: 1 } },
    { name: "zoom above 16", view: { x: 0.5, y: 0.5, zoom: 20 }, want: { x: 0.5, y: 0.5, zoom: 16 } },
    { name: "the bounds themselves", view: { x: 0, y: 1, zoom: 16 }, want: { x: 0, y: 1, zoom: 16 } },
    { name: "x not a number", view: { x: NaN, y: 0.2, zoom: 2 }, want: { x: 0.5, y: 0.2, zoom: 2 } },
    { name: "x infinite", view: { x: Infinity, y: 0.2, zoom: 2 }, want: { x: 0.5, y: 0.2, zoom: 2 } },
    { name: "y infinite", view: { x: 0.2, y: -Infinity, zoom: 2 }, want: { x: 0.2, y: 0.5, zoom: 2 } },
    { name: "zoom not a number", view: { x: 0.2, y: 0.2, zoom: NaN }, want: { x: 0.2, y: 0.2, zoom: 1 } },
    { name: "zoom infinite", view: { x: 0.2, y: 0.2, zoom: Infinity }, want: { x: 0.2, y: 0.2, zoom: 1 } },
  ])("holds $name within the bounds", ({ view, want }) => {
    const k = flatKeyframe(0.5, frozen(view));
    expect(k).toEqual({ t: 0.5, ...want });
    expectValid("photo", [k]);
  });
});

describe("sphereKeyframe", () => {
  it("is exactly t, yaw, pitch and fov, in that order, holding the view unrounded", () => {
    const k = sphereKeyframe(3.5, frozen({ yaw: 0.123456789012345, pitch: -0.4321, fov: 63.21 }));
    expect(Object.keys(k)).toEqual(["t", "yaw", "pitch", "fov"]);
    expect(k).toEqual({ t: 3.5, yaw: 0.123456789012345, pitch: -0.4321, fov: 63.21 });
  });

  it("is a new object with nothing else of the view, a stored keyframe's time included", () => {
    const view = frozen(itemKf(9, 0.3, 0.1, 70));
    const k = sphereKeyframe(2, view);
    expect(k).toEqual({ t: 2, yaw: 0.3, pitch: 0.1, fov: 70 });
    expect(Object.keys(k)).toEqual(["t", "yaw", "pitch", "fov"]);
  });

  it.each([
    { yaw: 0, want: 0 },
    { yaw: 1, want: 1 },
    { yaw: -1, want: -1 },
    { yaw: Math.PI, want: Math.PI },
    { yaw: -Math.PI, want: Math.PI },
    { yaw: (3 * Math.PI) / 2, want: -Math.PI / 2 },
    { yaw: (-3 * Math.PI) / 2, want: Math.PI / 2 },
    { yaw: 2 * Math.PI, want: 0 },
    { yaw: -2 * Math.PI, want: 0 },
    { yaw: 7, want: 7 - 2 * Math.PI },
    { yaw: 4 * Math.PI + 0.5, want: 0.5 },
    { yaw: -4 * Math.PI - 0.5, want: -0.5 },
    { yaw: 100, want: 100 - 32 * Math.PI },
  ])("turns a yaw of $yaw into the same direction within (-π, π]", ({ yaw, want }) => {
    const k = sphereKeyframe(0, frozen({ yaw, pitch: 0, fov: 75 }));
    expect(k.yaw).toBeCloseTo(want, 12);
    expect(k.yaw).toBeGreaterThan(-Math.PI);
    expect(k.yaw).toBeLessThanOrEqual(Math.PI);
  });

  it("keeps a half turn at π, whichever way it was written", () => {
    expect(sphereKeyframe(0, frozen({ yaw: Math.PI, pitch: 0, fov: 75 })).yaw).toBe(Math.PI);
    expect(sphereKeyframe(0, frozen({ yaw: -Math.PI, pitch: 0, fov: 75 })).yaw).toBe(Math.PI);
  });

  it.each([
    { name: "a pitch past the upper pole", view: { yaw: 0, pitch: 2, fov: 75 }, want: { yaw: 0, pitch: POLE, fov: 75 } },
    { name: "a pitch past the lower pole", view: { yaw: 0, pitch: -2, fov: 75 }, want: { yaw: 0, pitch: -POLE, fov: 75 } },
    { name: "the poles themselves", view: { yaw: 0, pitch: -POLE, fov: 75 }, want: { yaw: 0, pitch: -POLE, fov: 75 } },
    { name: "a fov below 30", view: { yaw: 0, pitch: 0, fov: 20 }, want: { yaw: 0, pitch: 0, fov: 30 } },
    { name: "a fov above 110", view: { yaw: 0, pitch: 0, fov: 150 }, want: { yaw: 0, pitch: 0, fov: 110 } },
    { name: "the fov's bounds", view: { yaw: 0, pitch: 0, fov: 110 }, want: { yaw: 0, pitch: 0, fov: 110 } },
    { name: "a yaw not a number", view: { yaw: NaN, pitch: 0.1, fov: 60 }, want: { yaw: 0, pitch: 0.1, fov: 60 } },
    { name: "an infinite yaw", view: { yaw: Infinity, pitch: 0.1, fov: 60 }, want: { yaw: 0, pitch: 0.1, fov: 60 } },
    { name: "a pitch not a number", view: { yaw: 1, pitch: NaN, fov: 60 }, want: { yaw: 1, pitch: 0, fov: 60 } },
    { name: "an infinite pitch", view: { yaw: 1, pitch: Infinity, fov: 60 }, want: { yaw: 1, pitch: 0, fov: 60 } },
    { name: "a fov not a number", view: { yaw: 1, pitch: 0, fov: NaN }, want: { yaw: 1, pitch: 0, fov: 75 } },
    { name: "an infinite fov", view: { yaw: 1, pitch: 0, fov: -Infinity }, want: { yaw: 1, pitch: 0, fov: 75 } },
  ])("holds $name within the bounds", ({ view, want }) => {
    const k = sphereKeyframe(4, frozen(view));
    expect(k).toEqual({ t: 4, ...want });
    expectValid("video_360", [k]);
  });
});

describe("keyframeOf", () => {
  it.each(TYPES)("makes a keyframe of a %s's own kind, and none from a view of the other kind", (type) => {
    const own = viewFor(type);
    const other = slideKind(type) === "flat" ? SPHERE_VIEW : FLAT_VIEW;
    const k = keyframeOf(type, 0.75, own);
    expect(k).toEqual(keyframeFor(type, 0.75));
    expect(Object.keys(k!)).toEqual(Object.keys(keyframeFor(type, 0.75)));
    expectValid(type, [k!] as CameraPath);
    expect(keyframeOf(type, 0.75, other)).toBeNull();
  });

  it("holds the view within its bounds, as flatKeyframe and sphereKeyframe do", () => {
    expect(keyframeOf("photo", 0, flatView(1.5, -1, 40))).toEqual({ t: 0, x: 1, y: 0, zoom: 16 });
    expect(keyframeOf("video_360", 2, sphereView(3 * Math.PI, 3, 10))).toEqual({
      t: 2,
      yaw: sphereKeyframe(0, { yaw: 3 * Math.PI, pitch: 0, fov: 75 }).yaw,
      pitch: POLE,
      fov: 30,
    });
  });
});

// ── Changing a path ──────────────────────────────────────────────────────────

describe("upsertKeyframe", () => {
  const BASE = frozen([flat(0), flat(0.5, 0.3, 0.3, 2), flat(1)]);

  it("makes a path of one from no path, with a new keyframe object", () => {
    const kf = frozen(flat(0.3, 0.2, 0.4, 2));
    const r = upserted(upsertKeyframe(null, kf, 5));
    expect(r).toEqual({ path: [kf], index: 0, replaced: false });
    expect(r.path[0]).not.toBe(kf);
    expectValid("photo", r.path);
  });

  it.each([
    { name: "before the first", t: 0.1, index: 0 },
    { name: "between two", t: 0.6, index: 1 },
    { name: "after the last", t: 0.9, index: 2 },
  ])("puts a keyframe in at its time, $name", ({ t, index }) => {
    const base = frozen([flat(0.4, 0.1), flat(0.8, 0.9)]);
    const r = upserted(upsertKeyframe(base, frozen(flat(t, 0.6, 0.7, 3)), 5));
    expect(r.index).toBe(index);
    expect(r.replaced).toBe(false);
    expect(r.path).toHaveLength(3);
    expect(r.path[index]).toEqual(flat(t, 0.6, 0.7, 3));
    // The keyframes around it are the path's own, unchanged.
    expect(r.path.filter((_, i) => i !== index)).toEqual(base);
    expect(r.path).not.toBe(base);
    expect(strictlyAscending(r.path)).toBe(true);
    expectValid("photo", r.path);
  });

  it("gives the keyframe within the tolerance the new view, keeping its own time", () => {
    // 0.04 s after the middle keyframe of a 5 s photo.
    const kf = frozen(flat(0.5 + 0.04 / 5, 0.7, 0.6, 3));
    const r = upserted(upsertKeyframe(BASE, kf, 5));
    expect(r.replaced).toBe(true);
    expect(r.index).toBe(1);
    expect(r.path[1]).toEqual({ t: 0.5, x: 0.7, y: 0.6, zoom: 3 });
    expect(r.path[1].t).toBe(0.5);
    expect(r.path[1]).not.toBe(kf);
    expect(r.path[0]).toBe(BASE[0]);
    expect(r.path[2]).toBe(BASE[2]);
    expect(r.path).not.toBe(BASE);
    expectValid("photo", r.path);
  });

  it("reads the tolerance in seconds: a video's own, a photo's fractions of its slide", () => {
    const kf = frozen(flat(0.52, 0.7, 0.6, 3));
    // 0.02 s on a video: the keyframe at 0.5.
    expect(upserted(upsertKeyframe(BASE, kf, 1))).toMatchObject({ index: 1, replaced: true });
    // A tenth of a second on a 5 s photo: a keyframe of its own.
    expect(upserted(upsertKeyframe(BASE, kf, 5))).toMatchObject({ index: 2, replaced: false });
  });

  it("stores 360° keyframes as it stores flat ones, with exactly their four keys", () => {
    const base = frozen([sphere(0, 0.1), sphere(10, 1)]);
    const replaced = upserted(upsertKeyframe(base, frozen(sphere(9.97, 2, 0.2, 50)), 1));
    expect(replaced).toMatchObject({ index: 1, replaced: true });
    expect(replaced.path[1]).toEqual({ t: 10, yaw: 2, pitch: 0.2, fov: 50 });
    expectValid("video_360", replaced.path);
    const extra = frozen({ ...sphere(4, 0.5, 0, 70), extra: 1 } as SphereKeyframe);
    const inserted = upserted(upsertKeyframe(base, extra, 1));
    expect(inserted.index).toBe(1);
    expect(Object.keys(inserted.path[1])).toEqual(["t", "yaw", "pitch", "fov"]);
    expectValid("video_360", inserted.path);
  });

  it("takes a path of the other kind than the keyframe as none", () => {
    const kf = frozen(flat(0.5, 0.2, 0.2, 2));
    expect(upsertKeyframe(SPHERE_PATH, kf, 5)).toEqual({ path: [kf], index: 0, replaced: false });
    const skf = frozen(sphere(0.5, 1));
    expect(upsertKeyframe(FLAT_PATH, skf, 5)).toEqual({ path: [skf], index: 0, replaced: false });
  });

  it(`is full at ${MAX_KEYFRAMES} keyframes, unless the keyframe replaces one`, () => {
    // 32 keyframes 1/31 apart on a 5 s photo, whose tolerance is 0.01 of its slide.
    const full = frozen(Array.from({ length: MAX_KEYFRAMES }, (_, i) => flat(i / 31)));
    expectValid("photo", full);
    expect(upsertKeyframe(full, frozen(flat(10.5 / 31, 0.2)), 5)).toBe("full");
    const r = upserted(upsertKeyframe(full, frozen(flat(10 / 31 + 0.005, 0.2, 0.3, 4)), 5));
    expect(r).toMatchObject({ index: 10, replaced: true });
    expect(r.path).toHaveLength(MAX_KEYFRAMES);
    expect(r.path[10]).toEqual({ t: 10 / 31, x: 0.2, y: 0.3, zoom: 4 });
    expectValid("photo", r.path);
  });
});

describe("withKeyframeView", () => {
  const BASE = frozen([flat(0), flat(0.5, 0.3, 0.3, 2), flat(1)]);

  it("gives the keyframe at the index the view, keeping its time, in a new array", () => {
    const path = withKeyframeView(BASE, 1, flatView(0.7, 0.6, 3));
    expect(path).toEqual([BASE[0], { t: 0.5, x: 0.7, y: 0.6, zoom: 3 }, BASE[2]]);
    expect(path).not.toBe(BASE);
    expect(path![1]).not.toBe(BASE[1]);
    expect(Object.keys(path![1])).toEqual(["t", "x", "y", "zoom"]);
    expectValid("photo", path);
  });

  it("does the same on a 360° path, the view held within its bounds", () => {
    const base = frozen([sphere(0, 0.1), sphere(4, 1)]);
    const path = withKeyframeView(base, 0, sphereView(4, 0.2, 140));
    expect(path).toHaveLength(2);
    expect(path![0].t).toBe(0);
    expectSameDirection((path![0] as SphereKeyframe).yaw, 4);
    expect(path![0]).toMatchObject({ pitch: 0.2, fov: 110 });
    expect(path![1]).toBe(base[1]);
    expectValid("video_360", path);
    expect(withKeyframeView(BASE, 2, flatView(1.4, 0.5, 2))![2]).toEqual({ t: 1, x: 1, y: 0.5, zoom: 2 });
  });

  it.each([
    { name: "before the path", index: -1 },
    { name: "past its end", index: 3 },
    { name: "between two", index: 1.5 },
    { name: "no number", index: NaN },
  ])("gives none for an index $name", ({ index }) => {
    expect(withKeyframeView(BASE, index, flatView(0.7, 0.6, 3))).toBeNull();
  });

  it("gives none for a view of the other kind than the path", () => {
    expect(withKeyframeView(BASE, 1, SPHERE_VIEW)).toBeNull();
    expect(withKeyframeView(SPHERE_PATH, 0, FLAT_VIEW)).toBeNull();
  });
});

describe("withoutKeyframe", () => {
  const A = flat(0);
  const B = flat(0.5, 0.3, 0.3, 2);
  const C = flat(1);
  const BASE = frozen([A, B, C]);

  it.each([
    { index: 0, want: [B, C] },
    { index: 1, want: [A, C] },
    { index: 2, want: [A, B] },
  ])("takes out the keyframe at $index, in a new array of the others", ({ index, want }) => {
    const path = withoutKeyframe(BASE, index);
    expect(path).toEqual(want);
    path!.forEach((k, i) => expect(k).toBe(want[i]));
    expect(path).not.toBe(BASE);
    expectValid("photo", path);
  });

  it("gives none for the only keyframe: the entry plays the default motion", () => {
    expect(withoutKeyframe(frozen([sphere(2, 1)]), 0)).toBeNull();
  });

  it("takes nothing out for an index outside the path, still in a new array", () => {
    for (const index of [-1, 3, 0.5]) {
      const path = withoutKeyframe(BASE, index);
      expect(path).toEqual(BASE);
      expect(path).not.toBe(BASE);
    }
  });

  it("takes keyframes out of a 360° path alike", () => {
    const path = withoutKeyframe(SPHERE_PATH, 1);
    expect(path).toEqual([SPHERE_PATH[0]]);
    expectValid("video_360", path);
  });
});

// ── A 360° video's own keyframes ─────────────────────────────────────────────

describe("pathFromItemKeyframes", () => {
  const CLIP = frozen({ start: 5, end: 15 });

  function expectPath(got: SphereKeyframe[], want: SphereKeyframe[]) {
    expect(got).toHaveLength(want.length);
    got.forEach((k, i) => {
      expect(Object.keys(k)).toEqual(["t", "yaw", "pitch", "fov"]);
      expect(k.t).toBe(want[i].t);
      expect(k.yaw).toBeCloseTo(want[i].yaw, 12);
      expect(k.pitch).toBeCloseTo(want[i].pitch, 12);
      expect(k.fov).toBeCloseTo(want[i].fov, 12);
    });
    expectValid("video_360", got);
  }

  it("holds the last keyframe's view at the clip's start when every keyframe is before the clip", () => {
    const path = ownPath(pathFromItemKeyframes(frozen([itemKf(0, 0.1, 0, 70), itemKf(2, 0.4, 0.2, 80)]), CLIP));
    expectPath(path, [sphere(5, 0.4, 0.2, 80)]);
  });

  it("holds the first keyframe's view at the clip's end when every keyframe is after it, with none at its start", () => {
    const path = ownPath(pathFromItemKeyframes(frozen([itemKf(20, 0.7, -0.1, 65), itemKf(25, 1, 0, 70)]), CLIP));
    expectPath(path, [sphere(15, 0.7, -0.1, 65)]);
  });

  it("puts the views the video passes at the clip's start and end when its keyframes are on both sides", () => {
    const path = ownPath(pathFromItemKeyframes(frozen([itemKf(0, 0, 0, 60), itemKf(20, 1, 0.4, 100)]), CLIP));
    expectPath(path, [sphere(5, 0.25, 0.1, 70), sphere(15, 0.75, 0.3, 90)]);
  });

  it("keeps the keyframes within the clip, between the views at its start and end", () => {
    const kfs = frozen([itemKf(0, 0), itemKf(8, 0.8), itemKf(12, 1.2), itemKf(20, 2)]);
    const path = ownPath(pathFromItemKeyframes(kfs, CLIP));
    expectPath(path, [sphere(5, 0.5), sphere(8, 0.8), sphere(12, 1.2), sphere(15, 1.5)]);
  });

  it("never adds a keyframe at an end that is not known yet", () => {
    const path = ownPath(pathFromItemKeyframes(frozen([itemKf(0, 0), itemKf(30, 1.2)]), frozen({ start: 5, end: Infinity })));
    expectPath(path, [sphere(5, 0.2), sphere(30, 1.2)]);
    const late = ownPath(pathFromItemKeyframes(frozen([itemKf(10, 0.2)]), frozen({ start: 0, end: Infinity })));
    expectPath(late, [sphere(10, 0.2)]);
  });

  it("adds nothing at the clip's start or end where a keyframe within it is within the tolerance", () => {
    const kfs = frozen([itemKf(0, 0), itemKf(5.03, 0.5), itemKf(14.96, 1.5), itemKf(20, 2)]);
    expectPath(ownPath(pathFromItemKeyframes(kfs, CLIP)), [sphere(5.03, 0.5), sphere(14.96, 1.5)]);
    const exact = frozen([itemKf(0, 0), itemKf(5, 0.5), itemKf(15, 1.5), itemKf(20, 2)]);
    expectPath(ownPath(pathFromItemKeyframes(exact, CLIP)), [sphere(5, 0.5), sphere(15, 1.5)]);
    // 0.06 s off is a keyframe apart: the view at the edge is added.
    const off = frozen([itemKf(0, 0), itemKf(5.06, 0.506), itemKf(20, 2)]);
    expect(ownPath(pathFromItemKeyframes(off, CLIP)).map((k) => k.t)).toEqual([5, 5.06, 15]);
  });

  it.each([
    { name: "in the stored order", kfs: [itemKf(8, 0.1), itemKf(8, 0.9), itemKf(10, 1)], yaw: 0.9 },
    { name: "out of time order", kfs: [itemKf(10, 1), itemKf(8, 0.1), itemKf(8, 0.9)], yaw: 0.9 },
    { name: "with another between", kfs: [itemKf(8, 0.9), itemKf(10, 1), itemKf(8, 0.1)], yaw: 0.1 },
  ])("keeps the last stored of keyframes at one time, $name", ({ kfs, yaw }) => {
    const path = ownPath(pathFromItemKeyframes(frozen(kfs), frozen({ start: 0, end: Infinity })));
    expectPath(path, [sphere(8, yaw), sphere(10, 1)]);
  });

  // The player arrives at a time two keyframes share on the first and goes on from the last, so
  // the path that keeps the last plays as the video does once that time is past. One that kept
  // the first would head for 1 from 0.2 instead of 0.8.
  it.each([
    { name: "inside the keyframes", kfs: [itemKf(6, 0), itemKf(8, 0.2, 0.1, 60), itemKf(8, 0.8, 0.3, 90), itemKf(10, 1)] },
    { name: "at the first keyframe's time", kfs: [itemKf(8, 0.2, 0.1, 60), itemKf(8, 0.8, 0.3, 90), itemKf(10, 1)] },
  ])("plays past a time two keyframes share as the video does, $name", ({ kfs }) => {
    const stored = frozen(kfs);
    const path = ownPath(pathFromItemKeyframes(stored, frozen({ start: 0, end: Infinity })));
    for (const t of [8.001, 8.5, 9, 9.999, 10, 12]) {
      const want = interpolateKeyframes(stored, t)!;
      const got = sphereViewAt(path, t)!;
      expect(got.yaw).toBeCloseTo(want.yaw, 12);
      expect(got.pitch).toBeCloseTo(want.pitch, 12);
      expect(got.fov).toBeCloseTo(want.fov, 12);
    }
  });

  it("drops keyframes with a number that is not finite or a time outside a day", () => {
    const kfs = frozen([
      itemKf(NaN, 0.1),
      itemKf(Infinity, 0.1),
      itemKf(-1, 0.1),
      itemKf(86_400.5, 0.1),
      itemKf(3, NaN),
      itemKf(4, 0.1, Infinity),
      itemKf(6, 0.1, 0, NaN),
      itemKf(0, 0.2),
      itemKf(5, 0.5),
      itemKf(86_400, 0.6),
    ]);
    const path = ownPath(pathFromItemKeyframes(kfs, frozen({ start: 0, end: Infinity })));
    expectPath(path, [sphere(0, 0.2), sphere(5, 0.5), sphere(86_400, 0.6)]);
  });

  it("gives none when no keyframe is left", () => {
    expect(pathFromItemKeyframes(frozen([]), CLIP)).toEqual({ problem: "none" });
    expect(pathFromItemKeyframes(frozen([itemKf(NaN), itemKf(-3), itemKf(2, Infinity)]), CLIP)).toEqual({ problem: "none" });
  });

  it("holds each view within a keyframe's bounds, a yaw of several turns as its direction", () => {
    const path = ownPath(pathFromItemKeyframes(frozen([itemKf(1, 13, 0, 120)]), frozen({ start: 0, end: Infinity })));
    expect(path).toHaveLength(1);
    expectSameDirection(path[0].yaw, 13);
    expect(path[0].yaw).toBeLessThanOrEqual(Math.PI);
    expect(path[0].fov).toBe(110);
    expectValid("video_360", path);
  });

  it(`refuses more than ${MAX_KEYFRAMES} keyframes, counting the ones at the clip's edges`, () => {
    const at = (times: number[]) => frozen(times.map((t) => itemKf(t, t / 100)));
    const span = frozen({ start: 0.5, end: Infinity });
    const exactly = ownPath(pathFromItemKeyframes(at(Array.from({ length: MAX_KEYFRAMES }, (_, i) => i + 1)), span));
    expect(exactly).toHaveLength(MAX_KEYFRAMES);
    expectValid("video_360", exactly);
    expect(pathFromItemKeyframes(at(Array.from({ length: 40 }, (_, i) => i + 1)), span)).toEqual({
      problem: "too-many",
      count: 40,
    });
    // 32 within the clip and one before it: the view at its start makes 33.
    expect(pathFromItemKeyframes(at(Array.from({ length: 33 }, (_, i) => i)), span)).toEqual({
      problem: "too-many",
      count: 33,
    });
  });

  it("plays within the clip as the video's own keyframes do, and is strictly ascending, for any keyframes", () => {
    // A small linear congruential generator: the same cases on every run.
    let seed = 104;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const ARC = (a: number, b: number) => Math.abs(((b - a) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI);
    for (let round = 0; round < 200; round++) {
      // Different times on a half-second grid, in any order, and a clip whose edges are a quarter
      // second off it, so no keyframe is within the tolerance of an edge.
      const grid = Array.from({ length: 41 }, (_, i) => i * 0.5);
      const count = 1 + Math.floor(random() * 12);
      const kfs: OrientationKeyframe[] = [];
      for (let i = 0; i < count; i++) {
        const [time] = grid.splice(Math.floor(random() * grid.length), 1);
        kfs.push(itemKf(time, (random() * 6 - 3) * Math.PI, (random() - 0.5) * Math.PI, 30 + random() * 70));
      }
      const start = Math.floor(random() * 30) * 0.5 + 0.25;
      const end = random() < 0.25 ? Infinity : start + 0.5 + Math.floor(random() * 20) * 0.5;
      const path = ownPath(pathFromItemKeyframes(frozen(kfs), frozen({ start, end })));
      expectValid("video_360", path);
      expect(strictlyAscending(path)).toBe(true);
      const sorted = [...kfs].sort((a, b) => a.time - b.time);
      for (let t = start; t <= Math.min(end, 25); t += 0.1) {
        const want = interpolateKeyframes(sorted, t)!;
        const got = sphereViewAt(path, t)!;
        expect(ARC(got.yaw, want.yaw)).toBeLessThan(1e-9);
        expect(got.pitch).toBeCloseTo(want.pitch, 9);
        expect(got.fov).toBeCloseTo(want.fov, 9);
      }
    }
  });

  it("makes new keyframes and leaves the video's own as they were", () => {
    const kfs = frozen([itemKf(6, 0.6), itemKf(9, 0.9)]);
    const path = ownPath(pathFromItemKeyframes(kfs, CLIP));
    expect(path).toEqual([sphere(6, 0.6), sphere(9, 0.9)]);
    path.forEach((k, i) => expect(k).not.toBe(kfs[i]));
    expect(kfs).toEqual([itemKf(6, 0.6), itemKf(9, 0.9)]);
  });
});

// ── The stage's views ────────────────────────────────────────────────────────

describe("turnedSphere", () => {
  const LIMIT = POLE - 0.001;
  it.each([
    { name: "a turn to the right", view: { yaw: 0.5, pitch: 0, fov: 75 }, step: [-0.1, 0, 1], want: { yaw: 0.4, pitch: 0, fov: 75 } },
    { name: "a turn across ±π", view: { yaw: 3, pitch: 0, fov: 75 }, step: [0.5, 0, 1], want: { yaw: 3.5 - 2 * Math.PI, pitch: 0, fov: 75 } },
    { name: "a turn back across ±π", view: { yaw: -3, pitch: 0, fov: 75 }, step: [-0.5, 0, 1], want: { yaw: 2 * Math.PI - 3.5, pitch: 0, fov: 75 } },
    { name: "a tilt up", view: { yaw: 0, pitch: 0.2, fov: 75 }, step: [0, 0.1, 1], want: { yaw: 0, pitch: 0.3, fov: 75 } },
    { name: "a tilt past the upper pole", view: { yaw: 0, pitch: 1.5, fov: 75 }, step: [0, 0.2, 1], want: { yaw: 0, pitch: LIMIT, fov: 75 } },
    { name: "a tilt past the lower pole", view: { yaw: 0, pitch: -1.5, fov: 75 }, step: [0, -0.2, 1], want: { yaw: 0, pitch: -LIMIT, fov: 75 } },
    { name: "a view at the pole, turned", view: { yaw: 0, pitch: POLE, fov: 75 }, step: [0.1, 0, 1], want: { yaw: 0.1, pitch: LIMIT, fov: 75 } },
    { name: "a zoom in", view: { yaw: 0, pitch: 0, fov: 75 }, step: [0, 0, 0.9], want: { yaw: 0, pitch: 0, fov: 67.5 } },
    { name: "a zoom in past 30", view: { yaw: 0, pitch: 0, fov: 32 }, step: [0, 0, 0.9], want: { yaw: 0, pitch: 0, fov: 30 } },
    { name: "a zoom out past 110", view: { yaw: 0, pitch: 0, fov: 105 }, step: [0, 0, 1 / 0.9], want: { yaw: 0, pitch: 0, fov: 110 } },
  ])("makes $name", ({ view, step, want }) => {
    const before = frozen(view);
    const turned = turnedSphere(before, step[0], step[1], step[2]);
    expect(turned).not.toBe(before);
    expect(turned.yaw).toBeCloseTo(want.yaw, 12);
    expect(turned.pitch).toBeCloseTo(want.pitch, 12);
    expect(turned.fov).toBeCloseTo(want.fov, 12);
    expect(turned.yaw).toBeGreaterThan(-Math.PI);
    expect(turned.yaw).toBeLessThanOrEqual(Math.PI);
    expectValid("photo_360", [sphereKeyframe(0, turned)]);
  });

  it("moves nothing by a step that is no number, and reads a number of the view that is none as its default", () => {
    const view = frozen({ yaw: 1, pitch: 0.2, fov: 60 });
    expect(turnedSphere(view, NaN, Infinity, NaN)).toEqual(view);
    expect(turnedSphere(view, 0, 0, 0)).toEqual(view);
    expect(turnedSphere(view, 0, 0, -2)).toEqual(view);
    expect(turnedSphere(frozen({ yaw: NaN, pitch: NaN, fov: NaN }), 0.1, 0.1, 1)).toEqual({ yaw: 0.1, pitch: 0.1, fov: 75 });
  });
});

describe("flat gestures", () => {
  // A 16:9 picture in a frame of its own shape, 800 × 450: the picture fills the frame at zoom 1.
  const NATURAL: Size = frozen({ width: 1600, height: 900 });
  const FRAME: Size = frozen({ width: 800, height: 450 });
  // A wide picture in a tall frame: 400 × 100 at zoom 1, 350 px of black above and below.
  const WIDE: Size = frozen({ width: 4000, height: 1000 });
  const TALL: Size = frozen({ width: 400, height: 800 });

  // The point of the picture, as fractions of it, under a point of the frame while the view shows.
  function pictureAt(view: FlatView, at: Point, natural: Size | null, frame: Size): Point {
    const s = flatTransform(view, natural, frame);
    const content = fitRect(natural, frame);
    return {
      x: ((at.x - s.x) / s.scale - content.x) / content.width,
      y: ((at.y - s.y) / s.scale - content.y) / content.height,
    };
  }

  function expectView(got: FlatView, want: FlatView) {
    expect(got.x).toBeCloseTo(want.x, 9);
    expect(got.y).toBeCloseTo(want.y, 9);
    expect(got.zoom).toBeCloseTo(want.zoom, 9);
  }

  describe("flatPanned", () => {
    it("moves the picture with the pointer, so a drag to the right lowers x", () => {
      const view = frozen({ x: 0.5, y: 0.5, zoom: 2 });
      const moved = flatPanned(view, 100, -45, NATURAL, FRAME);
      // 100 px of a picture 1600 px wide on screen, and 45 of one 900 px tall.
      expectView(moved, { x: 0.5 - 100 / 1600, y: 0.5 + 45 / 900, zoom: 2 });
      expect(moved).not.toBe(view);
      // The point of the picture that was under the pointer is under it where it went.
      const before = pictureAt(view, { x: 300, y: 200 }, NATURAL, FRAME);
      const after = pictureAt(moved, { x: 400, y: 155 }, NATURAL, FRAME);
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
    });

    it("stops at the picture's edges, as a drag on the gallery's picture does", () => {
      const view = frozen({ x: 0.5, y: 0.5, zoom: 2 });
      expectView(flatPanned(view, 10_000, 10_000, NATURAL, FRAME), { x: 0.25, y: 0.25, zoom: 2 });
      expectView(flatPanned(view, -10_000, -10_000, NATURAL, FRAME), { x: 0.75, y: 0.75, zoom: 2 });
    });

    it("moves nothing on a picture at fit, and keeps an axis the picture does not fill in the middle", () => {
      expect(flatPanned(frozen({ x: 0.5, y: 0.5, zoom: 1 }), 120, -80, NATURAL, FRAME)).toEqual({ x: 0.5, y: 0.5, zoom: 1 });
      const wide = flatPanned(frozen({ x: 0.5, y: 0.5, zoom: 2 }), 50, 300, WIDE, TALL);
      expectView(wide, { x: 0.5 - 50 / 800, y: 0.5, zoom: 2 });
    });

    it("returns the view the screen shows: shown again, it is the transform the drag made", () => {
      const view = frozen({ x: 0.1, y: 0.9, zoom: 3 }); // shown pulled in from the corner
      const moved = flatPanned(view, -30, 20, NATURAL, FRAME);
      const shown = flatTransform(view, NATURAL, FRAME);
      const again = flatTransform(moved, NATURAL, FRAME);
      expect(again.scale).toBe(3);
      expect(again.x).toBeCloseTo(shown.x - 30, 9);
      expect(again.y).toBeCloseTo(shown.y + 20, 9);
    });

    it("gives the view as shown for a move that is no number", () => {
      const view = frozen({ x: 0.1, y: 0.5, zoom: 2 });
      expectView(flatPanned(view, NaN, 0, NATURAL, FRAME), { x: 0.25, y: 0.5, zoom: 2 });
    });
  });

  describe("flatZoomed", () => {
    it("zooms about the frame's centre without a point, keeping the centre of the view", () => {
      const view = frozen({ x: 0.3, y: 0.4, zoom: 2 });
      const zoomed = flatZoomed(view, 1.5, null, NATURAL, FRAME);
      expectView(zoomed, { x: 0.3, y: 0.4, zoom: 3 });
      expect(zoomed).not.toBe(view);
    });

    it("keeps the point of the picture under the cursor where it was", () => {
      const at = frozen({ x: 200, y: 100 });
      const still = frozen({ x: 0.5, y: 0.5, zoom: 1 });
      const zoomed = flatZoomed(still, 2, at, NATURAL, FRAME);
      expectView(zoomed, { x: 0.375, y: 325 / 900, zoom: 2 });
      const before = pictureAt(still, at, NATURAL, FRAME);
      const after = pictureAt(zoomed, at, NATURAL, FRAME);
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
      // In a frame the picture does not fill, the axis it does not fill stays in the middle.
      const wide = flatZoomed(still, 2, frozen({ x: 100, y: 400 }), WIDE, TALL);
      expectView(wide, { x: 0.375, y: 0.5, zoom: 2 });
      expect(pictureAt(wide, { x: 100, y: 400 }, WIDE, TALL).x).toBeCloseTo(0.25, 9);
    });

    it("zooms no further than 16 and no wider than fit, which is the still view", () => {
      expectView(flatZoomed(frozen({ x: 0.5, y: 0.5, zoom: 2 }), 100, null, NATURAL, FRAME), { x: 0.5, y: 0.5, zoom: 16 });
      expect(flatZoomed(frozen({ x: 0.2, y: 0.3, zoom: 2 }), 0.01, null, NATURAL, FRAME)).toEqual({ x: 0.5, y: 0.5, zoom: 1 });
    });

    it("pulls a view in from the picture's edge as it zooms out", () => {
      // At zoom 2 the centre may go from 0.25 to 0.75; at 1.5, from a third to two thirds.
      expectView(flatZoomed(frozen({ x: 0.25, y: 0.25, zoom: 2 }), 0.75, null, NATURAL, FRAME), { x: 1 / 3, y: 1 / 3, zoom: 1.5 });
    });

    it("gives the view as shown for a factor that is no number", () => {
      expectView(flatZoomed(frozen({ x: 0.1, y: 0.5, zoom: 2 }), NaN, null, NATURAL, FRAME), { x: 0.25, y: 0.5, zoom: 2 });
    });
  });

  describe("flatPinched", () => {
    const pinchAt = (x: number, y: number, dist: number): PinchFrame => frozen({ mid: { x, y }, dist });

    it("zooms by the change in the fingers' distance about their midpoint", () => {
      const still = frozen({ x: 0.5, y: 0.5, zoom: 1 });
      expectView(flatPinched(still, pinchAt(400, 225, 100), pinchAt(400, 225, 200), NATURAL, FRAME), { x: 0.5, y: 0.5, zoom: 2 });
      const start = frozen({ x: 0.5, y: 0.5, zoom: 2 });
      const pinched = flatPinched(start, pinchAt(200, 100, 100), pinchAt(200, 100, 150), NATURAL, FRAME);
      expect(pinched.zoom).toBeCloseTo(3, 9);
      const before = pictureAt(start, { x: 200, y: 100 }, NATURAL, FRAME);
      const after = pictureAt(pinched, { x: 200, y: 100 }, NATURAL, FRAME);
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
    });

    it("pans by the midpoint's travel", () => {
      const still = frozen({ x: 0.5, y: 0.5, zoom: 1 });
      const pinched = flatPinched(still, pinchAt(400, 225, 100), pinchAt(450, 245, 200), NATURAL, FRAME);
      expectView(pinched, { x: 0.5 - 50 / 1600, y: 0.5 - 20 / 900, zoom: 2 });
      // Fingers that start together only pan: zoom.ts counts the ratio as 1.
      const start = frozen({ x: 0.5, y: 0.5, zoom: 2 });
      expectView(flatPinched(start, pinchAt(400, 225, 0), pinchAt(300, 225, 50), NATURAL, FRAME), { x: 0.5625, y: 0.5, zoom: 2 });
    });

    it("zooms no further than 16, and stops at the picture's edges", () => {
      const start = frozen({ x: 0.5, y: 0.5, zoom: 2 });
      expect(flatPinched(start, pinchAt(400, 225, 10), pinchAt(400, 225, 1000), NATURAL, FRAME).zoom).toBe(16);
      expectView(flatPinched(start, pinchAt(400, 225, 100), pinchAt(5000, 225, 100), NATURAL, FRAME), { x: 0.25, y: 0.5, zoom: 2 });
    });

    it("gives the start as shown for fingers that are nowhere", () => {
      const start = frozen({ x: 0.1, y: 0.5, zoom: 2 });
      expectView(flatPinched(start, pinchAt(400, 225, 100), pinchAt(NaN, 225, 100), NATURAL, FRAME), { x: 0.25, y: 0.5, zoom: 2 });
    });
  });

  it("makes views every keyframe takes", () => {
    const views = [
      flatPanned(frozen({ x: 0.5, y: 0.5, zoom: 4 }), 333, -77, NATURAL, FRAME),
      flatZoomed(frozen({ x: 0.9, y: 0.1, zoom: 15 }), 1.25, frozen({ x: 799, y: 0 }), NATURAL, FRAME),
      flatPinched(frozen({ x: 0, y: 1, zoom: 1 }), frozen({ mid: { x: 0, y: 0 }, dist: 10 }), frozen({ mid: { x: 9, y: 4 }, dist: 70 }), WIDE, TALL),
    ];
    for (const view of views) expectValid("photo", [flatKeyframe(0, view)]);
  });
});

// ── Storing ──────────────────────────────────────────────────────────────────

describe("basePath", () => {
  // A 360° video's own keyframes either side of a clip from 5 to 15 s, and one within it.
  const ITEM_KFS = frozen([itemKf(0, 0, 0, 60), itemKf(10, 1, 0.2, 80), itemKf(20, 2, 0.4, 100)]);
  const CLIP = frozen({ clip_start_s: 5, clip_end_s: 15 });

  it.each(TYPES)("starts a %s from its own path, whatever its item's keyframes are doing", (type) => {
    const own = slideKind(type) === "flat" ? FLAT_PATH : SPHERE_PATH;
    for (const itemKeyframes of [{ status: "none" } as const, LOADING, FAILED, readyKeyframes(ITEM_KFS)]) {
      const base = basePath(context(type, { motion: own, itemKeyframes }));
      expect(base).toEqual({ path: own, seeded: null });
      expect("path" in base && base.path).toBe(own);
    }
  });

  // Only a 360° video follows its item's keyframes.
  it.each(["photo", "video", "photo_360"] as const)("starts a %s without a path from none", (type) => {
    for (const itemKeyframes of [{ status: "none" } as const, readyKeyframes(ITEM_KFS)]) {
      expect(basePath(context(type, { itemKeyframes, clip: CLIP }))).toEqual({ path: null, seeded: null });
    }
  });

  it("starts a 360° video without a path from its item's keyframes within the clip", () => {
    const base = basePath(context("video_360", { clip: CLIP, itemKeyframes: readyKeyframes(ITEM_KFS) }));
    const copied = ownPath(pathFromItemKeyframes(ITEM_KFS, { start: 5, end: 15 }));
    expect(base).toEqual({ path: copied, seeded: { copied: 3 } });
    expect(timesOf(copied)).toEqual([5, 10, 15]);
    expectValid("video_360", copied);
    // A flat path on a 360° video is none: it follows the keyframes as well.
    const flatOnSphere = basePath(context("video_360", { motion: FLAT_PATH, clip: CLIP, itemKeyframes: readyKeyframes(ITEM_KFS) }));
    expect(flatOnSphere).toEqual(base);
  });

  it("reads the clip as the player does: the video's length decides an end the clip leaves open", () => {
    const ready = readyKeyframes(ITEM_KFS);
    const open = { clip_start_s: 5, clip_end_s: null };
    const known = basePath(context("video_360", { clip: open, videoLength: 16, itemKeyframes: ready }));
    expect(known).toMatchObject({ seeded: { copied: 3 } });
    expect(timesOf("path" in known ? known.path : null)).toEqual([5, 10, 16]);
    expectValid("video_360", "path" in known ? known.path : null);
    // The end is not known yet: the clip runs on, so the video's keyframe at 20 s is within it.
    const unknown = basePath(context("video_360", { clip: open, videoLength: null, itemKeyframes: ready }));
    expect(unknown).toMatchObject({ seeded: { copied: 3 } });
    expect(timesOf("path" in unknown ? unknown.path : null)).toEqual([5, 10, 20]);
    expectValid("video_360", "path" in unknown ? unknown.path : null);
  });

  it.each([
    { name: "has no keyframes", itemKeyframes: { status: "none" } as const, want: { path: null, seeded: null } },
    { name: "has an empty list", itemKeyframes: readyKeyframes([]), want: { path: null, seeded: null } },
    { name: "is still loading them", itemKeyframes: LOADING, want: { problem: "own-loading" } },
    { name: "could not load them", itemKeyframes: FAILED, want: { problem: "own-failed" } },
    {
      name: "has too many within the clip",
      itemKeyframes: readyKeyframes(Array.from({ length: 40 }, (_, i) => itemKf(5 + i / 4, i / 40))),
      want: { path: null, seeded: { tooMany: 40 } },
    },
  ])("starts a 360° video without a path that $name accordingly", ({ itemKeyframes, want }) => {
    expect(basePath(context("video_360", { clip: CLIP, itemKeyframes }))).toEqual(want);
  });
});

describe("storeTime", () => {
  const clip = (start: number | null, end: number | null) => ({ clip_start_s: start, clip_end_s: end });
  it.each([
    { name: "a photo's start", type: "photo", at: "start", fields: {}, want: { t: 0 } },
    { name: "a photo's end", type: "photo_360", at: "end", fields: {}, want: { t: 1 } },
    { name: "a photo's playhead", type: "photo", at: "playhead", fields: { playhead: 0.4 }, want: { t: 0.4 } },
    { name: "a photo's playhead past its end", type: "photo", at: "playhead", fields: { playhead: 1.3 }, want: { t: 1 } },
    { name: "a photo's playhead before its start", type: "photo_360", at: "playhead", fields: { playhead: -0.2 }, want: { t: 0 } },
    { name: "a playhead that is no number", type: "photo", at: "playhead", fields: { playhead: NaN }, want: { t: 0 } },
    { name: "a photo's start and end with clip fields", type: "photo", at: "end", fields: { clip: clip(3, 9) }, want: { t: 1 } },
    { name: "a video's start without a clip", type: "video", at: "start", fields: {}, want: { t: 0 } },
    { name: "a clip's start", type: "video", at: "start", fields: { clip: clip(3, null) }, want: { t: 3 } },
    { name: "a clip's end", type: "video_360", at: "end", fields: { clip: clip(3, 12) }, want: { t: 12 } },
    { name: "a video's end", type: "video", at: "end", fields: {}, want: { t: 20 } },
    { name: "a clip's end before the length is known", type: "video", at: "end", fields: { clip: clip(null, 12), videoLength: null }, want: { t: 12 } },
    { name: "an end not known yet", type: "video", at: "end", fields: { videoLength: null }, want: { problem: "end-unknown" } },
    { name: "a 360° video's end not known yet", type: "video_360", at: "end", fields: { clip: clip(4, null), videoLength: null }, want: { problem: "end-unknown" } },
    { name: "a clip's end past the video's", type: "video", at: "end", fields: { clip: clip(null, 30) }, want: { t: 20 } },
    { name: "a clip that starts past the video's end", type: "video", at: "start", fields: { clip: clip(25, 40) }, want: { t: 0 } },
    { name: "a video's playhead", type: "video", at: "playhead", fields: { playhead: 7.25 }, want: { t: 7.25 } },
    { name: "a video's playhead past a day", type: "video_360", at: "playhead", fields: { playhead: 90_000 }, want: { t: 86_400 } },
    { name: "a video's playhead before 0", type: "video", at: "playhead", fields: { playhead: -3 }, want: { t: 0 } },
    { name: "a start while the end is not known", type: "video", at: "start", fields: { clip: clip(2, null), videoLength: null }, want: { t: 2 } },
  ] as const)("is $name", ({ type, at, fields, want }) => {
    expect(storeTime(at, context(type, fields))).toEqual(want);
  });
});

describe("storeKeyframe", () => {
  // A 5 s photo with its playhead at 0.4; a 20 s video with a clip from 2 to 12 and its playhead
  // at 7.
  const placed = (type: MediaType, fields: Partial<StoreContext> = {}) =>
    context(type, isVideo(type) ? { clip: { clip_start_s: 2, clip_end_s: 12 }, playhead: 7, ...fields } : { playhead: 0.4, ...fields });
  const timeAt = (type: MediaType, at: StoreAt) =>
    isVideo(type) ? { start: 2, playhead: 7, end: 12 }[at] : { start: 0, playhead: 0.4, end: 1 }[at];

  it.each(TYPES.flatMap((type) => AT.map((at) => ({ type, at }))))("starts a $type's path at its $at", ({ type, at }) => {
    const r = made(storeKeyframe(at, viewFor(type), placed(type)));
    const t = timeAt(type, at);
    expect(r).toEqual({ path: [keyframeFor(type, t)], t, index: 0, replaced: false, seeded: null });
    expect(Object.keys(r.path[0])).toEqual(Object.keys(keyframeFor(type, t)));
    expectTaken(type, null, r.path);
  });

  it.each(TYPES)("builds a %s's path in time order, whatever order the stores come in", (type) => {
    let motion: CameraPath | null = null;
    // The end first, then the start before it, then the playhead between the two.
    const steps: [StoreAt, number][] = [["end", 0], ["start", 0], ["playhead", 1]];
    for (const [at, index] of steps) {
      const r = made(storeKeyframe(at, viewFor(type), placed(type, { motion })));
      expect(r.index).toBe(index);
      expect(r.t).toBe(timeAt(type, at));
      expectTaken(type, motion, r.path);
      motion = r.path;
    }
    expect(timesOf(motion)).toEqual([timeAt(type, "start"), timeAt(type, "playhead"), timeAt(type, "end")]);
  });

  it("replaces the keyframe at the playhead with the view, keeping its time", () => {
    const own = frozen([flat(0), flat(0.5, 0.3, 0.3, 2), flat(1)]);
    const r = made(storeKeyframe("playhead", FLAT_VIEW, placed("photo", { motion: own, playhead: 0.5 + 0.04 / 5 })));
    expect(r).toMatchObject({ t: 0.5, index: 1, replaced: true, seeded: null });
    expect(r.path).toEqual([own[0], { t: 0.5, x: 0.3, y: 0.6, zoom: 2.5 }, own[2]]);
    expectTaken("photo", own, r.path);
  });

  describe("the tolerance, in seconds of the slide", () => {
    const own = frozen([flat(0), flat(0.5, 0.2, 0.2, 2), flat(1)]);
    it.each([
      { name: "0.04 s after a keyframe of a 600 s photo", photoSeconds: 600, after: 0.04, replaced: true },
      { name: "0.06 s after a keyframe of a 600 s photo", photoSeconds: 600, after: 0.06, replaced: false },
      { name: "0.03 s after a keyframe of a 0.5 s photo", photoSeconds: 0.5, after: 0.03, replaced: true },
      { name: "0.06 s after a keyframe of a 0.5 s photo", photoSeconds: 0.5, after: 0.06, replaced: false },
    ])("$name: replaced $replaced", ({ photoSeconds, after, replaced }) => {
      const playhead = 0.5 + after / photoSeconds;
      const r = made(storeKeyframe("playhead", FLAT_VIEW, placed("photo", { motion: own, photoSeconds, playhead })));
      expect(r.replaced).toBe(replaced);
      // The time stored is the keyframe's own or the playhead's, exactly: never one rounded onto
      // the other.
      expect(r.t).toBe(replaced ? 0.5 : playhead);
      expect(r.index).toBe(replaced ? 1 : 2);
      expect(r.path).toHaveLength(replaced ? 3 : 4);
      expectTaken("photo", own, r.path);
    });

    it.each([
      { name: "0.04 s after a video's keyframe", playhead: 5.04, replaced: true },
      { name: "0.06 s after a video's keyframe", playhead: 5.06, replaced: false },
    ])("$name: replaced $replaced", ({ playhead, replaced }) => {
      const video = frozen([flat(0), flat(5, 0.2, 0.2, 2), flat(10)]);
      const r = made(storeKeyframe("playhead", FLAT_VIEW, context("video", { motion: video, playhead })));
      expect(r.replaced).toBe(replaced);
      expect(r.t).toBe(replaced ? 5 : playhead);
      expectTaken("video", video, r.path);
    });

    it("counts a photo's path time in fractions of its slide, a video's in seconds", () => {
      // 0.04 of the path's time after a keyframe: 0.2 s of a 5 s photo, 0.04 s of a video.
      const r = made(storeKeyframe("playhead", FLAT_VIEW, placed("photo", { motion: own, playhead: 0.54 })));
      expect(r.replaced).toBe(false);
      expectTaken("photo", own, r.path);
      const v = made(storeKeyframe("playhead", FLAT_VIEW, context("video", { motion: own, playhead: 0.54 })));
      expect(v.replaced).toBe(true);
      expectTaken("video", own, v.path);
    });
  });

  describe("a 360° video that follows its item's keyframes", () => {
    const ITEM_KFS = frozen([itemKf(0, 0, 0, 60), itemKf(10, 1, 0.2, 80), itemKf(20, 2, 0.4, 100)]);
    const seededCtx = (fields: Partial<StoreContext> = {}) =>
      context("video_360", { clip: { clip_start_s: 5, clip_end_s: 15 }, itemKeyframes: readyKeyframes(ITEM_KFS), ...fields });
    const COPIED = ownPath(pathFromItemKeyframes(ITEM_KFS, { start: 5, end: 15 }));

    it("starts from those within the clip, with the stored keyframe among them", () => {
      const r = made(storeKeyframe("playhead", SPHERE_VIEW, seededCtx({ playhead: 7 })));
      expect(r).toMatchObject({ t: 7, index: 1, replaced: false, seeded: { copied: 3 } });
      expect(r.path).toEqual([COPIED[0], { t: 7, yaw: 0.4, pitch: -0.2, fov: 60 }, COPIED[1], COPIED[2]]);
      expectTaken("video_360", null, r.path);
    });

    it.each([
      { at: "start", index: 0, t: 5 },
      { at: "playhead", index: 1, t: 10 },
      { at: "end", index: 2, t: 15 },
    ] as const)("replaces the copied keyframe at the $at", ({ at, index, t }) => {
      const r = made(storeKeyframe(at, SPHERE_VIEW, seededCtx({ playhead: 10.03 })));
      expect(r).toMatchObject({ t, index, replaced: true, seeded: { copied: 3 } });
      expect(r.path).toHaveLength(3);
      expect(r.path[index]).toEqual({ t, yaw: 0.4, pitch: -0.2, fov: 60 });
      expectTaken("video_360", null, r.path);
    });

    it("starts the path with the stored keyframe alone when the item's keyframes are too many to copy", () => {
      const many = frozen(Array.from({ length: 40 }, (_, i) => itemKf(5 + i / 4, i / 40)));
      const r = made(storeKeyframe("playhead", SPHERE_VIEW, seededCtx({ playhead: 7.1, itemKeyframes: readyKeyframes(many) })));
      expect(r).toEqual({ path: [{ t: 7.1, yaw: 0.4, pitch: -0.2, fov: 60 }], t: 7.1, index: 0, replaced: false, seeded: { tooMany: 40 } });
      expectTaken("video_360", null, r.path);
    });

    it.each(AT)("is refused at the %s while the item's keyframes are loading or could not be loaded", (at) => {
      expect(storeKeyframe(at, SPHERE_VIEW, seededCtx({ itemKeyframes: LOADING }))).toEqual({ problem: "own-loading" });
      expect(storeKeyframe(at, SPHERE_VIEW, seededCtx({ itemKeyframes: FAILED }))).toEqual({ problem: "own-failed" });
      // With a path of its own, it does not wait for them.
      const own = frozen([sphere(5, 0.1), sphere(15, 0.9)]);
      expectTaken("video_360", own, made(storeKeyframe(at, SPHERE_VIEW, seededCtx({ itemKeyframes: LOADING, motion: own, playhead: 9 }))).path);
    });

    it(`is refused past ${MAX_KEYFRAMES} copied keyframes, unless the store replaces one`, () => {
      // 30 within the clip, and the views at its start and end: 32.
      const kfs = frozen([itemKf(0), ...Array.from({ length: 30 }, (_, i) => itemKf(5.5 + i / 4, i / 30)), itemKf(20)]);
      expect(ownPath(pathFromItemKeyframes(kfs, { start: 5, end: 15 }))).toHaveLength(MAX_KEYFRAMES);
      // Said apart from the entry's own full path: the entry has no keyframe of its to delete yet.
      expect(storeKeyframe("playhead", SPHERE_VIEW, seededCtx({ itemKeyframes: readyKeyframes(kfs), playhead: 14 }))).toEqual({ problem: "seeded-full" });
      const r = made(storeKeyframe("start", SPHERE_VIEW, seededCtx({ itemKeyframes: readyKeyframes(kfs) })));
      expect(r).toMatchObject({ index: 0, replaced: true, seeded: { copied: MAX_KEYFRAMES } });
      expectTaken("video_360", null, r.path);
    });
  });

  it("is refused at a video's end while it is not known, and stores at its start and playhead", () => {
    const unknown = context("video", { videoLength: null, playhead: 3 });
    expect(storeKeyframe("end", FLAT_VIEW, unknown)).toEqual({ problem: "end-unknown" });
    expectTaken("video", null, made(storeKeyframe("start", FLAT_VIEW, unknown)).path);
    expectTaken("video", null, made(storeKeyframe("playhead", FLAT_VIEW, unknown)).path);
    // The end's problem is said before the item's keyframes'.
    expect(storeKeyframe("end", SPHERE_VIEW, context("video_360", { videoLength: null, itemKeyframes: LOADING }))).toEqual({
      problem: "end-unknown",
    });
  });

  it(`is refused past ${MAX_KEYFRAMES} keyframes, unless the store replaces one`, () => {
    const full = frozen(Array.from({ length: MAX_KEYFRAMES }, (_, i) => flat(i / 31)));
    expect(storeKeyframe("playhead", FLAT_VIEW, placed("photo", { motion: full, playhead: 10.5 / 31 }))).toEqual({ problem: "full" });
    const r = made(storeKeyframe("playhead", FLAT_VIEW, placed("photo", { motion: full, playhead: 10 / 31 })));
    expect(r).toMatchObject({ index: 10, replaced: true });
    expect(r.path).toHaveLength(MAX_KEYFRAMES);
    expectTaken("photo", full, r.path);
    for (const at of ["start", "end"] as const) {
      const ends = made(storeKeyframe(at, FLAT_VIEW, placed("photo", { motion: full })));
      expect(ends.replaced).toBe(true);
      expectTaken("photo", full, ends.path);
    }
  });

  it.each(TYPES)("throws for a view of the other kind than a %s", (type) => {
    const other = slideKind(type) === "flat" ? SPHERE_VIEW : FLAT_VIEW;
    expect(() => storeKeyframe("start", other, placed(type))).toThrow(Error);
  });
});

describe("wouldReplace", () => {
  const PHOTO_PATH = frozen([flat(0), flat(0.5, 0.2, 0.2, 2), flat(1)]);

  it.each([
    { name: "the start, on a keyframe", at: "start", playhead: 0, want: true },
    { name: "the end, on a keyframe", at: "end", playhead: 0, want: true },
    { name: "the playhead on a keyframe", at: "playhead", playhead: 0.5, want: true },
    { name: "the playhead 0.04 s after one", at: "playhead", playhead: 0.5 + 0.04 / 5, want: true },
    { name: "the playhead 0.06 s after one", at: "playhead", playhead: 0.5 + 0.06 / 5, want: false },
  ] as const)("says $want for $name of a photo's path", ({ at, playhead, want }) => {
    expect(wouldReplace(at, context("photo", { motion: PHOTO_PATH, playhead }))).toBe(want);
  });

  it.each(TYPES.flatMap((type) => AT.map((at) => ({ type, at }))))("says no for the $at of a $type without a path", ({ type, at }) => {
    expect(wouldReplace(at, context(type, { playhead: 0.5 }))).toBe(false);
  });

  it("reads a video's clip: its start and end, where a keyframe of the path is", () => {
    const own = frozen([flat(2, 0.3), flat(7, 0.6)]);
    const ctx = (playhead: number) => context("video", { motion: own, clip: { clip_start_s: 2, clip_end_s: 12 }, playhead });
    expect(wouldReplace("start", ctx(0))).toBe(true);
    expect(wouldReplace("end", ctx(0))).toBe(false);
    expect(wouldReplace("playhead", ctx(7.04))).toBe(true);
    expect(wouldReplace("playhead", ctx(7.06))).toBe(false);
  });

  it("reads the item's keyframes a 360° video follows as the path a store starts from", () => {
    const kfs = frozen([itemKf(0), itemKf(10, 1), itemKf(20, 2)]);
    const ctx = (playhead: number) =>
      context("video_360", { clip: { clip_start_s: 5, clip_end_s: 15 }, itemKeyframes: readyKeyframes(kfs), playhead });
    expect(wouldReplace("start", ctx(0))).toBe(true);
    expect(wouldReplace("end", ctx(0))).toBe(true);
    expect(wouldReplace("playhead", ctx(10))).toBe(true);
    expect(wouldReplace("playhead", ctx(7))).toBe(false);
  });

  it("says no wherever the store cannot be made", () => {
    const own = frozen([sphere(5, 0.1)]);
    expect(wouldReplace("playhead", context("video_360", { itemKeyframes: LOADING, playhead: 5 }))).toBe(false);
    expect(wouldReplace("playhead", context("video_360", { itemKeyframes: FAILED, playhead: 5 }))).toBe(false);
    expect(wouldReplace("end", context("video", { motion: frozen([flat(20)]), videoLength: null }))).toBe(false);
    // A full path is no reason: a store on one of its keyframes replaces it.
    const full = frozen(Array.from({ length: MAX_KEYFRAMES }, (_, i) => flat(i / 31)));
    expect(wouldReplace("playhead", context("photo", { motion: full, playhead: 3 / 31 }))).toBe(true);
    expect(wouldReplace("playhead", context("video_360", { motion: own, itemKeyframes: LOADING, playhead: 5 }))).toBe(true);
  });

  it("agrees with what the store does, at every playhead", () => {
    const contexts = [
      (playhead: number) => context("photo", { motion: PHOTO_PATH, playhead }),
      (playhead: number) => context("photo", { motion: PHOTO_PATH, playhead, photoSeconds: 0.5 }),
      (playhead: number) => context("video", { motion: frozen([flat(0), flat(5), flat(10)]), playhead: playhead * 10 }),
      (playhead: number) =>
        context("video_360", {
          clip: { clip_start_s: 5, clip_end_s: 15 },
          itemKeyframes: readyKeyframes(frozen([itemKf(0), itemKf(10, 1), itemKf(20, 2)])),
          playhead: playhead * 20,
        }),
    ];
    for (const make of contexts) {
      for (let i = 0; i <= 200; i++) {
        const ctx = make(i / 200);
        for (const at of AT) {
          const r = made(storeKeyframe(at, viewFor(ctx.mediaType), ctx));
          expect(wouldReplace(at, ctx)).toBe(r.replaced);
          expect(pathProblem(ctx.mediaType, r.path)).toBeNull();
        }
      }
    }
  });
});
