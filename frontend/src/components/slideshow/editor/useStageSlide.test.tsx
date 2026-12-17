import { StrictMode, type MutableRefObject } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import type { Prepared } from "@/components/slideshow/contracts";
import { makeEntry, showClock } from "@/components/slideshow/slideshowTestUtils";
import {
  drawnTransform,
  fakeGL,
  pointer,
  rendered,
  resetRendered,
  stubLayout,
  stubPointerCapture,
} from "@/components/viewer/viewerTestUtils";
import {
  flatTransform,
  flatViewAt,
  interpolateKeyframes,
  sphereViewAt,
  type FlatView,
  type SphereAngles,
} from "@/lib/cameraPath";
import { toTransform } from "@/lib/zoom";
import type { FlatKeyframe, OrientationKeyframe, SlideshowEntry, SphereKeyframe } from "@/types";
import type { StageClock, StagePath, StageSlide } from "./pathStage";
import { useStageSlide, type StageSlideState } from "./useStageSlide";

// The editor's stage slide: the player's own slides (slides.ts) for real, three.js on a renderer
// that only records (jsdom has no WebGL), and the animation frames and their clock stepped by the
// test.

vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

type Size = { width: number; height: number };

const NATURAL: Size = { width: 4000, height: 3000 };
const VIDEO_NATURAL: Size = { width: 1920, height: 1080 };
const PANORAMA: Size = { width: 8000, height: 4000 };
const PANORAMA_VIDEO: Size = { width: 5760, height: 2880 };
const IDENTITY = "translate(0px, 0px) scale(1)";

// A photo's path, by fractions of its slide: at 0.5 the centre is half way and the zoom 2.
const PATH: FlatKeyframe[] = [
  { t: 0, x: 0.5, y: 0.5, zoom: 1 },
  { t: 1, x: 0.25, y: 0.75, zoom: 4 },
];
const HALF_WAY: FlatView = { x: 0.375, y: 0.625, zoom: 2 };
// The same moves in a video's seconds: half way at 5 s.
const VIDEO_PATH: FlatKeyframe[] = [
  { t: 0, x: 0.5, y: 0.5, zoom: 1 },
  { t: 10, x: 0.25, y: 0.75, zoom: 4 },
];
// A still view, closer in on the top left.
const STILL: FlatKeyframe[] = [{ t: 0, x: 0.3, y: 0.3, zoom: 3 }];
const STILL_VIEW: FlatView = { x: 0.3, y: 0.3, zoom: 3 };
// Where an author framed the picture.
const FRAMED: FlatView = { x: 0.6, y: 0.4, zoom: 2 };

// A 360° photo's path: at 0.5, yaw 0.5, pitch 0.1 and fov 70.
const SPHERE_PATH: SphereKeyframe[] = [
  { t: 0, yaw: 0, pitch: 0, fov: 90 },
  { t: 1, yaw: 1, pitch: 0.2, fov: 50 },
];
// A 360° video's own keyframes, and an entry's own path over the same seconds: at 2 s, yaw 0.5 and
// -0.75.
const KEYFRAMES: OrientationKeyframe[] = [
  { time: 0, yaw: 0, pitch: 0, fov: 90 },
  { time: 4, yaw: 1, pitch: 0.2, fov: 50 },
];
const OWN_PATH: SphereKeyframe[] = [
  { t: 0, yaw: -1, pitch: 0, fov: 60 },
  { t: 4, yaw: -0.5, pitch: 0, fov: 60 },
];
// Where an author looked round to, a radian away from OWN_PATH at 2 s.
const LOOK: SphereAngles = { yaw: 0.25, pitch: 0.3, fov: 45 };
// The default view of the 360° items below.
const DEFAULT_VIEW: SphereAngles = { yaw: -2, pitch: 0.25, fov: 80 };

const NO_PATH: StagePath = { path: null, own: null };

let stage: HTMLDivElement;
let size: { w: number; h: number };
let clock: ReturnType<typeof showClock>;
// What the stage's clock says: the playhead and whether it runs.
let playhead: { time: number; playing: boolean };
let unstubCapture: () => void;

beforeEach(() => {
  resetRendered();
  size = { w: 800, h: 450 };
  stubLayout(size);
  unstubCapture = stubPointerCapture();
  clock = showClock();
  playhead = { time: 0, playing: false };
  stage = document.createElement("div");
  document.body.append(stage);
});

afterEach(() => {
  // While the layout stubs are still in place.
  cleanup();
  stage.remove();
  vi.restoreAllMocks();
  unstubCapture();
});

function own(el: Element, name: string, value: unknown) {
  Object.defineProperty(el, name, { value, configurable: true });
}

// A loaded <img>, as the stage hands one over.
function photo(natural: Size = NATURAL): Extract<Prepared, { kind: "image" }> {
  const img = document.createElement("img");
  img.src = "https://s3.test/photo.jpg";
  own(img, "naturalWidth", natural.width);
  own(img, "naturalHeight", natural.height);
  return { kind: "image", el: img };
}

// A <video> with its metadata and a frame. A 360° video's own keyframes reach the slide through
// the path ref, never with the media.
function clip(natural: Size = VIDEO_NATURAL): Extract<Prepared, { kind: "video" }> {
  const video = document.createElement("video");
  video.src = "https://s3.test/clip.mp4";
  own(video, "videoWidth", natural.width);
  own(video, "videoHeight", natural.height);
  own(video, "readyState", 4);
  return { kind: "video", el: video, keyframes: null };
}

const photoEntry = (motion?: FlatKeyframe[]) => makeEntry("p", {}, { motion });
const videoEntry = () => makeEntry("v", { media_type: "video" });
const view360 = (view: SphereAngles) => ({ initial_yaw: view.yaw, initial_pitch: view.pitch, initial_fov: view.fov });
const spherePhotoEntry = (view = DEFAULT_VIEW) => makeEntry("s", { media_type: "photo_360", ...view360(view) });
const sphereVideoEntry = (view = DEFAULT_VIEW) => makeEntry("sv", { media_type: "video_360", ...view360(view) });

// Where a flat picture of this size is drawn for this view on the stage as it is now
// (drawnTransform).
function expected(view: FlatView, natural: Size = NATURAL): string {
  return toTransform(flatTransform(view, natural, { width: size.w, height: size.h }));
}

// The view the sphere was last drawn with. On a landscape stage the camera's FOV is the view's.
function camera(): SphereAngles {
  if (!rendered.camera) throw new Error("nothing rendered");
  const euler = new THREE.Euler().setFromQuaternion(rendered.camera.quaternion, "YXZ");
  return { yaw: euler.y, pitch: euler.x, fov: rendered.camera.fov };
}

function expectCamera(view: SphereAngles | null) {
  if (!view) throw new Error("no view to compare with");
  const drawn = camera();
  expect(drawn.yaw).toBeCloseTo(view.yaw, 6);
  expect(drawn.pitch).toBeCloseTo(view.pitch, 6);
  expect(drawn.fov).toBeCloseTo(view.fov, 6);
}

// A finger drags the sphere a good way round.
function drag() {
  const canvas = stage.querySelector("canvas");
  if (!canvas) throw new Error("no sphere on the stage");
  pointer(canvas, "pointerdown", 1, 400, 200);
  pointer(canvas, "pointermove", 1, 300, 200);
  pointer(canvas, "pointerup", 1, 300, 200);
}

// The clock running as a playing video's does: every frame finds its time moved on by the frame's
// length.
async function run(ms: number) {
  for (let left = ms; left > 0; left -= 50) {
    const step = Math.min(50, left);
    playhead.time += step / 1000;
    await clock.advance(step);
  }
}

const layers = () => [...stage.querySelectorAll<HTMLElement>("[data-slide]")];
const framesAsked = () => vi.mocked(requestAnimationFrame).mock.calls.length;

interface Shown {
  prepared: Prepared | null;
  entry: SlideshowEntry;
}

// The hook on the stage element, with the refs a stage keeps and every render's answer.
function mount(first: Shown, path: StagePath = NO_PATH, wrapper?: typeof StrictMode) {
  const stageRef = { current: stage };
  const pathRef: MutableRefObject<StagePath> = { current: path };
  const clockRef: MutableRefObject<StageClock> = {
    current: { time: () => playhead.time, playing: () => playhead.playing },
  };
  const handleRef: MutableRefObject<StageSlide | null> = { current: null };
  const states: StageSlideState[] = [];
  const hook = renderHook(
    ({ prepared, entry }: Shown) => {
      const state = useStageSlide(stageRef, prepared, entry, pathRef, clockRef, handleRef);
      states.push(state);
      return state;
    },
    { initialProps: first, wrapper },
  );
  return {
    ...hook,
    states,
    pathRef,
    handleRef,
    show: (next: Shown) => hook.rerender(next),
    // The handle of the slide the test expects on the stage.
    slide(): StageSlide {
      if (!handleRef.current) throw new Error("no slide on the stage");
      return handleRef.current;
    },
  };
}

describe("useStageSlide", () => {
  describe("making the slide", () => {
    it("makes nothing and asks for no frame until the media is there", () => {
      const entry = photoEntry();
      const view = mount({ prepared: null, entry });
      expect(stage.children).toHaveLength(0);
      expect(view.handleRef.current).toBeNull();
      expect(view.result.current).toEqual({ failure: null, made: false });
      expect(framesAsked()).toBe(0);

      const prepared = photo();
      view.show({ prepared, entry });
      expect(layers()).toHaveLength(1);
      expect(layers()[0].contains(prepared.el)).toBe(true);
      expect(view.result.current).toEqual({ failure: null, made: true });
    });

    it("draws a flat photo at once, on the path in the ref rather than the entry's own, its layer hidden", () => {
      playhead.time = 0.5;
      const prepared = photo();
      // Without the ref the slide would draw the entry's own motion, a still view.
      const view = mount({ prepared, entry: photoEntry(STILL) }, { path: PATH, own: null });

      // Before any animation frame ran: the first is only asked for.
      expect(framesAsked()).toBe(1);
      expect(drawnTransform(prepared.el)).toBe(expected(HALF_WAY));
      const [layer] = layers();
      expect([...stage.children]).toEqual([layer]);
      expect([...layer.children]).toEqual([prepared.el]);
      // The frame names the picture; the layer's "1 of 1" would be noise.
      expect(layer).toHaveAttribute("aria-hidden", "true");
      expect(view.handleRef.current).not.toBeNull();
      expect(view.result.current).toEqual({ failure: null, made: true });
    });

    it("draws a 360° photo at once, on the path in the ref, in one WebGL context, its layer hidden", () => {
      playhead.time = 0.5;
      const view = mount({ prepared: photo(PANORAMA), entry: spherePhotoEntry() }, { path: SPHERE_PATH, own: null });
      expect(framesAsked()).toBe(1);
      expect(rendered.count).toBe(1);
      expectCamera(sphereViewAt(SPHERE_PATH, 0.5));
      expect(rendered.live).toBe(1);
      expect(layers()[0]).toHaveAttribute("aria-hidden", "true");
      expect(view.result.current).toEqual({ failure: null, made: true });
    });

    it("renders again once the slide is made, though nothing else renders the stage", () => {
      const { states } = mount({ prepared: photo(), entry: photoEntry() });
      expect(states.map((state) => state.made)).toEqual([false, true]);
    });

    it("draws on every animation frame while the clock stands still, so a resized stage is followed", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      mount({ prepared, entry: photoEntry() }, { path: PATH, own: null });
      const before = drawnTransform(prepared.el);
      size.w = 400;
      size.h = 600;
      expect(expected(HALF_WAY)).not.toBe(before);
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(HALF_WAY));

      // A sphere is drawn on every frame too: a drag turns it while the clock stands still.
      cleanup();
      mount({ prepared: photo(PANORAMA), entry: spherePhotoEntry() });
      const drawn = rendered.count;
      await clock.advance(500);
      expect(rendered.count).toBe(drawn + 10);
    });

    it("leaves one slide and one WebGL context under StrictMode, the handle on the live one", async () => {
      playhead.time = 0.5;
      const view = mount(
        { prepared: photo(PANORAMA), entry: spherePhotoEntry() },
        { path: SPHERE_PATH, own: null },
        StrictMode,
      );
      expect(layers()).toHaveLength(1);
      expect(stage.querySelectorAll("canvas")).toHaveLength(1);
      expect(rendered.live).toBe(1);
      expect(rendered.peak).toBe(1);
      expect(view.result.current).toEqual({ failure: null, made: true });

      view.slide().look({ kind: "sphere", view: LOOK });
      expectCamera(LOOK);
      await clock.frame();
      expectCamera(LOOK);
    });
  });

  describe("the path in the ref", () => {
    it("is followed from the next frame on by the same flat slide", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      const view = mount({ prepared, entry: photoEntry() });
      const [layer] = layers();
      const handle = view.slide();
      expect(drawnTransform(prepared.el)).toBe(IDENTITY);

      view.pathRef.current = { path: PATH, own: null };
      expect(drawnTransform(prepared.el)).toBe(IDENTITY);
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(HALF_WAY));
      expect(layers()).toEqual([layer]);
      expect([...layer.children]).toEqual([prepared.el]);
      expect(view.handleRef.current).toBe(handle);

      // No path: the whole picture again.
      view.pathRef.current = NO_PATH;
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(IDENTITY);
    });

    it("is followed by a 360° slide in its one WebGL context, and none takes it back to the item's default view", async () => {
      playhead.time = 0.5;
      const view = mount({ prepared: photo(PANORAMA), entry: spherePhotoEntry() });
      const canvas = stage.querySelector("canvas");
      expectCamera(DEFAULT_VIEW);

      view.pathRef.current = { path: SPHERE_PATH, own: null };
      await clock.frame();
      expectCamera(sphereViewAt(SPHERE_PATH, 0.5));

      view.pathRef.current = NO_PATH;
      await clock.frame();
      expectCamera(DEFAULT_VIEW);
      expect(rendered.peak).toBe(1);
      expect(rendered.live).toBe(1);
      expect(rendered.log).toEqual([]);
      expect(stage.querySelector("canvas")).toBe(canvas);
    });

    it("gives a 360° video its own keyframes, a path of its own rather than them, and their next list", async () => {
      playhead.time = 2;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() });
      expectCamera(DEFAULT_VIEW);

      view.pathRef.current = { path: null, own: KEYFRAMES };
      await clock.frame();
      expectCamera(interpolateKeyframes(KEYFRAMES, 2));

      view.pathRef.current = { path: OWN_PATH, own: KEYFRAMES };
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 2));

      view.pathRef.current = { path: null, own: KEYFRAMES };
      await clock.frame();
      expectCamera(interpolateKeyframes(KEYFRAMES, 2));

      // Only the keyframes change (the item's, loaded again): followed all the same.
      const again: OrientationKeyframe[] = [{ time: 0, yaw: 1.5, pitch: -0.2, fov: 85 }];
      view.pathRef.current = { path: null, own: again };
      await clock.frame();
      expectCamera({ yaw: 1.5, pitch: -0.2, fov: 85 });
      expect(rendered.peak).toBe(1);
      expect(rendered.log).toEqual([]);
    });

    it("ends no look when the ref gets a new object of the same path, as every render writes it", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      const view = mount({ prepared, entry: photoEntry() }, { path: PATH, own: null });
      view.slide().look({ kind: "flat", view: FRAMED });
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));

      view.pathRef.current = { ...view.pathRef.current };
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));

      // Another path ends it.
      view.pathRef.current = { path: STILL, own: null };
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(STILL_VIEW));
    });
  });

  describe("a look", () => {
    it("holds a flat view while the clock stands still, until a seek puts the path back at once", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      const view = mount({ prepared, entry: photoEntry() }, { path: PATH, own: null });
      expect(view.slide().view()).toEqual({ kind: "flat", view: HALF_WAY });
      view.slide().look({ kind: "flat", view: FRAMED });
      expect(view.slide().view()).toEqual({ kind: "flat", view: FRAMED });
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));
      // Paused, the author frames the picture for as long as they like.
      await clock.advance(10_000, 100);
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));

      playhead.time = 0.25;
      await clock.frame();
      const there = flatViewAt(PATH, 0.25)!;
      expect(drawnTransform(prepared.el)).toBe(expected(there));
      expect(view.slide().view()).toEqual({ kind: "flat", view: there });
    });

    it("holds a 360° view, dragged or given, while the clock stands still, until a seek puts the path back at once", async () => {
      playhead.time = 2;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 2));
      // Without a look, the view as the path holds it.
      expect(view.slide().view()).toEqual({ kind: "sphere", view: sphereViewAt(OWN_PATH, 2) });

      drag();
      await clock.frame();
      const dragged = camera();
      expect(Math.abs(dragged.yaw - sphereViewAt(OWN_PATH, 2)!.yaw)).toBeGreaterThan(0.1);
      await clock.advance(20_000, 100);
      expectCamera(dragged);

      playhead.time = 3;
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 3));

      // A look the frame's keys give: turned at once, held, and ended by a seek alike.
      view.slide().look({ kind: "sphere", view: LOOK });
      expectCamera(LOOK);
      await clock.advance(20_000, 100);
      expectCamera(LOOK);
      playhead.time = 1;
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 1));
    });

    it("ends at once when the clock starts, on a flat slide", async () => {
      playhead.time = 5;
      const prepared = clip();
      const view = mount({ prepared, entry: videoEntry() }, { path: VIDEO_PATH, own: null });
      view.slide().look({ kind: "flat", view: FRAMED });
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED, VIDEO_NATURAL));

      // A frame in which no time passed, so only the start can end the look.
      playhead.playing = true;
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(HALF_WAY, VIDEO_NATURAL));
    });

    it("blends back to the path over a second once the clock starts, on a 360° slide, as the show resumes", async () => {
      playhead.time = 2;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      await clock.frame();
      view.slide().look({ kind: "sphere", view: LOOK });
      await clock.frame();
      expectCamera(LOOK);

      // The hold is over at once, and the blend starts from the look: 50 ms into its second. The
      // first frame that finds the video playing finds its time moved on too, and that is no seek,
      // which would put the view on the path with no blend.
      playhead.playing = true;
      await run(50);
      expect(camera().yaw).toBeCloseTo(LOOK.yaw, 2);
      expect(camera().fov).toBeCloseTo(LOOK.fov, 1);
      await run(950);
      expectCamera(sphereViewAt(OWN_PATH, playhead.time));
    });

    it("holds a 360° look taken while the clock ran once it stops, the time it ran on before the pause no seek", async () => {
      playhead.time = 1;
      playhead.playing = true;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      await run(200);
      view.slide().look({ kind: "sphere", view: LOOK });
      await run(1000);
      expectCamera(LOOK);

      // Space pauses the video: the frame that finds it paused finds its time moved on from the
      // last frame's too, to where it stopped.
      playhead.playing = false;
      playhead.time += 0.02;
      await clock.advance(20);
      expectCamera(LOOK);
      // Held for as long as it stands still, then a seek puts the view on the path.
      await clock.advance(20_000, 100);
      expectCamera(LOOK);
      playhead.time = 3;
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 3));
    });

    it("brings a 360° photo without a path back to its default view once the clock starts, with no automatic turn", async () => {
      const view = mount({ prepared: photo(PANORAMA), entry: spherePhotoEntry() });
      view.slide().look({ kind: "sphere", view: LOOK });
      await clock.frame();
      expectCamera(LOOK);

      // The show's automatic turn would go on from where the look left the view; the stage has none.
      playhead.playing = true;
      playhead.time = 0.1;
      await clock.advance(1000);
      expectCamera(DEFAULT_VIEW);
    });

    it("runs out after five seconds of playing time on a 360° slide, a seek while it runs included", async () => {
      playhead.time = 1;
      playhead.playing = true;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      await clock.advance(500);
      view.slide().look({ kind: "sphere", view: LOOK });
      playhead.time = 3;
      await clock.advance(2000);
      expectCamera(LOOK);
      // Five seconds of playing hold the view, one more blends it back.
      await clock.advance(4000);
      expectCamera(sphereViewAt(OWN_PATH, 3));
    });
  });

  describe("snap()", () => {
    it("puts a flat slide at the time at once and ends a look, the path in the ref kept", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      const path: StagePath = { path: PATH, own: null };
      const view = mount({ prepared, entry: photoEntry() }, path);
      view.slide().look({ kind: "flat", view: FRAMED });
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));

      // As the stage's goTo moves the playhead, then snaps.
      playhead.time = 0.25;
      view.slide().snap(0.25);
      const there = flatViewAt(PATH, 0.25)!;
      expect(drawnTransform(prepared.el)).toBe(expected(there));
      expect(view.slide().view()).toEqual({ kind: "flat", view: there });
      expect(view.pathRef.current).toBe(path);
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(there));

      // The clock stands where the snap put it, so the next frame takes it for no seek: a look the
      // author takes right after it holds.
      playhead.time = 0.75;
      view.slide().snap(0.75);
      view.slide().look({ kind: "flat", view: FRAMED });
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));
    });

    it("puts a 360° slide at the time at once, with no blend from a look", async () => {
      playhead.time = 2;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      view.slide().look({ kind: "sphere", view: LOOK });
      await clock.frame();
      expectCamera(LOOK);
      const drawn = rendered.count;

      playhead.time = 3;
      view.slide().snap(3);
      expect(rendered.count).toBe(drawn + 1);
      expectCamera(sphereViewAt(OWN_PATH, 3));
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 3));
    });

    it("draws at the time it is given; a clock that reads another is followed from the next frame, as a seek", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      const view = mount({ prepared, entry: photoEntry() }, { path: PATH, own: null });

      // The playhead was not moved first.
      view.slide().snap(0.25);
      expect(drawnTransform(prepared.el)).toBe(expected(flatViewAt(PATH, 0.25)!));
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(HALF_WAY));
    });

    it("follows a path given with it from then on, written into the ref, so no frame takes it back", async () => {
      playhead.time = 0.5;
      const prepared = photo();
      const view = mount({ prepared, entry: photoEntry() }, { path: PATH, own: null });
      await clock.frame();

      const next: StagePath = { path: STILL, own: null };
      view.slide().snap(0.5, next);
      expect(view.pathRef.current).toBe(next);
      expect(drawnTransform(prepared.el)).toBe(expected(STILL_VIEW));

      // The frames after it end no look: the slide follows that path already, and does when the
      // render writes it into the ref again as a new object of the same two.
      view.slide().look({ kind: "flat", view: FRAMED });
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));
      view.pathRef.current = { path: next.path, own: next.own };
      await clock.frame();
      expect(drawnTransform(prepared.el)).toBe(expected(FRAMED));
    });

    it("gives a 360° slide the path or keyframes it brings, in the same WebGL context", () => {
      playhead.time = 2;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      const canvas = stage.querySelector("canvas");

      // A path cleared: the video's own keyframes again.
      const cleared: StagePath = { path: null, own: KEYFRAMES };
      view.slide().snap(2, cleared);
      expect(view.pathRef.current).toBe(cleared);
      expectCamera(interpolateKeyframes(KEYFRAMES, 2));
      expect(rendered.peak).toBe(1);
      expect(rendered.log).toEqual([]);
      expect(stage.querySelector("canvas")).toBe(canvas);
    });

    it("draws a path a render wrote that no frame has taken yet", () => {
      playhead.time = 0.5;
      const prepared = photo();
      const view = mount({ prepared, entry: photoEntry() }, { path: PATH, own: null });

      // Undo, say, then a jump to a keyframe before the next frame.
      view.pathRef.current = { path: STILL, own: null };
      playhead.time = 0;
      view.slide().snap(0);
      expect(drawnTransform(prepared.el)).toBe(expected(STILL_VIEW));
    });

    it("leaves the clock standing still, as goTo does: a seek right after it ends a look", async () => {
      playhead.time = 1;
      playhead.playing = true;
      const view = mount({ prepared: clip(PANORAMA_VIDEO), entry: sphereVideoEntry() }, { path: OWN_PATH, own: null });
      await clock.advance(200);

      // goTo pauses the video, moves it and snaps; then the author looks round and seeks, all
      // before the next frame.
      playhead.playing = false;
      playhead.time = 3;
      view.slide().snap(3);
      view.slide().look({ kind: "sphere", view: LOOK });
      playhead.time = 3.5;
      await clock.frame();
      expectCamera(sphereViewAt(OWN_PATH, 3.5));
    });
  });

  describe("the handle", () => {
    it("is null once the stage unmounts: the slide is gone with its context, and no frame follows", async () => {
      playhead.time = 0.5;
      const view = mount({ prepared: photo(PANORAMA), entry: spherePhotoEntry() }, { path: SPHERE_PATH, own: null });
      await clock.frame();
      const kept = view.slide();
      const before = camera();

      view.unmount();
      expect(view.handleRef.current).toBeNull();
      expect(rendered.live).toBe(0);
      expect(stage.children).toHaveLength(0);
      const asked = framesAsked();
      const drawn = rendered.count;
      await clock.advance(500);
      expect(framesAsked()).toBe(asked);
      expect(rendered.count).toBe(drawn);

      // A handle kept from before gives no view and moves nothing.
      expect(kept.view()).toBeNull();
      kept.look({ kind: "sphere", view: LOOK });
      kept.snap(1);
      expect(camera()).toEqual(before);
      expect(rendered.count).toBe(drawn);
    });
  });

  describe("without a picture to frame", () => {
    it('says "unavailable" when the browser gives no WebGL context: no handle, nothing on the stage, not made', () => {
      const entry = photoEntry();
      const view = mount({ prepared: photo(), entry });
      expect(view.result.current.made).toBe(true);

      fakeGL.fail = true;
      view.show({ prepared: photo(PANORAMA), entry: spherePhotoEntry() });
      expect(view.result.current).toEqual({ failure: "unavailable", made: false });
      expect(view.handleRef.current).toBeNull();
      expect(stage.children).toHaveLength(0);
      expect(rendered.live).toBe(0);
      // Only the flat slide's first frame was ever asked for.
      expect(framesAsked()).toBe(1);

      // The next 360° entry tries again.
      fakeGL.fail = false;
      view.show({ prepared: photo(PANORAMA), entry: spherePhotoEntry() });
      expect(view.result.current).toEqual({ failure: null, made: true });
      expect(rendered.live).toBe(1);
    });

    it('says "lost" once the browser takes the context away: the slide is disposed, no handle, no frame', async () => {
      const view = mount({ prepared: photo(PANORAMA), entry: spherePhotoEntry() });
      await clock.frame();
      stage.querySelector("canvas")!.dispatchEvent(new Event("webglcontextlost"));
      // Noticed on the next frame.
      expect(view.result.current).toEqual({ failure: null, made: true });

      await clock.frame();
      expect(view.result.current).toEqual({ failure: "lost", made: false });
      expect(view.handleRef.current).toBeNull();
      expect(rendered.live).toBe(0);
      expect(rendered.log).toContain("renderer.forceContextLoss");
      expect(stage.children).toHaveLength(0);
      const asked = framesAsked();
      const drawn = rendered.count;
      await clock.advance(500);
      expect(framesAsked()).toBe(asked);
      expect(rendered.count).toBe(drawn);
    });
  });

  describe("new media or a new entry", () => {
    it("disposes the old flat slide, then makes one on the path in the ref now, drawn in one loop", async () => {
      playhead.time = 0.5;
      const entry = photoEntry();
      const first = photo();
      const view = mount({ prepared: first, entry });
      const [oldLayer] = layers();
      const oldHandle = view.slide();

      view.pathRef.current = { path: PATH, own: null };
      const second = photo();
      view.show({ prepared: second, entry });
      expect(oldLayer.isConnected).toBe(false);
      expect(first.el.isConnected).toBe(false);
      const [layer] = layers();
      expect([...stage.children]).toEqual([layer]);
      expect([...layer.children]).toEqual([second.el]);
      expect(drawnTransform(second.el)).toBe(expected(HALF_WAY));
      expect(view.handleRef.current).not.toBe(oldHandle);
      expect(view.result.current).toEqual({ failure: null, made: true });

      // One frame asks for one more: the old slide's loop stopped.
      const asked = framesAsked();
      await clock.frame();
      expect(framesAsked()).toBe(asked + 1);
    });

    it("gives the old sphere's context up before it makes the next one", () => {
      const entry = spherePhotoEntry();
      const view = mount({ prepared: photo(PANORAMA), entry });
      const canvas = stage.querySelector("canvas");

      view.show({ prepared: photo(PANORAMA), entry });
      expect(canvas!.isConnected).toBe(false);
      expect(stage.querySelectorAll("canvas")).toHaveLength(1);
      expect(rendered.live).toBe(1);
      expect(rendered.peak).toBe(1);
      expect(rendered.log).toContain("renderer.forceContextLoss");
    });

    it("makes a new slide for a new entry, from the default view it reads", () => {
      const prepared = photo(PANORAMA);
      const view = mount({ prepared, entry: spherePhotoEntry() });
      expectCamera(DEFAULT_VIEW);
      const canvas = stage.querySelector("canvas");

      const turned: SphereAngles = { yaw: 1, pitch: -0.1, fov: 65 };
      view.show({ prepared, entry: spherePhotoEntry(turned) });
      expect(stage.querySelector("canvas")).not.toBe(canvas);
      expectCamera(turned);
      expect(rendered.peak).toBe(1);
    });

    it("disposes the slide when the media goes, and says there is none", async () => {
      const entry = photoEntry();
      const view = mount({ prepared: photo(), entry });
      view.show({ prepared: null, entry });
      expect(view.result.current).toEqual({ failure: null, made: false });
      expect(view.handleRef.current).toBeNull();
      expect(stage.children).toHaveLength(0);
      const asked = framesAsked();
      await clock.advance(200);
      expect(framesAsked()).toBe(asked);
    });
  });
});
