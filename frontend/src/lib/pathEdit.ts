// The arithmetic of editing an entry's camera path in the slideshow editor (#104;
// docs/slideshow.md, Step 3): which keyframe a time is on, the keyframe a view of the stage makes,
// a path with a keyframe stored, changed or taken out, a 360° video's own keyframes as a path for
// its clip, the views the stage's gestures and keys move to, and what a store of the camera path
// controls makes of all that. Pure: no DOM, no clock and no request.
//
// A path made here from a path the server took and a view of the stage passes pathProblem for its
// kind of item, so setMotion takes it and the server stores it. Nothing here changes its arguments
// or the keyframes in them: a path it changes is a new array, a keyframe it makes or changes a new
// object. An entry's path is shared by a duplicated entry and by the undo history, and setMotion
// compares the new path with the one the entry has.

import {
  MAX_FLAT_ZOOM,
  MIN_FLAT_ZOOM,
  flatPathOf,
  flatTransform,
  flatViewOf,
  interpolateKeyframes,
  spherePathOf,
  type FlatView,
  type SphereAngles,
  type StageView,
} from "@/lib/cameraPath";
import { clipWindow, isVideo, slideKind, type ClipWindow, type MediaType } from "@/lib/slideshow";
import { MAX_CLIP_S, MAX_KEYFRAMES, MAX_PATH_FOV, MIN_PATH_FOV } from "@/lib/slideshowEdit";
import { clampPan, fitRect, pinch, zoomAt, type PinchFrame, type Point, type Size, type ZoomState } from "@/lib/zoom";
import type { ItemKeyframes } from "@/components/slideshow/editor/pathStage";
import type { CameraPath, FlatKeyframe, OrientationKeyframe, SphereKeyframe } from "@/types";

// Two keyframes this far apart or less, in seconds of the slide, are one: a store within it of a
// keyframe replaces that keyframe, as the 360° view editor's Add keyframe does.
export const KEYFRAME_TOLERANCE_S = 0.05;

// The fov a 360° keyframe falls back to when the view has none: the 360° viewers' default view
// (sphereMath's DEFAULT_FOV, which a lib does not import from the components).
const DEFAULT_FOV = 75;

// The pitch a look stops at: three.js's YXZ Euler angles lock at the poles themselves.
const PITCH_LIMIT = Math.PI / 2 - 0.001;

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

// The same direction as `yaw`, within (-π, π].
function normalYaw(yaw: number): number {
  let y = yaw % (2 * Math.PI);
  if (y > Math.PI) y -= 2 * Math.PI;
  else if (y <= -Math.PI) y += 2 * Math.PI;
  return y;
}

function isSphereKeyframe(keyframe: FlatKeyframe | SphereKeyframe): keyframe is SphereKeyframe {
  return "yaw" in keyframe;
}

// ── Reading a path ───────────────────────────────────────────────────────────

// The entry's own path, as its kind of item plays it: a flat path on a photo or a video, a 360°
// one on a 360° item. A path of the other kind is none, as the player takes it.
export function entryPathOf(
  mediaType: MediaType,
  motion: CameraPath | null | undefined,
): FlatKeyframe[] | SphereKeyframe[] | null {
  return slideKind(mediaType) === "sphere" ? spherePathOf(motion) : flatPathOf(motion);
}

// The times an entry's path runs over: a photo's slide from 0 to 1, a video's clip in its own
// seconds as the player plays it (clipWindow: the end Infinity while the video's length is not
// known and the clip sets none).
export function pathSpan(
  entry: {
    readonly item: { readonly media_type: MediaType };
    readonly clip_start_s: number | null;
    readonly clip_end_s: number | null;
  },
  videoLength: number | null,
): ClipWindow {
  if (!isVideo(entry.item.media_type)) return { start: 0, end: 1 };
  return clipWindow(entry, videoLength ?? NaN);
}

// How many seconds of the slide one unit of a path's time is: a photo's path counts in fractions
// of its slide, which lasts photoSeconds; a video's in its own seconds.
export function secondsPerUnit(mediaType: MediaType, photoSeconds: number): number {
  return isVideo(mediaType) ? 1 : photoSeconds;
}

// The keyframe a store at t replaces: the nearest one within KEYFRAME_TOLERANCE_S of t, in
// seconds of the slide (unit: secondsPerUnit), the earlier of two as near; -1 for none. A unit
// that is not a positive number leaves no tolerance, so only a keyframe at t itself counts.
export function keyframeIndexAt(path: readonly { t: number }[] | null, t: number, unit: number): number {
  if (!path) return -1;
  const tolerance = Number.isFinite(unit) && unit > 0 ? KEYFRAME_TOLERANCE_S / unit : 0;
  let found = -1;
  let nearest = Infinity;
  path.forEach((k, i) => {
    const distance = Math.abs(k.t - t);
    if (distance <= tolerance && distance < nearest) {
      found = i;
      nearest = distance;
    }
  });
  return found;
}

// ── Making keyframes ─────────────────────────────────────────────────────────

// A flat keyframe at t: exactly t, x, y and zoom, in that order, as the server stores them. The
// centre within the picture (the middle when not finite), the zoom within 1 to 16 (1 when not
// finite). Nothing is rounded: the stage shows the view the keyframe holds.
export function flatKeyframe(t: number, view: FlatView): FlatKeyframe {
  return {
    t,
    x: Number.isFinite(view.x) ? clamp(view.x, 0, 1) : 0.5,
    y: Number.isFinite(view.y) ? clamp(view.y, 0, 1) : 0.5,
    zoom: Number.isFinite(view.zoom) ? clamp(view.zoom, MIN_FLAT_ZOOM, MAX_FLAT_ZOOM) : MIN_FLAT_ZOOM,
  };
}

// A 360° keyframe at t: exactly t, yaw, pitch and fov. The yaw as the same direction within
// (-π, π] (0 when not finite), the pitch within ±π/2 (0), the fov within 30 to 110 (75). Nothing
// is rounded.
export function sphereKeyframe(t: number, view: SphereAngles): SphereKeyframe {
  return {
    t,
    yaw: Number.isFinite(view.yaw) ? normalYaw(view.yaw) : 0,
    pitch: Number.isFinite(view.pitch) ? clamp(view.pitch, -Math.PI / 2, Math.PI / 2) : 0,
    fov: Number.isFinite(view.fov) ? clamp(view.fov, MIN_PATH_FOV, MAX_PATH_FOV) : DEFAULT_FOV,
  };
}

// The keyframe the stage's view makes on this kind of item; null for a view of the other kind.
export function keyframeOf(mediaType: MediaType, t: number, view: StageView): FlatKeyframe | SphereKeyframe | null {
  if (view.kind !== slideKind(mediaType)) return null;
  return view.kind === "flat" ? flatKeyframe(t, view.view) : sphereKeyframe(t, view.view);
}

// kf's view as a keyframe of its kind at t: a new object with exactly that kind's four keys.
function keyframeLike(kf: FlatKeyframe | SphereKeyframe, t: number): FlatKeyframe | SphereKeyframe {
  return isSphereKeyframe(kf) ? sphereKeyframe(t, kf) : flatKeyframe(t, kf);
}

// ── Changing a path ──────────────────────────────────────────────────────────

// The path with kf stored: the keyframe within the tolerance of kf.t (keyframeIndexAt) takes
// kf's view and keeps its own t, so a keyframe never creeps along by restores; else kf goes in
// at its time, or "full" when the path holds MAX_KEYFRAMES already. A path of the other kind
// than kf counts as none. The keyframe stored is a new object, in a new array.
export function upsertKeyframe(
  path: CameraPath | null,
  kf: FlatKeyframe | SphereKeyframe,
  unit: number,
): { path: CameraPath; index: number; replaced: boolean } | "full" {
  const base: readonly (FlatKeyframe | SphereKeyframe)[] =
    (isSphereKeyframe(kf) ? spherePathOf(path) : flatPathOf(path)) ?? [];
  const near = keyframeIndexAt(base, kf.t, unit);
  if (near >= 0) {
    const next = [...base];
    next[near] = keyframeLike(kf, base[near].t);
    return { path: next as CameraPath, index: near, replaced: true };
  }
  if (base.length >= MAX_KEYFRAMES) return "full";
  const later = base.findIndex((k) => k.t > kf.t);
  const index = later < 0 ? base.length : later;
  const next = [...base.slice(0, index), keyframeLike(kf, kf.t), ...base.slice(index)];
  return { path: next as CameraPath, index, replaced: false };
}

// The path with the keyframe at index holding this view (Update): a new array whose keyframe there
// is a new object, with the view and that keyframe's own t. null for an index outside the path,
// and for a view of the other kind than the path.
export function withKeyframeView(path: CameraPath, index: number, view: StageView): CameraPath | null {
  if (!Number.isInteger(index) || index < 0 || index >= path.length) return null;
  if (view.kind === "flat") {
    const flat = flatPathOf(path);
    if (!flat) return null;
    const next = [...flat];
    next[index] = flatKeyframe(flat[index].t, view.view);
    return next;
  }
  const sphere = spherePathOf(path);
  if (!sphere) return null;
  const next = [...sphere];
  next[index] = sphereKeyframe(sphere[index].t, view.view);
  return next;
}

// The path without the keyframe at index, a new array; null when that was its only keyframe (the
// entry then plays the default motion). An index outside the path takes nothing out.
export function withoutKeyframe(path: CameraPath, index: number): CameraPath | null {
  const keyframes: readonly (FlatKeyframe | SphereKeyframe)[] = path;
  const next = keyframes.filter((_, i) => i !== index);
  return next.length === 0 ? null : (next as CameraPath);
}

// ── A 360° video's own keyframes ─────────────────────────────────────────────

// A 360° video's own keyframes as a path of an entry: the path, or why there is none (the video
// has no keyframes, or the clip needs more than a path holds).
export type OwnPath = { path: SphereKeyframe[] } | { problem: "none" } | { problem: "too-many"; count: number };

// The item's own keyframes within the clip (span: pathSpan's), as the entry's path, so that the
// entry plays as it did while it followed them. Keyframes with a number that is not finite or a
// time outside 0 to a day are dropped. Of keyframes at one time (the view editor never stores two,
// a script may) only the last stored is kept: the player arrives at that time on the first of
// them but goes on from the last. Those within the clip are kept, and a keyframe is added at the
// clip's start where the video moves before it, with the view the video's own keyframes give
// there, and likewise at its end when the end is known, unless a kept keyframe is within the
// tolerance of it already. The result is strictly ascending. A span that ends where it starts or
// before (pathSpan never gives one) holds no path.
export function pathFromItemKeyframes(kfs: readonly OrientationKeyframe[], span: ClipWindow): OwnPath {
  const usable = kfs.filter(
    (k) =>
      Number.isFinite(k.time) &&
      Number.isFinite(k.yaw) &&
      Number.isFinite(k.pitch) &&
      Number.isFinite(k.fov) &&
      k.time >= 0 &&
      k.time <= MAX_CLIP_S,
  );
  // A stable sort, so the last of equal times in the stored order is the last of them here too.
  const sorted = [...usable].sort((a, b) => a.time - b.time);
  const all: OrientationKeyframe[] = [];
  for (const k of sorted) {
    if (all.length > 0 && all[all.length - 1].time === k.time) all[all.length - 1] = k;
    else all.push(k);
  }
  const { start, end } = span;
  if (all.length === 0 || !(start < end)) return { problem: "none" };

  const inside = all.filter((k) => k.time >= start && k.time <= end);
  const nearOne = (t: number) => inside.some((k) => Math.abs(k.time - t) <= KEYFRAME_TOLERANCE_S);
  const path = inside.map((k) => sphereKeyframe(k.time, k));
  if (all[0].time < start && !nearOne(start)) {
    path.unshift(sphereKeyframe(start, interpolateKeyframes(all, start)!));
  }
  if (Number.isFinite(end) && all[all.length - 1].time > end && !nearOne(end)) {
    path.push(sphereKeyframe(end, interpolateKeyframes(all, end)!));
  }
  if (path.length === 0) return { problem: "none" };
  if (path.length > MAX_KEYFRAMES) return { problem: "too-many", count: path.length };
  return { path };
}

// ── The stage's views ────────────────────────────────────────────────────────

// A 360° view turned by the stage's keys: the yaw on by dYaw (the same direction within
// (-π, π]), the pitch on by dPitch short of the poles, the fov times fovFactor within 30 to 110.
// A step that is not a finite number (a factor not above 0) moves nothing; a number of the view
// that is not finite reads as sphereKeyframe's default for it. A new object.
export function turnedSphere(view: SphereAngles, dYaw: number, dPitch: number, fovFactor: number): SphereAngles {
  const yaw = Number.isFinite(view.yaw) ? view.yaw : 0;
  const pitch = Number.isFinite(view.pitch) ? view.pitch : 0;
  const fov = Number.isFinite(view.fov) ? view.fov : DEFAULT_FOV;
  return {
    yaw: normalYaw(yaw + (Number.isFinite(dYaw) ? dYaw : 0)),
    pitch: clamp(pitch + (Number.isFinite(dPitch) ? dPitch : 0), -PITCH_LIMIT, PITCH_LIMIT),
    fov: clamp(fov * (Number.isFinite(fovFactor) && fovFactor > 0 ? fovFactor : 1), MIN_PATH_FOV, MAX_PATH_FOV),
  };
}

function isFiniteState(state: ZoomState): boolean {
  return Number.isFinite(state.scale) && Number.isFinite(state.x) && Number.isFinite(state.y);
}

// The flat gestures move the transform the view is shown with, clamp it as a drag on the
// gallery's picture is clamped, and read the view back (flatViewOf), so what they return is what
// the screen shows. natural: the picture's own size (null: not known yet); viewport: the frame's.
// A gesture with a number that is not finite leaves the view as it is shown.
function flatGesture(
  view: FlatView,
  natural: Size | null,
  viewport: Size,
  move: (state: ZoomState) => ZoomState,
): FlatView {
  const state = flatTransform(view, natural, viewport);
  const moved = move(state);
  const next = isFiniteState(moved) ? clampPan(moved, viewport, fitRect(natural, viewport)) : state;
  return flatViewOf(next, natural, viewport);
}

// The view with the picture moved by (dx, dy) screen pixels: a drag to the right moves the
// picture right, so the view's x falls.
export function flatPanned(view: FlatView, dx: number, dy: number, natural: Size | null, viewport: Size): FlatView {
  return flatGesture(view, natural, viewport, (s) => ({ scale: s.scale, x: s.x + dx, y: s.y + dy }));
}

// The view zoomed by `factor` about `at` (frame pixels; null: the frame's centre), the point of
// the picture under it staying there, within MIN_FLAT_ZOOM to MAX_FLAT_ZOOM.
export function flatZoomed(
  view: FlatView,
  factor: number,
  at: Point | null,
  natural: Size | null,
  viewport: Size,
): FlatView {
  const origin = at ?? { x: viewport.width / 2, y: viewport.height / 2 };
  return flatGesture(view, natural, viewport, (s) =>
    zoomAt(s, origin, clamp(s.scale * factor, MIN_FLAT_ZOOM, MAX_FLAT_ZOOM)),
  );
}

// The view a pinch makes from the view at its start: zoom.ts's pinch, which zooms by the change
// in the fingers' distance and moves the picture with their midpoint, up to MAX_FLAT_ZOOM.
export function flatPinched(
  start: FlatView,
  from: PinchFrame,
  to: PinchFrame,
  natural: Size | null,
  viewport: Size,
): FlatView {
  return flatGesture(start, natural, viewport, (s) => pinch(s, from, to, MAX_FLAT_ZOOM));
}

// ── Storing ──────────────────────────────────────────────────────────────────

// Where a store puts its keyframe: the start of the entry's span (a photo's slide, a video's
// clip), the playhead, or the span's end.
export type StoreAt = "start" | "playhead" | "end";

// What a store reads of the entry and the stage.
export interface StoreContext {
  mediaType: MediaType;
  // The entry's own camera path (null: none).
  motion: CameraPath | null;
  clip: { clip_start_s: number | null; clip_end_s: number | null };
  // A video's length in seconds once known (PathStage.videoLength); null while not, and for a photo.
  videoLength: number | null;
  // How long a photo stays (its own time, else the show's), in seconds.
  photoSeconds: number;
  // The playhead in path time (PathStage.time()).
  playhead: number;
  // The entry's item's own keyframes. Only that item's count: the caller passes the active entry's
  // (useItemKeyframes asks for no other), and nothing here can tell another item's apart.
  itemKeyframes: ItemKeyframes;
}

// Why a store cannot be made now: a video's end is not known yet, the 360° video's own keyframes
// are still loading or could not be loaded, the path is full, or the 360° video's own keyframes
// the path would start from make a full path already ("seeded-full": the entry has no path of its
// own yet, so there is no keyframe of its to update or delete until they are copied into it).
export type StoreProblem = "end-unknown" | "own-loading" | "own-failed" | "full" | "seeded-full";

// What a store's path started from besides the entry's own: nothing, the 360° video's own
// keyframes within the clip (how many), or none of them because they were too many for a path.
export type Seeded = null | { copied: number } | { tooMany: number };

// Why a full path refuses a store that would add a keyframe: the entry's own path is full, or the
// 360° video's own keyframes it would start from make a full path already.
export function fullProblem(seeded: Seeded): "full" | "seeded-full" {
  return seeded !== null && "copied" in seeded ? "seeded-full" : "full";
}

// The path a store starts from: the entry's own; else, on a 360° video, its own keyframes within
// the clip, so that the first keyframe the author stores changes the motion there and nothing
// else; else none. While those keyframes are loading or failed, there is nothing to start from
// yet: that problem. An item without keyframes ("none") counts as none.
export function basePath(
  ctx: StoreContext,
): { path: CameraPath | null; seeded: Seeded } | { problem: "own-loading" | "own-failed" } {
  const own = entryPathOf(ctx.mediaType, ctx.motion);
  if (own) return { path: own, seeded: null };
  // Only a 360° video follows keyframes of its item's when the entry has no path of its own.
  if (!(slideKind(ctx.mediaType) === "sphere" && isVideo(ctx.mediaType))) return { path: null, seeded: null };
  const item = ctx.itemKeyframes;
  if (item.status === "loading") return { problem: "own-loading" };
  if (item.status === "failed") return { problem: "own-failed" };
  if (item.status === "none") return { path: null, seeded: null };
  const span = pathSpan({ item: { media_type: ctx.mediaType }, ...ctx.clip }, ctx.videoLength);
  const copied = pathFromItemKeyframes(item.keyframes, span);
  if ("path" in copied) return { path: copied.path, seeded: { copied: copied.path.length } };
  if (copied.problem === "too-many") return { path: null, seeded: { tooMany: copied.count } };
  return { path: null, seeded: null };
}

// The time a store at `at` puts its keyframe at: the span's start (a photo's 0) or end (a photo's
// 1; a video's only once known), or the playhead within what the server takes (a photo's 0 to 1,
// a video's 0 to a day; a playhead that is not a number counts as 0). A video's start and end are
// held to that day too.
export function storeTime(at: StoreAt, ctx: StoreContext): { t: number } | { problem: "end-unknown" } {
  const max = isVideo(ctx.mediaType) ? MAX_CLIP_S : 1;
  if (at === "playhead") return { t: Number.isFinite(ctx.playhead) ? clamp(ctx.playhead, 0, max) : 0 };
  const span = pathSpan({ item: { media_type: ctx.mediaType }, ...ctx.clip }, ctx.videoLength);
  if (at === "start") return { t: clamp(span.start, 0, max) };
  if (!Number.isFinite(span.end)) return { problem: "end-unknown" };
  return { t: clamp(span.end, 0, max) };
}

// A store of the camera path controls (Set start view, Add or Replace keyframe, Set end view):
// the path with the stage's view stored at `at`, the keyframe's time as stored (a replaced
// keyframe's own), its index, whether it replaced one, and what the path started from; or why
// not. A view of the other kind than the item cannot come from its stage: that throws.
export function storeKeyframe(
  at: StoreAt,
  view: StageView,
  ctx: StoreContext,
): { path: CameraPath; t: number; index: number; replaced: boolean; seeded: Seeded } | { problem: StoreProblem } {
  const time = storeTime(at, ctx);
  if ("problem" in time) return time;
  const base = basePath(ctx);
  if ("problem" in base) return base;
  const kf = keyframeOf(ctx.mediaType, time.t, view);
  if (!kf) throw new Error(`A ${view.kind} view cannot be stored on a ${ctx.mediaType}.`);
  const stored = upsertKeyframe(base.path, kf, secondsPerUnit(ctx.mediaType, ctx.photoSeconds));
  if (stored === "full") return { problem: fullProblem(base.seeded) };
  const keyframes: readonly (FlatKeyframe | SphereKeyframe)[] = stored.path;
  return {
    path: stored.path,
    t: keyframes[stored.index].t,
    index: stored.index,
    replaced: stored.replaced,
    seeded: base.seeded,
  };
}

// Whether a store at `at` would replace a keyframe of the path it starts from: the middle
// button's "Replace keyframe". False whenever the store cannot be made.
export function wouldReplace(at: StoreAt, ctx: StoreContext): boolean {
  const time = storeTime(at, ctx);
  if ("problem" in time) return false;
  const base = basePath(ctx);
  if ("problem" in base) return false;
  return keyframeIndexAt(base.path, time.t, secondsPerUnit(ctx.mediaType, ctx.photoSeconds)) >= 0;
}
