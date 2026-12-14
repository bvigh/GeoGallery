import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
  fakeGL,
  pointer,
  rendered,
  renderedMesh,
  resetRendered,
  stubLayout,
  stubPointerCapture,
  withVideoSound,
} from "@/components/viewer/viewerTestUtils";
import { docOfShow, type EditorEntry } from "@/lib/slideshowEdit";
import type { OrientationKeyframe, SavedSlideshow, SavedSlideshowEntry, SphereKeyframe } from "@/types";
import { EditorStage, type UrlCache, type VideoControls } from "./EditorStage";
import { SPHERE_STAGE } from "./stage";
import { makeItem, makeSavedEntry, makeShow, restoreLayout, stubStripLayout, VIEWER } from "./editorTestUtils";
import { SlideshowEditor } from "./SlideshowEditor";

// The editor's stage with a 360° entry on it: drawn through the player's own slide, with three.js
// on a renderer that only records (jsdom has no WebGL), images that load by themselves and videos
// that report what a test makes them report.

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

// The entries as the editor holds them.
function editorEntries(...saved: SavedSlideshowEntry[]): EditorEntry[] {
  return [...docOfShow(makeShow(saved)).entries];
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

interface StageProps {
  entry: EditorEntry | null;
  hidden?: boolean;
}

function renderStage(first: StageProps, o: { startMuted?: boolean } = {}) {
  const controlsRef: { current: VideoControls | null } = { current: null };
  const onClip = vi.fn();
  const urlCache: UrlCache = new Map();
  const stage = (p: StageProps) => (
    <EditorStage
      entry={p.entry}
      hidden={p.hidden ?? false}
      urlCache={urlCache}
      controlsRef={controlsRef}
      onClip={onClip}
      timeZone="UTC"
      emptyText="No entries"
    />
  );
  const view = render(stage(first), { wrapper: withVideoSound(o.startMuted ?? false) });
  return {
    ...view,
    controlsRef,
    onClip,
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

describe("EditorStage with a 360° entry", () => {
  beforeEach(() => {
    stubLayout({ w: 800, h: 450 });
  });

  describe("a 360° photo", () => {
    it("is drawn on a sphere in its default view, from its preview in CORS mode, and turns only by a drag", async () => {
      const [entry] = editorEntries(sphereEntry("s1", "photo_360", { yaw: 1, pitch: 0.2, fov: 60 }));
      renderStage({ entry });
      await settle();

      // A sphere, named as the flat picture is, and no <img> of the whole equirectangular picture.
      const sphere = screen.getByRole("img", { name: "360° photo, May 12, 2024" });
      expect(sphere.querySelector("canvas")).not.toBeNull();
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

    it("starts at its own path's start, from the original when there is no preview", async () => {
      mockApi.getMediaUrls.mockResolvedValueOnce({ url: mediaUrl("s1"), preview_url: null });
      const [entry] = editorEntries(sphereEntry("s1", "photo_360", { yaw: 1 }, { motion: PATH }));
      renderStage({ entry });
      await settle();
      expect((texture().image as HTMLImageElement).getAttribute("src")).toBe(mediaUrl("s1"));
      let view = drawnView();
      expect(view.yaw).toBeCloseTo(0.5, 6);
      expect(view.pitch).toBeCloseTo(-0.1, 6);
      expect(view.fov).toBeCloseTo(50, 6);
      // The stage shows where the slide starts; the path is the show's to play.
      await clock.advance(5_000, 100);
      view = drawnView();
      expect(view.yaw).toBeCloseTo(0.5, 6);
      expect(view.fov).toBeCloseTo(50, 6);
    });

    it("says Loading… until its picture is in, and why when it does not load, with Try again", async () => {
      images.hold(previewUrl("s1"));
      const [entry] = editorEntries(sphereEntry("s1", "photo_360"));
      renderStage({ entry });
      await settle();
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(rendered.live).toBe(0);

      await images.refuse(previewUrl("s1"));
      expect(screen.getByText("Could not load this picture.")).toBeInTheDocument();
      expect(rendered.live).toBe(0);

      images.hold(previewUrl("s1"));
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await settle();
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      await images.release(previewUrl("s1"));
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(rendered.live).toBe(1);
    });
  });

  describe("on a phone", () => {
    // jsdom applies no media queries: tailwind.config.test.ts builds these classes and reads the CSS.
    it.each(["photo_360", "video_360"] as const)("lets a vertical swipe on a %s's sphere scroll the column", async (type) => {
      const [entry] = editorEntries(sphereEntry("x1", type));
      renderStage({ entry });
      await settle();
      const sphere = screen.getByRole("img", { name: `${type === "photo_360" ? "360° photo" : "360° video"}, May 12, 2024` });
      expect(sphere).toHaveClass(...SPHERE_STAGE.split(" "));
      expect(sphere.contains(canvas())).toBe(true);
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
    it("is drawn on the sphere along the item's own keyframes, asked for when the item has none", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360", { yaw: -2 }));
      const { controlsRef } = renderStage({ entry });
      await settle();
      expect(mockApi.getKeyframes).toHaveBeenCalledWith("v1");
      expect(screen.getByRole("img", { name: "360° video, May 12, 2024" }).querySelector("canvas")).not.toBeNull();
      expect(rendered.live).toBe(1);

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

    // A tap with the mouse, which plays or pauses.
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

    it("follows a seek made after a tap paused it, as after Space, through the clip editor too", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      renderStage({ entry });
      await settle();
      const video = textureVideo();
      loadVideo(video, { duration: 20 });

      // Played by a tap; once the blend after it is over, the view is the path's.
      tap();
      expect(videos.play).toHaveBeenCalledTimes(1);
      await settle();
      await clock.advance(1500);
      setVideoTime(video, 3);
      await clock.frame();
      expect(drawnView().yaw).toBeCloseTo(0.7, 6);

      // Paused by a tap, which the sphere counts as a look, and scrubbed: the view follows.
      tap();
      expect(videos.pause).toHaveBeenCalledTimes(1);
      await settle();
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

    it("plays and pauses on a tap on the sphere, never on a drag", async () => {
      const [entry] = editorEntries(sphereEntry("v1", "video_360"));
      renderStage({ entry });
      await settle();
      loadVideo(textureVideo(), { duration: 20 });
      tap();
      expect(videos.play).toHaveBeenCalledTimes(1);
      await settle();
      pointer(canvas(), "pointerdown", 1, 400, 200, "mouse");
      pointer(canvas(), "pointermove", 1, 200, 200, "mouse");
      pointer(canvas(), "pointerup", 1, 200, 200, "mouse");
      expect(videos.pause).not.toHaveBeenCalled();
      tap();
      expect(videos.pause).toHaveBeenCalledTimes(1);
    });

    it("follows the item's keyframes when the host has them, and its own path without asking for any", async () => {
      const own = sphereEntry("v1", "video_360");
      own.item = { ...own.item, keyframes: [{ time: 0, yaw: 2.5, pitch: 0, fov: 70 }] };
      const pathed = sphereEntry("v2", "video_360", {}, { motion: PATH });
      const [first, second] = editorEntries(own, pathed);
      const { show } = renderStage({ entry: first });
      await settle();
      expect(drawnView().yaw).toBeCloseTo(2.5, 6);
      show({ entry: second });
      await settle();
      expect(drawnView().yaw).toBeCloseTo(0.5, 6);
      expect(drawnView().fov).toBeCloseTo(50, 6);
      expect(mockApi.getKeyframes).not.toHaveBeenCalled();
    });

    it("asks for an item's keyframes once, and plays in the default view when they cannot be read", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const [first, photo, again] = editorEntries(
        sphereEntry("v1", "video_360"),
        makeSavedEntry(makeItem("p1")),
        sphereEntry("v1", "video_360"),
      );
      const { show } = renderStage({ entry: first });
      await settle();
      show({ entry: photo });
      await settle();
      show({ entry: again });
      await settle();
      expect(mockApi.getKeyframes).toHaveBeenCalledTimes(1);
      expect(drawnView().yaw).toBeCloseTo(0.4, 6);

      mockApi.getKeyframes.mockRejectedValueOnce(new Error("offline"));
      const [other] = editorEntries(sphereEntry("v9", "video_360", { yaw: -1 }));
      show({ entry: other });
      await settle();
      expect(rendered.live).toBe(1);
      expect(drawnView().yaw).toBeCloseTo(-1, 6);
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
      expect(within(document.body).getByRole("img", { name: "photo, May 12, 2024" })).toHaveAttribute("src", previewUrl("p1"));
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

    it("leaves no picture loading behind when a 360° photo unmounts", async () => {
      const media = catchMedia();
      const [entry] = editorEntries(sphereEntry("s1", "photo_360"));
      const { unmount } = renderStage({ entry });
      await settle();
      expect(media.images.some((img) => img.hasAttribute("src"))).toBe(true);
      unmount();
      expect(rendered.live).toBe(0);
      for (const img of media.images) expect(img).not.toHaveAttribute("src");
    });
  });

  describe("without WebGL", () => {
    it("says so for a 360° photo", async () => {
      fakeGL.fail = true;
      const [entry] = editorEntries(sphereEntry("s1", "photo_360"));
      renderStage({ entry });
      await settle();
      expect(alertText()).toBe("This device cannot show 360° views (WebGL unavailable).");
      expect(document.querySelector("canvas")).toBeNull();
      expect(document.querySelector("img")).toBeNull();
      expect(rendered.live).toBe(0);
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
      renderStage({ entry });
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
    });
  });
});

describe("the editor with a 360° video on its stage", () => {
  function show360(): SavedSlideshow {
    return makeShow([sphereEntry("v1", "video_360"), makeSavedEntry(makeItem("p1"))]);
  }

  const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });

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
});
