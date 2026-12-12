// Camera paths (docs/slideshow.md, "Camera paths"): where the view of a photo or a video is at a
// time. Plain arithmetic, with no clock, no DOM and no three.js, so the 360° video player, a
// slideshow and an editor that scrubs a slide all read a path the same way.

import type { CameraPath, FlatKeyframe, OrientationKeyframe, SphereKeyframe } from "@/types";
import { clampPan, fitRect } from "@/lib/zoom";
import type { Size, ZoomState } from "@/lib/zoom";

// A flat picture's view: the point of the picture at the centre of the screen, as fractions of
// its width and height, and the zoom (1 shows the whole picture as large as fits).
export interface FlatView { x: number; y: number; zoom: number }
// A sphere's view: yaw and pitch in radians, fov in degrees across the viewport's shorter side.
export interface SphereAngles { yaw: number; pitch: number; fov: number }

export const MIN_FLAT_ZOOM = 1;
export const MAX_FLAT_ZOOM = 16;
// How far the automatic motion of a flat photo zooms in.
export const AUTO_ZOOM = 1.12;
// How fast a 360° photo turns by itself: ten degrees a second.
export const AUTO_TURN_RAD_PER_S = (10 * Math.PI) / 180;
export const LOOK_HOLD_MS = 5000;  // a drag or zoom holds the view this long
export const LOOK_BLEND_MS = 1000; // then the path takes over across this
// A flat picture at rest: all of it, centred.
export const STILL_FLAT: Readonly<FlatView> = Object.freeze({ x: 0.5, y: 0.5, zoom: 1 });

// a + the shorter signed arc from a to b, times t. Radians.
export function lerpAngle(a: number, b: number, t: number): number {
  const delta = ((b - a) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
  return a + delta * t;
}

// Slow at both ends, for the blend from a view the user chose back onto a path. x is not clamped.
export function easeInOutCubic(x: number): number {
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

// The value of a keyframe list at t, for every kind of path: the first keyframe holds before it
// and the last after it, and inside a segment `mix` blends the segment's two ends. `timeOf` reads
// a keyframe's time, which a stored 360° keyframe calls `time` and a path's keyframe `t`: one
// loop, and no list is copied into the other shape. null for an empty list and for a t that no
// branch takes, which needs a NaN, in t or in a keyframe's time. Keyframes that are merely out of
// order still give a view: a keyframe held, or the first segment in list order that holds t.
function valueAt<K, V>(
  kfs: readonly K[],
  t: number,
  timeOf: (k: K) => number,
  hold: (k: K, out: V | undefined) => V,
  mix: (a: K, b: K, alpha: number, out: V | undefined) => V,
  out: V | undefined,
): V | null {
  if (kfs.length === 0) return null;
  const first = kfs[0];
  if (t <= timeOf(first)) return hold(first, out);
  const last = kfs[kfs.length - 1];
  if (t >= timeOf(last)) return hold(last, out);

  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    const from = timeOf(a);
    const to = timeOf(b);
    if (t >= from && t < to) return mix(a, b, (t - from) / (to - from), out);
  }
  return null;
}

// The callers that run every frame pass `out`, so a frame allocates nothing. Every value is
// computed before the first is written: `out` may be one of the keyframes it is computed from.
function setAngles(out: SphereAngles | undefined, yaw: number, pitch: number, fov: number): SphereAngles {
  if (!out) return { yaw, pitch, fov };
  out.yaw = yaw;
  out.pitch = pitch;
  out.fov = fov;
  return out;
}

function setFlat(out: FlatView | undefined, x: number, y: number, zoom: number): FlatView {
  if (!out) return { x, y, zoom };
  out.x = x;
  out.y = y;
  out.zoom = zoom;
  return out;
}

const holdAngles = (k: SphereAngles, out: SphereAngles | undefined) => setAngles(out, k.yaw, k.pitch, k.fov);
// Yaw and pitch along the shorter arc, so a turn across ±π does not go the long way round.
const mixAngles = (a: SphereAngles, b: SphereAngles, alpha: number, out: SphereAngles | undefined) =>
  setAngles(
    out,
    lerpAngle(a.yaw, b.yaw, alpha),
    lerpAngle(a.pitch, b.pitch, alpha),
    a.fov + (b.fov - a.fov) * alpha,
  );

const holdFlat = (k: FlatView, out: FlatView | undefined) => setFlat(out, k.x, k.y, k.zoom);
// The zoom is geometric: 1 → 4 passes 2 half way, so the picture grows at an even pace, where a
// linear zoom would rush at the wide end and crawl at the close one.
const mixFlat = (a: FlatView, b: FlatView, alpha: number, out: FlatView | undefined) =>
  setFlat(
    out,
    a.x + (b.x - a.x) * alpha,
    a.y + (b.y - a.y) * alpha,
    a.zoom * (b.zoom / a.zoom) ** alpha,
  );

const storedTime = (k: OrientationKeyframe) => k.time;
const pathTime = (k: { t: number }) => k.t;

// The stored keyframes of a 360° video, by `time` in seconds. null for an empty list, and for a
// NaN (see valueAt). The first keyframe before it, the last after it; yaw and pitch along the
// shorter arc, fov linear. Writes into `out` and returns it when given; else returns a new
// object. Never clamps.
export function interpolateKeyframes(
  kfs: readonly OrientationKeyframe[],
  t: number,
  out?: SphereAngles,
): SphereAngles | null {
  return valueAt(kfs, t, storedTime, holdAngles, mixAngles, out);
}

// The same interpolation over a 360° camera path, whose keyframes carry `t`.
export function sphereViewAt(
  path: readonly SphereKeyframe[],
  t: number,
  out?: SphereAngles,
): SphereAngles | null {
  return valueAt(path, t, pathTime, holdAngles, mixAngles, out);
}

// A flat camera path at t. The centre is linear and the zoom geometric: a.zoom * (b.zoom /
// a.zoom) ** alpha. Held before the first keyframe and after the last; one keyframe is a still.
// null as interpolateKeyframes. Never clamps: flatTransform does, where the screen is known.
export function flatViewAt(path: readonly FlatKeyframe[], t: number, out?: FlatView): FlatView | null {
  return valueAt(path, t, pathTime, holdFlat, mixFlat, out);
}

const FLAT_FIELDS = ["t", "x", "y", "zoom"] as const;
const SPHERE_FIELDS = ["t", "yaw", "pitch", "fov"] as const;

// Whether a motion is a path with these numbers on every keyframe. A motion is stored as JSON, so
// nothing about a keyframe is taken on trust.
function isPathOf(motion: CameraPath | null | undefined, fields: readonly string[]): boolean {
  if (!Array.isArray(motion) || motion.length === 0) return false;
  const keyframes: readonly unknown[] = motion;
  return keyframes.every(
    (k) =>
      typeof k === "object" &&
      k !== null &&
      fields.every((field) => Number.isFinite((k as Record<string, unknown>)[field])),
  );
}

// An entry's motion as a path of that kind: a non-empty array whose every keyframe has a finite t
// and that kind's three finite numbers (x, y and zoom for a flat path; yaw, pitch and fov for a
// 360° one). null for null, [], the other kind or a keyframe with a missing or non-finite number,
// so a path made for a flat photo never moves a sphere. Returns the array itself, unsorted: the
// order is the stored one.
export function flatPathOf(motion: CameraPath | null | undefined): FlatKeyframe[] | null {
  return isPathOf(motion, FLAT_FIELDS) ? (motion as FlatKeyframe[]) : null;
}

export function spherePathOf(motion: CameraPath | null | undefined): SphereKeyframe[] | null {
  return isPathOf(motion, SPHERE_FIELDS) ? (motion as SphereKeyframe[]) : null;
}

// Where an element laid out like ZoomableImage's (filling the viewport, object-fit: contain,
// transform-origin 0 0) goes for this view; pass the result to zoom.ts's toTransform.
// The zoom is kept within MIN_FLAT_ZOOM..MAX_FLAT_ZOOM (1 when it is not finite) and a centre
// that is not finite is the middle. The pan is clamped as a drag's is: an axis where the zoomed
// picture is larger than the screen shows no empty edge, an axis where it is smaller is centred,
// and zoom 1 is the identity for any centre. natural null (size not known yet): the whole
// viewport counts as the picture, as fitRect does.
export function flatTransform(view: Readonly<FlatView>, natural: Size | null, viewport: Size): ZoomState {
  const scale = Number.isFinite(view.zoom)
    ? Math.min(MAX_FLAT_ZOOM, Math.max(MIN_FLAT_ZOOM, view.zoom))
    : MIN_FLAT_ZOOM;
  const x = Number.isFinite(view.x) ? view.x : STILL_FLAT.x;
  const y = Number.isFinite(view.y) ? view.y : STILL_FLAT.y;
  const content = fitRect(natural, viewport);
  return clampPan(
    {
      scale,
      x: viewport.width / 2 - (content.x + x * content.width) * scale,
      y: viewport.height / 2 - (content.y + y * content.height) * scale,
    },
    viewport,
    content,
  );
}

// Where the automatic motion zooms to, in turn: the middle, then a little towards each corner.
// Every one is within what AUTO_ZOOM can centre (0.446..0.554), so the clamp never bends the path
// on an axis the picture fills.
const AUTO_TARGETS: readonly (readonly [number, number])[] = [
  [0.5, 0.5],
  [0.46, 0.47],
  [0.54, 0.47],
  [0.46, 0.53],
  [0.54, 0.53],
];

// The automatic motion of the photo at this show position: two keyframes, at t 0 and 1, between
// the whole picture and a slightly closer view. An even position zooms in and an odd one out, so
// two photos in a row never move alike, and each pair of positions takes the next target.
// No random number and no clock: the same position gives the same path on every play.
// position: a non-negative integer (the entry's index).
export function autoFlatPath(position: number): [FlatKeyframe, FlatKeyframe] {
  const [x, y] = AUTO_TARGETS[Math.floor(position / 2) % AUTO_TARGETS.length];
  const zoomsIn = position % 2 === 0;
  return [
    zoomsIn ? { t: 0, ...STILL_FLAT } : { t: 0, x, y, zoom: AUTO_ZOOM },
    zoomsIn ? { t: 1, x, y, zoom: AUTO_ZOOM } : { t: 1, ...STILL_FLAT },
  ];
}

// A 360° photo's automatic turn: yaw = from.yaw - AUTO_TURN_RAD_PER_S * seconds (the view pans to
// the right), pitch and fov kept. A function, not two keyframes: between two keyframes the
// shorter arc would turn the other way on a slide longer than 18 s. Writes into `out` when given.
export function autoSphereTurn(from: Readonly<SphereAngles>, seconds: number, out?: SphereAngles): SphereAngles {
  return setAngles(out, from.yaw - AUTO_TURN_RAD_PER_S * seconds, from.pitch, from.fov);
}

// How much of the path applies msSinceLook after the last drag or zoom: 0 while the view is held
// (up to LOOK_HOLD_MS), eased up across the blend, 1 from LOOK_HOLD_MS + LOOK_BLEND_MS on.
// 0 at exactly 5000, 0.5 at 5500, 1 at 6000.
export function pathWeight(msSinceLook: number): number {
  if (msSinceLook >= LOOK_HOLD_MS + LOOK_BLEND_MS) return 1;
  if (msSinceLook > LOOK_HOLD_MS) return easeInOutCubic((msSinceLook - LOOK_HOLD_MS) / LOOK_BLEND_MS);
  return 0;
}
