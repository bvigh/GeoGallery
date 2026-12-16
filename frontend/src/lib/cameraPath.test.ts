import { describe, expect, it } from "vitest";
import type { CameraPath, FlatKeyframe, OrientationKeyframe, SphereKeyframe } from "@/types";
import {
  AUTO_TURN_RAD_PER_S,
  AUTO_ZOOM,
  LOOK_BLEND_MS,
  LOOK_HOLD_MS,
  MAX_FLAT_ZOOM,
  MIN_FLAT_ZOOM,
  STILL_FLAT,
  autoFlatPath,
  autoSphereTurn,
  easeInOutCubic,
  flatPathOf,
  flatTransform,
  flatViewAt,
  flatViewOf,
  interpolateKeyframes,
  lerpAngle,
  pathWeight,
  sphereViewAt,
  spherePathOf,
  type FlatView,
  type SphereAngles,
} from "./cameraPath";
import { displayedRect, fitRect, type Size } from "./zoom";

const DEG = Math.PI / 180;

const SPHERE: SphereKeyframe[] = [
  { t: 0, yaw: 0, pitch: 0, fov: 80 },
  { t: 10, yaw: 1, pitch: 0.4, fov: 60 },
];
const SPHERE_OF_THREE: SphereKeyframe[] = [...SPHERE, { t: 20, yaw: 0.5, pitch: -0.2, fov: 100 }];
const FLAT: FlatKeyframe[] = [
  { t: 0, x: 0.2, y: 0.4, zoom: 1 },
  { t: 10, x: 0.6, y: 0.8, zoom: 4 },
];
const FLAT_OF_THREE: FlatKeyframe[] = [...FLAT, { t: 20, x: 0.5, y: 0.5, zoom: 1 }];

function expectAngles(got: SphereAngles | null, want: SphereAngles) {
  expect(got).not.toBeNull();
  expect(got!.yaw).toBeCloseTo(want.yaw, 12);
  expect(got!.pitch).toBeCloseTo(want.pitch, 12);
  expect(got!.fov).toBeCloseTo(want.fov, 12);
}

function expectFlat(got: FlatView | null, want: FlatView) {
  expect(got).not.toBeNull();
  expect(got!.x).toBeCloseTo(want.x, 12);
  expect(got!.y).toBeCloseTo(want.y, 12);
  expect(got!.zoom).toBeCloseTo(want.zoom, 12);
}

describe("sphereViewAt", () => {
  it("is half way between two keyframes at the middle of their times", () => {
    expectAngles(sphereViewAt(SPHERE, 5), { yaw: 0.5, pitch: 0.2, fov: 70 });
  });

  it("holds the first keyframe before it", () => {
    expect(sphereViewAt(SPHERE, -3)).toEqual({ yaw: 0, pitch: 0, fov: 80 });
    expect(sphereViewAt(SPHERE, 0)).toEqual({ yaw: 0, pitch: 0, fov: 80 });
  });

  it("holds the last keyframe after it", () => {
    expect(sphereViewAt(SPHERE, 10)).toEqual({ yaw: 1, pitch: 0.4, fov: 60 });
    expect(sphereViewAt(SPHERE, 1e6)).toEqual({ yaw: 1, pitch: 0.4, fov: 60 });
  });

  it("reads the segment t is in with three keyframes", () => {
    expectAngles(sphereViewAt(SPHERE_OF_THREE, 5), { yaw: 0.5, pitch: 0.2, fov: 70 });
    expectAngles(sphereViewAt(SPHERE_OF_THREE, 15), { yaw: 0.75, pitch: 0.1, fov: 80 });
    // On the middle keyframe exactly: that keyframe.
    expectAngles(sphereViewAt(SPHERE_OF_THREE, 10), { yaw: 1, pitch: 0.4, fov: 60 });
  });

  it("takes yaw along the shorter arc, across ±π", () => {
    const path: SphereKeyframe[] = [
      { t: 0, yaw: 3, pitch: 0, fov: 75 },
      { t: 4, yaw: -3, pitch: 0, fov: 75 },
    ];
    // 3 and -3 are 0.28 rad apart through π, not 6 rad apart through 0.
    expectAngles(sphereViewAt(path, 2), { yaw: Math.PI, pitch: 0, fov: 75 });
  });

  it("is null on an empty path", () => {
    expect(sphereViewAt([], 5)).toBeNull();
  });

  it("is null for a time that is NaN", () => {
    expect(sphereViewAt(SPHERE, NaN)).toBeNull();
  });

  it("is null inside the gap a keyframe with a NaN time leaves", () => {
    const path: SphereKeyframe[] = [SPHERE[0], { t: NaN, yaw: 2, pitch: 0, fov: 70 }, { ...SPHERE[1], t: 20 }];
    expect(sphereViewAt(path, 5)).toBeNull();
  });

  it("still gives a view with keyframes out of order: a keyframe held, or the first segment that holds t", () => {
    const backwards: SphereKeyframe[] = [SPHERE[1], SPHERE[0]]; // t 10, then t 0
    expect(sphereViewAt(backwards, 5)).toEqual({ yaw: 1, pitch: 0.4, fov: 60 });
    expect(sphereViewAt(backwards, 50)).toEqual({ yaw: 0, pitch: 0, fov: 80 });
    const mixed: SphereKeyframe[] = [
      SPHERE[0],
      SPHERE[1],
      { t: 5, yaw: 2, pitch: 0, fov: 30 },
      { t: 20, yaw: 3, pitch: 0, fov: 30 },
    ];
    // 7 lies in 0..10 and in 5..20: the first of them in the list's order is read.
    expectAngles(sphereViewAt(mixed, 7), { yaw: 0.7, pitch: 0.28, fov: 66 });
  });

  it("returns a single keyframe at any time", () => {
    const one: SphereKeyframe[] = [{ t: 3, yaw: 0.7, pitch: -0.2, fov: 55 }];
    for (const t of [-100, 0, 3, 3.5, 1e9]) {
      expect(sphereViewAt(one, t)).toEqual({ yaw: 0.7, pitch: -0.2, fov: 55 });
    }
  });

  it("writes into the object passed as out and returns that object", () => {
    const out: SphereAngles = { yaw: 9, pitch: 9, fov: 9 };
    expect(sphereViewAt(SPHERE, 5, out)).toBe(out);
    expectAngles(out, { yaw: 0.5, pitch: 0.2, fov: 70 });
    expect(sphereViewAt(SPHERE, -1, out)).toBe(out);
    expect(out).toEqual({ yaw: 0, pitch: 0, fov: 80 });
  });

  it("leaves out alone when there is no view", () => {
    const out: SphereAngles = { yaw: 9, pitch: 9, fov: 9 };
    expect(sphereViewAt([], 5, out)).toBeNull();
    expect(sphereViewAt(SPHERE, NaN, out)).toBeNull();
    expect(out).toEqual({ yaw: 9, pitch: 9, fov: 9 });
  });

  it("returns a new object on each call without out, never a keyframe of the path", () => {
    const a = sphereViewAt(SPHERE, 5);
    const b = sphereViewAt(SPHERE, 5);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    const held = sphereViewAt(SPHERE, -1);
    expect(held).not.toBe(SPHERE[0]);
    expect(sphereViewAt(SPHERE, -1)).not.toBe(held);
  });
});

describe("flatViewAt", () => {
  it("is half way between two keyframes at the middle of their times", () => {
    expectFlat(flatViewAt(FLAT, 5), { x: 0.4, y: 0.6, zoom: 2 });
  });

  it("holds the first keyframe before it", () => {
    expect(flatViewAt(FLAT, -3)).toEqual({ x: 0.2, y: 0.4, zoom: 1 });
    expect(flatViewAt(FLAT, 0)).toEqual({ x: 0.2, y: 0.4, zoom: 1 });
  });

  it("holds the last keyframe after it", () => {
    expect(flatViewAt(FLAT, 10)).toEqual({ x: 0.6, y: 0.8, zoom: 4 });
    expect(flatViewAt(FLAT, 1e6)).toEqual({ x: 0.6, y: 0.8, zoom: 4 });
  });

  it("reads the segment t is in with three keyframes", () => {
    expectFlat(flatViewAt(FLAT_OF_THREE, 5), { x: 0.4, y: 0.6, zoom: 2 });
    expectFlat(flatViewAt(FLAT_OF_THREE, 15), { x: 0.55, y: 0.65, zoom: 2 });
    expectFlat(flatViewAt(FLAT_OF_THREE, 10), { x: 0.6, y: 0.8, zoom: 4 });
  });

  it("is null on an empty path", () => {
    expect(flatViewAt([], 5)).toBeNull();
  });

  it("is null for a time that is NaN", () => {
    expect(flatViewAt(FLAT, NaN)).toBeNull();
  });

  it("is null inside the gap a keyframe with a NaN time leaves", () => {
    const path: FlatKeyframe[] = [FLAT[0], { t: NaN, x: 0.5, y: 0.5, zoom: 2 }, { ...FLAT[1], t: 20 }];
    expect(flatViewAt(path, 5)).toBeNull();
  });

  it("still gives a view with keyframes out of order: a keyframe held, or the first segment that holds t", () => {
    const backwards: FlatKeyframe[] = [FLAT[1], FLAT[0]]; // t 10, then t 0
    expect(flatViewAt(backwards, 5)).toEqual({ x: 0.6, y: 0.8, zoom: 4 });
    expect(flatViewAt(backwards, 50)).toEqual({ x: 0.2, y: 0.4, zoom: 1 });
    const mixed: FlatKeyframe[] = [
      FLAT[0],
      FLAT[1],
      { t: 5, x: 0.9, y: 0.9, zoom: 8 },
      { t: 20, x: 0.1, y: 0.1, zoom: 8 },
    ];
    expectFlat(flatViewAt(mixed, 5), { x: 0.4, y: 0.6, zoom: 2 });
  });

  it("returns a single keyframe at any time", () => {
    const one: FlatKeyframe[] = [{ t: 0.5, x: 0.3, y: 0.7, zoom: 3 }];
    for (const t of [-100, 0, 0.5, 0.75, 1e9]) {
      expect(flatViewAt(one, t)).toEqual({ x: 0.3, y: 0.7, zoom: 3 });
    }
  });

  it("writes into the object passed as out and returns that object", () => {
    const out: FlatView = { x: 9, y: 9, zoom: 9 };
    expect(flatViewAt(FLAT, 5, out)).toBe(out);
    expectFlat(out, { x: 0.4, y: 0.6, zoom: 2 });
    expect(flatViewAt(FLAT, 99, out)).toBe(out);
    expect(out).toEqual({ x: 0.6, y: 0.8, zoom: 4 });
  });

  it("leaves out alone when there is no view", () => {
    const out: FlatView = { x: 9, y: 9, zoom: 9 };
    expect(flatViewAt([], 5, out)).toBeNull();
    expect(flatViewAt(FLAT, NaN, out)).toBeNull();
    expect(out).toEqual({ x: 9, y: 9, zoom: 9 });
  });

  it("returns a new object on each call without out, never a keyframe of the path", () => {
    const a = flatViewAt(FLAT, 5);
    const b = flatViewAt(FLAT, 5);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    const held = flatViewAt(FLAT, -1);
    expect(held).not.toBe(FLAT[0]);
    expect(flatViewAt(FLAT, -1)).not.toBe(held);
  });

  it("does not clamp: a zoom outside 1..16 and a centre outside the picture come back as stored", () => {
    const wild: FlatKeyframe[] = [{ t: 0, x: -2, y: 3, zoom: 40 }];
    expect(flatViewAt(wild, 0)).toEqual({ x: -2, y: 3, zoom: 40 });
  });
});

describe("the zoom of a flat path is geometric", () => {
  it("passes 2 half way from 1 to 4, with the centre half way along its line", () => {
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.1, y: 0.9, zoom: 1 },
      { t: 1, x: 0.5, y: 0.1, zoom: 4 },
    ];
    expectFlat(flatViewAt(path, 0.5), { x: 0.3, y: 0.5, zoom: 2 });
    // A quarter of the way: a quarter of the centre's line, and 4 ** 0.25 of the zoom.
    expectFlat(flatViewAt(path, 0.25), { x: 0.2, y: 0.7, zoom: Math.SQRT2 });
    expectFlat(flatViewAt(path, 0.75), { x: 0.4, y: 0.3, zoom: 2 * Math.SQRT2 });
  });

  it("zooms out the same way: 4 to 1 is 2 at the middle", () => {
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.5, y: 0.5, zoom: 4 },
      { t: 1, x: 0.5, y: 0.5, zoom: 1 },
    ];
    expectFlat(flatViewAt(path, 0.5), { x: 0.5, y: 0.5, zoom: 2 });
  });

  it("stays 2 from 2 to 2 while the centre moves in a line", () => {
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.2, y: 0.2, zoom: 2 },
      { t: 1, x: 0.8, y: 0.4, zoom: 2 },
    ];
    for (const t of [0.1, 0.25, 0.5, 0.9]) {
      const view = flatViewAt(path, t)!;
      expect(view.zoom).toBe(2);
      expect(view.x).toBeCloseTo(0.2 + 0.6 * t, 12);
      expect(view.y).toBeCloseTo(0.2 + 0.2 * t, 12);
    }
  });
});

describe("a path's time is whatever its keyframes count in", () => {
  it("reads a photo's path in fractions of the slide: 0.5 is half way, 2.5 is past its end", () => {
    const photo: FlatKeyframe[] = [
      { t: 0, x: 0.5, y: 0.5, zoom: 1 },
      { t: 1, x: 0.7, y: 0.3, zoom: 4 },
    ];
    expectFlat(flatViewAt(photo, 0.5), { x: 0.6, y: 0.4, zoom: 2 });
    expect(flatViewAt(photo, 2.5)).toEqual({ x: 0.7, y: 0.3, zoom: 4 });
  });

  it("reads a video's path in seconds: 2.5 is half way through five seconds, 0.5 a tenth", () => {
    const video: FlatKeyframe[] = [
      { t: 0, x: 0.5, y: 0.5, zoom: 1 },
      { t: 5, x: 0.7, y: 0.3, zoom: 4 },
    ];
    expectFlat(flatViewAt(video, 2.5), { x: 0.6, y: 0.4, zoom: 2 });
    expectFlat(flatViewAt(video, 0.5), { x: 0.52, y: 0.48, zoom: 4 ** 0.1 });
  });

  it("reads a 360° path the same way", () => {
    const seconds: SphereKeyframe[] = [
      { t: 0, yaw: 0, pitch: 0, fov: 80 },
      { t: 5, yaw: 1, pitch: 0.4, fov: 60 },
    ];
    expectAngles(sphereViewAt(seconds, 2.5), { yaw: 0.5, pitch: 0.2, fov: 70 });
    expectAngles(sphereViewAt(seconds, 0.5), { yaw: 0.1, pitch: 0.04, fov: 78 });
    const fractions = seconds.map((k) => ({ ...k, t: k.t / 5 }));
    expectAngles(sphereViewAt(fractions, 0.5), { yaw: 0.5, pitch: 0.2, fov: 70 });
    expect(sphereViewAt(fractions, 2.5)).toEqual({ yaw: 1, pitch: 0.4, fov: 60 });
  });
});

// The 360° video player's own functions as they were before they moved to cameraPath.ts, word
// for word. Stored keyframes were made against the views these give, so the moved function must
// give the same numbers to the bit.
function playerLerpAngle(a: number, b: number, t: number): number {
  const delta = ((b - a) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
  return a + delta * t;
}

function playerInterpolateKeyframes(
  kfs: OrientationKeyframe[],
  t: number
): { yaw: number; pitch: number; fov: number } | null {
  if (kfs.length === 0) return null;
  const first = kfs[0];
  if (t <= first.time) return { yaw: first.yaw, pitch: first.pitch, fov: first.fov };
  const last = kfs[kfs.length - 1];
  if (t >= last.time) return { yaw: last.yaw, pitch: last.pitch, fov: last.fov };

  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i];
    const b = kfs[i + 1];
    if (t >= a.time && t < b.time) {
      const alpha = (t - a.time) / (b.time - a.time);
      return {
        yaw: playerLerpAngle(a.yaw, b.yaw, alpha),
        pitch: playerLerpAngle(a.pitch, b.pitch, alpha),
        fov: a.fov + (b.fov - a.fov) * alpha,
      };
    }
  }
  return null;
}

const PLAIN: OrientationKeyframe[] = [
  { time: 0, yaw: 0, pitch: 0, fov: 75 },
  { time: 10, yaw: 1, pitch: 0.5, fov: 50 },
];
// 3 → -3: the shorter way is forward through π.
const WRAP: OrientationKeyframe[] = [
  { time: 0, yaw: 3, pitch: 0.2, fov: 90 },
  { time: 4, yaw: -3, pitch: -0.3, fov: 60 },
];
// -3 → 3: the shorter way is back through -π.
const WRAP_BACK: OrientationKeyframe[] = [
  { time: 1.5, yaw: -3, pitch: 0, fov: 60 },
  { time: 7.5, yaw: 3, pitch: 0, fov: 60 },
];
const THREE: OrientationKeyframe[] = [
  { time: 2, yaw: 0.4, pitch: -0.1, fov: 100 },
  { time: 5, yaw: 2.9, pitch: 0.6, fov: 30 },
  { time: 9, yaw: -2.8, pitch: 0, fov: 72.5 },
];
// More than a whole turn apart: only the 0.72 rad past the turn is travelled.
const TURNS: OrientationKeyframe[] = [
  { time: 0, yaw: 0, pitch: 0, fov: 75 },
  { time: 3, yaw: 7, pitch: 0, fov: 75 },
];
// Exactly opposite: both ways are as long, and the player has always gone back.
const OPPOSITE: OrientationKeyframe[] = [
  { time: 0, yaw: 0, pitch: 0, fov: 75 },
  { time: 2, yaw: Math.PI, pitch: 0, fov: 75 },
];

describe("interpolateKeyframes", () => {
  // Each `want` is what the player's function returned for these keyframes before the move,
  // written out in full so a change of one bit fails.
  it.each([
    { name: "a quarter of the way", kfs: PLAIN, t: 2.5, want: { yaw: 0.25, pitch: 0.125, fov: 68.75 } },
    {
      name: "a time that is no round number",
      kfs: PLAIN,
      t: 1 / 3,
      want: { yaw: 0.03333333333333333, pitch: 0.016666666666666666, fov: 74.16666666666667 },
    },
    { name: "just before the last keyframe", kfs: PLAIN, t: 9.999, want: { yaw: 0.9999, pitch: 0.49995, fov: 50.0025 } },
    {
      name: "towards π on the way from 3 to -3",
      kfs: WRAP,
      t: 1,
      want: { yaw: 3.0707963267948966, pitch: 0.07500000000000001, fov: 82.5 },
    },
    {
      name: "at π, half way from 3 to -3",
      kfs: WRAP,
      t: 2,
      want: { yaw: 3.141592653589793, pitch: -0.04999999999999999, fov: 75 },
    },
    {
      name: "past π on the way from 3 to -3: the yaw is not wrapped back",
      kfs: WRAP,
      t: 3,
      want: { yaw: 3.2123889803846897, pitch: -0.175, fov: 67.5 },
    },
    {
      name: "right after the first keyframe of the wrap",
      kfs: WRAP,
      t: 0.1,
      want: { yaw: 3.0070796326794897, pitch: 0.1875, fov: 89.25 },
    },
    {
      name: "towards -π on the way from -3 to 3",
      kfs: WRAP_BACK,
      t: 3,
      want: { yaw: -3.0707963267948966, pitch: 0, fov: 60 },
    },
    {
      name: "at -π, half way from -3 to 3",
      kfs: WRAP_BACK,
      t: 4.5,
      want: { yaw: -3.141592653589793, pitch: 0, fov: 60 },
    },
    {
      name: "past -π on the way from -3 to 3",
      kfs: WRAP_BACK,
      t: 7.4,
      want: { yaw: -3.2784655520599264, pitch: 0, fov: 60 },
    },
    { name: "before the first of three", kfs: THREE, t: 1, want: { yaw: 0.4, pitch: -0.1, fov: 100 } },
    { name: "on the first of three", kfs: THREE, t: 2, want: { yaw: 0.4, pitch: -0.1, fov: 100 } },
    {
      name: "in the first segment of three",
      kfs: THREE,
      t: 3.7,
      want: { yaw: 1.8166666666666669, pitch: 0.2966666666666663, fov: 60.33333333333333 },
    },
    { name: "on the middle keyframe", kfs: THREE, t: 5, want: { yaw: 2.9, pitch: 0.6, fov: 30 } },
    {
      name: "in the second segment, which crosses π",
      kfs: THREE,
      t: 6.2,
      want: { yaw: 3.074955592153876, pitch: 0.42000000000000004, fov: 42.75 },
    },
    {
      name: "just before the last of three",
      kfs: THREE,
      t: 8.9,
      want: { yaw: 3.4686056745000973, pitch: 0.015000000000000235, fov: 71.4375 },
    },
    { name: "on the last of three", kfs: THREE, t: 9, want: { yaw: -2.8, pitch: 0, fov: 72.5 } },
    { name: "after the last of three", kfs: THREE, t: 12, want: { yaw: -2.8, pitch: 0, fov: 72.5 } },
    {
      name: "keyframes more than a whole turn apart",
      kfs: TURNS,
      t: 1.5,
      want: { yaw: 0.3584073464102069, pitch: 0, fov: 75 },
    },
    {
      name: "keyframes exactly opposite, a quarter of the way",
      kfs: OPPOSITE,
      t: 0.5,
      want: { yaw: -0.7853981633974483, pitch: 0, fov: 75 },
    },
    {
      name: "keyframes exactly opposite, half way",
      kfs: OPPOSITE,
      t: 1,
      want: { yaw: -1.5707963267948966, pitch: 0, fov: 75 },
    },
  ])("gives the 360° video player's value $name", ({ kfs, t, want }) => {
    const got = interpolateKeyframes(kfs, t);
    // toBe on each number: equal to the last bit, and 0 is not -0.
    expect(got!.yaw).toBe(want.yaw);
    expect(got!.pitch).toBe(want.pitch);
    expect(got!.fov).toBe(want.fov);
    // The table itself is the old function's output, not a hand-made one.
    expect(playerInterpolateKeyframes(kfs, t)).toEqual(want);
  });

  it("equals the player's own function to the bit, over every keyframe list at many times", () => {
    const lists = [PLAIN, WRAP, WRAP_BACK, THREE, TURNS, OPPOSITE, [THREE[1]], [THREE[2], THREE[0], THREE[1]]];
    let compared = 0;
    for (const kfs of lists) {
      for (let i = -40; i <= 520; i++) {
        // Steps of 0.025 s that are no exact binary fraction, and every keyframe's own time.
        const times = [i * 0.025, ...(i === 0 ? kfs.map((k) => k.time) : [])];
        for (const t of times) {
          const want = playerInterpolateKeyframes(kfs, t);
          const got = interpolateKeyframes(kfs, t);
          expect(got === null).toBe(want === null);
          if (!got || !want) continue;
          expect(got.yaw).toBe(want.yaw);
          expect(got.pitch).toBe(want.pitch);
          expect(got.fov).toBe(want.fov);
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(4000);
  });

  it("is null where the player's function was: no keyframes, a NaN time, a NaN in a keyframe's time", () => {
    const gap: OrientationKeyframe[] = [THREE[0], { ...THREE[1], time: NaN }, THREE[2]];
    for (const [kfs, t] of [[[], 3], [PLAIN, NaN], [gap, 4]] as [OrientationKeyframe[], number][]) {
      expect(playerInterpolateKeyframes(kfs, t)).toBeNull();
      expect(interpolateKeyframes(kfs, t)).toBeNull();
    }
  });

  it("equals sphereViewAt on the same path written with t", () => {
    for (const kfs of [PLAIN, WRAP, WRAP_BACK, THREE, TURNS, OPPOSITE, []]) {
      const path: SphereKeyframe[] = kfs.map(({ time, yaw, pitch, fov }) => ({ t: time, yaw, pitch, fov }));
      for (let i = -8; i <= 104; i++) {
        const t = i * 0.125;
        const byTime = interpolateKeyframes(kfs, t);
        const byT = sphereViewAt(path, t);
        expect(byT === null).toBe(byTime === null);
        if (!byT || !byTime) continue;
        expect(byT.yaw).toBe(byTime.yaw);
        expect(byT.pitch).toBe(byTime.pitch);
        expect(byT.fov).toBe(byTime.fov);
      }
    }
  });

  it("writes into the object passed as out and returns that object", () => {
    const out: SphereAngles = { yaw: 9, pitch: 9, fov: 9 };
    expect(interpolateKeyframes(PLAIN, 2.5, out)).toBe(out);
    expect(out).toEqual({ yaw: 0.25, pitch: 0.125, fov: 68.75 });
  });

  it("returns a new object on each call without out, never a stored keyframe", () => {
    const a = interpolateKeyframes(PLAIN, 2.5);
    expect(a).toEqual(interpolateKeyframes(PLAIN, 2.5));
    expect(a).not.toBe(interpolateKeyframes(PLAIN, 2.5));
    const held = interpolateKeyframes(PLAIN, 0);
    expect(held).toEqual({ yaw: 0, pitch: 0, fov: 75 });
    expect(held).not.toBe(PLAIN[0]);
  });

  it("takes a list it may not change", () => {
    const frozen: readonly OrientationKeyframe[] = Object.freeze(PLAIN.map((k) => Object.freeze({ ...k })));
    expect(interpolateKeyframes(frozen, 2.5)).toEqual({ yaw: 0.25, pitch: 0.125, fov: 68.75 });
  });
});

describe("the pitch between two keyframes", () => {
  const POLE = Math.PI / 2;
  // The same two views as a 360° camera path and as a 360° video's stored keyframes.
  const both = (from: SphereAngles, to: SphereAngles) => ({
    path: [{ t: 0, ...from }, { t: 2, ...to }] as SphereKeyframe[],
    stored: [{ time: 0, ...from }, { time: 2, ...to }] as OrientationKeyframe[],
  });

  it.each([
    { name: "the lower pole to the upper one", from: -POLE, to: POLE },
    { name: "the upper pole to the lower one", from: POLE, to: -POLE },
  ])("passes the horizon half way from $name, along the straight line", ({ from, to }) => {
    const { path, stored } = both({ yaw: 0.3, pitch: from, fov: 60 }, { yaw: 0.3, pitch: to, fov: 90 });
    for (const view of [sphereViewAt(path, 1), interpolateKeyframes(stored, 1)]) {
      // The shorter arc of exactly π would go the long way round, to ±π: behind the viewer.
      expectAngles(view, { yaw: 0.3, pitch: 0, fov: 75 });
    }
    for (let i = 0; i <= 40; i++) {
      const t = i * 0.05;
      const want = from + (to - from) * (t / 2);
      for (const view of [sphereViewAt(path, t), interpolateKeyframes(stored, t)]) {
        expect(view!.pitch).toBeCloseTo(want, 12);
        expect(Math.abs(view!.pitch)).toBeLessThanOrEqual(POLE + 1e-12);
      }
    }
  });

  it("passes the horizon from just short of one pole to just short of the other", () => {
    const near = POLE - 1e-6;
    const { path, stored } = both({ yaw: 0, pitch: -near, fov: 75 }, { yaw: 0, pitch: near, fov: 75 });
    expect(sphereViewAt(path, 1)!.pitch).toBeCloseTo(0, 12);
    expect(interpolateKeyframes(stored, 1)!.pitch).toBeCloseTo(0, 12);
  });

  it("still turns the yaw the shorter way while the pitch goes from pole to pole", () => {
    const { path, stored } = both({ yaw: 3, pitch: -POLE, fov: 75 }, { yaw: -3, pitch: POLE, fov: 75 });
    expectAngles(sphereViewAt(path, 1), { yaw: Math.PI, pitch: 0, fov: 75 });
    expectAngles(interpolateKeyframes(stored, 1), { yaw: Math.PI, pitch: 0, fov: 75 });
  });

  it("is the straight line between any two pitches, to the shorter arc's own bits where the arc is that line", () => {
    let alike = 0;
    for (let i = 0; i <= 16; i++) {
      for (let j = 0; j <= 16; j++) {
        const a = -POLE + (i * Math.PI) / 16;
        const b = -POLE + (j * Math.PI) / 16;
        const { path } = both({ yaw: 0, pitch: a, fov: 75 }, { yaw: 0, pitch: b, fov: 75 });
        for (let k = 0; k <= 20; k++) {
          const alpha = k / 20;
          const pitch = sphereViewAt(path, 2 * alpha)!.pitch;
          expect(pitch).toBeCloseTo(a + (b - a) * alpha, 12);
          // Stored keyframes were made against the player's numbers: less than π apart, they stay.
          // At alpha 1 the path holds its last keyframe, which a + delta need not round to.
          if (Math.abs(b - a) < Math.PI && k < 20) {
            expect(pitch).toBe(playerLerpAngle(a, b, alpha));
            alike++;
          }
        }
      }
    }
    expect(alike).toBeGreaterThan(5000);
  });
});

describe("lerpAngle", () => {
  it("is a at t 0", () => {
    expect(lerpAngle(3, -3, 0)).toBe(3);
    expect(lerpAngle(-1, 2, 0)).toBe(-1);
  });

  it("is b's direction at t 1: b itself, or b a whole turn on when the arc crosses ±π", () => {
    expect(lerpAngle(0.2, 1.2, 1)).toBeCloseTo(1.2, 12);
    // -3 seen from 3 is 0.28 rad further on, at 3.28, which points the same way as -3.
    expect(lerpAngle(3, -3, 1)).toBeCloseTo(-3 + 2 * Math.PI, 12);
    expect(lerpAngle(-3, 3, 1)).toBeCloseTo(3 - 2 * Math.PI, 12);
  });

  it("crosses ±π the shorter way", () => {
    expect(lerpAngle(3, -3, 0.5)).toBeCloseTo(Math.PI, 12);
    expect(lerpAngle(-3, 3, 0.5)).toBeCloseTo(-Math.PI, 12);
    // Never through 0, which is the long way round.
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      expect(lerpAngle(3, -3, t)).toBeGreaterThan(3);
      expect(lerpAngle(-3, 3, t)).toBeLessThan(-3);
    }
  });

  it("is linear where no wrap is needed", () => {
    expect(lerpAngle(0.2, 1.2, 0.25)).toBeCloseTo(0.45, 12);
    expect(lerpAngle(1.2, 0.2, 0.25)).toBeCloseTo(0.95, 12);
  });

  it("gives the 360° video player's numbers", () => {
    for (const [a, b, t] of [[3, -3, 0.5], [-3, 3, 0.25], [0, 7, 1], [0.2, 1.2, 0.25], [0, Math.PI, 0.5], [-9, 4, 0.8]]) {
      expect(lerpAngle(a, b, t)).toBe(playerLerpAngle(a, b, t));
    }
  });
});

describe("easeInOutCubic", () => {
  it.each([
    { x: 0, want: 0 },
    { x: 0.25, want: 0.0625 },
    { x: 0.5, want: 0.5 },
    { x: 0.75, want: 0.9375 },
    { x: 1, want: 1 },
  ])("is $want at $x", ({ x, want }) => {
    expect(easeInOutCubic(x)).toBe(want);
  });

  it("is the blend easing the 360° video player wrote inline", () => {
    for (let i = 0; i <= 100; i++) {
      const alpha = i / 100;
      const inline = alpha < 0.5 ? 4 * alpha * alpha * alpha : 1 - Math.pow(-2 * alpha + 2, 3) / 2;
      expect(easeInOutCubic(alpha)).toBe(inline);
    }
  });

  it("does not clamp", () => {
    expect(easeInOutCubic(-0.5)).toBe(-0.5);
    expect(easeInOutCubic(1.5)).toBe(1.5);
  });
});

// What is seen of a picture under a transform: its rect on screen.
function shown(view: FlatView, natural: Size | null, viewport: Size) {
  const state = flatTransform(view, natural, viewport);
  return { state, rect: displayedRect(state, fitRect(natural, viewport)) };
}

describe.each([
  {
    // Fitted to the width: 300 × 150, with 225 px of black above and below.
    name: "a landscape photo in a portrait viewport",
    natural: { width: 800, height: 400 },
    viewport: { width: 300, height: 600 },
    // The axis the picture fills, and the one where it is letterboxed.
    filled: "x" as const,
    spare: "y" as const,
  },
  {
    // Fitted to the height: 150 × 300, with 225 px of black on each side.
    name: "a portrait photo in a landscape viewport",
    natural: { width: 400, height: 800 },
    viewport: { width: 600, height: 300 },
    filled: "y" as const,
    spare: "x" as const,
  },
])("flatTransform on $name", ({ natural, viewport, filled, spare }) => {
  const sizeOf = { x: "width", y: "height" } as const;
  const screen = (axis: "x" | "y") => viewport[sizeOf[axis]];
  // A view whose centre is `at` along one axis and the middle of the other.
  const centred = (axis: "x" | "y", at: number, zoom: number): FlatView =>
    axis === "x" ? { x: at, y: 0.5, zoom } : { x: 0.5, y: at, zoom };

  it("is the identity at zoom 1 for any centre", () => {
    for (const [x, y] of [[0.5, 0.5], [0, 0], [1, 1], [0.1, 0.9], [-3, 7]]) {
      const state = flatTransform({ x, y, zoom: 1 }, natural, viewport);
      expect(state.scale).toBe(1);
      expect(state.x).toBeCloseTo(0, 9);
      expect(state.y).toBeCloseTo(0, 9);
    }
  });

  it("puts the centre in the middle of the screen where the zoomed picture has room", () => {
    const { state, rect } = shown(centred(filled, 0.5, 2), natural, viewport);
    expect(state.scale).toBe(2);
    // The picture's own middle is at the screen's middle on the filled axis.
    expect(rect[filled] + rect[sizeOf[filled]] / 2).toBeCloseTo(screen(filled) / 2, 9);
    const off = shown(centred(filled, 0.4, 2), natural, viewport).rect;
    expect(off[filled] + 0.4 * off[sizeOf[filled]]).toBeCloseTo(screen(filled) / 2, 9);
  });

  it("pulls a centre at the picture's edge in, so that no empty edge shows", () => {
    const start = shown(centred(filled, 0, 2), natural, viewport).rect;
    // Asked to centre the picture's first edge, it starts at the screen's edge.
    expect(start[filled]).toBeCloseTo(0, 9);
    expect(start[filled] + start[sizeOf[filled]]).toBeGreaterThanOrEqual(screen(filled) - 1e-9);
    const end = shown(centred(filled, 1, 2), natural, viewport).rect;
    expect(end[filled] + end[sizeOf[filled]]).toBeCloseTo(screen(filled), 9);
    expect(end[filled]).toBeLessThanOrEqual(1e-9);
    // A centre outside the picture is pulled in as far.
    const beyond = shown(centred(filled, 4, 2), natural, viewport).rect;
    expect(beyond[filled]).toBeCloseTo(end[filled], 9);
  });

  it("keeps an axis centred while the zoomed picture is still smaller than the screen there", () => {
    // At zoom 2 the letterboxed side is half the screen, wherever the centre is asked to be.
    for (const at of [0, 0.5, 1]) {
      const { rect } = shown(centred(spare, at, 2), natural, viewport);
      expect(rect[sizeOf[spare]]).toBeCloseTo(screen(spare) / 2, 9);
      expect(rect[spare]).toBeCloseTo(screen(spare) / 4, 9);
    }
  });

  it("clamps that axis too once the picture is larger than the screen there", () => {
    // At zoom 8 the letterboxed side is twice the screen.
    const start = shown(centred(spare, 0, 8), natural, viewport).rect;
    expect(start[spare]).toBeCloseTo(0, 9);
    const end = shown(centred(spare, 1, 8), natural, viewport).rect;
    expect(end[spare] + end[sizeOf[spare]]).toBeCloseTo(screen(spare), 9);
    const middle = shown(centred(spare, 0.5, 8), natural, viewport).rect;
    expect(middle[spare] + middle[sizeOf[spare]] / 2).toBeCloseTo(screen(spare) / 2, 9);
  });

  it("counts the whole viewport as the picture while the natural size is unknown", () => {
    const { state } = shown({ x: 0.5, y: 0.5, zoom: 2 }, null, viewport);
    expect(state).toEqual({ scale: 2, x: -viewport.width / 2, y: -viewport.height / 2 });
    // A corner: the picture's corner sits in the screen's corner.
    const corner = flatTransform({ x: 0, y: 0, zoom: 2 }, null, viewport);
    expect(corner.x).toBeCloseTo(0, 9);
    expect(corner.y).toBeCloseTo(0, 9);
    // A size of 0 × 0 (an element that has not loaded) reads the same.
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: 2 }, { width: 0, height: 0 }, viewport)).toEqual(state);
  });

  it("keeps the zoom within 1 to 16, and reads one that is not finite as 1", () => {
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: 0.25 }, natural, viewport).scale).toBe(MIN_FLAT_ZOOM);
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: -4 }, natural, viewport).scale).toBe(MIN_FLAT_ZOOM);
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: 40 }, natural, viewport).scale).toBe(MAX_FLAT_ZOOM);
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: 16 }, natural, viewport).scale).toBe(16);
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: NaN }, natural, viewport).scale).toBe(1);
    expect(flatTransform({ x: 0.5, y: 0.5, zoom: Infinity }, natural, viewport).scale).toBe(1);
    // Below 1 is the fitted picture, not a smaller one.
    const small = flatTransform({ x: 0.2, y: 0.8, zoom: 0.25 }, natural, viewport);
    expect(small.x).toBeCloseTo(0, 9);
    expect(small.y).toBeCloseTo(0, 9);
  });

  it("reads a centre that is not finite as the middle", () => {
    const middle = flatTransform({ x: 0.5, y: 0.5, zoom: 8 }, natural, viewport);
    expect(flatTransform({ x: NaN, y: 0.5, zoom: 8 }, natural, viewport)).toEqual(middle);
    expect(flatTransform({ x: 0.5, y: NaN, zoom: 8 }, natural, viewport)).toEqual(middle);
    expect(flatTransform({ x: Infinity, y: -Infinity, zoom: 8 }, natural, viewport)).toEqual(middle);
  });

  it("shows the still view as the fitted picture", () => {
    const state = flatTransform(STILL_FLAT, natural, viewport);
    expect(state.scale).toBe(1);
    expect(state.x).toBeCloseTo(0, 9);
    expect(state.y).toBeCloseTo(0, 9);
  });
});

describe("flatViewOf", () => {
  const STILL = { x: 0.5, y: 0.5, zoom: 1 };

  it.each([
    // Fitted to the width: 400 × 100, letterboxed above and below until the zoom passes 8.
    { name: "a wide picture in a tall viewport", natural: { width: 4000, height: 1000 }, viewport: { width: 400, height: 800 }, letterboxed: true },
    { name: "a tall picture in a wide viewport", natural: { width: 1000, height: 4000 }, viewport: { width: 800, height: 400 }, letterboxed: true },
    { name: "a picture of the viewport's own shape", natural: { width: 1600, height: 900 }, viewport: { width: 800, height: 450 }, letterboxed: false },
    { name: "a picture whose size is not known yet", natural: null, viewport: { width: 640, height: 480 }, letterboxed: false },
  ])("reads back the view of every transform flatTransform makes for $name", ({ natural, viewport, letterboxed }) => {
    const content = fitRect(natural, viewport);
    const axes = [
      { axis: "x", size: content.width, start: content.x, screen: viewport.width },
      { axis: "y", size: content.height, start: content.y, screen: viewport.height },
    ] as const;
    const seen = { kept: 0, centred: 0, pulled: 0 };
    for (const zoom of [1.01, 1.5, 2, 4, 8, 16]) {
      for (const x of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
        for (const y of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
          const view: FlatView = { x, y, zoom };
          const state = flatTransform(view, natural, viewport);
          const back = flatViewOf(state, natural, viewport);
          expect(back.zoom).toBe(zoom);
          // Shown again, it is the very transform it was read from.
          const again = flatTransform(back, natural, viewport);
          expect(again.scale).toBe(state.scale);
          expect(again.x).toBeCloseTo(state.x, 6);
          expect(again.y).toBeCloseTo(state.y, 6);
          for (const { axis, size, start, screen } of axes) {
            const asked = view[axis];
            const unclamped = screen / 2 - (start + asked * size) * zoom;
            if (size * zoom <= screen) {
              // flatTransform centres the axis: whatever was asked, it is the middle.
              expect(back[axis]).toBeCloseTo(0.5, 9);
              seen.centred++;
            } else if (Math.abs(unclamped - state[axis]) < 1e-9) {
              // The clamp left it as asked.
              expect(back[axis]).toBeCloseTo(asked, 9);
              seen.kept++;
            } else {
              // Pulled in from the edge: towards the middle, never past it.
              expect(back[axis]).toBeGreaterThanOrEqual(Math.min(asked, 0.5) - 1e-9);
              expect(back[axis]).toBeLessThanOrEqual(Math.max(asked, 0.5) + 1e-9);
              expect(back[axis]).not.toBeCloseTo(asked, 6);
              seen.pulled++;
            }
          }
        }
      }
    }
    // Each case was met, so none of the checks above is vacuous.
    expect(seen.kept).toBeGreaterThan(100);
    expect(seen.pulled).toBeGreaterThan(50);
    if (letterboxed) expect(seen.centred).toBeGreaterThan(50);
    else expect(seen.centred).toBe(0);
  });

  it("reads an axis that flatTransform centres as the middle, wherever its centre was asked to be", () => {
    // A wide picture at zoom 2 in a tall viewport is 200 px tall on an 800 px screen.
    const natural = { width: 4000, height: 1000 };
    const viewport = { width: 400, height: 800 };
    for (const y of [0, 0.3, 1]) {
      const back = flatViewOf(flatTransform({ x: 0.7, y, zoom: 2 }, natural, viewport), natural, viewport);
      expect(back.x).toBeCloseTo(0.7, 9);
      expect(back.y).toBeCloseTo(0.5, 9);
    }
  });

  it("reads a scale of 1.001 or less as the still view, the float noise of a pinch back to 1", () => {
    const viewport = { width: 800, height: 600 };
    for (const scale of [1, 1.0005, 1.001, 0.999, 0.5, 0, -2]) {
      expect(flatViewOf({ scale, x: -120, y: 35 }, null, viewport)).toEqual(STILL);
    }
    const zoomed = flatViewOf({ scale: 1.0011, x: 0, y: 0 }, null, viewport);
    expect(zoomed.zoom).toBe(1.0011);
    expect(zoomed.x).not.toBe(0.5);
  });

  it("keeps the zoom within 1 to 16 and the centre within the picture", () => {
    const viewport = { width: 800, height: 600 };
    expect(flatViewOf({ scale: 20, x: -7600, y: -5700 }, null, viewport)).toEqual({ x: 0.5, y: 0.5, zoom: 16 });
    // Panned past the picture's edges, which no clamped transform is: the nearest edge.
    expect(flatViewOf({ scale: 2, x: 1000, y: 900 }, null, viewport)).toEqual({ x: 0, y: 0, zoom: 2 });
    expect(flatViewOf({ scale: 2, x: -2000, y: -1500 }, null, viewport)).toEqual({ x: 1, y: 1, zoom: 2 });
  });

  it("gives the still view for a viewport of no size, and reads a picture of no size as unknown", () => {
    const state = { scale: 2, x: -200, y: -150 };
    for (const viewport of [{ width: 0, height: 0 }, { width: 0, height: 480 }, { width: 640, height: 0 }, { width: -640, height: 480 }]) {
      expect(flatViewOf(state, { width: 1600, height: 900 }, viewport)).toEqual(STILL);
      expect(flatViewOf(state, null, viewport)).toEqual(STILL);
    }
    const viewport = { width: 400, height: 300 };
    expect(flatViewOf(state, null, viewport)).toEqual({ x: 0.5, y: 0.5, zoom: 2 });
    expect(flatViewOf(state, { width: 0, height: 0 }, viewport)).toEqual(flatViewOf(state, null, viewport));
  });

  it("gives the still view for any number that is not finite", () => {
    const state = { scale: 2, x: -100, y: -50 };
    const natural = { width: 1600, height: 900 };
    const viewport = { width: 800, height: 450 };
    expect(flatViewOf(state, natural, viewport)).not.toEqual(STILL);
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(flatViewOf({ ...state, scale: bad }, natural, viewport)).toEqual(STILL);
      expect(flatViewOf({ ...state, x: bad }, natural, viewport)).toEqual(STILL);
      expect(flatViewOf({ ...state, y: bad }, natural, viewport)).toEqual(STILL);
      expect(flatViewOf(state, { ...natural, width: bad }, viewport)).toEqual(STILL);
      expect(flatViewOf(state, { ...natural, height: bad }, viewport)).toEqual(STILL);
      expect(flatViewOf(state, natural, { ...viewport, width: bad })).toEqual(STILL);
      expect(flatViewOf(state, natural, { ...viewport, height: bad })).toEqual(STILL);
    }
  });

  it("returns a new object on every call, the still view included", () => {
    const state = { scale: 2, x: -100, y: -50 };
    const viewport = { width: 800, height: 450 };
    const a = flatViewOf(state, null, viewport);
    const b = flatViewOf(state, null, viewport);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    const still = flatViewOf({ scale: 1, x: 0, y: 0 }, null, viewport);
    expect(still).not.toBe(STILL_FLAT);
    expect(still).not.toBe(flatViewOf({ scale: 1, x: 0, y: 0 }, null, viewport));
    still.zoom = 3;
    expect(STILL_FLAT.zoom).toBe(1);
    expect(flatViewOf({ scale: 1, x: 0, y: 0 }, null, viewport)).toEqual(STILL);
  });
});

describe("flatPathOf and spherePathOf", () => {
  it("return a path of their own kind, the array itself", () => {
    expect(flatPathOf(FLAT)).toBe(FLAT);
    expect(spherePathOf(SPHERE)).toBe(SPHERE);
    const one: FlatKeyframe[] = [{ t: 0, x: 0.5, y: 0.5, zoom: 2 }];
    expect(flatPathOf(one)).toBe(one);
  });

  it("are null for a path of the other kind", () => {
    expect(flatPathOf(SPHERE)).toBeNull();
    expect(spherePathOf(FLAT)).toBeNull();
  });

  it("are null for an empty path and for no motion", () => {
    expect(flatPathOf([])).toBeNull();
    expect(spherePathOf([])).toBeNull();
    expect(flatPathOf(null)).toBeNull();
    expect(spherePathOf(null)).toBeNull();
    expect(flatPathOf(undefined)).toBeNull();
    expect(spherePathOf(undefined)).toBeNull();
  });

  it.each([
    { name: "no t", flat: { x: 0.5, y: 0.5, zoom: 1 }, sphere: { yaw: 0, pitch: 0, fov: 75 } },
    { name: "no zoom, no yaw", flat: { t: 1, x: 0.5, y: 0.5 }, sphere: { t: 1, pitch: 0, fov: 75 } },
    { name: "no y, no fov", flat: { t: 1, x: 0.5, zoom: 1 }, sphere: { t: 1, yaw: 0, pitch: 0 } },
    { name: "a NaN", flat: { t: 1, x: NaN, y: 0.5, zoom: 1 }, sphere: { t: 1, yaw: 0, pitch: NaN, fov: 75 } },
    { name: "an infinite t", flat: { t: Infinity, x: 0.5, y: 0.5, zoom: 1 }, sphere: { t: -Infinity, yaw: 0, pitch: 0, fov: 75 } },
    { name: "a number as text", flat: { t: 1, x: 0.5, y: 0.5, zoom: "2" }, sphere: { t: 1, yaw: "0", pitch: 0, fov: 75 } },
    { name: "a null number", flat: { t: 1, x: null, y: 0.5, zoom: 1 }, sphere: { t: 1, yaw: 0, pitch: 0, fov: null } },
    { name: "a null keyframe", flat: null, sphere: null },
  ])("are null when one keyframe among good ones has $name", ({ flat, sphere }) => {
    // What a stored motion may hold is not known to the compiler.
    expect(flatPathOf([FLAT[0], flat, FLAT[1]] as unknown as CameraPath)).toBeNull();
    expect(spherePathOf([SPHERE[0], sphere, SPHERE[1]] as unknown as CameraPath)).toBeNull();
  });

  it("are null for a motion that is no list", () => {
    expect(flatPathOf({ t: 0, x: 0.5, y: 0.5, zoom: 1 } as unknown as CameraPath)).toBeNull();
    expect(spherePathOf("path" as unknown as CameraPath)).toBeNull();
  });

  it("do not sort: a path out of order comes back as it is", () => {
    const backwards: FlatKeyframe[] = [FLAT[1], FLAT[0]];
    expect(flatPathOf(backwards)).toBe(backwards);
    expect(backwards.map((k) => k.t)).toEqual([10, 0]);
    const turned: SphereKeyframe[] = [SPHERE[1], SPHERE[0]];
    expect(spherePathOf(turned)).toBe(turned);
    expect(turned.map((k) => k.t)).toEqual([10, 0]);
  });
});

describe("autoFlatPath", () => {
  it("is the same on every play: the same position twice is deep-equal", () => {
    expect(autoFlatPath(7)).toEqual(autoFlatPath(7));
    for (let position = 0; position < 200; position++) {
      expect(autoFlatPath(position)).toEqual(autoFlatPath(position));
    }
    // Two paths, not one shared: a caller may keep or change its own.
    expect(autoFlatPath(7)).not.toBe(autoFlatPath(7));
    expect(autoFlatPath(7)[0]).not.toBe(autoFlatPath(7)[0]);
  });

  it("is two keyframes, at the slide's start and end", () => {
    for (let position = 0; position < 200; position++) {
      expect(autoFlatPath(position).map((k) => k.t)).toEqual([0, 1]);
    }
  });

  it("zooms in at even positions and out at odd ones", () => {
    for (let position = 0; position < 200; position++) {
      const [from, to] = autoFlatPath(position);
      if (position % 2 === 0) {
        expect(from).toEqual({ t: 0, x: 0.5, y: 0.5, zoom: 1 });
        expect(to.zoom).toBe(AUTO_ZOOM);
      } else {
        expect(from.zoom).toBe(AUTO_ZOOM);
        expect(to).toEqual({ t: 1, x: 0.5, y: 0.5, zoom: 1 });
      }
    }
  });

  it("uses no zoom but 1 and 1.12", () => {
    const zooms = new Set<number>();
    for (let position = 0; position < 200; position++) {
      for (const k of autoFlatPath(position)) zooms.add(k.zoom);
    }
    expect([...zooms].sort()).toEqual([1, 1.12]);
    expect(AUTO_ZOOM).toBe(1.12);
  });

  it("keeps every centre within 0.04 of the middle, at positions 0 to 199", () => {
    for (let position = 0; position < 200; position++) {
      for (const k of autoFlatPath(position)) {
        expect(Math.abs(k.x - 0.5)).toBeLessThanOrEqual(0.04 + 1e-12);
        expect(Math.abs(k.y - 0.5)).toBeLessThanOrEqual(0.04 + 1e-12);
      }
    }
  });

  it("takes the next of its five close views every two positions, in and then out", () => {
    const close = (position: number) => {
      const [from, to] = autoFlatPath(position);
      const k = position % 2 === 0 ? to : from;
      return [k.x, k.y];
    };
    const targets = [[0.5, 0.5], [0.46, 0.47], [0.54, 0.47], [0.46, 0.53], [0.54, 0.53]];
    for (let position = 0; position < 30; position++) {
      expect(close(position)).toEqual(targets[Math.floor(position / 2) % 5]);
    }
  });

  it("is never bent by the clamp on a screen the picture fills: the transform is the unclamped one all along", () => {
    const viewport = { width: 1600, height: 900 };
    const natural = { width: 4000, height: 2250 };
    // Positions 0 to 9 cover each of the five close views, zooming in and zooming out.
    for (let position = 0; position < 10; position++) {
      const path = autoFlatPath(position);
      for (let i = 0; i <= 40; i++) {
        const view = flatViewAt(path, i / 40)!;
        const state = flatTransform(view, natural, viewport);
        expect(state.scale).toBe(view.zoom);
        expect(state.x).toBeCloseTo(viewport.width / 2 - view.x * viewport.width * view.zoom, 9);
        expect(state.y).toBeCloseTo(viewport.height / 2 - view.y * viewport.height * view.zoom, 9);
      }
    }
  });

  it("is a path flatPathOf takes", () => {
    const path = autoFlatPath(3);
    expect(flatPathOf(path)).toBe(path);
  });
});

describe("autoSphereTurn", () => {
  const from: SphereAngles = { yaw: 0.3, pitch: 0.1, fov: 70 };

  it("turns ten degrees to the right in a second, with pitch and fov kept", () => {
    const view = autoSphereTurn(from, 1);
    expect(view.yaw).toBeCloseTo(0.3 - 10 * DEG, 12);
    expect(view.pitch).toBe(0.1);
    expect(view.fov).toBe(70);
    expect(AUTO_TURN_RAD_PER_S).toBeCloseTo(10 * DEG, 15);
  });

  it("is where it started at 0 s", () => {
    expect(autoSphereTurn(from, 0)).toEqual(from);
    expect(autoSphereTurn(from, 0)).not.toBe(from);
  });

  it("does not turn back on a long slide: 200 degrees on at 20 s, always the same way", () => {
    expect(autoSphereTurn(from, 20).yaw).toBeCloseTo(0.3 - 200 * DEG, 12);
    let last = from.yaw;
    for (let s = 0.5; s <= 60; s += 0.5) {
      const yaw = autoSphereTurn(from, s).yaw;
      expect(yaw).toBeLessThan(last);
      last = yaw;
    }
    // Two keyframes could not say this: the shorter arc to 200 degrees on runs the other way.
    expect(lerpAngle(0, -200 * DEG, 0.5)).toBeGreaterThan(0);
  });

  it("writes into the object passed as out and returns that object", () => {
    const out: SphereAngles = { yaw: 9, pitch: 9, fov: 9 };
    expect(autoSphereTurn(from, 1, out)).toBe(out);
    expect(out.yaw).toBeCloseTo(0.3 - 10 * DEG, 12);
    expect(out.pitch).toBe(0.1);
    expect(out.fov).toBe(70);
    expect(from).toEqual({ yaw: 0.3, pitch: 0.1, fov: 70 });
  });

  it("can turn a view in place", () => {
    const view: SphereAngles = { yaw: 1, pitch: -0.2, fov: 60 };
    expect(autoSphereTurn(view, 3, view)).toBe(view);
    expect(view.yaw).toBeCloseTo(1 - 30 * DEG, 12);
    expect(view.pitch).toBe(-0.2);
    expect(view.fov).toBe(60);
  });
});

describe("pathWeight", () => {
  it.each([
    { ms: 0, want: 0 },
    { ms: 2500, want: 0 },
    { ms: 4999, want: 0 },
    { ms: 5000, want: 0 },
    { ms: 5500, want: 0.5 },
    { ms: 6000, want: 1 },
    { ms: 6001, want: 1 },
    { ms: 3_600_000, want: 1 },
  ])("is $want at $ms ms", ({ ms, want }) => {
    expect(pathWeight(ms)).toBe(want);
  });

  it("eases across the blend, never going back", () => {
    expect(pathWeight(5250)).toBe(easeInOutCubic(0.25));
    expect(pathWeight(5750)).toBe(easeInOutCubic(0.75));
    let last = 0;
    for (let ms = 5000; ms <= 6000; ms += 10) {
      const w = pathWeight(ms);
      expect(w).toBeGreaterThanOrEqual(last);
      expect(w).toBeLessThanOrEqual(1);
      last = w;
    }
  });

  it("holds for five seconds and blends for one", () => {
    expect(LOOK_HOLD_MS).toBe(5000);
    expect(LOOK_BLEND_MS).toBe(1000);
  });
});
