import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
  drawnTransform,
  fakeGL,
  pointer,
  rendered,
  renderedMesh,
  resetRendered,
  stubLayout,
  stubMediaPlayback,
  stubPointerCapture,
  wheel,
} from "@/components/viewer/viewerTestUtils";
import { maxFovFor } from "@/components/viewer/sphereMath";
import {
  AUTO_TURN_RAD_PER_S,
  autoFlatPath,
  flatTransform,
  flatViewAt,
  interpolateKeyframes,
  sphereViewAt,
  type FlatView,
  type SphereAngles,
} from "@/lib/cameraPath";
import { GALLERY_SETTINGS } from "@/lib/slideshow";
import { toTransform } from "@/lib/zoom";
import type { FlatKeyframe, OrientationKeyframe, SlideshowEntry, SphereKeyframe } from "@/types";
import type { Prepared, Slide, SlideContext, SlideEdit, StageView } from "./contracts";
import { createSlide } from "./slides";
import { makeEntry } from "./slideshowTestUtils";

// jsdom has no WebGL. The rest of three.js runs for real.
vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

const PHOTO_URL = "https://s3.example/photo.jpg";
const VIDEO_URL = "https://s3.example/clip.mp4";
const IDENTITY = "translate(0px, 0px) scale(1)";
const TEN_DEGREES = (10 * Math.PI) / 180;

let stage: HTMLDivElement;
let size: { w: number; h: number };
let unstubCapture: () => void;
let made: Slide[];

beforeEach(() => {
  resetRendered();
  size = { w: 800, h: 450 };
  stubLayout(size);
  unstubCapture = stubPointerCapture();
  stage = document.createElement("div");
  document.body.append(stage);
  made = [];
});

afterEach(() => {
  // While the layout stubs are still in place.
  for (const slide of made) slide.dispose();
  stage.remove();
  cleanup();
  vi.restoreAllMocks();
  unstubCapture();
});

function own(el: Element, name: string, value: unknown) {
  Object.defineProperty(el, name, { value, configurable: true });
}

// A loaded <img>, as the preloader hands one over. natural null: its size is not known yet.
function image(natural: { width: number; height: number } | null = { width: 4000, height: 3000 }): HTMLImageElement {
  const img = document.createElement("img");
  img.src = PHOTO_URL;
  if (natural) {
    own(img, "naturalWidth", natural.width);
    own(img, "naturalHeight", natural.height);
  }
  return img;
}

// A <video> with its metadata and a frame, as the preloader hands one over.
function videoElement({ width = 1920, height = 1080, readyState = 4 } = {}): HTMLVideoElement {
  const video = document.createElement("video");
  video.src = VIDEO_URL;
  own(video, "videoWidth", width);
  own(video, "videoHeight", height);
  own(video, "readyState", readyState);
  return video;
}

function contextOf(entry: SlideshowEntry, over: Partial<SlideContext> = {}): SlideContext {
  const type = entry.item.media_type;
  return {
    index: 0,
    count: 5,
    entry,
    settings: GALLERY_SETTINGS,
    reducedMotion: false,
    durationMs: type === "video" || type === "video_360" ? null : 5000,
    ...over,
  };
}

function make(prepared: Prepared, entry: SlideshowEntry, over: Partial<SlideContext> = {}): Slide {
  const slide = createSlide(stage, prepared, contextOf(entry, over));
  if (slide === "webgl") throw new Error("no WebGL context");
  made.push(slide);
  return slide;
}

function photoSlide(over: Partial<SlideContext> = {}, entry = makeEntry("a"), img = image()) {
  return { img, slide: make({ kind: "image", el: img }, entry, over) };
}

function videoSlide(entry = makeEntry("v", { media_type: "video" }), video = videoElement()) {
  return { video, slide: make({ kind: "video", el: video, keyframes: null }, entry) };
}

function sphereEntry(item: Partial<SlideshowEntry["item"]> = {}, motion?: SphereKeyframe[]): SlideshowEntry {
  return makeEntry("p", { media_type: "photo_360", ...item }, { motion });
}

function spherePhoto(entry = sphereEntry(), over: Partial<SlideContext> = {}) {
  const img = image({ width: 8000, height: 4000 });
  const slide = make({ kind: "image", el: img }, entry, over);
  return { img, slide, canvas: slide.layer.querySelector("canvas")! };
}

function sphereVideo(
  keyframes: readonly OrientationKeyframe[] | null,
  item: Partial<SlideshowEntry["item"]> = {},
  motion?: SphereKeyframe[],
  video = videoElement({ width: 5760, height: 2880 }),
) {
  const entry = makeEntry("s", { media_type: "video_360", ...item }, { motion });
  const slide = make({ kind: "video", el: video, keyframes }, entry);
  return { video, slide, canvas: slide.layer.querySelector("canvas")! };
}

// The view the sphere was last drawn with. On a landscape stage the camera's FOV is the view's.
function camera() {
  if (!rendered.camera) throw new Error("nothing rendered");
  const euler = new THREE.Euler().setFromQuaternion(rendered.camera.quaternion, "YXZ");
  return { yaw: euler.y, pitch: euler.x, fov: rendered.camera.fov };
}

// A finger drags the view a good way round, without changing its pitch.
function drag(canvas: Element) {
  pointer(canvas, "pointerdown", 1, 400, 200);
  pointer(canvas, "pointermove", 1, 300, 200);
  pointer(canvas, "pointerup", 1, 300, 200);
}

// Where a picture is drawn for a view on the stage as it is now (drawnTransform).
function expected(view: { x: number; y: number; zoom: number }, natural: { width: number; height: number } | null) {
  return toTransform(flatTransform(view, natural, { width: size.w, height: size.h }));
}

describe("createSlide", () => {
  describe("the layer", () => {
    it("is appended to the stage, filling it on black, at full opacity", () => {
      const { slide } = photoSlide();
      expect(stage.children).toHaveLength(1);
      expect(stage.firstElementChild).toBe(slide.layer);
      expect(slide.layer.className).toBe("absolute inset-0 bg-black");
      expect(slide.layer.style.opacity).toBe("");
    });

    it("goes on top of a slide that is on the stage already", () => {
      const first = photoSlide().slide;
      const second = photoSlide({ index: 1 }).slide;
      expect([...stage.children]).toEqual([first.layer, second.layer]);
    });

    it("says which slide it is: data-slide and a labelled group", () => {
      const { slide } = photoSlide({ index: 11, count: 85 });
      expect(slide.layer.dataset.slide).toBe("11");
      expect(slide.layer).toHaveAttribute("role", "group");
      expect(slide.layer).toHaveAttribute("aria-roledescription", "slide");
      expect(slide.layer).toHaveAttribute("aria-label", "12 of 85");
    });

    it("says how it is drawn", () => {
      expect(photoSlide().slide.kind).toBe("flat");
      expect(videoSlide().slide.kind).toBe("flat");
      expect(spherePhoto().slide.kind).toBe("sphere");
      expect(sphereVideo([]).slide.kind).toBe("sphere");
    });
  });

  describe("a flat photo", () => {
    it("shows the prepared <img> itself, filling the layer, with nothing drawn yet", () => {
      const { img, slide } = photoSlide();
      expect([...slide.layer.children]).toEqual([img]);
      // max-w-none: Tailwind's base styles hold an <img> to its box's width, which would undo the
      // larger layout of a zoomed photo.
      expect(img.className).toBe(
        "pointer-events-none absolute inset-0 h-full w-full max-w-none select-none object-contain",
      );
      expect(img.style.transformOrigin).toBe("0 0");
      expect(img.style.transform).toBe("");
      expect(img.getAttribute("src")).toBe(PHOTO_URL);
    });

    it.each([0, 0.5, 1])("is where the automatic path of its position has it at t = %s", (t) => {
      const { img, slide } = photoSlide({ index: 3 });
      slide.frame(t, 16);
      expect(drawnTransform(img)).toBe(expected(flatViewAt(autoFlatPath(3), t)!, { width: 4000, height: 3000 }));
    });

    it("moves through the slide: closer at one end, the whole picture at the other", () => {
      // Position 3 zooms out, position 0 in.
      const out = photoSlide({ index: 3 });
      out.slide.frame(0, 16);
      expect(drawnTransform(out.img)).not.toBe(IDENTITY);
      out.slide.frame(1, 16);
      expect(drawnTransform(out.img)).toBe(IDENTITY);

      const into = photoSlide({ index: 0 });
      into.slide.frame(0, 16);
      expect(drawnTransform(into.img)).toBe(IDENTITY);
      into.slide.frame(1, 16);
      expect(drawnTransform(into.img)).toMatch(/scale\(1\.12\)$/);
    });

    // Chromium draws a photo with an HDR gain map in pieces, and where the transform enlarges it
    // the joins show as dark lines across it (zoom.ts's layoutFactor).
    it("is laid out larger the closer it is, so that its transform never enlarges it", () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 1, x: 0.3, y: 0.6, zoom: 16 },
      ];
      const { img, slide } = photoSlide({}, makeEntry("a", {}, { motion: path }));
      const layouts: string[] = [];
      for (let i = 0; i <= 100; i++) {
        slide.frame(i / 100, 16);
        expect(drawnTransform(img)).toBe(expected(flatViewAt(path, i / 100)!, { width: 4000, height: 3000 }));
        expect(Number(/scale\((.+)\)$/.exec(img.style.transform)![1])).toBeLessThanOrEqual(1);
        expect(img.style.height).toBe(img.style.width);
        if (img.style.width !== layouts[layouts.length - 1]) layouts.push(img.style.width);
      }
      // A new layout only where the zoom passes a power of two, not on every frame.
      expect(layouts).toEqual(["100%", "200%", "400%", "800%", "1600%"]);
    });

    it("is laid out anew even where its transform reads the same", () => {
      // The stage's shape, so twice its size at its top left corner needs no pan: scale(1) both times.
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 1, x: 0, y: 0, zoom: 2 },
      ];
      const { img, slide } = photoSlide({}, makeEntry("a", {}, { motion: path }), image({ width: 1600, height: 900 }));
      slide.frame(0, 16);
      expect([img.style.width, img.style.transform]).toEqual(["100%", IDENTITY]);
      slide.frame(1, 16);
      expect([img.style.width, img.style.transform]).toEqual(["200%", IDENTITY]);
      slide.frame(0, 16);
      expect([img.style.width, img.style.transform]).toEqual(["100%", IDENTITY]);
    });

    // On a layer of its own it could not be laid out larger than the stage, and an HDR photo would
    // show lines (docs/slideshow.md, Step 1).
    it("never asks for a layer of its own, however it moves, and drops one left on its <img>", () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 1, x: 0.25, y: 0.75, zoom: 4 },
      ];
      const cases = [
        photoSlide({ index: 0 }),
        photoSlide({ index: 3 }),
        photoSlide({ reducedMotion: true }, makeEntry("a", {}, { motion: path })),
        photoSlide({ settings: { ...GALLERY_SETTINGS, auto_motion: false } }),
      ];
      for (const { img, slide } of cases) {
        for (const t of [0, 0.5, 1]) slide.frame(t, 16);
        expect(img.style.transform).not.toBe("");
        expect(img.style.willChange).toBe("");
      }

      const left = image();
      left.style.willChange = "transform";
      const { slide } = photoSlide({ index: 0 }, makeEntry("a"), left);
      slide.frame(0.5, 16);
      expect(left.style.willChange).toBe("");
    });

    it("writes a still's transform once, however many frames it is drawn for", () => {
      const { img, slide } = photoSlide({ settings: { ...GALLERY_SETTINGS, auto_motion: false } });
      const write = vi.spyOn(img.style, "transform", "set");
      for (const t of [0, 0.25, 0.5, 0.75, 1]) slide.frame(t, 50);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(IDENTITY);
      expect(img.style.willChange).toBe("");
    });

    it("writes a moving picture's transform only when it changed", () => {
      const { img, slide } = photoSlide();
      const write = vi.spyOn(img.style, "transform", "set");
      slide.frame(0.5, 16);
      slide.frame(0.5, 0);
      slide.frame(0.5, 0);
      expect(write).toHaveBeenCalledTimes(1);
      slide.frame(0.6, 16);
      expect(write).toHaveBeenCalledTimes(2);
    });

    it("follows the stage when its size changes, at the same time", () => {
      const { img, slide } = photoSlide({ index: 0 });
      const closer = flatViewAt(autoFlatPath(0), 1)!;
      slide.frame(1, 0);
      const landscape = drawnTransform(img);
      expect(landscape).toBe(expected(closer, { width: 4000, height: 3000 }));

      size.w = 450;
      size.h = 800;
      slide.frame(1, 0);
      expect(drawnTransform(img)).toBe(expected(closer, { width: 4000, height: 3000 }));
      expect(drawnTransform(img)).not.toBe(landscape);
    });

    it("counts the whole stage as the picture until it knows the picture's size", () => {
      const path: FlatKeyframe[] = [{ t: 0, x: 0.25, y: 0.25, zoom: 2 }];
      const img = image(null);
      const { slide } = photoSlide({}, makeEntry("a", {}, { motion: path }), img);
      slide.frame(0, 0);
      expect(drawnTransform(img)).toBe(expected(path[0], null));

      own(img, "naturalWidth", 3000);
      own(img, "naturalHeight", 4000);
      slide.frame(0, 0);
      expect(drawnTransform(img)).toBe(expected(path[0], { width: 3000, height: 4000 }));
      expect(drawnTransform(img)).not.toBe(expected(path[0], null));
    });

    it("never fails and has no look to end", () => {
      const { img, slide } = photoSlide();
      slide.frame(0.5, 16);
      const before = drawnTransform(img);
      slide.endLook();
      slide.frame(0.5, 16);
      expect(drawnTransform(img)).toBe(before);
      expect(slide.failure()).toBeNull();
    });
  });

  describe("a flat video", () => {
    it("shows the prepared <video> itself and stands still without a path: the identity at any time", () => {
      const { video, slide } = videoSlide();
      expect([...slide.layer.children]).toEqual([video]);
      expect(video.style.transformOrigin).toBe("0 0");
      for (const seconds of [0, 3.2, 9]) {
        slide.frame(seconds, 16);
        expect(drawnTransform(video)).toBe(IDENTITY);
      }
      expect(video.style.willChange).toBe("");
    });

    it("reads an entry's flat path in seconds", () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 10, x: 0.25, y: 0.75, zoom: 4 },
      ];
      const { video, slide } = videoSlide(makeEntry("v", { media_type: "video" }, { motion: path }));
      const natural = { width: 1920, height: 1080 };

      slide.frame(0, 16);
      expect(drawnTransform(video)).toBe(IDENTITY);
      // Half way in seconds: the centre half way, the zoom at its geometric middle.
      slide.frame(5, 16);
      expect(drawnTransform(video)).toBe(expected({ x: 0.375, y: 0.625, zoom: 2 }, natural));
      expect(drawnTransform(video)).not.toBe(IDENTITY);
      // Past its last keyframe the path holds.
      slide.frame(12, 16);
      expect(drawnTransform(video)).toBe(expected({ x: 0.25, y: 0.75, zoom: 4 }, natural));
      expect(video.style.willChange).toBe("transform");
      // Drawn as one picture, on a layer of its own: as large as the stage however close it is.
      expect([video.style.width, video.style.height]).toEqual(["100%", "100%"]);
    });

    it("never plays, pauses, mutes or loads the video", () => {
      const media = stubMediaPlayback();
      const { video, slide } = videoSlide();
      const muted = video.muted;
      slide.frame(0, 0);
      slide.frame(1, 16);
      slide.endLook();
      expect(media.play).not.toHaveBeenCalled();
      expect(media.pause).not.toHaveBeenCalled();
      expect(media.load).not.toHaveBeenCalled();
      expect(video.muted).toBe(muted);
      expect(video.getAttribute("src")).toBe(VIDEO_URL);
    });

    it("starts on an element an earlier slide used without that slide's styles", () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 10, x: 0.5, y: 0.5, zoom: 4 },
      ];
      const first = videoSlide(makeEntry("v", { media_type: "video" }, { motion: path }));
      first.slide.frame(10, 16);
      expect(drawnTransform(first.video)).not.toBe(IDENTITY);
      first.slide.dispose();

      const second = videoSlide(makeEntry("w", { media_type: "video" }), first.video);
      expect(first.video.style.willChange).toBe("");
      second.slide.frame(0, 0);
      expect(drawnTransform(first.video)).toBe(IDENTITY);
    });
  });

  describe("under reduced motion", () => {
    it("leaves a photo at the identity at every time", () => {
      const { img, slide } = photoSlide({ index: 3, reducedMotion: true });
      for (const t of [0, 0.5, 1]) {
        slide.frame(t, 16);
        expect(drawnTransform(img)).toBe(IDENTITY);
      }
      expect(img.style.willChange).toBe("");
    });

    it("still moves along an entry's own path", () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 1, x: 0.5, y: 0.5, zoom: 2 },
      ];
      const { img, slide } = photoSlide({ reducedMotion: true }, makeEntry("a", {}, { motion: path }));
      slide.frame(0, 16);
      expect(drawnTransform(img)).toBe(IDENTITY);
      slide.frame(1, 16);
      expect(drawnTransform(img)).toBe("translate(-400px, -225px) scale(2)");
    });
  });

  describe("a 360° photo", () => {
    it("is the texture of a sphere: the prepared <img>, uploaded with the first draw", () => {
      const { img, slide, canvas } = spherePhoto();
      // Nothing is drawn before the first frame().
      expect(rendered.count).toBe(0);
      slide.frame(0, 0);
      expect(rendered.count).toBe(1);

      const texture = renderedMesh().material.map!;
      expect(texture.image).toBe(img);
      expect(texture.version).toBeGreaterThan(0);
      expect(texture.colorSpace).toBe(THREE.SRGBColorSpace);

      // The canvas is in a mount of its own inside the layer; the <img> is only the texture's source.
      const mount = slide.layer.firstElementChild!;
      expect(slide.layer.children).toHaveLength(1);
      expect(mount.className).toBe("absolute inset-0");
      expect([...mount.children]).toEqual([canvas]);
      expect(img.isConnected).toBe(false);
      expect(img.className).toBe("");
    });

    it("uploads the photo once, not on every frame", () => {
      const { slide } = spherePhoto();
      slide.frame(0, 0);
      const texture = renderedMesh().material.map!;
      const version = texture.version;
      for (let i = 1; i <= 5; i++) slide.frame(i / 10, 16);
      expect(rendered.count).toBe(6);
      expect(texture.version).toBe(version);
    });

    it("starts on the item's default view", () => {
      const { slide } = spherePhoto(sphereEntry({ initial_yaw: 1, initial_pitch: 0.25, initial_fov: 60 }));
      slide.frame(0, 0);
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(camera().pitch).toBeCloseTo(0.25, 6);
      expect(camera().fov).toBeCloseTo(60, 9);
    });

    it("starts looking ahead at the viewers' usual field of view when the item has no default view", () => {
      const { slide } = spherePhoto();
      slide.frame(0, 0);
      expect(camera().yaw).toBeCloseTo(0, 6);
      expect(camera().pitch).toBeCloseTo(0, 6);
      expect(camera().fov).toBeCloseTo(75, 9);
    });

    it("turns ten degrees a second: 10° after a fifth of a 5 s slide", () => {
      const { slide } = spherePhoto(sphereEntry({ initial_yaw: 1, initial_pitch: 0.25, initial_fov: 60 }));
      slide.frame(0.2, 1000);
      expect(AUTO_TURN_RAD_PER_S).toBeCloseTo(TEN_DEGREES, 12);
      expect(camera().yaw).toBeCloseTo(1 - TEN_DEGREES, 6);
      expect(camera().pitch).toBeCloseTo(0.25, 6);
      expect(camera().fov).toBeCloseTo(60, 9);

      slide.frame(1, 4000);
      expect(camera().yaw).toBeCloseTo(1 - 5 * TEN_DEGREES, 6);
    });

    it("turns by the seconds of its own slide length", () => {
      const { slide } = spherePhoto(sphereEntry(), { durationMs: 20_000 });
      slide.frame(0.2, 4000);
      expect(camera().yaw).toBeCloseTo(-4 * TEN_DEGREES, 6);
    });

    it.each([
      ["under reduced motion", { reducedMotion: true }],
      ["with automatic motion off", { settings: { ...GALLERY_SETTINGS, auto_motion: false } }],
    ])("does not turn %s", (_name, over: Partial<SlideContext>) => {
      const { slide } = spherePhoto(sphereEntry({ initial_yaw: 1 }), over);
      for (const t of [0, 0.2, 1]) {
        slide.frame(t, 1000);
        expect(camera().yaw).toBeCloseTo(1, 6);
      }
    });

    it("follows an entry's own 360° path as a fraction of the slide, under reduced motion too", () => {
      const path: SphereKeyframe[] = [
        { t: 0, yaw: 0, pitch: 0, fov: 90 },
        { t: 1, yaw: 1, pitch: 0.2, fov: 50 },
      ];
      const { slide } = spherePhoto(sphereEntry({ initial_yaw: -2 }, path), { reducedMotion: true });
      slide.frame(0.5, 16);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      expect(camera().pitch).toBeCloseTo(0.1, 6);
      expect(camera().fov).toBeCloseTo(70, 9);
    });
  });

  describe("a 360° video", () => {
    const keyframes: OrientationKeyframe[] = [
      { time: 0, yaw: 0, pitch: 0, fov: 90 },
      { time: 4, yaw: 1, pitch: 0.2, fov: 50 },
    ];

    it("is the texture of a sphere and never enters the document", () => {
      const { video, slide, canvas } = sphereVideo(keyframes);
      slide.frame(0, 0);
      const texture = renderedMesh().material.map!;
      expect(texture).toBeInstanceOf(THREE.VideoTexture);
      expect(texture.image).toBe(video);
      expect(texture.colorSpace).toBe(THREE.SRGBColorSpace);
      expect(canvas).toBeInTheDocument();
      expect(video.isConnected).toBe(false);
      expect(slide.layer.querySelector("video")).toBeNull();
    });

    it("follows the item's own keyframes at the video's time", () => {
      const { slide } = sphereVideo(keyframes, { initial_yaw: -2 });
      slide.frame(0, 0);
      expect(camera().yaw).toBeCloseTo(0, 6);
      expect(camera().fov).toBeCloseTo(90, 9);

      slide.frame(2, 16);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      expect(camera().pitch).toBeCloseTo(0.1, 6);
      expect(camera().fov).toBeCloseTo(70, 9);

      // The last keyframe holds to the end of the video.
      slide.frame(9, 16);
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(camera().pitch).toBeCloseTo(0.2, 6);
      expect(camera().fov).toBeCloseTo(50, 9);
    });

    it("stays on the default view when the item has no keyframes", () => {
      const { slide } = sphereVideo([], { initial_yaw: 0.3, initial_pitch: -0.1, initial_fov: 60 });
      for (const seconds of [0, 2, 9]) {
        slide.frame(seconds, 16);
        expect(camera().yaw).toBeCloseTo(0.3, 6);
        expect(camera().pitch).toBeCloseTo(-0.1, 6);
        expect(camera().fov).toBeCloseTo(60, 9);
      }
    });

    it("follows an entry's own path rather than the item's keyframes, in seconds", () => {
      const path: SphereKeyframe[] = [
        { t: 0, yaw: -1, pitch: 0, fov: 60 },
        { t: 4, yaw: -0.5, pitch: 0, fov: 60 },
      ];
      const { slide } = sphereVideo(keyframes, {}, path);
      slide.frame(2, 16);
      expect(camera().yaw).toBeCloseTo(-0.75, 6);
      expect(camera().pitch).toBeCloseTo(0, 6);
      expect(camera().fov).toBeCloseTo(60, 9);
    });

    it("uploads the first frame once, in the first frame the video has one, and never again by itself", () => {
      const video = videoElement({ width: 5760, height: 2880, readyState: 1 });
      const { slide } = sphereVideo(keyframes, {}, undefined, video);
      slide.frame(0, 0);
      slide.frame(0, 0);
      const texture = renderedMesh().material.map!;
      expect(texture.version).toBe(0);

      own(video, "readyState", 2);
      slide.frame(0, 0);
      expect(texture.version).toBe(1);

      for (let i = 0; i < 5; i++) slide.frame(0, 0);
      expect(rendered.count).toBe(8);
      expect(texture.version).toBe(1);
    });

    it("uploads at once the frame of a video that was sought ahead and waits paused", () => {
      const { slide } = sphereVideo(keyframes);
      slide.frame(0, 0);
      expect(renderedMesh().material.map!.version).toBe(1);
    });

    it("gives the frame callback on the video up with its texture", () => {
      const video = videoElement({ width: 5760, height: 2880 });
      const request = vi.fn(() => 7);
      const cancel = vi.fn();
      Object.assign(video, { requestVideoFrameCallback: request, cancelVideoFrameCallback: cancel });
      const { slide } = sphereVideo(keyframes, {}, undefined, video);
      expect(request).toHaveBeenCalledOnce();

      slide.dispose();
      expect(cancel).toHaveBeenCalledExactlyOnceWith(7);
    });
  });

  describe("looking around", () => {
    // Along the path the view is at yaw 0.5 at 5 s, level, at the default field of view.
    const keyframes: OrientationKeyframe[] = [
      { time: 0, yaw: 0, pitch: 0, fov: 75 },
      { time: 10, yaw: 1, pitch: 0, fov: 75 },
    ];

    function draggedVideo() {
      const shown = sphereVideo(keyframes);
      shown.slide.frame(5, 0);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      drag(shown.canvas);
      const dragged = camera().yaw;
      expect(Math.abs(dragged - 0.5)).toBeGreaterThan(0.1);
      return { ...shown, dragged };
    }

    it("holds the view after a drag for five seconds of show time", () => {
      const { slide, dragged } = draggedVideo();
      slide.frame(5, 4900);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      // Also while the path moves on underneath, and to the last millisecond of the hold.
      slide.frame(6, 100);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
    });

    it("then blends back and is on the path a second later", () => {
      const { slide, dragged } = draggedVideo();
      slide.frame(5, 4900);
      // 100 ms into the blend: eased, so hardly off the held view yet.
      slide.frame(5, 200);
      expect(camera().yaw).toBeCloseTo(dragged + (0.5 - dragged) * 0.004, 6);
      expect(camera().yaw).not.toBeCloseTo(dragged, 4);
      // Half way.
      slide.frame(5, 400);
      expect(camera().yaw).toBeCloseTo((dragged + 0.5) / 2, 6);
      expect(camera().pitch).toBeCloseTo(0, 6);
      // 1000 ms after the blend began.
      slide.frame(5, 600);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      // And it follows the path from then on, with no time passing.
      slide.frame(6, 0);
      expect(camera().yaw).toBeCloseTo(0.6, 6);
    });

    it("blends towards where the path is now, not where it was", () => {
      const { slide, dragged } = draggedVideo();
      slide.frame(5, 5000);
      slide.frame(7, 500);
      expect(camera().yaw).toBeCloseTo((dragged + 0.7) / 2, 6);
      slide.frame(8, 500);
      expect(camera().yaw).toBeCloseTo(0.8, 6);
    });

    it("passes no time in a frame without show time: a paused viewer keeps the view", () => {
      const { slide, dragged } = draggedVideo();
      slide.frame(5, 4900);
      for (let i = 0; i < 200; i++) slide.frame(5, 0);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      // Still a tenth of a second of the hold left.
      slide.frame(5, 100);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      slide.frame(5, 500);
      expect(camera().yaw).toBeCloseTo((dragged + 0.5) / 2, 6);
    });

    it("starts the hold again on another drag, also in the middle of the blend", () => {
      const { slide, canvas } = draggedVideo();
      slide.frame(5, 5500);
      drag(canvas);
      const again = camera().yaw;
      slide.frame(5, 4900);
      expect(camera().yaw).toBeCloseTo(again, 6);
      slide.frame(5, 600);
      expect(camera().yaw).toBeCloseTo((again + 0.5) / 2, 6);
    });

    it("starts the blend at once on endLook(), from the view on screen", () => {
      const { slide, dragged } = draggedVideo();
      slide.frame(5, 100);
      slide.endLook();
      // The frame of the resume itself may pass no time.
      slide.frame(5, 0);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      slide.frame(5, 500);
      expect(camera().yaw).toBeCloseTo((dragged + 0.5) / 2, 6);
      slide.frame(5, 500);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
    });

    it("lets a blend on its way finish when endLook() comes again", () => {
      const { slide, dragged } = draggedVideo();
      slide.endLook();
      slide.frame(5, 500);
      slide.endLook();
      slide.frame(5, 100);
      // 600 ms into the one blend: nowhere near the view it started from.
      expect(camera().yaw).toBeCloseTo(dragged + (0.5 - dragged) * 0.744, 6);
      slide.frame(5, 400);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
    });

    it("does nothing on endLook() when nobody looked around", () => {
      const { slide } = sphereVideo(keyframes);
      slide.frame(5, 16);
      slide.endLook();
      slide.frame(5, 16);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
    });

    it("blends a zoom back to the path's field of view", () => {
      const { slide, canvas } = sphereVideo(keyframes);
      slide.frame(5, 0);
      wheel(canvas, -100);
      slide.frame(5, 4900);
      const zoomed = camera().fov;
      expect(zoomed).toBeLessThan(75);

      slide.frame(5, 600);
      expect(camera().fov).toBeCloseTo((zoomed + 75) / 2, 6);
      slide.frame(5, 500);
      expect(camera().fov).toBeCloseTo(75, 9);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
    });

    it("leaves the view where the viewer put it on a slide that nothing moves", () => {
      const { slide, canvas } = sphereVideo([]);
      slide.frame(2, 0);
      drag(canvas);
      const dragged = camera().yaw;
      expect(Math.abs(dragged)).toBeGreaterThan(0.1);
      slide.frame(3, 7000);
      slide.endLook();
      slide.frame(4, 7000);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
    });

    it("turns on from where the viewer looked, not from where the turn would have got to", () => {
      const { slide, canvas } = spherePhoto();
      slide.frame(0.2, 0);
      expect(camera().yaw).toBeCloseTo(-TEN_DEGREES, 6);
      drag(canvas);
      const dragged = camera().yaw;
      expect(Math.abs(dragged + TEN_DEGREES)).toBeGreaterThan(0.1);

      slide.frame(0.2, 4900);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      // The hold runs out 2 s into the slide: the turn starts again there, from that view.
      slide.frame(0.4, 200);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      slide.frame(0.6, 1000);
      expect(camera().yaw).toBeCloseTo(dragged - TEN_DEGREES, 6);
      slide.frame(0.8, 16);
      expect(camera().yaw).toBeCloseTo(dragged - 2 * TEN_DEGREES, 6);
      expect(camera().pitch).toBeCloseTo(0, 6);
    });

    it("keeps the zoom the viewer chose on a turn", () => {
      const { slide, canvas } = spherePhoto();
      slide.frame(0, 0);
      wheel(canvas, -100);
      const zoomed = camera().fov;
      expect(zoomed).toBeLessThan(75);
      slide.frame(0.5, 6000);
      slide.frame(1, 2500);
      expect(camera().fov).toBeCloseTo(zoomed, 6);
      expect(camera().yaw).toBeCloseTo(-2.5 * TEN_DEGREES, 6);
    });

    it("still turns under a drag while the show stands still", () => {
      const { slide, canvas } = spherePhoto();
      slide.frame(0.5, 0);
      const before = rendered.count;
      drag(canvas);
      slide.frame(0.5, 0);
      expect(rendered.count).toBe(before + 1);
      expect(Math.abs(camera().yaw + 2.5 * TEN_DEGREES)).toBeGreaterThan(0.1);
    });
  });

  describe("without WebGL", () => {
    it('says "webgl" for a 360° photo, leaves the stage empty and the <img> untouched', () => {
      fakeGL.fail = true;
      const img = image({ width: 8000, height: 4000 });
      expect(createSlide(stage, { kind: "image", el: img }, contextOf(sphereEntry()))).toBe("webgl");
      expect(stage.childElementCount).toBe(0);
      expect(rendered.live).toBe(0);
      expect(img.getAttribute("src")).toBe(PHOTO_URL);
      expect(img.isConnected).toBe(false);
      expect(img.className).toBe("");
      expect(img.getAttribute("style")).toBeNull();
    });

    it('says "webgl" for a 360° video, which is not played, paused, loaded or emptied', () => {
      fakeGL.fail = true;
      const media = stubMediaPlayback();
      const video = videoElement({ width: 5760, height: 2880 });
      const cancel = vi.fn();
      Object.assign(video, { requestVideoFrameCallback: () => 7, cancelVideoFrameCallback: cancel });
      const entry = makeEntry("s", { media_type: "video_360" });

      expect(createSlide(stage, { kind: "video", el: video, keyframes: [] }, contextOf(entry))).toBe("webgl");
      expect(stage.childElementCount).toBe(0);
      expect(media.play).not.toHaveBeenCalled();
      expect(media.pause).not.toHaveBeenCalled();
      expect(media.load).not.toHaveBeenCalled();
      expect(video.getAttribute("src")).toBe(VIDEO_URL);
      expect(video.isConnected).toBe(false);
      // The texture that was made for it is gone, with its callback on the element.
      expect(cancel).toHaveBeenCalledExactlyOnceWith(7);
    });

    it("still shows a flat photo", () => {
      fakeGL.fail = true;
      const { img, slide } = photoSlide();
      slide.frame(0, 0);
      expect(drawnTransform(img)).toBe(IDENTITY);
    });

    it("tries again for the next 360° slide", () => {
      fakeGL.fail = true;
      expect(createSlide(stage, { kind: "image", el: image() }, contextOf(sphereEntry()))).toBe("webgl");
      fakeGL.fail = false;
      expect(spherePhoto().slide.kind).toBe("sphere");
    });
  });

  describe("a lost context", () => {
    it("is the slide's failure from then on, and none before", () => {
      const { slide, canvas } = spherePhoto();
      slide.frame(0, 0);
      expect(slide.failure()).toBeNull();

      canvas.dispatchEvent(new Event("webglcontextlost"));
      expect(slide.failure()).toBe("context-lost");
      // Drawing on is harmless until the slide is taken away.
      slide.frame(0.1, 16);
      expect(slide.failure()).toBe("context-lost");
    });

    it("is not reported for the loss that dispose() causes itself", () => {
      const { slide, canvas } = spherePhoto();
      slide.dispose();
      canvas.dispatchEvent(new Event("webglcontextlost"));
      expect(slide.failure()).toBeNull();
    });
  });

  describe("dispose()", () => {
    it("takes a 360° slide's layer away and gives its context up; the <img> keeps its src", () => {
      const { img, slide } = spherePhoto();
      slide.frame(0, 0);
      const texture = renderedMesh().material.map!;
      const textureDisposed = vi.fn();
      texture.addEventListener("dispose", textureDisposed);
      expect(rendered.live).toBe(1);

      slide.dispose();
      expect(stage.childElementCount).toBe(0);
      expect(slide.layer.isConnected).toBe(false);
      expect(rendered.log).toEqual(["renderer.dispose", "renderer.forceContextLoss"]);
      expect(rendered.live).toBe(0);
      expect(textureDisposed).toHaveBeenCalledOnce();
      expect(img.getAttribute("src")).toBe(PHOTO_URL);

      // A second call does nothing, and neither does a frame.
      slide.dispose();
      slide.frame(0.5, 16);
      slide.endLook();
      expect(rendered.log).toHaveLength(2);
      expect(rendered.count).toBe(1);
      expect(textureDisposed).toHaveBeenCalledOnce();
    });

    it("leaves a 360° video as it is: not paused, not loaded, its src kept", () => {
      const media = stubMediaPlayback();
      const { video, slide } = sphereVideo([]);
      slide.frame(0, 0);
      slide.dispose();
      expect(rendered.log).toEqual(["renderer.dispose", "renderer.forceContextLoss"]);
      expect(media.pause).not.toHaveBeenCalled();
      expect(media.load).not.toHaveBeenCalled();
      expect(video.getAttribute("src")).toBe(VIDEO_URL);
    });

    it("never has two contexts when one sphere is disposed before the next is made", () => {
      spherePhoto().slide.dispose();
      spherePhoto().slide.dispose();
      expect(rendered.peak).toBe(1);
      expect(rendered.live).toBe(0);
    });

    it("takes a flat slide's layer away and the <img> out of it, with its src", () => {
      const { img, slide } = photoSlide();
      slide.frame(0.5, 16);
      const transform = drawnTransform(img);

      slide.dispose();
      expect(stage.childElementCount).toBe(0);
      expect(img.parentNode).toBeNull();
      expect(img.getAttribute("src")).toBe(PHOTO_URL);

      // A second call does nothing, and a frame no longer touches the element.
      slide.dispose();
      slide.frame(1, 16);
      expect(drawnTransform(img)).toBe(transform);
    });

    it("leaves a flat video as it is: not paused, not loaded, its src kept", () => {
      const media = stubMediaPlayback();
      const { video, slide } = videoSlide();
      slide.frame(1, 16);
      slide.dispose();
      expect(video.parentNode).toBeNull();
      expect(media.pause).not.toHaveBeenCalled();
      expect(media.load).not.toHaveBeenCalled();
      expect(video.getAttribute("src")).toBe(VIDEO_URL);
    });

    it("leaves an element in the layer of a later slide that already shows it", () => {
      const first = videoSlide();
      const second = videoSlide(makeEntry("w", { media_type: "video" }), first.video);
      first.slide.dispose();
      expect(first.video.parentNode).toBe(second.slide.layer);
      expect([...stage.children]).toEqual([second.slide.layer]);
    });

    it("removes only its own layer", () => {
      const first = photoSlide().slide;
      const second = photoSlide({ index: 1 }).slide;
      first.dispose();
      expect([...stage.children]).toEqual([second.layer]);
    });
  });
});

describe("edit (the editor)", () => {
  // The editor's stage makes its slides as for reduced motion, so nothing moves by itself.
  const EDITOR: Partial<SlideContext> = { index: 0, count: 1, reducedMotion: true };
  const NATURAL = { width: 4000, height: 3000 };
  const VIDEO_NATURAL = { width: 1920, height: 1080 };

  // A photo's path, by fractions of its slide: at 0.5 the centre is half way and the zoom 2.
  const path: FlatKeyframe[] = [
    { t: 0, x: 0.5, y: 0.5, zoom: 1 },
    { t: 1, x: 0.25, y: 0.75, zoom: 4 },
  ];
  // The same moves in a video's seconds: half way at 5 s.
  const videoPath: FlatKeyframe[] = [
    { t: 0, x: 0.5, y: 0.5, zoom: 1 },
    { t: 10, x: 0.25, y: 0.75, zoom: 4 },
  ];
  const HALF_WAY: FlatView = { x: 0.375, y: 0.625, zoom: 2 };
  // Where an author framed the picture.
  const framed: FlatView = { x: 0.6, y: 0.4, zoom: 2 };

  const spherePath: SphereKeyframe[] = [
    { t: 0, yaw: 0, pitch: 0, fov: 90 },
    { t: 1, yaw: 1, pitch: 0.2, fov: 50 },
  ];
  // A 360° video's own keyframes, and an entry's own path over them: at 2 s, yaw 0.5 and -0.75.
  const keyframes: OrientationKeyframe[] = [
    { time: 0, yaw: 0, pitch: 0, fov: 90 },
    { time: 4, yaw: 1, pitch: 0.2, fov: 50 },
  ];
  const ownPath: SphereKeyframe[] = [
    { t: 0, yaw: -1, pitch: 0, fov: 60 },
    { t: 4, yaw: -0.5, pitch: 0, fov: 60 },
  ];

  function editOf(slide: Slide): SlideEdit {
    if (!slide.edit) throw new Error("the slide has no edit API");
    return slide.edit;
  }

  // What a keyframe stored from the slide now would hold, of the kind it must be.
  function flatView(slide: Slide): FlatView {
    const seen = editOf(slide).view();
    if (seen.kind !== "flat") throw new Error(`a ${seen.kind} view`);
    return seen.view;
  }

  function sphereView(slide: Slide): SphereAngles {
    const seen = editOf(slide).view();
    if (seen.kind !== "sphere") throw new Error(`a ${seen.kind} view`);
    return seen.view;
  }

  describe("a flat slide", () => {
    it("views the whole picture without a path, and the path's view at the time last drawn", () => {
      const still = photoSlide(EDITOR).slide;
      still.frame(0.5, 0);
      expect(editOf(still).view()).toEqual({ kind: "flat", view: { x: 0.5, y: 0.5, zoom: 1 } });

      const photo = photoSlide(EDITOR, makeEntry("a", {}, { motion: path })).slide;
      photo.frame(0.5, 0);
      expect(editOf(photo).view()).toEqual({ kind: "flat", view: HALF_WAY });
      photo.frame(1, 16);
      expect(flatView(photo)).toEqual({ x: 0.25, y: 0.75, zoom: 4 });

      const video = videoSlide(makeEntry("v", { media_type: "video" }, { motion: videoPath })).slide;
      video.frame(5, 16);
      expect(flatView(video)).toEqual(HALF_WAY);
    });

    it("views the path's own view, not what this stage clamps it to", () => {
      // Zoomed 1.5×, the 4:3 photo is 900 px wide on the 800 px stage, so a centre left of 4/9 of
      // it would leave an empty edge: the photo is drawn against its left edge, as for 4/9.
      const near: FlatView = { x: 0.05, y: 0.5, zoom: 1.5 };
      const { img, slide } = photoSlide(EDITOR, makeEntry("a", {}, { motion: [{ t: 0, ...near }] }));
      slide.frame(0, 0);
      expect(drawnTransform(img)).toBe(expected({ ...near, x: 4 / 9 }, NATURAL));
      expect(drawnTransform(img)).toBe("translate(-150px, -112.5px) scale(1.5)");
      expect(flatView(slide)).toEqual(near);
    });

    it("gives a new object on every call and keeps none of the objects it is given", () => {
      const { img, slide } = photoSlide(EDITOR, makeEntry("a", {}, { motion: path }));
      const edit = editOf(slide);
      slide.frame(0.5, 0);
      const first = edit.view();
      const second = edit.view();
      expect(second).toEqual(first);
      expect(second).not.toBe(first);
      expect(second.view).not.toBe(first.view);
      flatView(slide).zoom = 9;
      expect(flatView(slide)).toEqual(HALF_WAY);

      // The whole picture of a slide without a path too, never the shared, frozen still view.
      const still = photoSlide(EDITOR).slide;
      expect(flatView(still)).not.toBe(flatView(still));
      flatView(still).zoom = 9;
      expect(flatView(still)).toEqual({ x: 0.5, y: 0.5, zoom: 1 });

      // A look is copied in and out.
      const given = { ...framed };
      edit.look({ kind: "flat", view: given });
      given.zoom = 9;
      flatView(slide).x = 0;
      expect(flatView(slide)).toEqual(framed);
      slide.frame(0.5, 0);
      expect(drawnTransform(img)).toBe(expected(framed, NATURAL));
    });

    it("draws a look on the next frame and holds it through frames without playing time", () => {
      const { img, slide } = photoSlide(EDITOR, makeEntry("a", {}, { motion: path }));
      slide.frame(0.5, 0);
      const onPath = drawnTransform(img);
      expect(onPath).toBe(expected(HALF_WAY, NATURAL));

      editOf(slide).look({ kind: "flat", view: framed });
      expect(drawnTransform(img)).toBe(onPath);
      expect(flatView(slide)).toEqual(framed);
      slide.frame(0.5, 0);
      expect(drawnTransform(img)).toBe(expected(framed, NATURAL));
      // At any time, as long as no playing time passes.
      for (const t of [0, 0.25, 1]) {
        slide.frame(t, 0);
        expect(drawnTransform(img)).toBe(expected(framed, NATURAL));
      }
      expect(flatView(slide)).toEqual(framed);
    });

    it.each<[string, (slide: Slide) => void]>([
      ["release()", (slide) => editOf(slide).release()],
      ["setPath()", (slide) => editOf(slide).setPath(path, null)],
      ["endLook()", (slide) => slide.endLook()],
      ["a frame with playing time", (slide) => slide.frame(0.5, 16)],
    ])("ends a look on %s: the path is drawn again", (_name, end) => {
      const { img, slide } = photoSlide(EDITOR, makeEntry("a", {}, { motion: path }));
      editOf(slide).look({ kind: "flat", view: framed });
      slide.frame(0.5, 0);
      expect(drawnTransform(img)).toBe(expected(framed, NATURAL));

      end(slide);
      expect(flatView(slide)).toEqual(HALF_WAY);
      slide.frame(0.5, 0);
      expect(drawnTransform(img)).toBe(expected(HALF_WAY, NATURAL));
    });

    it("draws the path in the frame with playing time itself, not the look that frame ends", () => {
      const { img, slide } = photoSlide(EDITOR, makeEntry("a", {}, { motion: path }));
      editOf(slide).look({ kind: "flat", view: framed });
      slide.frame(0.25, 0);
      expect(drawnTransform(img)).toBe(expected(framed, NATURAL));

      // Playing starts: its first frame is on the path, never one frame more of the look.
      slide.frame(0.5, 16);
      expect(drawnTransform(img)).toBe(expected(HALF_WAY, NATURAL));
    });

    it("ignores a look of the other kind, also while it holds one", () => {
      const { img, slide } = photoSlide(EDITOR, makeEntry("a", {}, { motion: path }));
      const edit = editOf(slide);
      slide.frame(0.5, 0);
      edit.look({ kind: "sphere", view: { yaw: 1, pitch: 0.2, fov: 60 } });
      slide.frame(0.5, 0);
      expect(drawnTransform(img)).toBe(expected(HALF_WAY, NATURAL));
      expect(flatView(slide)).toEqual(HALF_WAY);

      edit.look({ kind: "flat", view: framed });
      edit.look({ kind: "sphere", view: { yaw: 1, pitch: 0.2, fov: 60 } });
      slide.frame(0.5, 0);
      expect(drawnTransform(img)).toBe(expected(framed, NATURAL));
      expect(flatView(slide)).toEqual(framed);
    });

    it("follows a new path from the next frame on, with the same element in the same layer", () => {
      const { video, slide } = videoSlide();
      const edit = editOf(slide);
      const layer = slide.layer;
      slide.frame(5, 0);
      expect(drawnTransform(video)).toBe(IDENTITY);

      edit.setPath(videoPath, null);
      expect(drawnTransform(video)).toBe(IDENTITY);
      expect(flatView(slide)).toEqual(HALF_WAY);
      slide.frame(5, 0);
      expect(drawnTransform(video)).toBe(expected(HALF_WAY, VIDEO_NATURAL));
      expect([...stage.children]).toEqual([layer]);
      expect([...layer.children]).toEqual([video]);

      // A path of the other kind counts as none, as null does: the whole picture again.
      edit.setPath(spherePath, null);
      slide.frame(5, 0);
      expect(drawnTransform(video)).toBe(IDENTITY);
      expect(flatView(slide)).toEqual({ x: 0.5, y: 0.5, zoom: 1 });
      edit.setPath(videoPath, keyframes);
      slide.frame(5, 0);
      expect(drawnTransform(video)).toBe(expected(HALF_WAY, VIDEO_NATURAL));
      edit.setPath(null, keyframes);
      slide.frame(5, 0);
      expect(drawnTransform(video)).toBe(IDENTITY);
    });

    it("gives a video a layer of its own only while a path of two keyframes or more moves it", () => {
      const { video, slide } = videoSlide();
      const edit = editOf(slide);
      expect(video.style.willChange).toBe("");
      edit.setPath(videoPath, null);
      expect(video.style.willChange).toBe("transform");
      edit.setPath(videoPath.slice(0, 1), null);
      expect(video.style.willChange).toBe("");
      edit.setPath(videoPath, null);
      edit.setPath(null, null);
      expect(video.style.willChange).toBe("");
      edit.setPath(videoPath, null);
      edit.setPath(spherePath, null);
      expect(video.style.willChange).toBe("");
    });

    // The joins between a photo's raster tiles showed as lines (docs/slideshow.md, Step 1).
    it("never gives a photo a layer of its own, whatever path it is given", () => {
      const { img, slide } = photoSlide(EDITOR);
      for (const next of [path, path.slice(0, 1), null]) {
        editOf(slide).setPath(next, null);
        slide.frame(0.5, 0);
        expect(img.style.willChange).toBe("");
      }
    });

    it.each<[string, (motion?: FlatKeyframe[]) => { el: HTMLElement; slide: Slide }, FlatKeyframe[], number[]]>([
      [
        "a photo, by fractions of its slide",
        (motion) => {
          const { img, slide } = photoSlide({}, makeEntry("a", {}, { motion }));
          return { el: img, slide };
        },
        path,
        [0, 0.25, 0.5, 0.75, 1],
      ],
      [
        "a video, by its seconds",
        (motion) => {
          const { video, slide } = videoSlide(makeEntry("v", { media_type: "video" }, { motion }));
          return { el: video, slide };
        },
        videoPath,
        [0, 2.5, 5, 7.5, 10, 12],
      ],
    ])("draws %s alike whether it was made with a path or given it", (_name, show, motion, times) => {
      const made = show(motion);
      // A photo made without a path is on its automatic motion until it is given one.
      const given = show();
      editOf(given.slide).setPath(motion, null);
      for (const t of times) {
        made.slide.frame(t, 16);
        given.slide.frame(t, 16);
        expect(drawnTransform(given.el)).toBe(drawnTransform(made.el));
      }
      expect(drawnTransform(made.el)).not.toBe(IDENTITY);
      expect(given.el.style.willChange).toBe(made.el.style.willChange);
    });

    it("leaves its element to the slide that shows it next once disposed", () => {
      const first = videoSlide();
      first.slide.dispose();
      const second = videoSlide(makeEntry("w", { media_type: "video" }, { motion: videoPath }), first.video);
      second.slide.frame(5, 16);
      const transform = drawnTransform(first.video);

      const edit = editOf(first.slide);
      edit.setPath(null, null);
      edit.look({ kind: "flat", view: framed });
      first.slide.frame(5, 0);
      expect(first.video.style.willChange).toBe("transform");
      expect(drawnTransform(first.video)).toBe(transform);
    });
  });

  describe("a 360° slide", () => {
    it("views where the path has the view at the time last drawn, a new object every time", () => {
      const { slide } = spherePhoto(sphereEntry({}, spherePath), EDITOR);
      slide.frame(0.5, 0);
      expect(editOf(slide).view()).toEqual({ kind: "sphere", view: sphereViewAt(spherePath, 0.5) });
      expect(editOf(slide).view().view).not.toBe(editOf(slide).view().view);
      sphereView(slide).yaw = 3;
      slide.frame(1, 16);
      expect(sphereView(slide)).toEqual({ yaw: 1, pitch: 0.2, fov: 50 });
    });

    it("views a path's view as the path holds it, where the camera shows it otherwise", () => {
      // A stage taller than wide: the camera shows at most about 92° across it.
      size.w = 300;
      size.h = 800;
      const held: SphereKeyframe = { t: 0, yaw: 3.5, pitch: 0.2, fov: 110 };
      const { slide } = spherePhoto(sphereEntry({}, [held]), EDITOR);
      slide.frame(0, 0);
      // As stored, so a keyframe stored from it without a drag changes nothing.
      expect(sphereView(slide)).toEqual({ yaw: 3.5, pitch: 0.2, fov: 110 });

      // A look at that view is read as drawn: the yaw within ±π, the field of view the stage shows.
      editOf(slide).look({ kind: "sphere", view: { yaw: 3.5, pitch: 0.2, fov: 110 } });
      const drawn = sphereView(slide);
      expect(drawn.yaw).toBeCloseTo(3.5 - 2 * Math.PI, 6);
      expect(drawn.pitch).toBeCloseTo(0.2, 6);
      expect(drawn.fov).toBeCloseTo(maxFovFor(300 / 800), 6);
      expect(drawn.fov).toBeLessThan(100);
    });

    it("views the camera on screen while a drag's look holds", () => {
      const { slide, canvas } = spherePhoto(sphereEntry({}, spherePath), EDITOR);
      slide.frame(0.5, 0);
      drag(canvas);
      const dragged = camera();
      expect(Math.abs(dragged.yaw - 0.5)).toBeGreaterThan(0.1);
      const seen = sphereView(slide);
      expect(seen.yaw).toBeCloseTo(dragged.yaw, 9);
      expect(seen.pitch).toBeCloseTo(dragged.pitch, 9);
      expect(seen.fov).toBeCloseTo(dragged.fov, 9);
    });

    it("turns the camera at once on look(), holds it without playing time, and blends back as after a drag", () => {
      const { slide } = spherePhoto(sphereEntry({}, [{ t: 0, yaw: 0.5, pitch: 0, fov: 75 }]), EDITOR);
      slide.frame(0, 0);
      editOf(slide).look({ kind: "sphere", view: { yaw: 1, pitch: 0, fov: 60 } });
      // Before any frame draws it.
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(camera().fov).toBeCloseTo(60, 9);
      for (let i = 0; i < 100; i++) slide.frame(0.5, 0);
      expect(camera().yaw).toBeCloseTo(1, 6);

      // Five seconds of playing time hold it, and the path takes it back over the next second.
      slide.frame(0.5, 5000);
      expect(camera().yaw).toBeCloseTo(1, 6);
      slide.frame(0.5, 500);
      expect(camera().yaw).toBeCloseTo(0.75, 6);
      expect(camera().fov).toBeCloseTo(67.5, 6);
      // Half way back, the view is what is on screen.
      expect(sphereView(slide).yaw).toBeCloseTo(0.75, 6);
      slide.frame(0.5, 500);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      expect(camera().fov).toBeCloseTo(75, 9);
      expect(sphereView(slide)).toEqual({ yaw: 0.5, pitch: 0, fov: 75 });
    });

    it("holds again on a look() in the middle of the blend back, and blends back from that look", () => {
      const { slide } = spherePhoto(sphereEntry({}, [{ t: 0, yaw: 0.5, pitch: 0, fov: 75 }]), EDITOR);
      const edit = editOf(slide);
      slide.frame(0, 0);
      edit.look({ kind: "sphere", view: { yaw: 1, pitch: 0, fov: 60 } });
      slide.frame(0, 5000);
      slide.frame(0, 500);
      expect(camera().yaw).toBeCloseTo(0.75, 6);

      edit.look({ kind: "sphere", view: { yaw: -0.5, pitch: 0, fov: 60 } });
      expect(camera().yaw).toBeCloseTo(-0.5, 6);
      // A whole hold again, though more than one has passed since the first look.
      slide.frame(0, 4900);
      expect(camera().yaw).toBeCloseTo(-0.5, 6);
      // Then a blend from this look, not from where the first blend began.
      slide.frame(0, 600);
      expect(camera().yaw).toBeCloseTo(0, 6);
      expect(camera().fov).toBeCloseTo(67.5, 6);
      slide.frame(0, 500);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      expect(camera().fov).toBeCloseTo(75, 9);
    });

    it.each<[string, (edit: SlideEdit) => void]>([
      ["release()", (edit) => edit.release()],
      ["setPath()", (edit) => edit.setPath(spherePath, null)],
    ])("ends a look at once on %s: the next frame is on the path, with no blend", (_name, end) => {
      const { slide, canvas } = spherePhoto(sphereEntry({}, spherePath), EDITOR);
      const edit = editOf(slide);
      slide.frame(0.5, 0);
      edit.look({ kind: "sphere", view: { yaw: 2, pitch: 0.3, fov: 60 } });
      slide.frame(0.5, 0);

      end(edit);
      // The camera is turned back by the next frame; the view is the path's at once.
      expect(camera().yaw).toBeCloseTo(2, 6);
      expect(sphereView(slide)).toEqual(sphereViewAt(spherePath, 0.5));
      slide.frame(0.5, 0);
      const onPath = sphereViewAt(spherePath, 0.5)!;
      expect(camera().yaw).toBeCloseTo(onPath.yaw, 6);
      expect(camera().pitch).toBeCloseTo(onPath.pitch, 6);
      expect(camera().fov).toBeCloseTo(onPath.fov, 9);

      // A drag's look ends the same way.
      drag(canvas);
      slide.frame(0.5, 0);
      expect(Math.abs(camera().yaw - onPath.yaw)).toBeGreaterThan(0.1);
      end(edit);
      slide.frame(0.5, 0);
      expect(camera().yaw).toBeCloseTo(onPath.yaw, 6);
    });

    it.each<[string, StageView]>([
      ["of the other kind", { kind: "flat", view: framed }],
      ["whose yaw is not a number", { kind: "sphere", view: { yaw: NaN, pitch: 0.3, fov: 60 } }],
      ["whose pitch is infinite", { kind: "sphere", view: { yaw: 2, pitch: Infinity, fov: 60 } }],
      ["whose yaw is minus infinity", { kind: "sphere", view: { yaw: -Infinity, pitch: 0.3, fov: 60 } }],
      ["whose field of view is not a number", { kind: "sphere", view: { yaw: 2, pitch: 0.3, fov: NaN } }],
    ])("ignores a look %s: it turns, holds and takes nothing", (_name, look) => {
      const { slide } = spherePhoto(sphereEntry({}, spherePath), EDITOR);
      slide.frame(0.5, 0);
      const before = camera();
      editOf(slide).look(look);
      expect(camera()).toEqual(before);
      // Nothing holds the view: it goes on along the path, though no playing time passes.
      slide.frame(1, 0);
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(camera().fov).toBeCloseTo(50, 9);
      expect(sphereView(slide)).toEqual({ yaw: 1, pitch: 0.2, fov: 50 });
      slide.dispose();

      // Nor does it make a show's slide the editor's: a view dragged where nothing moves it stays.
      const shown = spherePhoto(sphereEntry({ initial_yaw: 1 }), EDITOR);
      shown.slide.frame(0, 0);
      editOf(shown.slide).look(look);
      drag(shown.canvas);
      const dragged = camera().yaw;
      expect(Math.abs(dragged - 1)).toBeGreaterThan(0.1);
      shown.slide.frame(0.5, 7000);
      shown.slide.frame(1, 16);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
    });

    it("takes a 360° photo back to its default view without a path; the show's slide keeps a dragged view", () => {
      // The show's slide, which no edit call holds: nothing moves it, so a drag stays.
      const shown = spherePhoto(sphereEntry({ initial_yaw: 1 }), EDITOR);
      shown.slide.frame(0, 0);
      drag(shown.canvas);
      const dragged = camera().yaw;
      expect(Math.abs(dragged - 1)).toBeGreaterThan(0.1);
      shown.slide.frame(0.5, 7000);
      shown.slide.endLook();
      shown.slide.frame(1, 7000);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      // Reading its view is no edit: it still stays.
      expect(sphereView(shown.slide).yaw).toBeCloseTo(dragged, 9);
      shown.slide.frame(1, 16);
      expect(camera().yaw).toBeCloseTo(dragged, 6);
      shown.slide.dispose();

      // The editor's: a cleared path takes the view to the item's default view.
      const item = { initial_yaw: 1, initial_pitch: 0.25, initial_fov: 60 };
      const edited = spherePhoto(sphereEntry(item, spherePath), EDITOR);
      edited.slide.frame(0.5, 0);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      editOf(edited.slide).setPath(null, null);
      expect(sphereView(edited.slide)).toEqual({ yaw: 1, pitch: 0.25, fov: 60 });
      // A copy: changing it moves neither the next view nor what is drawn.
      sphereView(edited.slide).yaw = 3;
      expect(sphereView(edited.slide)).toEqual({ yaw: 1, pitch: 0.25, fov: 60 });
      edited.slide.frame(0.5, 0);
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(camera().pitch).toBeCloseTo(0.25, 6);
      expect(camera().fov).toBeCloseTo(60, 9);
      // And a drag released there goes back to it.
      drag(edited.canvas);
      edited.slide.frame(0.5, 0);
      expect(Math.abs(camera().yaw - 1)).toBeGreaterThan(0.1);
      editOf(edited.slide).release();
      edited.slide.frame(0.5, 0);
      expect(camera().yaw).toBeCloseTo(1, 6);
    });

    it.each<[string, (slide: Slide, canvas: Element) => void]>([
      [
        "look(), once its hold is over",
        (slide) => {
          editOf(slide).look({ kind: "sphere", view: { yaw: 2, pitch: 0, fov: 60 } });
          slide.frame(0.5, 5000);
          expect(camera().yaw).toBeCloseTo(2, 6);
          slide.frame(0.5, 1000);
        },
      ],
      [
        "release(), after a drag",
        (slide, canvas) => {
          drag(canvas);
          slide.frame(0.5, 0);
          expect(Math.abs(camera().yaw - 1)).toBeGreaterThan(0.1);
          editOf(slide).release();
          slide.frame(0.5, 0);
        },
      ],
    ])("holds a slide that nothing moves for the editor from its first %s: back on the item's default view", (_name, act) => {
      const { slide, canvas } = spherePhoto(sphereEntry({ initial_yaw: 1, initial_pitch: 0.25 }), EDITOR);
      slide.frame(0, 0);
      act(slide, canvas);
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(camera().pitch).toBeCloseTo(0.25, 6);
      expect(camera().fov).toBeCloseTo(75, 9);
      expect(sphereView(slide)).toEqual({ yaw: 1, pitch: 0.25, fov: 75 });
    });

    it("never follows keyframes given to a 360° photo: an item's own keyframes are a video's", () => {
      const { slide } = spherePhoto(sphereEntry({ initial_yaw: -2 }), EDITOR);
      editOf(slide).setPath(null, keyframes);
      for (const t of [0, 0.5, 1]) {
        slide.frame(t, 0);
        expect(camera().yaw).toBeCloseTo(-2, 6);
      }
      expect(sphereView(slide)).toEqual({ yaw: -2, pitch: 0, fov: 75 });
    });

    it("counts a flat path as none: a 360° photo's default view, a 360° video's own keyframes", () => {
      const photo = spherePhoto(sphereEntry({ initial_yaw: 1 }, spherePath), EDITOR).slide;
      editOf(photo).setPath(path, null);
      photo.frame(0.5, 0);
      expect(camera().yaw).toBeCloseTo(1, 6);
      expect(sphereView(photo)).toEqual({ yaw: 1, pitch: 0, fov: 75 });

      const video = sphereVideo(null, {}, ownPath).slide;
      editOf(video).setPath(videoPath, keyframes);
      video.frame(2, 0);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      expect(sphereView(video)).toEqual(interpolateKeyframes(keyframes, 2));
    });

    it("follows a 360° video's own keyframes given with setPath(), and a path of its own rather than them", () => {
      const { slide } = sphereVideo(null, { initial_yaw: -2 });
      const edit = editOf(slide);
      slide.frame(2, 0);
      expect(camera().yaw).toBeCloseTo(-2, 6);

      edit.setPath(null, keyframes);
      slide.frame(2, 0);
      expect(camera().yaw).toBeCloseTo(0.5, 6);
      expect(camera().pitch).toBeCloseTo(0.1, 6);
      expect(camera().fov).toBeCloseTo(70, 9);
      expect(sphereView(slide)).toEqual(interpolateKeyframes(keyframes, 2));

      edit.setPath(ownPath, keyframes);
      slide.frame(2, 0);
      expect(camera().yaw).toBeCloseTo(-0.75, 6);
      expect(camera().fov).toBeCloseTo(60, 9);

      // Without keyframes of either kind: the item's default view.
      for (const none of [[], null]) {
        edit.setPath(null, keyframes);
        slide.frame(2, 0);
        edit.setPath(null, none);
        slide.frame(2, 0);
        expect(camera().yaw).toBeCloseTo(-2, 6);
        expect(sphereView(slide)).toEqual({ yaw: -2, pitch: 0, fov: 75 });
      }
    });

    it.each<[string, () => { made: Slide; given: Slide }, number[]]>([
      [
        "a 360° photo along a path, by fractions of its slide",
        () => {
          const made = spherePhoto(sphereEntry({ initial_yaw: 2 }, spherePath)).slide;
          // Made without a path, it turns by itself until it is given one.
          const given = spherePhoto(sphereEntry({ initial_yaw: 2 })).slide;
          editOf(given).setPath(spherePath, null);
          return { made, given };
        },
        [0, 0.25, 0.5, 0.75, 1],
      ],
      [
        "a 360° video along a path of its own, not the item's keyframes",
        () => {
          const made = sphereVideo(keyframes, {}, ownPath).slide;
          const given = sphereVideo(keyframes).slide;
          editOf(given).setPath(ownPath, keyframes);
          return { made, given };
        },
        [0, 1, 2, 3, 4, 6],
      ],
      [
        "a 360° video along the item's own keyframes",
        () => {
          const made = sphereVideo(keyframes).slide;
          const given = sphereVideo(null).slide;
          editOf(given).setPath(null, keyframes);
          return { made, given };
        },
        [0, 1, 2, 3, 4, 6],
      ],
      [
        "a 360° video whose path is cleared, back on the item's own keyframes",
        () => {
          const made = sphereVideo(keyframes).slide;
          const given = sphereVideo(null, {}, ownPath).slide;
          editOf(given).setPath(null, keyframes);
          return { made, given };
        },
        [0, 1, 2, 3, 4, 6],
      ],
      [
        "a 360° photo turning by itself",
        () => {
          const made = spherePhoto(sphereEntry({ initial_yaw: 2 })).slide;
          const given = spherePhoto(sphereEntry({ initial_yaw: 2 }, spherePath)).slide;
          editOf(given).setPath(null, null);
          return { made, given };
        },
        [0, 0.25, 0.5, 0.75, 1],
      ],
      [
        "a 360° photo with automatic motion off, still on its default view",
        () => {
          const settings = { ...GALLERY_SETTINGS, auto_motion: false };
          const made = spherePhoto(sphereEntry({ initial_yaw: 2 }), { settings }).slide;
          const given = spherePhoto(sphereEntry({ initial_yaw: 2 }, spherePath), { settings }).slide;
          editOf(given).setPath(null, null);
          return { made, given };
        },
        [0, 0.25, 0.5, 0.75, 1],
      ],
    ])("draws %s alike whether it was made with it or given it", (_name, pair, times) => {
      const { made, given } = pair();
      for (const t of times) {
        made.frame(t, 16);
        const first = camera();
        given.frame(t, 16);
        const second = camera();
        expect(second.yaw).toBeCloseTo(first.yaw, 9);
        expect(second.pitch).toBeCloseTo(first.pitch, 9);
        expect(second.fov).toBeCloseTo(first.fov, 9);
      }
    });

    it("turns again from the item's default view once its path is cleared, as a new slide would", () => {
      const made = spherePhoto(sphereEntry({ initial_yaw: 2 })).slide;
      const given = spherePhoto(sphereEntry({ initial_yaw: 2 }, spherePath));
      const edit = editOf(given.slide);
      // Turning, then looked around until the hold ran out: the turn went on from the view left.
      edit.setPath(null, null);
      given.slide.frame(0.2, 16);
      drag(given.canvas);
      given.slide.frame(0.4, 7000);
      edit.setPath(spherePath, null);
      given.slide.frame(0.5, 16);

      edit.setPath(null, null);
      for (const t of [0.5, 0.75, 1]) {
        made.frame(t, 16);
        const first = camera().yaw;
        given.slide.frame(t, 16);
        expect(camera().yaw).toBeCloseTo(first, 9);
      }
      expect(camera().yaw).toBeCloseTo(2 - 5 * TEN_DEGREES, 6);
    });

    it("keeps its one WebGL context, canvas and texture through looks and new paths", () => {
      const { slide, canvas } = sphereVideo(keyframes);
      slide.frame(0, 0);
      const texture = renderedMesh().material.map;
      const edit = editOf(slide);
      edit.setPath(ownPath, keyframes);
      slide.frame(1, 16);
      edit.look({ kind: "sphere", view: { yaw: 1, pitch: 0, fov: 60 } });
      slide.frame(1, 0);
      edit.release();
      edit.setPath(null, null);
      slide.frame(2, 16);
      edit.setPath(null, keyframes);
      slide.frame(3, 16);

      expect(rendered.peak).toBe(1);
      expect(rendered.live).toBe(1);
      expect(rendered.log).toEqual([]);
      expect([...stage.children]).toEqual([slide.layer]);
      expect(slide.layer.querySelectorAll("canvas")).toHaveLength(1);
      expect(slide.layer.querySelector("canvas")).toBe(canvas);
      expect(renderedMesh().material.map).toBe(texture);
    });

    it("turns no camera once disposed", () => {
      const { slide } = spherePhoto(sphereEntry({}, spherePath), EDITOR);
      slide.frame(0.5, 0);
      const before = camera();
      slide.dispose();
      editOf(slide).look({ kind: "sphere", view: { yaw: 2, pitch: 0.5, fov: 40 } });
      editOf(slide).setPath(null, null);
      slide.frame(0.5, 0);
      expect(camera()).toEqual(before);
    });
  });
});
