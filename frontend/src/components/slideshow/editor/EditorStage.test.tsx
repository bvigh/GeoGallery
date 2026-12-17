import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { SetStateAction } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { api } from "@/api/client";
import type { SlideshowPlayerProps } from "@/components/slideshow/SlideshowPlayer";
import {
  catchMedia,
  loadVideo,
  setVideoTime,
  settle,
  showClock,
  stubImages,
  stubVideos,
} from "@/components/slideshow/slideshowTestUtils";
import {
  drawnTransform,
  fakeGL,
  pointer,
  rendered,
  renderedMesh,
  resetRendered,
  stubLayout,
  stubPointerCapture,
  withVideoSound,
} from "@/components/viewer/viewerTestUtils";
import { flatTransform, flatViewAt, sphereViewAt, STILL_FLAT, type FlatView } from "@/lib/cameraPath";
import { docOfShow, type EditorEntry } from "@/lib/slideshowEdit";
import { toTransform, type Size } from "@/lib/zoom";
import type {
  CameraPath,
  FlatKeyframe,
  MediaUrls,
  OrientationKeyframe,
  SavedSlideshow,
  SavedSlideshowEntry,
  SlideshowSettings,
  SphereKeyframe,
} from "@/types";
import { EditorStage, type UrlCache, type VideoControls } from "./EditorStage";
import { FLAT_FRAME_HINT, PAUSE_TO_FRAME, SPHERE_FRAME_HINT } from "./editorText";
import {
  dragAt,
  makeItem,
  makeSavedEntry,
  makeShow,
  restoreLayout,
  restoreSizedLayout,
  stubSizedLayout,
  stubStripLayout,
  VIEWER,
} from "./editorTestUtils";
import type { ItemKeyframes, PathStage } from "./pathStage";
import { SlideshowEditor } from "./SlideshowEditor";
import { SPHERE_STAGE } from "./stage";

// The editor's stage: the active entry drawn through the player's own slide in a frame of the
// preview's shape, with its playhead and the camera path's row under it. three.js runs on a
// renderer that only records (jsdom has no WebGL), images load by themselves and videos report
// what a test makes them report. jsdom has no layout either: the 360° tests give every element one
// size (stubLayout), and the flat ones size the frame from its box as a browser would
// (stubSizedLayout), so that what the slide writes depends on the preview's shape.

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    SLIDESHOW_STALE: actual.SLIDESHOW_STALE,
    SLIDESHOW_ITEMS_CHANGED: actual.SLIDESHOW_ITEMS_CHANGED,
    api: {
      getMediaUrls: vi.fn(),
      getKeyframes: vi.fn(),
      getSlideshow: vi.fn(),
      saveSlideshow: vi.fn(),
      listMediaPage: vi.fn(),
    },
  };
});

vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

// The player over the editor, as a stand-in that draws nothing: only the stage makes contexts.
vi.mock("@/components/slideshow/SlideshowPlayer", () => ({
  SlideshowPlayer: (props: SlideshowPlayerProps) => (
    <div role="dialog" aria-label="The show">
      <button type="button" onClick={() => props.onClose(0)}>
        Close the show
      </button>
    </div>
  ),
}));

const mockApi = vi.mocked(api);

const mediaUrl = (id: string) => `https://s3.test/media/${id}`;
const previewUrl = (id: string) => `https://s3.test/preview/${id}.jpg`;

const KEYFRAMES: OrientationKeyframe[] = [
  { time: 0, yaw: 0.4, pitch: 0.1, fov: 60 },
  { time: 10, yaw: 1.4, pitch: 0.1, fov: 60 },
];

const PATH: SphereKeyframe[] = [
  { t: 0, yaw: 0.5, pitch: -0.1, fov: 50 },
  { t: 1, yaw: 2, pitch: 0, fov: 90 },
];

// A flat path from a close look left of the middle to a closer one right of it, and another.
const FLAT_PATH: FlatKeyframe[] = [
  { t: 0, x: 0.3, y: 0.4, zoom: 2 },
  { t: 1, x: 0.7, y: 0.6, zoom: 3 },
];
const OTHER_FLAT_PATH: FlatKeyframe[] = [
  { t: 0, x: 0.2, y: 0.25, zoom: 4 },
  { t: 1, x: 0.8, y: 0.75, zoom: 2 },
];

const SETTINGS: SlideshowSettings = { photo_s: 5, transition: "fade", auto_motion: true, video_sound: true, trail: true };

// The size stubImages gives every picture.
const PHOTO_SIZE: Size = { width: 4000, height: 3000 };

function sphereEntry(
  id: string,
  type: "photo_360" | "video_360",
  view: { yaw?: number; pitch?: number; fov?: number } = {},
  fields: Partial<SavedSlideshowEntry> = {},
): SavedSlideshowEntry {
  const item = {
    ...makeItem(id, { type, length: type === "video_360" ? 20 : null }),
    initial_yaw: view.yaw ?? null,
    initial_pitch: view.pitch ?? null,
    initial_fov: view.fov ?? null,
  };
  return makeSavedEntry(item, fields);
}

function flatEntry(id: string, type: "photo" | "video" = "photo", fields: Partial<SavedSlideshowEntry> = {}): SavedSlideshowEntry {
  return makeSavedEntry(makeItem(id, { type, length: type === "video" ? 20 : null }), fields);
}

// The entries as the editor holds them.
function editorEntries(...saved: SavedSlideshowEntry[]): EditorEntry[] {
  return [...docOfShow(makeShow(saved)).entries];
}

// What the editor's useItemKeyframes gives once a 360° video's own keyframes are in: one array on
// every render, as the hook gives it. Nothing for any other item.
function readyKeyframes(entry: EditorEntry | null): ItemKeyframes {
  return entry?.item.media_type === "video_360"
    ? { status: "ready", mediaId: entry.media_id, keyframes: KEYFRAMES }
    : { status: "none" };
}

// The frame the entry is drawn in, named for its item.
const frameOf = (name: string) => screen.getByRole("group", { name });

// Where the flat slide draws this view in this frame, for a picture of this size (drawnTransform).
function transformIn(frame: HTMLElement, view: Readonly<FlatView>, natural: Size = PHOTO_SIZE): string {
  return toTransform(flatTransform(view, natural, { width: frame.clientWidth, height: frame.clientHeight }));
}

// The view the sphere was last drawn with: yaw and pitch in radians, the camera's FOV in degrees
// (on a landscape stage the view's own).
function drawnView() {
  const camera = rendered.camera;
  if (!camera) throw new Error("nothing rendered");
  const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
  return { yaw: euler.y, pitch: euler.x, fov: camera.fov };
}

function texture(): THREE.Texture {
  return renderedMesh().material.map!;
}

function textureVideo(): HTMLVideoElement {
  const image = texture().image as unknown;
  if (!(image instanceof HTMLVideoElement)) throw new Error("the sphere shows no video");
  return image;
}

const canvas = () => document.querySelector("canvas")!;
const alertText = () => screen.queryByRole("alert")?.textContent ?? null;

// The preview's shape, from the camera path's row.
function previewOn(label: "Your screen" | "16:9" | "4:3" | "9:16") {
  fireEvent.click(screen.getByRole("radio", { name: label }));
}

interface StageProps {
  entry: EditorEntry | null;
  hidden?: boolean;
  // By default what the editor gives once the keyframes are in (readyKeyframes).
  itemKeyframes?: ItemKeyframes;
  settings?: SlideshowSettings;
  // By default the one cache the editor keeps for its whole session.
  urlCache?: UrlCache;
}

function renderStage(first: StageProps, o: { startMuted?: boolean } = {}) {
  const controlsRef: { current: VideoControls | null } = { current: null };
  const onClip = vi.fn();
  const onMotion = vi.fn<(key: string, motion: CameraPath | null) => void>();
  const announce = vi.fn<(text: string) => void>();
  // The stage the editor holds, as the stage's reports leave it.
  let reported: PathStage | null = null;
  const onPathStage = vi.fn((next: SetStateAction<PathStage | null>) => {
    reported = typeof next === "function" ? next(reported) : next;
  });
  const urlCache: UrlCache = new Map();
  const stage = (p: StageProps) => (
    <EditorStage
      entry={p.entry}
      hidden={p.hidden ?? false}
      urlCache={p.urlCache ?? urlCache}
      controlsRef={controlsRef}
      onClip={onClip}
      timeZone="UTC"
      emptyText="No entries"
      settings={p.settings ?? SETTINGS}
      itemKeyframes={p.itemKeyframes ?? readyKeyframes(p.entry)}
      onPathStage={onPathStage}
      onMotion={onMotion}
      announce={announce}
    />
  );
  const view = render(stage(first), { wrapper: withVideoSound(o.startMuted ?? false) });
  return {
    ...view,
    controlsRef,
    onClip,
    onMotion,
    announce,
    pathStage: () => reported,
    show: (p: StageProps) => view.rerender(stage(p)),
  };
}

let clock: ReturnType<typeof showClock>;
let images: ReturnType<typeof stubImages>;
let videos: ReturnType<typeof stubVideos>;
let unstubCapture: () => void;

beforeEach(() => {
  vi.clearAllMocks();
  resetRendered();
  clock = showClock();
  images = stubImages();
  videos = stubVideos();
  unstubCapture = stubPointerCapture();
  mockApi.getMediaUrls.mockImplementation(async (id) => ({ url: mediaUrl(id), preview_url: previewUrl(id) }));
  mockApi.getKeyframes.mockResolvedValue(KEYFRAMES);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  unstubCapture();
});

describe("EditorStage with a flat photo", () => {
  beforeEach(() => {
    stubSizedLayout({ w: 800, h: 450 });
  });

  afterEach(() => {
    restoreSizedLayout();
  });

  it("draws its preview in the frame, still, named for its item and described by how to frame it", async () => {
    const [entry] = editorEntries(flatEntry("p1"));
    renderStage({ entry });
    await settle();
    const frame = frameOf("photo, May 12, 2024");
    expect(frame).toHaveAttribute("aria-roledescription", "camera view");
    expect(frame).toHaveAccessibleDescription(FLAT_FRAME_HINT);
    // The picture the slide put in the frame: the preview, loaded without CORS as the player loads
    // a flat photo, and named by the frame.
    const img = frame.querySelector("img")!;
    expect(img).toHaveAttribute("src", previewUrl("p1"));
    expect(img).toHaveAttribute("alt", "");
    expect(img).not.toHaveAttribute("crossorigin");
    // jsdom's window is 1024 × 768 and its screen has no size: "Your screen" is 4:3.
    expect([frame.clientWidth, frame.clientHeight]).toEqual([600, 450]);

    // The whole picture, and no automatic zoom: ten seconds later it is where it was.
    expect(drawnTransform(img)).toBe(transformIn(frame, STILL_FLAT));
    await clock.advance(10_000, 100);
    expect(drawnTransform(img)).toBe(transformIn(frame, STILL_FLAT));
    // A photo never gets will-change.
    expect(img.style.willChange).toBe("");
  });

  it("follows its own path at the playhead, a slider over the photo's time", async () => {
    const [entry] = editorEntries(flatEntry("p1", "photo", { duration_s: 8, motion: FLAT_PATH }));
    renderStage({ entry });
    await settle();
    previewOn("16:9");
    await clock.frame();
    const frame = frameOf("photo, May 12, 2024");
    expect([frame.clientWidth, frame.clientHeight]).toEqual([800, 450]);
    const img = frame.querySelector("img")!;
    expect(drawnTransform(img)).toBe(transformIn(frame, flatViewAt(FLAT_PATH, 0)!));

    // Eight seconds in eighty steps of a tenth, said as the time on screen.
    const playhead = screen.getByRole("slider", { name: "Playhead" });
    expect(playhead).toHaveAttribute("min", "0");
    expect(playhead).toHaveAttribute("max", "80");
    expect(playhead).toHaveAttribute("step", "1");
    expect(playhead).toHaveAttribute("aria-valuetext", "0 s of 8 s");
    expect(screen.getByText("0 s of 8 s")).toBeInTheDocument();

    fireEvent.change(playhead, { target: { value: "20" } });
    expect(playhead).toHaveAttribute("aria-valuetext", "2 s of 8 s");
    await clock.frame();
    expect(drawnTransform(img)).toBe(transformIn(frame, flatViewAt(FLAT_PATH, 0.25)!));
    // Nothing plays it on the stage: it stays where the playhead is.
    await clock.advance(5_000, 100);
    expect(drawnTransform(img)).toBe(transformIn(frame, flatViewAt(FLAT_PATH, 0.25)!));
    // Moving along a path, a photo still gets no will-change.
    expect(img.style.willChange).toBe("");
  });

  it("keeps its picture through a stored view and a cleared path", async () => {
    const media = catchMedia();
    const [entry] = editorEntries(flatEntry("p1"));
    const { show, onMotion, announce } = renderStage({ entry });
    await settle();
    const frame = frameOf("photo, May 12, 2024");
    const img = frame.querySelector("img")!;

    // Zoomed in with + and stored as the start view: one setMotion, the stage on that path at once.
    fireEvent.keyDown(frame, { key: "+" });
    fireEvent.click(screen.getByRole("button", { name: "Set start view" }));
    expect(onMotion).toHaveBeenCalledTimes(1);
    const [key, motion] = onMotion.mock.calls[0];
    expect(key).toBe(entry.key);
    const stored = motion as FlatKeyframe[];
    expect(stored).toEqual([{ t: 0, x: expect.closeTo(0.5, 6), y: expect.closeTo(0.5, 6), zoom: expect.closeTo(1.25, 6) }]);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(drawnTransform(img)).toBe(transformIn(frame, stored[0]));

    // The editor renders the entry with it: the same picture, nothing loaded again.
    show({ entry: { ...entry, motion: stored } });
    await clock.frame();
    expect(frame.querySelector("img")).toBe(img);
    expect(drawnTransform(img)).toBe(transformIn(frame, stored[0]));

    // Clear path: the whole picture again.
    show({ entry: { ...entry, motion: null } });
    await clock.frame();
    expect(frame.querySelector("img")).toBe(img);
    expect(drawnTransform(img)).toBe(transformIn(frame, STILL_FLAT));
    expect(media.images).toHaveLength(1);
  });

  it("goes to a time at once with its playhead, ending a look, and onto a path not rendered yet", async () => {
    const [entry] = editorEntries(flatEntry("p1", "photo", { motion: FLAT_PATH }));
    const { show, pathStage } = renderStage({ entry });
    await settle();
    const frame = frameOf("photo, May 12, 2024");
    const img = frame.querySelector("img")!;
    const at = (path: FlatKeyframe[], t: number) => transformIn(frame, flatViewAt(path, t)!);
    fireEvent.keyDown(frame, { key: "+" });
    await clock.frame();
    expect(drawnTransform(img)).not.toBe(at(FLAT_PATH, 0));

    act(() => pathStage()!.goTo(0.5));
    // Drawn before the next frame, on the path: the look is over.
    expect(drawnTransform(img)).toBe(at(FLAT_PATH, 0.5));
    expect(pathStage()!.view()).toEqual({ kind: "flat", view: flatViewAt(FLAT_PATH, 0.5) });
    expect(pathStage()!.time()).toBe(0.5);
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuetext", "2.5 s of 5 s");
    await clock.advance(1000, 100);
    expect(drawnTransform(img)).toBe(at(FLAT_PATH, 0.5));

    // A store or a keyframe's update gives the path it just dispatched: the stage is on it before
    // the editor renders the entry with it, and stays there after.
    act(() => pathStage()!.goTo(1, OTHER_FLAT_PATH));
    expect(drawnTransform(img)).toBe(at(OTHER_FLAT_PATH, 1));
    show({ entry: { ...entry, motion: OTHER_FLAT_PATH } });
    await clock.frame();
    expect(drawnTransform(img)).toBe(at(OTHER_FLAT_PATH, 1));
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuetext", "5 s of 5 s");
  });

  it("reaches the photo's end at the slider's far end, whatever the photo's time", async () => {
    // A browser keeps a range's value on whole steps from its minimum, and jsdom does not: the far
    // end is the last whole step. In tenths of a second over 2.37 s that would be 2.3 s, short of
    // the end, where the path's last keyframe is.
    const farEnd = (range: HTMLElement) => {
      const [min, max, step] = ["min", "max", "step"].map((name) => Number(range.getAttribute(name)));
      return String(min + Math.floor((max - min) / step + 1e-9) * step);
    };
    const [entry] = editorEntries(flatEntry("p1", "photo", { duration_s: 2.37, motion: FLAT_PATH }));
    renderStage({ entry });
    await settle();
    const playhead = screen.getByRole("slider", { name: "Playhead" });
    const [min, max, step] = ["min", "max", "step"].map((name) => Number(playhead.getAttribute(name)));
    expect(Number.isInteger((max - min) / step)).toBe(true);

    fireEvent.change(playhead, { target: { value: farEnd(playhead) } });
    expect(playhead).toHaveAttribute("aria-valuetext", "2.4 s of 2.4 s");
    // On the end's keyframe: a store there replaces it.
    expect(screen.getByRole("button", { name: "Replace keyframe" })).toBeInTheDocument();
    // A step before it is about a tenth before the end, between the keyframes.
    fireEvent.change(playhead, { target: { value: String(max - step) } });
    expect(playhead).toHaveAttribute("aria-valuetext", "2.3 s of 2.4 s");
    expect(screen.getByRole("button", { name: "Add keyframe" })).toBeInTheDocument();
  });

  it("gives each entry a playhead of its own, two entries of one photo included", async () => {
    const [a, b] = editorEntries(
      flatEntry("p1", "photo", { motion: FLAT_PATH }),
      flatEntry("p1", "photo", { motion: OTHER_FLAT_PATH }),
    );
    const { show, pathStage } = renderStage({ entry: a });
    await settle();
    fireEvent.change(screen.getByRole("slider", { name: "Playhead" }), { target: { value: "25" } });
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuetext", "2.5 s of 5 s");

    show({ entry: b });
    await settle();
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuetext", "0 s of 5 s");
    const frame = frameOf("photo, May 12, 2024");
    expect(drawnTransform(frame.querySelector("img")!)).toBe(transformIn(frame, flatViewAt(OTHER_FLAT_PATH, 0)!));
    expect(pathStage()).toMatchObject({ entryKey: b.key, ready: true });
    expect(pathStage()!.time()).toBe(0);
  });

  it("gives its playhead, and Try again on a picture that fails, 44 px targets on touch", async () => {
    images.hold(previewUrl("p1"));
    const [entry] = editorEntries(flatEntry("p1"));
    renderStage({ entry });
    await settle();
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveClass("touch:h-11");
    await images.refuse(previewUrl("p1"));
    expect(screen.getByRole("button", { name: "Try again" })).toHaveClass("touch:min-h-11");
  });
});

describe("EditorStage with a photo, flat or 360°", () => {
  beforeEach(() => {
    stubLayout({ w: 800, h: 450 });
  });

  const entryOf = (type: "photo" | "photo_360") =>
    editorEntries(type === "photo" ? flatEntry("x1") : sphereEntry("x1", "photo_360", { yaw: 1, pitch: 0.2, fov: 60 }))[0];
  const nameOf = (type: "photo" | "photo_360") => `${type === "photo" ? "photo" : "360° photo"}, May 12, 2024`;

  it.each(["photo", "photo_360"] as const)(
    "says Loading… until a %s is in, and why when it does not load, with Try again on new URLs",
    async (type) => {
      images.hold(previewUrl("x1"));
      const { pathStage } = renderStage({ entry: entryOf(type) });
      await settle();
      const frame = frameOf(nameOf(type));
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(frame.childElementCount).toBe(0);
      expect(rendered.live).toBe(0);
      expect(pathStage()).toMatchObject({ ready: false, blocked: "loading" });

      await images.refuse(previewUrl("x1"));
      expect(screen.getByText("Could not load this picture.", { selector: "p" })).toBeInTheDocument();
      expect(frame.childElementCount).toBe(0);
      expect(rendered.live).toBe(0);
      // The stores say why too: not that the picture is still loading.
      expect(pathStage()).toMatchObject({ ready: false, blocked: "failed" });
      for (const name of ["Set start view", "Add keyframe", "Set end view"]) {
        expect(screen.getByRole("button", { name })).toHaveAccessibleDescription("Could not load this picture.");
      }

      // Try again asks for new URLs, since those it has may have run out, and keeps the focus on
      // the stage as the button goes.
      images.hold(previewUrl("x1"));
      const button = screen.getByRole("button", { name: "Try again" });
      button.focus();
      fireEvent.click(button);
      await settle();
      expect(mockApi.getMediaUrls).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(frame).toHaveFocus();
      expect(pathStage()).toMatchObject({ ready: false, blocked: "loading" });
      await images.release(previewUrl("x1"));
      expect(screen.queryByText("Loading…")).toBeNull();
      // The slide's layer, in the same frame.
      expect(frame.childElementCount).toBe(1);
      if (type === "photo") expect(frame.querySelector("img")).toHaveAttribute("src", previewUrl("x1"));
      else expect(rendered.live).toBe(1);
    },
  );

  it.each(["photo", "photo_360"] as const)(
    "reports a ready stage once a %s is in, and takes a frame key with nothing else rendering it",
    async (type) => {
      const entry = entryOf(type);
      images.hold(previewUrl("x1"));
      const { pathStage } = renderStage({ entry });
      await settle();
      expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: false, blocked: "loading", videoLength: null });
      expect(pathStage()!.view()).toBeNull();
      const frame = frameOf(nameOf(type));
      // Nothing to frame yet: the key is the page's.
      expect(fireEvent.keyDown(frame, { key: "+" })).toBe(true);

      await images.release(previewUrl("x1"));
      expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: true, blocked: null, videoLength: null });
      // + zooms in: by a quarter on a flat photo, the field of view a tenth narrower on a sphere.
      expect(fireEvent.keyDown(frame, { key: "+" })).toBe(false);
      if (type === "photo") {
        expect(pathStage()!.view()).toEqual({
          kind: "flat",
          view: { x: expect.closeTo(0.5, 6), y: expect.closeTo(0.5, 6), zoom: expect.closeTo(1.25, 6) },
        });
        await clock.frame();
        expect(drawnTransform(frame.querySelector("img")!)).toBe(
          transformIn(frame, (pathStage()!.view() as { view: FlatView }).view),
        );
      } else {
        expect(pathStage()!.view()).toEqual({
          kind: "sphere",
          view: { yaw: expect.closeTo(1, 6), pitch: expect.closeTo(0.2, 6), fov: expect.closeTo(54, 6) },
        });
        await clock.frame();
        expect(drawnView().fov).toBeCloseTo(54, 6);
      }
    },
  );
});

describe("EditorStage with a 360° entry", () => {
  beforeEach(() => {
    stubLayout({ w: 800, h: 450 });
  });

  describe("a 360° photo", () => {
    it("is drawn on a sphere in its default view, from its preview in CORS mode, and turns only by a drag", async () => {
      const [entry] = editorEntries(sphereEntry("s1", "photo_360", { yaw: 1, pitch: 0.2, fov: 60 }));
      renderStage({ entry });
      await settle();

      // A sphere in the frame, named as a flat picture's is, and no <img> of the whole
      // equirectangular picture.
      const frame = frameOf("360° photo, May 12, 2024");
      expect(frame.querySelector("canvas")).not.toBeNull();
      expect(frame).toHaveAccessibleDescription(SPHERE_FRAME_HINT);
      expect(document.querySelector("img")).toBeNull();
      expect(rendered.live).toBe(1);
      const view = drawnView();
      expect(view.yaw).toBeCloseTo(1, 6);
      expect(view.pitch).toBeCloseTo(0.2, 6);
      expect(view.fov).toBeCloseTo(60, 6);

      // The texture is the preview, loaded with CORS, outside the document.
      const image = texture().image as HTMLImageElement;
      expect(image).toBeInstanceOf(HTMLImageElement);
      expect(image.getAttribute("src")).toBe(previewUrl("s1"));
      expect(image.crossOrigin).toBe("anonymous");
      expect(image.isConnected).toBe(false);
      expect(texture().version).toBeGreaterThan(0);

      // No automatic turn: ten seconds later it is where it was.
      await clock.advance(10_000, 100);
      expect(drawnView().yaw).toBeCloseTo(1, 6);

      // A drag looks around, and the view stays where the author left it.
      pointer(canvas(), "pointerdown", 1, 600, 200);
      pointer(canvas(), "pointermove", 1, 300, 200);
      pointer(canvas(), "pointerup", 1, 300, 200);
      await clock.frame();
      const dragged = drawnView().yaw;
      expect(Math.abs(dragged - 1)).toBeGreaterThan(0.1);
      await clock.advance(10_000, 100);
      expect(drawnView().yaw).toBeCloseTo(dragged, 6);
    });

    it("starts at its path's start and plays it from the playhead, from the original when there is no preview", async () => {
      mockApi.getMediaUrls.mockResolvedValueOnce({ url: mediaUrl("s1"), preview_url: null });
      const [entry] = editorEntries(sphereEntry("s1", "photo_360", { yaw: 1 }, { motion: PATH }));
      renderStage({ entry });
      await settle();
      expect((texture().image as HTMLImageElement).getAttribute("src")).toBe(mediaUrl("s1"));
      let view = drawnView();
      expect(view.yaw).toBeCloseTo(0.5, 6);
      expect(view.pitch).toBeCloseTo(-0.1, 6);
      expect(view.fov).toBeCloseTo(50, 6);
      // Nothing plays it by itself.
      await clock.advance(5_000, 100);
      expect(drawnView().yaw).toBeCloseTo(0.5, 6);

      // The playhead takes it along the path: half way through the photo's five seconds, then to
      // the end.
      const playhead = screen.getByRole("slider", { name: "Playhead" });
      fireEvent.change(playhead, { target: { value: "25" } });
      await clock.frame();
      const half = sphereViewAt(PATH, 0.5)!;
      view = drawnView();
      expect(view.yaw).toBeCloseTo(half.yaw, 6);
      expect(view.pitch).toBeCloseTo(half.pitch, 6);
      expect(view.fov).toBeCloseTo(half.fov, 6);
      fireEvent.change(playhead, { target: { value: "50" } });
      await clock.frame();
      view = drawnView();
      expect(view.yaw).toBeCloseTo(2, 6);
      expect(view.fov).toBeCloseTo(90, 6);
    });

    it("keeps its sphere through a stored view and a cleared path", async () => {
      const [entry] = editorEntries(sphereEntry("s1", "photo_360", { yaw: 1, pitch: 0.2, fov: 60 }));
      const { show, onMotion } = renderStage({ entry });
      await settle();
      const first = canvas();

      fireEvent.keyDown(frameOf("360° photo, May 12, 2024"), { key: "+" });
      fireEvent.click(screen.getByRole("button", { name: "Set start view" }));
      expect(onMotion).toHaveBeenCalledTimes(1);
      const stored = onMotion.mock.calls[0][1] as SphereKeyframe[];
      expect(stored).toEqual([{ t: 0, yaw: expect.closeTo(1, 6), pitch: expect.closeTo(0.2, 6), fov: expect.closeTo(54, 6) }]);

      show({ entry: { ...entry, motion: stored } });
      await clock.frame();
      expect(canvas()).toBe(first);
      expect(rendered.peak).toBe(1);
      expect(drawnView().fov).toBeCloseTo(54, 6);

      // Clear path: the item's default view, on the same context.
      show({ entry: { ...entry, motion: null } });
      await clock.frame();
      expect(canvas()).toBe(first);
      expect(rendered.peak).toBe(1);
      expect(drawnView().yaw).toBeCloseTo(1, 6);
      expect(drawnView().fov).toBeCloseTo(60, 6);
    });
  });

  describe("on a phone", () => {
    // jsdom applies no media queries: tailwind.config.test.ts builds these classes and reads the CSS.
    it.each(["photo_360", "video_360"] as const)("lets a vertical swipe on a %s's sphere scroll the column", async (type) => {
      const [entry] = editorEntries(sphereEntry("x1", type));
      renderStage({ entry });
      await settle();
      const frame = frameOf(`${type === "photo_360" ? "360° photo" : "360° video"}, May 12, 2024`);
      expect(frame).toHaveClass(...SPHERE_STAGE.split(" "));
      expect(frame.contains(canvas())).toBe(true);
    });
  });

  describe("an item copied with nothing new for the sphere", () => {
    it.each(["photo_360", "video_360"] as const)(
      "keeps a %s's sphere and the view dragged to, and makes it again for a new default view",
      async (type) => {
        const [entry] = editorEntries(sphereEntry("x1", type, { yaw: 1 }, { motion: null }));
        const { show } = renderStage({ entry });
        await settle();
        if (type === "video_360") loadVideo(textureVideo(), { duration: 20 });
        await clock.frame();
        const first = canvas();
        pointer(canvas(), "pointerdown", 1, 600, 200);
        pointer(canvas(), "pointermove", 1, 300, 200);
        pointer(canvas(), "pointerup", 1, 300, 200);
        await clock.frame();
        const dragged = drawnView().yaw;

        // A tile renewed in the editor's history copies the item (setTiles), and undo and redo
        // bring such copies back: the sphere stays, with its context and its view.
        show({ entry: { ...entry, item: { ...entry.item, tile: { url: "https://s3.test/tile/x1-new.webp", width: 480, height: 240 } } } });
        await settle();
        await clock.frame();
        expect(canvas()).toBe(first);
        expect(rendered.log).not.toContain("renderer.forceContextLoss");
        expect(rendered.peak).toBe(1);
        expect(drawnView().yaw).toBeCloseTo(dragged, 6);

        // What the slide reads changed: it is made again, there.
        show({ entry: { ...entry, item: { ...entry.item, initial_yaw: -1 }, motion: type === "photo_360" ? PATH : null } });
        await settle();
        await clock.frame();
        expect(canvas()).not.toBe(first);
        expect(rendered.live).toBe(1);
        expect(drawnView().yaw).toBeCloseTo(type === "photo_360" ? 0.5 : 0.4, 6);
      },
    );
  });

  describe("a 360° video", () => {
    it("is drawn on the sphere along the item's own keyframes, which the stage never asks for itself", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360", { yaw: -2 }));
      const { controlsRef } = renderStage({ entry });
      await settle();
      const frame = frameOf("360° video, May 12, 2024");
      expect(frame.querySelector("canvas")).not.toBeNull();
      expect(frame).toHaveAccessibleDescription(SPHERE_FRAME_HINT);
      expect(rendered.live).toBe(1);
      expect(mockApi.getKeyframes).not.toHaveBeenCalled();

      // The stage's own element, outside the document as the player's are, loaded with CORS.
      const video = textureVideo();
      expect(document.querySelector("video")).toBeNull();
      expect(video.isConnected).toBe(false);
      expect(video.getAttribute("src")).toBe(mediaUrl("v1"));
      expect(video.crossOrigin).toBe("anonymous");
      expect(video.controls).toBe(false);
      expect(video.muted).toBe(false);

      // At 0:00 its keyframes' view, not the default one; scrubbed while paused, the view follows.
      loadVideo(video, { duration: 20, width: 5760, height: 2880 });
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.4, 6);
      expect(drawnView().pitch).toBeCloseTo(0.1, 6);
      setVideoTime(video, 5);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.9, 6);
      // Its first frame, sought ahead and paused, is uploaded.
      expect(texture().version).toBeGreaterThan(0);

      // The clip editor works on it as on a flat video.
      expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "20");
      controlsRef.current!.togglePlayback();
      expect(videos.play).toHaveBeenCalledTimes(1);
      await settle();
      expect(screen.getByRole("button", { name: "Pause video" })).toBeInTheDocument();
      setVideoTime(video, 7.5);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(1.15, 6);
    });

    // A drag on the sphere, from x = 600 to 300.
    function drag() {
      pointer(canvas(), "pointerdown", 1, 600, 200);
      pointer(canvas(), "pointermove", 1, 300, 200);
      pointer(canvas(), "pointerup", 1, 300, 200);
    }

    // A tap with the mouse: a look for the sphere, which counts every pointer down as one.
    function tap() {
      pointer(canvas(), "pointerdown", 1, 400, 200, "mouse");
      pointer(canvas(), "pointerup", 1, 400, 200, "mouse");
    }

    it("holds a view the author dragged to while paused, until a seek or play puts it back on the path", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const { controlsRef } = renderStage({ entry });
      await settle();
      const video = textureVideo();
      loadVideo(video, { duration: 20 });
      setVideoTime(video, 2);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.6, 6);

      drag();
      await clock.frame();
      const dragged = drawnView().yaw;
      expect(Math.abs(dragged - 0.6)).toBeGreaterThan(0.1);
      // Paused, the author looks around as long as they like.
      await clock.advance(20_000, 100);
      expect(drawnView().yaw).toBeCloseTo(dragged, 6);

      // A seek shows what the show plays at the new time, at once.
      setVideoTime(video, 4);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.8, 6);

      // Dragged again and played: the view blends back to the path at once (the hold ends as the
      // show resumes).
      drag();
      await clock.frame();
      expect(Math.abs(drawnView().yaw - 0.8)).toBeGreaterThan(0.1);
      controlsRef.current!.togglePlayback();
      await settle();
      await clock.advance(1000);
      expect(drawnView().yaw).toBeCloseTo(0.8, 6);
    });

    it("follows a seek made after a pause and a tap on the sphere, through the clip editor too", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const { controlsRef } = renderStage({ entry });
      await settle();
      const video = textureVideo();
      loadVideo(video, { duration: 20 });

      // Played; once the blend after it is over, the view is the path's.
      controlsRef.current!.togglePlayback();
      await settle();
      await clock.advance(1500);
      setVideoTime(video, 3);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.7, 6);

      // Paused, then tapped, which neither plays nor pauses it, and scrubbed: the view follows.
      controlsRef.current!.togglePlayback();
      await settle();
      tap();
      expect(videos.play).toHaveBeenCalledTimes(1);
      expect(videos.pause).toHaveBeenCalledTimes(1);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.7, 6);
      setVideoTime(video, 5);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.9, 6);

      // The stage's own seek: the clip's start handle moved to 1 s takes the picture there.
      fireEvent.keyDown(screen.getByRole("slider", { name: "Clip start" }), { key: "ArrowRight", shiftKey: true });
      expect(video.currentTime).toBe(1);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.5, 6);
      // Standing there, nothing moves it.
      await clock.advance(2000, 100);
      expect(drawnView().yaw).toBeCloseTo(0.5, 6);
    });

    it("leaves a hold to run out while it plays, a seek meanwhile included, as the show does", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const { controlsRef } = renderStage({ entry });
      await settle();
      const video = textureVideo();
      loadVideo(video, { duration: 20 });
      controlsRef.current!.togglePlayback();
      await settle();
      await clock.advance(1000);

      drag();
      await clock.frame();
      const dragged = drawnView().yaw;
      expect(Math.abs(dragged - 0.4)).toBeGreaterThan(0.1);
      setVideoTime(video, 6);
      await clock.advance(2000);
      expect(drawnView().yaw).toBeCloseTo(dragged, 6);
      // Five seconds of playing hold the view, one more blends it back.
      await clock.advance(4000);
      expect(drawnView().yaw).toBeCloseTo(1, 6);
    });

    it("never plays or pauses on a tap on the sphere, nor on a drag", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const { controlsRef } = renderStage({ entry });
      await settle();
      loadVideo(textureVideo(), { duration: 20 });
      tap();
      drag();
      tap();
      expect(videos.play).not.toHaveBeenCalled();
      controlsRef.current!.togglePlayback();
      await settle();
      tap();
      drag();
      expect(videos.pause).not.toHaveBeenCalled();
    });

    it("follows the item's own keyframes, and an entry's own path over them", async () => {
      const own: OrientationKeyframe[] = [{ time: 0, yaw: 2.5, pitch: 0, fov: 70 }];
      const [first, second] = editorEntries(
        sphereEntry("v1", "video_360"),
        sphereEntry("v2", "video_360", {}, { motion: PATH }),
      );
      const { show } = renderStage({ entry: first, itemKeyframes: { status: "ready", mediaId: "v1", keyframes: own } });
      await settle();
      expect(drawnView().yaw).toBeCloseTo(2.5, 6);
      show({ entry: second });
      await settle();
      expect(drawnView().yaw).toBeCloseTo(0.5, 6);
      expect(drawnView().fov).toBeCloseTo(50, 6);
      expect(mockApi.getKeyframes).not.toHaveBeenCalled();
    });

    it("waits for its item's own keyframes before it is drawn, and never takes another item's", async () => {
      const media = catchMedia();
      const [entry] = editorEntries(sphereEntry("v1", "video_360", { yaw: -2 }));
      const { show, pathStage } = renderStage({ entry, itemKeyframes: { status: "loading", mediaId: "v1" } });
      await settle();
      // The video loads meanwhile, but the sphere waits: it would show the default view, then jump.
      expect(media.videos).toHaveLength(1);
      loadVideo(media.videos[0], { duration: 20 });
      await clock.frame();
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(document.querySelector("canvas")).toBeNull();
      expect(rendered.peak).toBe(0);
      expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: false, blocked: "loading" });

      show({ entry, itemKeyframes: { status: "ready", mediaId: "v9", keyframes: [{ time: 0, yaw: 2.5, pitch: 0, fov: 70 }] } });
      await settle();
      expect(document.querySelector("canvas")).toBeNull();

      show({ entry, itemKeyframes: { status: "ready", mediaId: "v1", keyframes: KEYFRAMES } });
      await settle();
      await clock.frame();
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(rendered.live).toBe(1);
      expect(textureVideo()).toBe(media.videos[0]);
      expect(drawnView().yaw).toBeCloseTo(0.4, 6);
      expect(pathStage()).toMatchObject({ ready: true, blocked: null, videoLength: 20 });

      // Once drawn too, another item's keyframes are never this one's: its default view then.
      show({ entry, itemKeyframes: { status: "ready", mediaId: "v9", keyframes: [{ time: 0, yaw: 2.5, pitch: 0, fov: 70 }] } });
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(-2, 6);
      expect(mockApi.getKeyframes).not.toHaveBeenCalled();
    });

    it("is drawn in its default view when its keyframes cannot be read, and follows them on the same sphere once a retry brings them", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360", { yaw: -1 }));
      const { show } = renderStage({ entry, itemKeyframes: { status: "failed", mediaId: "v1", retry: vi.fn() } });
      await settle();
      const first = canvas();
      expect(drawnView().yaw).toBeCloseTo(-1, 6);

      // A retry: loading again, then in.
      show({ entry, itemKeyframes: { status: "loading", mediaId: "v1" } });
      await settle();
      await clock.frame();
      expect(canvas()).toBe(first);
      expect(drawnView().yaw).toBeCloseTo(-1, 6);
      show({ entry, itemKeyframes: { status: "ready", mediaId: "v1", keyframes: KEYFRAMES } });
      await clock.frame();
      expect(canvas()).toBe(first);
      expect(rendered.peak).toBe(1);
      expect(drawnView().yaw).toBeCloseTo(0.4, 6);
    });

    it("is drawn at once with a path of its own while its keyframes load, and keeps the sphere through Clear path", async () => {
      const loading: ItemKeyframes = { status: "loading", mediaId: "v1" };
      const [entry] = editorEntries(sphereEntry("v1", "video_360", { yaw: -2 }, { motion: PATH }));
      const { show } = renderStage({ entry, itemKeyframes: loading });
      await settle();
      const first = canvas();
      expect(drawnView().yaw).toBeCloseTo(0.5, 6);
      expect(drawnView().fov).toBeCloseTo(50, 6);

      // Cleared before the keyframes are in: the item's default view, on the same context.
      show({ entry: { ...entry, motion: null }, itemKeyframes: loading });
      await settle();
      await clock.frame();
      expect(canvas()).toBe(first);
      expect(drawnView().yaw).toBeCloseTo(-2, 6);

      // Then they come in, and the sphere follows them.
      show({ entry: { ...entry, motion: null }, itemKeyframes: { status: "ready", mediaId: "v1", keyframes: KEYFRAMES } });
      await clock.frame();
      expect(canvas()).toBe(first);
      expect(rendered.peak).toBe(1);
      expect(drawnView().yaw).toBeCloseTo(0.4, 6);
    });

    it("pauses and goes to a time at once", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const { controlsRef, pathStage } = renderStage({ entry });
      await settle();
      const video = textureVideo();
      expect(pathStage()).toMatchObject({ ready: false, blocked: "loading" });
      loadVideo(video, { duration: 20 });
      await settle();
      expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: true, blocked: null, videoLength: 20 });
      controlsRef.current!.togglePlayback();
      await settle();

      act(() => pathStage()!.goTo(4));
      expect(videos.pause).toHaveBeenCalledTimes(1);
      expect(video.currentTime).toBe(4);
      // Drawn before the next frame, on the keyframes at 4 s.
      expect(drawnView().yaw).toBeCloseTo(0.8, 6);
      expect(pathStage()!.time()).toBe(4);
      await settle();
      expect(screen.getByRole("button", { name: "Play video" })).toBeInTheDocument();
      expect(screen.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuenow", "4");
      await clock.advance(1000, 100);
      expect(drawnView().yaw).toBeCloseTo(0.8, 6);
    });

    it("starts as the Video sound setting says", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      renderStage({ entry }, { startMuted: true });
      await settle();
      expect(textureVideo().muted).toBe(true);
    });

    it("says that the browser cannot decode its picture", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      renderStage({ entry });
      await settle();
      loadVideo(textureVideo(), { duration: 20, width: 0, height: 0 });
      expect(screen.getByRole("alert")).toHaveTextContent("This browser can't decode this video's picture.");
      // The clip editor stays: the sound and the timeline still work.
      expect(screen.getByRole("button", { name: "Set start" })).toBeInTheDocument();
    });
  });

  describe("one WebGL context at most", () => {
    it("gives the context up when another entry is shown", async () => {
      const [photo360, video360, flat] = editorEntries(
        sphereEntry("s1", "photo_360"),
        sphereEntry("v1", "video_360"),
        makeSavedEntry(makeItem("p1")),
      );
      const { show } = renderStage({ entry: photo360 });
      await settle();
      expect(rendered.live).toBe(1);
      const firstCanvas = canvas();

      show({ entry: video360 });
      await settle();
      expect(rendered.live).toBe(1);
      expect(firstCanvas.isConnected).toBe(false);
      expect(rendered.log).toContain("renderer.forceContextLoss");

      show({ entry: flat });
      await settle();
      expect(rendered.live).toBe(0);
      expect(rendered.peak).toBe(1);
      expect(document.querySelector("canvas")).toBeNull();
      expect(frameOf("photo, May 12, 2024").querySelector("img")).toHaveAttribute("src", previewUrl("p1"));
    });

    it("gives it up while hidden, makes nothing then, and makes it again when shown", async () => {
      const [entry] = editorEntries(sphereEntry("s1", "photo_360"));
      const { show } = renderStage({ entry });
      await settle();
      expect(rendered.live).toBe(1);

      show({ entry, hidden: true });
      await settle();
      expect(rendered.live).toBe(0);
      const drawn = rendered.count;
      await clock.advance(1000);
      expect(rendered.live).toBe(0);
      expect(rendered.count).toBe(drawn);

      show({ entry, hidden: false });
      await settle();
      expect(rendered.live).toBe(1);
      expect(rendered.peak).toBe(1);
    });

    it("makes nothing for an entry the stage was hidden for", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const media = catchMedia();
      renderStage({ entry, hidden: true });
      await settle();
      await clock.advance(500);
      expect(rendered.peak).toBe(0);
      expect(media.videos).toHaveLength(0);
      expect(mockApi.getMediaUrls).not.toHaveBeenCalled();
    });

    it("leaves no context, element or frame behind when it unmounts", async () => {
      const media = catchMedia();
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const { unmount } = renderStage({ entry });
      await settle();
      const video = textureVideo();
      loadVideo(video, { duration: 20 });
      expect(rendered.live).toBe(1);

      unmount();
      await settle();
      expect(rendered.live).toBe(0);
      for (const el of media.videos) {
        expect(el).not.toHaveAttribute("src");
        expect(el.paused).toBe(true);
      }
      const frames = vi.mocked(requestAnimationFrame).mock.calls.length;
      const drawn = rendered.count;
      await clock.advance(500);
      expect(vi.mocked(requestAnimationFrame).mock.calls).toHaveLength(frames);
      expect(rendered.count).toBe(drawn);
    });

    it.each(["photo", "photo_360"] as const)("leaves no picture loading behind when a %s unmounts", async (type) => {
      const media = catchMedia();
      const [entry] = editorEntries(type === "photo" ? flatEntry("x1") : sphereEntry("x1", "photo_360"));
      const { unmount } = renderStage({ entry });
      await settle();
      expect(media.images.some((img) => img.hasAttribute("src"))).toBe(true);
      unmount();
      expect(rendered.live).toBe(0);
      for (const img of media.images) {
        expect(img).not.toHaveAttribute("src");
        expect(img.isConnected).toBe(false);
      }
      const frames = vi.mocked(requestAnimationFrame).mock.calls.length;
      await clock.advance(500);
      expect(vi.mocked(requestAnimationFrame).mock.calls).toHaveLength(frames);
    });
  });

  describe("without WebGL", () => {
    it("says so for a 360° photo, whose stage has no view to give", async () => {
      fakeGL.fail = true;
      const [entry] = editorEntries(sphereEntry("s1", "photo_360"));
      const { pathStage } = renderStage({ entry });
      await settle();
      expect(alertText()).toBe("This device cannot show 360° views (WebGL unavailable).");
      expect(document.querySelector("canvas")).toBeNull();
      expect(document.querySelector("img")).toBeNull();
      expect(rendered.live).toBe(0);
      expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: false, blocked: "no-view" });
      expect(pathStage()!.view()).toBeNull();
    });

    it("says so for a 360° video, whose clip editor still works", async () => {
      fakeGL.fail = true;
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      const media = catchMedia();
      const { controlsRef } = renderStage({ entry });
      await settle();
      expect(alertText()).toBe("This device cannot show 360° views (WebGL unavailable).");
      const video = media.videos.find((v) => v.getAttribute("src") === mediaUrl("v1"))!;
      loadVideo(video, { duration: 20 });
      expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "20");
      controlsRef.current!.togglePlayback();
      expect(videos.play).toHaveBeenCalledTimes(1);
    });

    it("says that the view stopped when the browser takes the context, and gives it up", async () => {
      const [entry] = editorEntries(sphereEntry("s1", "photo_360"));
      const { pathStage } = renderStage({ entry });
      await settle();
      act(() => {
        canvas().dispatchEvent(new Event("webglcontextlost"));
      });
      await clock.frame();
      expect(alertText()).toBe(
        "The 360° view stopped: the browser lost its graphics context. Close it and open it again.",
      );
      expect(rendered.live).toBe(0);
      expect(document.querySelector("canvas")).toBeNull();
      expect(pathStage()).toMatchObject({ ready: false, blocked: "no-view" });
    });
  });

  describe("the stage the camera path controls act on", () => {
    it("is the entry on show's, and none while the stage is hidden or empty", async () => {
      const [photo, sphere] = editorEntries(flatEntry("p1"), sphereEntry("s1", "photo_360"));
      const { show, pathStage } = renderStage({ entry: photo });
      await settle();
      expect(pathStage()).toMatchObject({ entryKey: photo.key, ready: true });

      show({ entry: sphere });
      await settle();
      expect(pathStage()).toMatchObject({ entryKey: sphere.key, ready: true });

      show({ entry: sphere, hidden: true });
      await settle();
      expect(pathStage()).toBeNull();
      show({ entry: sphere });
      await settle();
      expect(pathStage()).toMatchObject({ entryKey: sphere.key, ready: true });

      show({ entry: null });
      await settle();
      expect(pathStage()).toBeNull();
    });
  });
});

describe("EditorStage with a flat video", () => {
  beforeEach(() => {
    stubSizedLayout({ w: 800, h: 450 });
  });

  afterEach(() => {
    restoreSizedLayout();
  });

  const VIDEO_SIZE: Size = { width: 1920, height: 1080 };

  it("is drawn in the frame without the browser's controls, as the Video sound setting says, and plays by no tap", async () => {
    const [entry] = editorEntries(flatEntry("v1", "video"));
    const { controlsRef } = renderStage({ entry }, { startMuted: true });
    await settle();
    const frame = frameOf("video, May 12, 2024");
    const video = frame.querySelector("video")!;
    expect(video).toHaveAttribute("src", mediaUrl("v1"));
    expect(video).not.toHaveAttribute("crossorigin");
    expect(video).toHaveAttribute("playsinline");
    expect(video.controls).toBe(false);
    expect(video.muted).toBe(true);
    // Drawn at once, as the player draws a flat video: nothing waits for it.
    expect(screen.queryByText("Loading…")).toBeNull();

    loadVideo(video, { duration: 20, ...VIDEO_SIZE });
    await clock.frame();
    expect(drawnTransform(video)).toBe(transformIn(frame, STILL_FLAT, VIDEO_SIZE));
    expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "20");

    // A tap or a click on the frame never plays it: Space, the clip editor and its timeline do.
    dragAt(frame, { x: 300, y: 200 }, { x: 300, y: 200 });
    fireEvent.click(frame);
    expect(videos.play).not.toHaveBeenCalled();
    controlsRef.current!.togglePlayback();
    expect(videos.play).toHaveBeenCalledTimes(1);
  });

  it("is framed only while paused: playing, it is back on its path on every frame", async () => {
    const [entry] = editorEntries(flatEntry("v1", "video"));
    const { controlsRef, pathStage } = renderStage({ entry });
    await settle();
    const frame = frameOf("video, May 12, 2024");
    const video = frame.querySelector("video")!;
    loadVideo(video, { duration: 20, ...VIDEO_SIZE });
    await clock.frame();
    expect(frame).toHaveAccessibleDescription(FLAT_FRAME_HINT);
    expect(fireEvent.keyDown(frame, { key: "+" })).toBe(false);
    expect(pathStage()!.view()).toEqual({
      kind: "flat",
      view: { x: expect.closeTo(0.5, 6), y: expect.closeTo(0.5, 6), zoom: expect.closeTo(1.25, 6) },
    });

    controlsRef.current!.togglePlayback();
    await settle();
    expect(frame).toHaveAccessibleDescription(PAUSE_TO_FRAME);
    await clock.frame();
    expect(pathStage()!.view()).toEqual({ kind: "flat", view: STILL_FLAT });
    // The key is the page's while it plays, and moves nothing.
    expect(fireEvent.keyDown(frame, { key: "+" })).toBe(true);
    await clock.frame();
    expect(pathStage()!.view()).toEqual({ kind: "flat", view: STILL_FLAT });
    expect(drawnTransform(video)).toBe(transformIn(frame, STILL_FLAT, VIDEO_SIZE));
  });

  it("says that the browser cannot decode its picture", async () => {
    const [entry] = editorEntries(flatEntry("v1", "video"));
    renderStage({ entry });
    await settle();
    loadVideo(frameOf("video, May 12, 2024").querySelector("video")!, { duration: 20, width: 0, height: 0 });
    expect(screen.getByRole("alert")).toHaveTextContent("This browser can't decode this video's picture.");
    expect(screen.getByRole("button", { name: "Set start" })).toBeInTheDocument();
  });

  it("tells the camera path's stores that a video it could not load has no picture, rather than that it is loading", async () => {
    const [entry] = editorEntries(flatEntry("v1", "video"));
    const { pathStage } = renderStage({ entry });
    await settle();
    expect(pathStage()).toMatchObject({ ready: false, blocked: "loading" });
    const video = frameOf("video, May 12, 2024").querySelector("video")!;
    // Refused before its first frame, as a browser refuses a file it cannot play or a URL that ran out.
    Object.defineProperty(video, "error", { value: { code: 4 }, configurable: true });
    act(() => {
      video.dispatchEvent(new Event("error"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("This browser can't decode this video's picture.");
    expect(pathStage()).toMatchObject({ ready: false, blocked: "failed" });
    expect(pathStage()!.view()).toBeNull();
    for (const name of ["Set start view", "Add keyframe", "Set end view"]) {
      expect(screen.getByRole("button", { name })).toHaveAccessibleDescription("Could not load this picture.");
    }
  });

  it("steps its playhead from where the playing video is at the press, not where it last reported", async () => {
    const [entry] = editorEntries(flatEntry("v1", "video"));
    const { controlsRef } = renderStage({ entry });
    await settle();
    const video = frameOf("video, May 12, 2024").querySelector("video")!;
    loadVideo(video, { duration: 20 });
    controlsRef.current!.togglePlayback();
    await settle();
    // Played on to 3.24 s since its last timeupdate, which said 0.
    setVideoTime(video, 3.24);
    fireEvent.keyDown(screen.getByRole("slider", { name: "Playhead" }), { key: "ArrowRight" });
    expect(video.currentTime).toBe(3.3);
  });
});

describe("EditorStage's preview shape", () => {
  beforeEach(() => {
    stubSizedLayout({ w: 800, h: 450 });
  });

  afterEach(() => {
    restoreSizedLayout();
  });

  it("is kept across entries and while the stage is hidden", async () => {
    const [a, b] = editorEntries(flatEntry("p1"), flatEntry("p2", "photo", { motion: FLAT_PATH }));
    const { show } = renderStage({ entry: a });
    await settle();
    const frame = () => frameOf("photo, May 12, 2024");
    const size = () => [frame().clientWidth, frame().clientHeight];
    expect(screen.getByRole("radio", { name: "Your screen" })).toBeChecked();
    previewOn("9:16");
    // The tallest 9:16 rectangle in the 800 × 450 box.
    expect(size()).toEqual([253, 450]);

    show({ entry: b });
    await settle();
    expect(screen.getByRole("radio", { name: "9:16" })).toBeChecked();
    expect(size()).toEqual([253, 450]);
    // The next entry's slide draws in that frame from its first frame on.
    expect(drawnTransform(frame().querySelector("img")!)).toBe(transformIn(frame(), flatViewAt(FLAT_PATH, 0)!));

    show({ entry: b, hidden: true });
    await settle();
    show({ entry: b });
    await settle();
    expect(screen.getByRole("radio", { name: "9:16" })).toBeChecked();
    expect(size()).toEqual([253, 450]);
  });
});

describe("EditorStage's URLs", () => {
  beforeEach(() => {
    stubSizedLayout({ w: 800, h: 450 });
  });

  afterEach(() => {
    restoreSizedLayout();
  });

  // URLs that tell one answer from another, as presigned URLs signed at different times do.
  const numbered = (id: string, n: number): MediaUrls => ({ url: `${mediaUrl(id)}?n=${n}`, preview_url: null });

  // Every request for URLs, answered (or failed) when a test says so.
  function heldUrls() {
    const held: { resolve: (urls: MediaUrls) => void; reject: (e: Error) => void }[] = [];
    mockApi.getMediaUrls.mockImplementation(
      () =>
        new Promise<MediaUrls>((resolve, reject) => {
          held.push({ resolve, reject });
        }),
    );
    const answer = async (index: number, urls: MediaUrls) => {
      await act(async () => held[index].resolve(urls));
      await settle();
    };
    return Object.assign(answer, {
      fail: async (index: number) => {
        await act(async () => held[index].reject(new Error("offline")));
        await settle();
      },
    });
  }

  const shownVideo = () => frameOf("video, May 12, 2024").querySelector("video");

  it("shows an entry anew after the player on new URLs once its own are ten minutes old, loading nothing on the old ones", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const media = catchMedia();
    const answer = heldUrls();
    const [entry] = editorEntries(flatEntry("v1", "video"));
    const { show } = renderStage({ entry });
    await settle();
    await answer(0, numbered("v1", 1));
    expect(media.videos.map((v) => v.getAttribute("src"))).toEqual([`${mediaUrl("v1")}?n=1`]);

    // The player was open for eleven minutes: the URLs the entry had are no use for a new video.
    show({ entry, hidden: true });
    await settle();
    now += 11 * 60_000;
    show({ entry });
    await settle();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(media.videos).toHaveLength(1);
    expect(mockApi.getMediaUrls).toHaveBeenCalledTimes(2);

    await answer(1, numbered("v1", 2));
    expect(media.videos).toHaveLength(2);
    expect(shownVideo()).toBe(media.videos[1]);
    expect(media.videos[1]).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);
  });

  it("keeps an entry on its URLs when an earlier request for its item answers after a later one, and the cache the later ones", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const media = catchMedia();
    const answer = heldUrls();
    const [video, photo] = editorEntries(flatEntry("v1", "video"), flatEntry("p2"));
    const { show } = renderStage({ entry: video });
    await settle();
    // Left before its URLs came, and shown again: asked for twice.
    now += 1000;
    show({ entry: photo });
    await settle();
    now += 1000;
    show({ entry: video });
    await settle();
    expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["v1", "p2", "v1"]);
    await answer(2, numbered("v1", 2));
    const first = shownVideo()!;
    expect(first).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);

    // The first request answers last, with URLs asked for earlier; the editor renders again.
    await answer(0, numbered("v1", 1));
    show({ entry: video });
    await settle();
    expect(shownVideo()).toBe(first);
    expect(first).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);
    expect(media.videos).toHaveLength(1);

    // Shown again within ten minutes, it is on the later URLs, without a request.
    await answer(1, numbered("p2", 1));
    show({ entry: photo });
    await settle();
    show({ entry: video });
    await settle();
    expect(mockApi.getMediaUrls).toHaveBeenCalledTimes(3);
    expect(shownVideo()).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);
  });

  it("keeps an entry on the URLs it was shown with when the cache takes others for its item meanwhile", async () => {
    // Asked for in one millisecond, two answers are as fresh: the cache takes the last to come.
    const now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const media = catchMedia();
    const answer = heldUrls();
    const [video, photo] = editorEntries(flatEntry("v1", "video"), flatEntry("p2"));
    const { show } = renderStage({ entry: video });
    await settle();
    show({ entry: photo });
    await settle();
    show({ entry: video });
    await settle();
    await answer(2, numbered("v1", 2));
    const first = shownVideo()!;
    await answer(0, numbered("v1", 1));
    show({ entry: video });
    await settle();
    expect(shownVideo()).toBe(first);
    expect(first).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);
    expect(media.videos).toHaveLength(1);
  });

  it("shows an entry anew when it comes back before the next entry's URLs, never on the URLs it had", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const media = catchMedia();
    const answer = heldUrls();
    const [video, photo] = editorEntries(flatEntry("v1", "video"), flatEntry("p2"));
    const { show } = renderStage({ entry: video });
    await settle();
    await answer(0, numbered("v1", 1));
    expect(media.videos).toHaveLength(1);

    // Twenty minutes on the stage: its URLs (15 minutes) have run out. The author steps on and
    // comes back before the next entry's URLs come.
    now += 20 * 60_000;
    show({ entry: photo });
    await settle();
    show({ entry: video });
    await settle();
    expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["v1", "p2", "v1"]);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(media.videos).toHaveLength(1);

    await answer(2, numbered("v1", 2));
    expect(media.videos).toHaveLength(2);
    expect(shownVideo()).toBe(media.videos[1]);
    expect(media.videos[1]).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);
  });

  it("keeps an entry on URLs it was drawn with from the cache when its own request answers later", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const media = catchMedia();
    const answer = heldUrls();
    const [video, photo] = editorEntries(flatEntry("v1", "video"), flatEntry("p2"));
    const { show, controlsRef } = renderStage({ entry: video });
    await settle();
    // Left before its URLs came, and shown again: asked for twice.
    now += 1000;
    show({ entry: photo });
    await settle();
    now += 1000;
    show({ entry: video });
    await settle();
    expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["v1", "p2", "v1"]);

    // The first request answers first, into the cache; the next render of the editor draws the
    // entry on those URLs, and the author plays the video to 7 s.
    await answer(0, numbered("v1", 1));
    show({ entry: video });
    await settle();
    const first = shownVideo()!;
    expect(first).toHaveAttribute("src", `${mediaUrl("v1")}?n=1`);
    loadVideo(first, { duration: 20 });
    act(() => controlsRef.current!.togglePlayback());
    await settle();
    setVideoTime(first, 7);
    expect(first.paused).toBe(false);

    // Its own request answers: the video on the stage stays as it is.
    await answer(2, numbered("v1", 2));
    expect(shownVideo()).toBe(first);
    expect(first).toHaveAttribute("src", `${mediaUrl("v1")}?n=1`);
    expect(first.paused).toBe(false);
    expect(first.currentTime).toBe(7);
    expect(media.videos).toHaveLength(1);
  });

  it("keeps an entry on URLs it was drawn with from the cache after its own request failed, however long it is shown", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const answer = heldUrls();
    const [entry] = editorEntries(flatEntry("p1"));
    const copy: EditorEntry = { ...entry, key: `${entry.key}-copy` };
    const { show, pathStage } = renderStage({ entry });
    await settle();
    // A copy shown before the entry's request answered asks again, and its request fails.
    show({ entry: copy });
    await settle();
    await answer.fail(1);
    expect(screen.getByText("Could not load this item.")).toBeInTheDocument();

    // The entry's request answers; the next render of the editor draws the copy on its URLs.
    await answer(0, numbered("p1", 1));
    show({ entry: copy });
    await settle();
    expect(frameOf("photo, May 12, 2024")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("slider", { name: "Playhead" }), { target: { value: "20" } });
    const at = screen.getByRole("slider", { name: "Playhead" }).getAttribute("aria-valuetext");

    // Ten minutes later the cache's URLs are too old to show an entry anew, but the copy keeps them.
    now += 10 * 60_000 + 1;
    show({ entry: copy });
    await settle();
    expect(screen.queryByText("Could not load this item.")).not.toBeInTheDocument();
    expect(frameOf("photo, May 12, 2024").querySelector("img")).toHaveAttribute("src", `${mediaUrl("p1")}?n=1`);
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveAttribute("aria-valuetext", at!);
    expect(pathStage()).toMatchObject({ entryKey: copy.key, blocked: null });
    expect(mockApi.getMediaUrls).toHaveBeenCalledTimes(2);
  });

  it("frees a video only once the slide that drew it is gone, when the entry on show gets new URLs", async () => {
    let n = 0;
    mockApi.getMediaUrls.mockImplementation(async (id) => numbered(id, ++n));
    // Whether each element was still in the frame, drawn by a slide, as it was freed (emptied by load()).
    const inFrameWhenFreed = new Map<HTMLMediaElement, boolean>();
    const free = videos.load.getMockImplementation()!;
    videos.load.mockImplementation(function (this: HTMLMediaElement) {
      inFrameWhenFreed.set(this, this.isConnected);
      free.call(this);
    });
    const [entry] = editorEntries(flatEntry("v1", "video"));
    const { show } = renderStage({ entry });
    await settle();
    const first = shownVideo()!;
    expect(first).toHaveAttribute("src", `${mediaUrl("v1")}?n=1`);
    loadVideo(first, { duration: 20 });

    // Another cache: the entry on show asks for its URLs again, and moves to the new ones.
    show({ entry, urlCache: new Map() });
    await settle();
    const second = shownVideo()!;
    expect(second).not.toBe(first);
    expect(second).toHaveAttribute("src", `${mediaUrl("v1")}?n=2`);
    expect(first).not.toHaveAttribute("src");
    expect(inFrameWhenFreed.get(first)).toBe(false);
  });

  it("tells the camera path's stores that an entry's URLs could not be had, until Try again brings them", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.getMediaUrls.mockRejectedValueOnce(new Error("offline"));
    const [entry] = editorEntries(flatEntry("p1"));
    const { pathStage } = renderStage({ entry });
    await settle();
    expect(screen.getByText("Could not load this item.")).toBeInTheDocument();
    expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: false, blocked: "failed", videoLength: null });
    expect(pathStage()!.view()).toBeNull();

    // Pressed, the button stays until the URLs come, and the focus moves on to the entry's frame.
    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    await settle();
    expect(mockApi.getMediaUrls).toHaveBeenCalledTimes(2);
    expect(pathStage()).toMatchObject({ entryKey: entry.key, ready: true, blocked: null });
    expect(frameOf("photo, May 12, 2024")).toHaveFocus();
  });
});

describe("EditorStage's focus", () => {
  beforeEach(() => {
    stubSizedLayout({ w: 800, h: 450 });
  });

  afterEach(() => {
    restoreSizedLayout();
  });

  const setStart = () => screen.getByRole("button", { name: "Set start view" });
  const frame = () => frameOf("photo, May 12, 2024");

  it("moves to the next entry's frame when the control that had it goes with its entry", async () => {
    const [a, b] = editorEntries(flatEntry("p1"), flatEntry("p2"));
    const { show } = renderStage({ entry: a });
    await settle();
    setStart().focus();
    show({ entry: b });
    await settle();
    expect(frame()).toHaveFocus();
  });

  it("waits on the box while the next entry loads, then moves to its frame", async () => {
    let answer: (urls: MediaUrls) => void = () => {};
    const [a, b] = editorEntries(flatEntry("p1"), flatEntry("p2"));
    const { show } = renderStage({ entry: a });
    await settle();
    mockApi.getMediaUrls.mockImplementationOnce(
      () =>
        new Promise<MediaUrls>((resolve) => {
          answer = resolve;
        }),
    );
    frame().focus();
    show({ entry: b });
    await settle();
    expect(screen.getByText("Loading…").parentElement).toHaveFocus();
    await act(async () => answer({ url: mediaUrl("p2"), preview_url: previewUrl("p2") }));
    await settle();
    expect(frame()).toHaveFocus();
    expect(frame().querySelector("img")).toHaveAttribute("src", previewUrl("p2"));
  });

  it("moves to the box that says the show has no entries once the last goes", async () => {
    const [a] = editorEntries(flatEntry("p1"));
    const { show } = renderStage({ entry: a });
    await settle();
    setStart().focus();
    show({ entry: null });
    expect(screen.getByText("No entries")).toHaveFocus();
  });

  it("stays where it is when it was not on the stage", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    const [a, b] = editorEntries(flatEntry("p1"), flatEntry("p2"));
    const { show } = renderStage({ entry: a });
    await settle();
    // On the stage, then elsewhere.
    setStart().focus();
    outside.focus();
    show({ entry: b });
    await settle();
    expect(outside).toHaveFocus();
    outside.remove();
  });
});

describe("the editor with a 360° video on its stage", () => {
  function show360(): SavedSlideshow {
    return makeShow([sphereEntry("v1", "video_360"), makeSavedEntry(makeItem("p1"))]);
  }

  const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
  const option = (n: number) =>
    screen.getByRole("listbox", { name: "Entries" }).querySelector<HTMLElement>(`[data-index="${n - 1}"]`)!;

  beforeEach(() => {
    stubStripLayout(800);
    mockApi.saveSlideshow.mockImplementation(async (_id, input) => ({ ...show360(), version: input.version + 1, dropped: 0 }));
  });

  afterEach(async () => {
    restoreLayout();
    // The editor's history entry is popped before the next test looks at history.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  });

  it("plays it with Space and sets its clip with I and O, as a flat video", async () => {
    render(<SlideshowEditor initial={show360()} url={null} currentUserId={VIEWER} onClose={vi.fn()} />);
    await settle();
    const video = textureVideo();
    loadVideo(video, { duration: 20 });

    screen.getByRole("dialog", { name: "Edit slideshow: Lake trip" }).focus();
    press(" ", { code: "Space" });
    expect(videos.play).toHaveBeenCalledTimes(1);
    await settle();
    press(" ", { code: "Space" });
    expect(videos.pause).toHaveBeenCalledTimes(1);
    const muted = video.muted;
    press("m", { code: "KeyM" });
    expect(video.muted).toBe(!muted);

    video.currentTime = 4;
    press("i");
    video.currentTime = 9.5;
    press("o");
    expect(screen.getByRole("slider", { name: "Clip start" })).toHaveAttribute("aria-valuenow", "4");
    expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "9.5");
    // A clip changes nothing of the sphere: the same context draws on.
    expect(rendered.peak).toBe(1);
    expect(rendered.live).toBe(1);
  });

  it("gives its context and its video up under the player, and makes them again after", async () => {
    render(<SlideshowEditor initial={show360()} url={null} currentUserId={VIEWER} onClose={vi.fn()} />);
    await settle();
    const video = textureVideo();
    expect(rendered.live).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Play from here" }));
    expect(screen.getByRole("dialog", { name: "The show" })).toBeInTheDocument();
    await settle();
    expect(rendered.live).toBe(0);
    expect(video).not.toHaveAttribute("src");
    await clock.advance(500);
    expect(rendered.live).toBe(0);
    expect(rendered.peak).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Close the show" }));
    await settle();
    expect(rendered.live).toBe(1);
    expect(textureVideo()).not.toBe(video);
    expect(textureVideo().getAttribute("src")).toBe(mediaUrl("v1"));
  });

  it("draws it along the keyframes the editor reads for its item once they are in, else in its default view until Try again brings them", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let answer: (list: OrientationKeyframe[]) => void = () => {};
    mockApi.getKeyframes.mockImplementation((id) =>
      id === "v1"
        ? new Promise<OrientationKeyframe[]>((resolve) => {
            answer = resolve;
          })
        : Promise.reject(new Error("offline")),
    );
    const initial = makeShow([
      sphereEntry("v1", "video_360", { yaw: -2 }),
      makeSavedEntry(makeItem("p1")),
      sphereEntry("v9", "video_360", { yaw: -1 }),
    ]);
    render(<SlideshowEditor initial={initial} url={null} currentUserId={VIEWER} onClose={vi.fn()} />);
    await settle();
    // On their way: the stage waits rather than show the default view and jump.
    expect(within(screen.getByRole("region", { name: "Preview" })).getByText("Loading…")).toBeInTheDocument();
    expect(document.querySelector("canvas")).toBeNull();
    await act(async () => answer(KEYFRAMES));
    await settle();
    expect(rendered.live).toBe(1);
    expect(drawnView().yaw).toBeCloseTo(0.4, 6);

    // Shown again after another entry: drawn at once along the keyframes kept, read once.
    fireEvent.click(option(2));
    await settle();
    expect(document.querySelector("canvas")).toBeNull();
    fireEvent.click(option(1));
    await settle();
    expect(rendered.live).toBe(1);
    expect(drawnView().yaw).toBeCloseTo(0.4, 6);
    expect(mockApi.getKeyframes.mock.calls.map(([id]) => id)).toEqual(["v1"]);

    // An item whose keyframes cannot be read is drawn in its default view, until the Keyframes
    // section's Try again brings them, on the same sphere.
    fireEvent.click(option(3));
    await settle();
    const first = canvas();
    expect(drawnView().yaw).toBeCloseTo(-1, 6);
    mockApi.getKeyframes.mockResolvedValueOnce([{ time: 0, yaw: 2.5, pitch: 0, fov: 70 }]);
    fireEvent.click(
      within(screen.getByRole("complementary", { name: "Entry settings" })).getByRole("button", { name: "Try again" }),
    );
    await settle();
    await clock.frame();
    expect(canvas()).toBe(first);
    expect(rendered.peak).toBe(1);
    expect(drawnView().yaw).toBeCloseTo(2.5, 6);
    expect(mockApi.getKeyframes.mock.calls.map(([id]) => id)).toEqual(["v1", "v9", "v9"]);
  });
});
