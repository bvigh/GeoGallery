import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import {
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
import { AUTO_TURN_RAD_PER_S, autoFlatPath, flatTransform, flatViewAt } from "@/lib/cameraPath";
import { GALLERY_SETTINGS } from "@/lib/slideshow";
import { toTransform } from "@/lib/zoom";
import type { FlatKeyframe, OrientationKeyframe, SlideshowEntry, SphereKeyframe } from "@/types";
import type { Prepared, Slide, SlideContext } from "./contracts";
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
      expect(img.className).toBe("pointer-events-none absolute inset-0 h-full w-full select-none object-contain");
      expect(img.style.transformOrigin).toBe("0 0");
      expect(img.style.transform).toBe("");
      expect(img.getAttribute("src")).toBe(PHOTO_URL);
    });

    it.each([0, 0.5, 1])("is where the automatic path of its position has it at t = %s", (t) => {
      const { img, slide } = photoSlide({ index: 3 });
      slide.frame(t, 16);
      expect(img.style.transform).toBe(expected(flatViewAt(autoFlatPath(3), t)!, { width: 4000, height: 3000 }));
    });

    it("moves through the slide: closer at one end, the whole picture at the other", () => {
      // Position 3 zooms out, position 0 in.
      const out = photoSlide({ index: 3 });
      out.slide.frame(0, 16);
      expect(out.img.style.transform).not.toBe(IDENTITY);
      out.slide.frame(1, 16);
      expect(out.img.style.transform).toBe(IDENTITY);

      const into = photoSlide({ index: 0 });
      into.slide.frame(0, 16);
      expect(into.img.style.transform).toBe(IDENTITY);
      into.slide.frame(1, 16);
      expect(into.img.style.transform).toMatch(/scale\(1\.12\)$/);
    });

    // With will-change, Chromium scaled the <img>'s raster tiles as it moved, and on some GPUs
    // their joins showed as lines across the photo (docs/slideshow.md, Step 1).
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
      const landscape = img.style.transform;
      expect(landscape).toBe(expected(closer, { width: 4000, height: 3000 }));

      size.w = 450;
      size.h = 800;
      slide.frame(1, 0);
      expect(img.style.transform).toBe(expected(closer, { width: 4000, height: 3000 }));
      expect(img.style.transform).not.toBe(landscape);
    });

    it("counts the whole stage as the picture until it knows the picture's size", () => {
      const path: FlatKeyframe[] = [{ t: 0, x: 0.25, y: 0.25, zoom: 2 }];
      const img = image(null);
      const { slide } = photoSlide({}, makeEntry("a", {}, { motion: path }), img);
      slide.frame(0, 0);
      expect(img.style.transform).toBe(expected(path[0], null));

      own(img, "naturalWidth", 3000);
      own(img, "naturalHeight", 4000);
      slide.frame(0, 0);
      expect(img.style.transform).toBe(expected(path[0], { width: 3000, height: 4000 }));
      expect(img.style.transform).not.toBe(expected(path[0], null));
    });

    it("never fails and has no look to end", () => {
      const { img, slide } = photoSlide();
      slide.frame(0.5, 16);
      const before = img.style.transform;
      slide.endLook();
      slide.frame(0.5, 16);
      expect(img.style.transform).toBe(before);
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
        expect(video.style.transform).toBe(IDENTITY);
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
      expect(video.style.transform).toBe(IDENTITY);
      // Half way in seconds: the centre half way, the zoom at its geometric middle.
      slide.frame(5, 16);
      expect(video.style.transform).toBe(expected({ x: 0.375, y: 0.625, zoom: 2 }, natural));
      expect(video.style.transform).not.toBe(IDENTITY);
      // Past its last keyframe the path holds.
      slide.frame(12, 16);
      expect(video.style.transform).toBe(expected({ x: 0.25, y: 0.75, zoom: 4 }, natural));
      expect(video.style.willChange).toBe("transform");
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
      expect(first.video.style.transform).not.toBe(IDENTITY);
      first.slide.dispose();

      const second = videoSlide(makeEntry("w", { media_type: "video" }), first.video);
      expect(first.video.style.willChange).toBe("");
      second.slide.frame(0, 0);
      expect(first.video.style.transform).toBe(IDENTITY);
    });
  });

  describe("under reduced motion", () => {
    it("leaves a photo at the identity at every time", () => {
      const { img, slide } = photoSlide({ index: 3, reducedMotion: true });
      for (const t of [0, 0.5, 1]) {
        slide.frame(t, 16);
        expect(img.style.transform).toBe(IDENTITY);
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
      expect(img.style.transform).toBe(IDENTITY);
      slide.frame(1, 16);
      expect(img.style.transform).toBe("translate(-400px, -225px) scale(2)");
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
      expect(img.style.transform).toBe(IDENTITY);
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
      const transform = img.style.transform;

      slide.dispose();
      expect(stage.childElementCount).toBe(0);
      expect(img.parentNode).toBeNull();
      expect(img.getAttribute("src")).toBe(PHOTO_URL);

      // A second call does nothing, and a frame no longer touches the element.
      slide.dispose();
      slide.frame(1, 16);
      expect(img.style.transform).toBe(transform);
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
