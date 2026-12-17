import { StrictMode, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { ApiError, api } from "@/api/client";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  drawnTransform,
  fakeCue,
  fakeGL,
  pointer,
  rendered,
  renderedMesh,
  resetRendered,
  stubLayout,
  stubPointerCapture,
  stubTextTracks,
  textTrack,
  trackModes,
  withVideoSound,
} from "@/components/viewer/viewerTestUtils";
import { AUTO_TURN_RAD_PER_S, autoFlatPath, flatTransform, flatViewAt } from "@/lib/cameraPath";
import { BACK_DEPTH_KEY } from "@/lib/history";
import { GALLERY_SETTINGS, PAUSED_PREFIX, PLAYING, PRESS_PLAY, SHOW_ENDED } from "@/lib/slideshow";
import { chooseSubtitles } from "@/lib/subtitles";
import { browserTimeZone, formatInstant } from "@/lib/time";
import { listenVideoKeys } from "@/lib/videoKeys";
import { toTransform } from "@/lib/zoom";
import type { FlatKeyframe, OrientationKeyframe, SlideshowEntry, SlideshowSettings } from "@/types";
import { SlideshowPlayer } from "./SlideshowPlayer";
import {
  catchMedia,
  loadVideo,
  makeEntry,
  setVideoTime,
  settle,
  showClock,
  stubImages,
  stubVideos,
} from "./slideshowTestUtils";

// The whole show in a browser that loads nothing and draws nothing by itself: the real engine,
// preloader, slides, bar, notices and map. A test steps the frames and the clock, lets each image
// load and makes each video report what a browser would.

// Every helper of the API the show reached for. It may ask for URLs, keyframes and subtitles,
// nothing else.
const apiUsed = vi.hoisted(() => new Set<string>());

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  const helpers: Record<string, unknown> = {
    getMediaUrl: vi.fn(),
    getKeyframes: vi.fn(),
    listSubtitles: vi.fn(),
    subtitlesUrl: actual.api.subtitlesUrl,
  };
  const recorded = new Proxy(helpers, {
    get(target, name) {
      if (typeof name === "string") apiUsed.add(name);
      return Reflect.get(target, name);
    },
  });
  return { ...actual, api: recorded };
});

// jsdom has no WebGL. The rest of three.js runs for real.
vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

// The real listener, behind a spy that counts how often the show registers it.
vi.mock("@/lib/videoKeys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/videoKeys")>();
  return { ...actual, listenVideoKeys: vi.fn(actual.listenVideoKeys) };
});

// One map for every useMap() call, with a size, so the controller moves it at once. The layers
// draw an element that carries what they were given.
const leaflet = vi.hoisted(() => ({
  map: {
    flyTo: vi.fn(),
    setView: vi.fn(),
    fitBounds: vi.fn(),
    getSize: () => ({ x: 288, y: 192 }),
    on: vi.fn(),
    off: vi.fn(),
    invalidateSize: vi.fn(),
    getContainer: () => document.createElement("div"),
    keyboard: { disable: vi.fn() },
    attributionControl: { setPrefix: vi.fn() },
  },
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: ReactNode }) => <div data-testid="map">{children}</div>,
  TileLayer: () => null,
  CircleMarker: ({ center }: { center: [number, number] }) => <span data-testid="dot" data-center={center.join(",")} />,
  Marker: ({ position, opacity }: { position: [number, number]; opacity: number }) => (
    <span data-testid="current" data-position={position.join(",")} data-opacity={opacity} />
  ),
  Polyline: ({ positions }: { positions: [number, number][] }) => (
    <span data-testid="line" data-positions={positions.map((p) => p.join(",")).join(" ")} />
  ),
  useMap: () => leaflet.map,
  useMapEvents: () => null,
}));

const getMediaUrl = vi.mocked(api.getMediaUrl);
const getKeyframes = vi.mocked(api.getKeyframes);
const listSubtitles = vi.mocked(api.listSubtitles);

const url = (id: string) => `https://s3.example/${id}`;
const IDENTITY = "translate(0px, 0px) scale(1)";
const STAGE = { width: 800, height: 450 };
const PHOTO = { width: 4000, height: 3000 };

const photo = (id: string, fields?: Partial<Omit<SlideshowEntry, "item">>, item?: Partial<SlideshowEntry["item"]>) =>
  makeEntry(id, item, fields);
const clip = (id: string, fields?: Partial<Omit<SlideshowEntry, "item">>) =>
  makeEntry(id, { media_type: "video" }, fields);
const sphere = (id: string) => makeEntry(id, { media_type: "photo_360" });
const photos = (...ids: string[]) => ids.map((id) => photo(id));

let clock: ReturnType<typeof showClock>;
let media: ReturnType<typeof catchMedia>;
let images: ReturnType<typeof stubImages>;
let videos: ReturnType<typeof stubVideos>;
let unstubCapture: () => void;

// jsdom traverses history in zero-delay timer steps; enough rounds let a traversal land.
async function settleHistory() {
  await act(async () => {
    for (let round = 0; round < 12; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRendered();
  clock = showClock();
  media = catchMedia();
  images = stubImages();
  videos = stubVideos();
  stubLayout({ w: STAGE.width, h: STAGE.height });
  unstubCapture = stubPointerCapture();
  getMediaUrl.mockImplementation(async (id) => url(id));
  getKeyframes.mockResolvedValue([]);
  listSubtitles.mockResolvedValue([]);
  apiUsed.clear();
});

afterEach(async () => {
  // While the stubs are still in place: the show is disposed under them.
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  unstubCapture();
  const doc = document as unknown as Record<string, unknown>;
  delete doc.hidden;
  delete doc.fullscreenElement;
  delete doc.exitFullscreen;
  // The entry the show owned is popped before the next test looks at history.
  await settleHistory();
});

interface OpenOptions {
  settings?: Partial<SlideshowSettings>;
  startIndex?: number;
  // The Video sound setting: whether videos start muted.
  startMuted?: boolean;
  title?: string;
  // The show's own URL (a saved slideshow's).
  url?: string | null;
  // Rendered beside the player.
  beside?: ReactNode;
}

// Mounts the player. Nothing is loaded yet: the first frame has not run.
function mount(entries: SlideshowEntry[], o: OpenOptions = {}) {
  const onClose = vi.fn<(index: number) => void>();
  const result = render(
    <>
      <SlideshowPlayer
        title={o.title ?? "Iceland"}
        entries={entries}
        settings={{ ...GALLERY_SETTINGS, ...o.settings }}
        startIndex={o.startIndex}
        currentUserId="me"
        onClose={onClose}
        url={o.url}
      />
      {o.beside}
    </>,
    { wrapper: withVideoSound(o.startMuted ?? false) },
  );
  return { onClose, unmount: result.unmount };
}

// Mounts the player, lets what loads by itself (the photos) load, and runs the first frame: a
// show that opens on a photo has it on the stage, at the start of its time.
async function open(entries: SlideshowEntry[], o: OpenOptions = {}) {
  const mounted = mount(entries, o);
  await settle();
  await clock.frame();
  return mounted;
}

// The pool element that loads the item now.
function videoOf(id: string): HTMLVideoElement {
  const video = media.videos.find((el) => el.getAttribute("src") === url(id));
  if (!video) throw new Error(`no video element loads ${url(id)}`);
  return video;
}

// Opens a show on a video: its metadata and first frame arrive, and the first frame of the show
// starts it.
async function openOnVideo(entries: SlideshowEntry[], o: OpenOptions = {}) {
  const mounted = mount(entries, o);
  await settle();
  const video = videoOf(entries[o.startIndex ?? 0].item.id);
  loadVideo(video);
  await settle();
  await clock.frame();
  return { ...mounted, video };
}

function own(target: object, name: string, value: unknown) {
  Object.defineProperty(target, name, { value, configurable: true });
}

// Found by its own attributes: with a dialog open over it the player is hidden from the
// accessibility tree, which the role queries read.
const root = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label^="Slideshow"]')!;
const stage = () => root().querySelector<HTMLElement>('[aria-live="off"]')!;
// The slides on the stage, bottom first.
const layers = () => [...stage().children] as HTMLElement[];
const onStage = () => layers().map((layer) => Number(layer.dataset.slide));
const layer = (index: number) => stage().querySelector<HTMLElement>(`[data-slide="${index}"]`);
const pictureOf = (index: number) => layer(index)?.querySelector<HTMLElement>("img, video") ?? null;
const bar = () => root().querySelector<HTMLElement>('[role="group"][aria-label="Slideshow controls"]')!;
const barButton = (name: string) => within(bar()).getByRole("button", { name, hidden: true });
// The bar's first button: Pause, Play or Play again.
const playButton = () => bar().querySelector("button")!;
const counter = () => bar().querySelector(".tabular-nums")!.textContent;
const slider = () => within(bar()).getByRole("slider", { hidden: true });
const fill = () => slider().querySelector<HTMLElement>(".origin-left")!;
const announced = () => root().querySelector('p[role="status"][aria-live="polite"]')!.textContent;
const alertText = () => within(root()).queryByRole("alert")?.textContent ?? null;

const pressSpace = (target: Element | Window = window) => {
  const down = fireEvent.keyDown(target, { key: " ", code: "Space" });
  const up = fireEvent.keyUp(target, { key: " ", code: "Space" });
  // Whether each was left to the browser.
  return { down, up };
};
const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(window, { key, ...init });

// How often the show called a media method on this element.
const callsOn = (method: { mock: { contexts: unknown[] } }, el: Element) =>
  method.mock.contexts.filter((context) => context === el).length;

function setHidden(hidden: boolean) {
  own(document, "hidden", hidden);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

// The yaw the sphere was last drawn with.
function yaw(): number {
  if (!rendered.camera) throw new Error("nothing rendered");
  return new THREE.Euler().setFromQuaternion(rendered.camera.quaternion, "YXZ").y;
}

// Where a photo of the stubbed size is drawn for a view of a path (drawnTransform).
function transformAt(path: readonly FlatKeyframe[], t: number): string {
  const view = flatViewAt(path, t);
  if (!view) throw new Error("no view");
  return toTransform(flatTransform(view, PHOTO, STAGE));
}

describe("SlideshowPlayer", () => {
  describe("advancing", () => {
    it("shows the first photo and the position", async () => {
      await open(photos("a", "b"));
      expect(onStage()).toEqual([0]);
      expect(pictureOf(0)).toBe(media.images.find((img) => img.getAttribute("src") === url("a")));
      expect(counter()).toBe("1 / 2");
      expect(root()).toHaveAttribute("data-phase", "running");
    });

    it("moves on after the photo's five seconds, through a crossfade", async () => {
      await open(photos("a", "b"));
      await clock.advance(4800);
      expect(counter()).toBe("1 / 2");
      expect(onStage()).toEqual([0]);

      await clock.advance(300);
      expect(counter()).toBe("2 / 2");
      // The next picture comes in over the first, which is still whole underneath.
      expect(onStage()).toEqual([0, 1]);
      const incoming = Number(layer(1)!.style.opacity);
      expect(incoming).toBeGreaterThan(0);
      expect(incoming).toBeLessThan(1);
      expect(layer(0)!.style.opacity).toBe("1");

      await clock.advance(600);
      expect(onStage()).toEqual([1]);
      expect(layer(1)!.style.opacity).toBe("1");
    });

    it("fills the progress bar as the show goes", async () => {
      await open(photos("a", "b"));
      expect(fill().style.transform).toBe("scaleX(0)");
      // Half way through the first of two.
      await clock.advance(2500);
      expect(fill().style.transform).toBe("scaleX(0.25)");
      await clock.advance(2500);
      await clock.advance(2500);
      expect(fill().style.transform).toBe("scaleX(0.75)");
    });

    it("ends on the last slide, which stays, and offers Play again and Close", async () => {
      await open(photos("a", "b"));
      await clock.advance(5000);
      await clock.advance(4900);
      expect(root()).toHaveAttribute("data-phase", "running");

      await clock.advance(100);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(counter()).toBe("2 / 2");
      expect(onStage()).toEqual([1]);
      expect(pictureOf(1)).not.toBeNull();
      expect(fill().style.transform).toBe("scaleX(1)");
      // In the bar and on the card over the picture.
      expect(screen.getAllByRole("button", { name: "Play again" })).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
      // And it stays that way.
      await clock.advance(10_000);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(onStage()).toEqual([1]);
    });

    it("plays an entry for its own time, along its own path", async () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 1, x: 0.5, y: 0.5, zoom: 4 },
      ];
      await open([photo("a", { duration_s: 10, motion: path }), photo("b")]);
      expect(drawnTransform(pictureOf(0)!)).toBe(transformAt(path, 0));
      await clock.advance(5000);
      // Half way through ten seconds, not at the end of the usual five.
      expect(counter()).toBe("1 / 2");
      expect(drawnTransform(pictureOf(0)!)).toBe(transformAt(path, 0.5));
      await clock.advance(4900);
      expect(counter()).toBe("1 / 2");
      await clock.advance(100);
      expect(counter()).toBe("2 / 2");
    });
  });

  describe("a clip's end", () => {
    it("starts a clip at its start", async () => {
      const { video } = await openOnVideo([clip("v", { clip_start_s: 2, clip_end_s: 5 }), photo("b")]);
      expect(video.currentTime).toBe(2);
      expect(pictureOf(0)).toBe(video);
      expect(callsOn(videos.play, video)).toBe(1);
    });

    it("ends the slide in the frame the video reaches the clip's end, and pauses it there", async () => {
      const { video } = await openOnVideo([clip("v", { clip_start_s: 2, clip_end_s: 5 }), photo("b")]);
      setVideoTime(video, 4.9);
      await clock.frame();
      expect(counter()).toBe("1 / 2");
      expect(callsOn(videos.pause, video)).toBe(0);

      setVideoTime(video, 5);
      await clock.frame();
      expect(callsOn(videos.pause, video)).toBeGreaterThan(0);
      expect(video.paused).toBe(true);
      expect(counter()).toBe("2 / 2");
      expect(layer(1)).not.toBeNull();
    });

    it("fills the progress bar by the clip, not by the file", async () => {
      const { video } = await openOnVideo([clip("v", { clip_start_s: 2, clip_end_s: 5 }), photo("b")]);
      setVideoTime(video, 3.5);
      await clock.frame();
      expect(fill().style.transform).toBe("scaleX(0.25)");
    });

    it("plays a whole video to its end", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")]);
      expect(video.currentTime).toBe(0);
      setVideoTime(video, 9.9);
      await clock.frame();
      expect(counter()).toBe("1 / 2");
      setVideoTime(video, 10, true);
      await clock.frame();
      expect(counter()).toBe("2 / 2");
    });

    it("plays to the video's end when the clip's end is past the file's length", async () => {
      const { video } = await openOnVideo([clip("v", { clip_end_s: 50 }), photo("b")]);
      setVideoTime(video, 9.9);
      await clock.frame();
      expect(counter()).toBe("1 / 2");
      setVideoTime(video, 10, true);
      await clock.frame();
      expect(counter()).toBe("2 / 2");
    });

    it("shows a video without the browser's controls", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")]);
      expect(video.controls).toBe(false);
      expect(video).not.toHaveAttribute("controls");
    });
  });

  describe("Space with a single handler", () => {
    it("registers the video keys once", async () => {
      await openOnVideo([clip("v"), photo("b")]);
      await clock.advance(500);
      expect(vi.mocked(listenVideoKeys)).toHaveBeenCalledTimes(1);
    });

    it("pauses and resumes the show and its video on Space, once each", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")]);
      expect(playButton()).toHaveAccessibleName("Pause");
      expect(callsOn(videos.play, video)).toBe(1);

      pressSpace();
      expect(playButton()).toHaveAccessibleName("Play");
      expect(callsOn(videos.pause, video)).toBe(1);
      expect(video.paused).toBe(true);
      await settle();
      // The video's own pause event is not taken for a second press.
      expect(root()).toHaveAttribute("data-paused", "user");

      pressSpace();
      expect(playButton()).toHaveAccessibleName("Pause");
      expect(callsOn(videos.play, video)).toBe(2);
      expect(callsOn(videos.pause, video)).toBe(1);
      await settle();
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("pauses on Space with the focus on Next, and does not press the button", async () => {
      await open(photos("a", "b", "c"));
      const next = barButton("Next slide");
      next.focus();
      const { down, up } = pressSpace(next);
      expect(root()).toHaveAttribute("data-paused", "user");
      // Neither the key nor its release is left to the browser, which would click the button.
      expect(down).toBe(false);
      expect(up).toBe(false);
      expect(counter()).toBe("1 / 3");
    });

    it("presses the focused button on Enter", async () => {
      await open(photos("a", "b", "c"));
      const next = barButton("Next slide");
      next.focus();
      // Left to the browser, which clicks the button.
      expect(fireEvent.keyDown(next, { key: "Enter", code: "Enter" })).toBe(true);
      expect(root()).toHaveAttribute("data-paused", "");
      fireEvent.click(next);
      expect(counter()).toBe("2 / 3");
    });

    it("leaves Space to a dialog that is open over the show", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")], {
        beside: (
          <Dialog open>
            <DialogContent>
              <DialogTitle>Albums</DialogTitle>
              <DialogDescription>Pick some</DialogDescription>
            </DialogContent>
          </Dialog>
        ),
      });
      const { down } = pressSpace();
      expect(down).toBe(true);
      expect(root()).toHaveAttribute("data-paused", "");
      expect(callsOn(videos.pause, video)).toBe(0);
      press("m");
      expect(video.muted).toBe(false);
    });

    it("mutes and unmutes on M, the bar's button and the video with it", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")]);
      expect(video.muted).toBe(false);
      expect(barButton("Mute")).toBeInTheDocument();

      press("m");
      expect(video.muted).toBe(true);
      expect(barButton("Unmute")).toBeInTheDocument();

      press("M");
      expect(video.muted).toBe(false);
      expect(barButton("Mute")).toBeInTheDocument();
      // The show went on meanwhile.
      expect(root()).toHaveAttribute("data-paused", "");
    });
  });

  describe("a pause stopping everything", () => {
    it("stops a photo's clock, its motion and the progress bar, and goes on from there", async () => {
      await open(photos("a", "b"));
      await clock.advance(1000);
      const transform = drawnTransform(pictureOf(0)!);
      const filled = fill().style.transform;
      // A fifth of the way along its slow zoom.
      expect(transform).toBe(transformAt(autoFlatPath(0), 0.2));
      expect(transform).not.toBe(IDENTITY);

      pressSpace();
      await clock.advance(10_000);
      expect(drawnTransform(pictureOf(0)!)).toBe(transform);
      expect(fill().style.transform).toBe(filled);
      expect(counter()).toBe("1 / 2");

      // Five seconds of playing time in all: one before the pause, four after it.
      pressSpace();
      await clock.advance(3800);
      expect(counter()).toBe("1 / 2");
      await clock.advance(300);
      expect(counter()).toBe("2 / 2");
    });

    it("stops a 360° photo's turn, and still draws it", async () => {
      await open([sphere("s"), photo("b")]);
      const start = yaw();
      await clock.advance(1000);
      const turned = yaw();
      expect(turned).toBeCloseTo(start - AUTO_TURN_RAD_PER_S, 6);

      pressSpace();
      const drawn = rendered.count;
      await clock.advance(3000);
      expect(yaw()).toBeCloseTo(turned, 9);
      // Drawn on every frame all the same: a drag turns the view of a paused show.
      expect(rendered.count).toBeGreaterThan(drawn);

      pressSpace();
      await clock.advance(1000);
      expect(yaw()).toBeCloseTo(turned - AUTO_TURN_RAD_PER_S, 6);
    });

    it("stops a failure notice's three seconds", async () => {
      getMediaUrl.mockImplementation(async (id) => {
        if (id === "gone") throw new ApiError("not found", 404);
        return url(id);
      });
      await open([photo("gone"), photo("b")]);
      expect(alertText()).toBe("You no longer have access to this item.");
      await clock.advance(2000);

      pressSpace();
      await clock.advance(10_000);
      expect(alertText()).toBe("You no longer have access to this item.");
      expect(counter()).toBe("1 / 2");

      pressSpace();
      await clock.advance(900);
      expect(alertText()).toBe("You no longer have access to this item.");
      await clock.advance(200);
      expect(counter()).toBe("2 / 2");
      expect(alertText()).toBeNull();
    });

    it("finishes a crossfade at once, so a paused screen is one whole slide", async () => {
      await open(photos("a", "b"));
      await clock.advance(5100);
      expect(onStage()).toEqual([0, 1]);

      pressSpace();
      expect(onStage()).toEqual([1]);
      expect(layer(1)!.style.opacity).toBe("1");
      expect(counter()).toBe("2 / 2");
      await clock.advance(1000);
      expect(onStage()).toEqual([1]);
    });

    it("pauses while the tab is hidden and resumes when it is shown again", async () => {
      await open(photos("a", "b"));
      await clock.advance(1000);

      setHidden(true);
      expect(root()).toHaveAttribute("data-paused", "hidden");
      expect(playButton()).toHaveAccessibleName("Play");
      await clock.advance(10_000);
      expect(counter()).toBe("1 / 2");

      setHidden(false);
      expect(root()).toHaveAttribute("data-paused", "");
      await clock.advance(3900);
      expect(counter()).toBe("1 / 2");
      await clock.advance(200);
      expect(counter()).toBe("2 / 2");
    });

    it("stays paused by the viewer when the tab is hidden and shown again", async () => {
      await open(photos("a", "b"));
      pressSpace();
      setHidden(true);
      expect(root()).toHaveAttribute("data-paused", "user");
      setHidden(false);
      expect(root()).toHaveAttribute("data-paused", "user");
      await clock.advance(10_000);
      expect(counter()).toBe("1 / 2");
    });
  });

  describe("stepping", () => {
    // A finger across the slide, from one x to another.
    function swipe(el: Element, fromX: number, toX: number, pointerType: "touch" | "mouse" = "touch") {
      pointer(el, "pointerdown", 1, fromX, 200, pointerType);
      pointer(el, "pointermove", 1, (fromX + toX) / 2, 204, pointerType);
      pointer(el, "pointermove", 1, toX, 208, pointerType);
      pointer(el, "pointerup", 1, toX, 208, pointerType);
    }

    it("steps on the arrow keys, at once and without a fade, and says which slide it is", async () => {
      await open(photos("a", "b", "c"));
      expect(announced()).toBe("");

      press("ArrowRight");
      expect(counter()).toBe("2 / 3");
      expect(onStage()).toEqual([1]);
      expect(layer(1)!.style.opacity).toBe("1");
      expect(announced()).toBe("Slide 2 of 3: photo");
      await clock.advance(300);
      expect(onStage()).toEqual([1]);

      // Only what comes next is held ready: the slide before is loaded again, on black.
      press("ArrowLeft");
      expect(counter()).toBe("1 / 3");
      expect(announced()).toBe("Slide 1 of 3: photo");
      expect(onStage()).toEqual([]);
      await settle();
      await clock.frame();
      expect(onStage()).toEqual([0]);
      expect(layer(0)!.style.opacity).toBe("1");
      // The show goes on playing through a step.
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("does nothing at either end", async () => {
      await open(photos("a", "b"));
      press("ArrowLeft");
      expect(counter()).toBe("1 / 2");
      expect(announced()).toBe("");

      press("ArrowRight");
      expect(counter()).toBe("2 / 2");
      press("ArrowRight");
      expect(counter()).toBe("2 / 2");
      expect(onStage()).toEqual([1]);
      expect(root()).toHaveAttribute("data-phase", "running");
    });

    it("ignores an arrow key that repeats while held", async () => {
      await open(photos("a", "b", "c"));
      press("ArrowRight", { repeat: true });
      expect(counter()).toBe("1 / 3");
      press("ArrowRight");
      press("ArrowRight", { repeat: true });
      expect(counter()).toBe("2 / 3");
    });

    it("leaves an arrow with Ctrl, Alt or Meta to the browser", async () => {
      await open(photos("a", "b", "c"));
      press("ArrowRight", { ctrlKey: true });
      press("ArrowRight", { altKey: true });
      press("ArrowRight", { metaKey: true });
      expect(counter()).toBe("1 / 3");
    });

    it("steps on the bar's Previous and Next, which are off at the ends", async () => {
      await open(photos("a", "b", "c"));
      const previous = barButton("Previous slide");
      const next = barButton("Next slide");
      expect(previous).toHaveAttribute("aria-disabled", "true");
      expect(previous).not.toBeDisabled();
      fireEvent.click(previous);
      expect(counter()).toBe("1 / 3");

      fireEvent.click(next);
      expect(counter()).toBe("2 / 3");
      expect(onStage()).toEqual([1]);
      expect(announced()).toBe("Slide 2 of 3: photo");
      expect(previous).not.toHaveAttribute("aria-disabled");
      fireEvent.click(next);
      expect(counter()).toBe("3 / 3");
      expect(next).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(next);
      expect(counter()).toBe("3 / 3");

      fireEvent.click(previous);
      expect(counter()).toBe("2 / 3");
    });

    it("steps on a finger's swipe over a flat slide", async () => {
      await open(photos("a", "b", "c"));
      swipe(layer(0)!, 600, 300);
      expect(counter()).toBe("2 / 3");
      expect(onStage()).toEqual([1]);
      expect(announced()).toBe("Slide 2 of 3: photo");
      swipe(layer(1)!, 300, 600);
      expect(counter()).toBe("1 / 3");
      // A swipe is no tap: the show plays on.
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("does not step on a mouse drag", async () => {
      await open(photos("a", "b", "c"));
      swipe(layer(0)!, 600, 300, "mouse");
      expect(counter()).toBe("1 / 3");
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("does not step on a swipe a second finger joined", async () => {
      await open(photos("a", "b", "c"));
      const slide = layer(0)!;
      pointer(slide, "pointerdown", 1, 600, 200);
      pointer(slide, "pointerdown", 2, 500, 300);
      pointer(slide, "pointermove", 1, 300, 200);
      pointer(slide, "pointerup", 2, 500, 300);
      pointer(slide, "pointerup", 1, 300, 200);
      expect(counter()).toBe("1 / 3");
      // The next gesture is a new one.
      swipe(slide, 600, 300);
      expect(counter()).toBe("2 / 3");
    });

    it("turns a 360° slide on a drag and does not step", async () => {
      await open([sphere("s"), photo("b")]);
      const canvas = layer(0)!.querySelector("canvas")!;
      const before = yaw();
      pointer(canvas, "pointerdown", 1, 600, 200);
      pointer(canvas, "pointermove", 1, 300, 200);
      pointer(canvas, "pointerup", 1, 300, 200);
      await clock.frame();
      expect(Math.abs(yaw() - before)).toBeGreaterThan(0.1);
      expect(counter()).toBe("1 / 2");
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("jumps to the entry under a click on the progress bar", async () => {
      await open(photos("a", "b", "c", "d"));
      const track = slider();
      vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 400, 16));
      // Three quarters of the way along: the last of four.
      fireEvent.click(track, { clientX: 100 + 350 });
      expect(counter()).toBe("4 / 4");
      expect(announced()).toBe("Slide 4 of 4: photo");
      await settle();
      await clock.frame();
      expect(onStage()).toEqual([3]);
      expect(track).toHaveAttribute("aria-valuenow", "4");
      expect(track).toHaveAttribute("aria-valuetext", "4 of 4: photo");

      fireEvent.click(track, { clientX: 100 + 150 });
      expect(counter()).toBe("2 / 4");
    });

    it("stays paused through a step, on the slide's first view", async () => {
      await open(photos("a", "b", "c"));
      await clock.advance(1000);
      pressSpace();
      expect(announced()).toBe("Paused. Slide 1 of 3: photo");

      press("ArrowRight");
      expect(counter()).toBe("2 / 3");
      expect(root()).toHaveAttribute("data-paused", "user");
      expect(root()).toHaveAttribute("data-phase", "running");
      const first = transformAt(autoFlatPath(1), 0);
      expect(drawnTransform(pictureOf(1)!)).toBe(first);
      await clock.advance(10_000);
      expect(drawnTransform(pictureOf(1)!)).toBe(first);
      expect(counter()).toBe("2 / 3");

      pressSpace();
      expect(announced()).toBe("Playing.");
      await clock.advance(5000);
      expect(counter()).toBe("3 / 3");
    });

    it("shows the entry before the last one, paused, on a step back from the end", async () => {
      await open(photos("a", "b"));
      await clock.advance(10_000);
      expect(root()).toHaveAttribute("data-phase", "ended");

      press("ArrowLeft");
      expect(counter()).toBe("1 / 2");
      expect(root()).toHaveAttribute("data-paused", "user");
      await settle();
      await clock.frame();
      expect(onStage()).toEqual([0]);
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(root()).toHaveAttribute("data-paused", "user");
      await clock.advance(10_000);
      expect(counter()).toBe("1 / 2");
    });

    it("says nothing when the clock moves the show on", async () => {
      await open(photos("a", "b", "c"));
      await clock.advance(5600);
      expect(counter()).toBe("2 / 3");
      expect(announced()).toBe("");
    });
  });

  describe("a slide that is not ready", () => {
    it("waits on black with Loading…, however long, then gives the slide its whole time", async () => {
      images.hold(url("b"));
      await open(photos("a", "b", "c"));
      await clock.advance(5000);
      expect(counter()).toBe("2 / 3");
      expect(root()).toHaveAttribute("data-phase", "loading");
      expect(within(root()).getByText("Loading…")).toHaveAttribute("role", "status");

      // The first photo fades out and is gone: never the old picture under the new counter.
      await clock.advance(250);
      expect(onStage()).toEqual([]);

      await clock.advance(20_000);
      expect(counter()).toBe("2 / 3");
      expect(root()).toHaveAttribute("data-phase", "loading");
      expect(onStage()).toEqual([]);
      expect(within(root()).getByText("Loading…")).toBeInTheDocument();

      await images.release(url("b"));
      await clock.frame();
      expect(onStage()).toEqual([1]);
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(within(root()).queryByText("Loading…")).not.toBeInTheDocument();

      // Five seconds from when it came, not from when its turn began.
      await clock.advance(4900);
      expect(counter()).toBe("2 / 3");
      await clock.advance(100);
      expect(counter()).toBe("3 / 3");
    });

    it("can be stepped past", async () => {
      images.hold(url("b"));
      await open(photos("a", "b", "c"));
      press("ArrowRight");
      expect(counter()).toBe("2 / 3");
      expect(root()).toHaveAttribute("data-phase", "loading");
      expect(onStage()).toEqual([]);

      press("ArrowRight");
      await settle();
      await clock.frame();
      expect(counter()).toBe("3 / 3");
      expect(onStage()).toEqual([2]);
      expect(root()).toHaveAttribute("data-phase", "running");
    });
  });

  describe("a slide that fails", () => {
    const GONE = "You no longer have access to this item.";

    function failUrls(failure: (id: string) => Error | null) {
      getMediaUrl.mockImplementation(async (id) => {
        const error = failure(id);
        if (error) throw error;
        return url(id);
      });
    }

    // A video whose sound loads and whose picture does not, as a browser without its codec has it.
    function loadWithoutPicture(video: HTMLVideoElement) {
      act(() => {
        own(video, "duration", 10);
        own(video, "videoWidth", 0);
        own(video, "videoHeight", 0);
        own(video, "readyState", 2);
        video.dispatchEvent(new Event("loadedmetadata"));
        video.dispatchEvent(new Event("loadeddata"));
      });
    }

    it("says that an item is gone for three seconds, then moves on", async () => {
      failUrls((id) => (id === "b" ? new ApiError("not found", 404) : null));
      await open(photos("a", "b", "c"));
      expect(alertText()).toBeNull();
      await clock.advance(5000);
      // The photo before it fades out first.
      await clock.advance(250);
      expect(alertText()).toBe(GONE);
      expect(counter()).toBe("2 / 3");
      expect(root()).toHaveAttribute("data-phase", "failed");
      expect(onStage()).toEqual([]);

      await clock.advance(2800);
      expect(alertText()).toBe(GONE);
      await clock.advance(300);
      expect(alertText()).toBeNull();
      expect(counter()).toBe("3 / 3");
      expect(onStage()).toEqual([2]);
    });

    it("says that this browser cannot show a HEIC photo", async () => {
      await images.refuse(url("h"));
      await open([photo("h", {}, { filename: "IMG_0001.HEIC" }), photo("b")]);
      expect(alertText()).toBe("This browser cannot show HEIC photos.");
      await clock.advance(3000);
      expect(counter()).toBe("2 / 2");
      expect(alertText()).toBeNull();
    });

    it("says that a photo could not be loaded", async () => {
      await images.refuse(url("a"));
      await open(photos("a", "b"));
      // Tried a second time at its turn, and refused again.
      await clock.frame();
      expect(alertText()).toBe("This photo could not be loaded.");
    });

    it("links to the playback guide for a video without a picture", async () => {
      mount([clip("v"), photo("b")]);
      await settle();
      loadWithoutPicture(videoOf("v"));
      // At its turn it is tried once more, and has no picture then either.
      await clock.frame();
      loadWithoutPicture(videoOf("v"));
      await clock.frame();
      expect(within(root()).getByRole("link", { name: "How to enable HEVC playback" })).toBeInTheDocument();
      expect(root()).toHaveAttribute("data-phase", "failed");
      await clock.advance(3000);
      expect(counter()).toBe("2 / 2");
      expect(within(root()).queryByRole("link")).not.toBeInTheDocument();
    });

    it("says that the device has no WebGL, and tries the next 360° entry all the same", async () => {
      fakeGL.fail = true;
      await open([sphere("s1"), sphere("s2")]);
      expect(alertText()).toBe("This device cannot show 360° views (WebGL unavailable).");
      expect(onStage()).toEqual([]);

      fakeGL.fail = false;
      await clock.advance(3000);
      await clock.frame();
      expect(counter()).toBe("2 / 2");
      expect(alertText()).toBeNull();
      expect(layer(1)!.querySelector("canvas")).not.toBeNull();
      expect(rendered.live).toBe(1);
    });

    it("says that the 360° view stopped when the browser takes its context, then moves on", async () => {
      await open([sphere("s"), photo("b")]);
      await clock.advance(1000);
      act(() => {
        layer(0)!.querySelector("canvas")!.dispatchEvent(new Event("webglcontextlost"));
      });
      await clock.frame();
      expect(alertText()).toBe("The 360° view stopped: the browser lost its graphics context.");
      expect(onStage()).toEqual([]);
      expect(rendered.live).toBe(0);

      await clock.advance(3000);
      await clock.frame();
      expect(counter()).toBe("2 / 2");
      expect(alertText()).toBeNull();
      expect(onStage()).toEqual([1]);
    });

    it("ends the show on a last entry that fails, with its notice", async () => {
      failUrls((id) => (id === "b" ? new ApiError("not found", 404) : null));
      await open(photos("a", "b"));
      await clock.advance(5250);
      expect(alertText()).toBe(GONE);
      await clock.advance(3000);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(alertText()).toBe(GONE);
      expect(onStage()).toEqual([]);
      expect(screen.getAllByRole("button", { name: "Play again" })).toHaveLength(2);
    });

    it("pauses on the third entry in a row that cannot be loaded", async () => {
      failUrls((id) => (id.startsWith("x") ? new Error("offline") : null));
      await open([photo("a"), photo("x1"), photo("x2"), photo("x3"), photo("b")]);
      await clock.advance(5000);
      await clock.advance(400);
      expect(counter()).toBe("2 / 5");
      expect(alertText()).toBe("This photo could not be loaded.");
      expect(root()).toHaveAttribute("data-paused", "");

      await clock.advance(3100);
      expect(counter()).toBe("3 / 5");
      expect(root()).toHaveAttribute("data-paused", "");

      await clock.advance(3100);
      expect(counter()).toBe("4 / 5");
      expect(alertText()).toBe("This photo could not be loaded.");
      expect(root()).toHaveAttribute("data-phase", "failed");
      expect(root()).toHaveAttribute("data-paused", "user");
      // It stays there, and does not walk through whatever else cannot be loaded.
      await clock.advance(10_000);
      expect(counter()).toBe("4 / 5");

      // Play goes on from the notice.
      pressSpace();
      await clock.advance(3100);
      expect(counter()).toBe("5 / 5");
      expect(alertText()).toBeNull();
    });
  });

  describe("reduced motion", () => {
    beforeEach(() => {
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)" }));
    });

    const located = [
      photo("a", {}, { lat: 64.1, lng: -21.9 }),
      photo("b", {}, { lat: 63.4, lng: -19 }),
    ];

    it("keeps a photo still", async () => {
      await open(photos("a", "b"));
      expect(drawnTransform(pictureOf(0)!)).toBe(IDENTITY);
      await clock.advance(2500);
      expect(drawnTransform(pictureOf(0)!)).toBe(IDENTITY);
      await clock.advance(2400);
      expect(drawnTransform(pictureOf(0)!)).toBe(IDENTITY);
    });

    it("cuts from slide to slide", async () => {
      await open(photos("a", "b"));
      // The first slide is there whole, with no fade in.
      expect(layer(0)!.style.opacity).toBe("1");
      await clock.advance(5000);
      expect(counter()).toBe("2 / 2");
      expect(onStage()).toEqual([1]);
      expect(layer(1)!.style.opacity).toBe("1");
    });

    it("does not turn a 360° photo", async () => {
      await open([sphere("s"), photo("b")]);
      const start = yaw();
      await clock.advance(3000);
      expect(yaw()).toBeCloseTo(start, 9);
    });

    it("moves the map to each entry without a flight", async () => {
      await open(located);
      expect(leaflet.map.setView).toHaveBeenCalledTimes(1);
      expect(leaflet.map.setView).toHaveBeenLastCalledWith([64.1, -21.9], 13, { animate: false });
      await clock.advance(5000);
      expect(leaflet.map.setView).toHaveBeenCalledTimes(2);
      expect(leaflet.map.setView).toHaveBeenLastCalledWith([63.4, -19], 13, { animate: false });
      expect(leaflet.map.flyTo).not.toHaveBeenCalled();
    });

    it("still plays an entry's own path", async () => {
      const path: FlatKeyframe[] = [
        { t: 0, x: 0.5, y: 0.5, zoom: 1 },
        { t: 1, x: 0.5, y: 0.5, zoom: 4 },
      ];
      await open([photo("a", { motion: path }), photo("b")]);
      expect(drawnTransform(pictureOf(0)!)).toBe(IDENTITY);
      await clock.advance(2500);
      expect(drawnTransform(pictureOf(0)!)).toBe(transformAt(path, 0.5));
      expect(drawnTransform(pictureOf(0)!)).not.toBe(IDENTITY);
    });
  });

  describe("the map", () => {
    // Iceland, then Vienna; the flight between them has no position; then Budapest.
    const trip = [
      photo("reykjavik", {}, { lat: 64.1, lng: -21.9 }),
      photo("vik", {}, { lat: 63.4, lng: -19 }),
      photo("vienna", {}, { lat: 48.2, lng: 16.4 }),
      photo("flight"),
      photo("budapest", {}, { lat: 47.5, lng: 19.05 }),
    ];
    const dots = () => screen.getAllByTestId("dot").map((dot) => dot.dataset.center);
    const current = () => screen.getByTestId("current");
    const line = () => screen.queryByTestId("line")?.dataset.positions ?? null;
    const flights = () => leaflet.map.flyTo.mock.calls.map((call) => call[0] as [number, number]);

    it("has a dot for every entry with a position and the green marker on the entry on show", async () => {
      await open(trip, { startIndex: 1 });
      expect(dots()).toEqual(["64.1,-21.9", "63.4,-19", "48.2,16.4", "47.5,19.05"]);
      expect(current()).toHaveAttribute("data-position", "63.4,-19");
      expect(current()).toHaveAttribute("data-opacity", "1");
      expect(flights()).toEqual([[63.4, -19]]);
    });

    it("draws its line from the entry the show opened on, growing as the show goes", async () => {
      await open(trip, { startIndex: 1 });
      // One place is no line yet.
      expect(line()).toBeNull();

      await clock.advance(5000);
      expect(counter()).toBe("3 / 5");
      expect(line()).toBe("63.4,-19 48.2,16.4");
      expect(current()).toHaveAttribute("data-position", "48.2,16.4");
      expect(flights()).toEqual([
        [63.4, -19],
        [48.2, 16.4],
      ]);

      // An entry without a position leaves the map where it was, its marker dimmed.
      await clock.advance(5000);
      expect(counter()).toBe("4 / 5");
      expect(line()).toBe("63.4,-19 48.2,16.4");
      expect(current()).toHaveAttribute("data-position", "48.2,16.4");
      expect(current()).toHaveAttribute("data-opacity", "0.45");
      expect(flights()).toHaveLength(2);

      await clock.advance(5000);
      expect(counter()).toBe("5 / 5");
      expect(line()).toBe("63.4,-19 48.2,16.4 47.5,19.05");
      expect(current()).toHaveAttribute("data-opacity", "1");
      expect(flights()).toHaveLength(3);
      expect(flights()[2]).toEqual([47.5, 19.05]);
      expect(leaflet.map.setView).not.toHaveBeenCalled();
    });

    it("starts its line at an entry before the start once the viewer stepped back to it", async () => {
      await open(trip, { startIndex: 1 });
      press("ArrowLeft");
      expect(counter()).toBe("1 / 5");
      expect(current()).toHaveAttribute("data-position", "64.1,-21.9");
      press("ArrowRight");
      expect(line()).toBe("64.1,-21.9 63.4,-19");
      press("ArrowRight");
      expect(line()).toBe("64.1,-21.9 63.4,-19 48.2,16.4");
    });

    it("has no map in a show without a position", async () => {
      await open(photos("a", "b"));
      expect(screen.queryByTestId("map")).not.toBeInTheDocument();
    });

    it("asks the server for media URLs, keyframes and subtitles only, in a whole show", async () => {
      const show = [
        photo("reykjavik", {}, { lat: 64.1, lng: -21.9 }),
        makeEntry("drive", { media_type: "video_360", lat: 63.4, lng: -19 }),
        photo("budapest", {}, { lat: 47.5, lng: 19.05 }),
      ];
      await open(show);
      const video = videoOf("drive");
      loadVideo(video, { width: 5760, height: 2880 });
      await clock.advance(5000);
      // The photo fades to black before the sphere is made.
      await clock.advance(300);
      expect(counter()).toBe("2 / 3");
      expect(layer(1)!.querySelector("canvas")).not.toBeNull();

      setVideoTime(video, 10, true);
      await clock.frame();
      await clock.advance(300);
      expect(counter()).toBe("3 / 3");
      await clock.advance(5300);
      expect(root()).toHaveAttribute("data-phase", "ended");

      expect(line()).toBe("64.1,-21.9 63.4,-19 47.5,19.05");
      expect([...apiUsed].sort()).toEqual(["getKeyframes", "getMediaUrl", "listSubtitles"]);
      expect(getMediaUrl.mock.calls.map(([id]) => id).sort()).toEqual(["budapest", "drive", "reykjavik"]);
      expect(getKeyframes).toHaveBeenCalledWith("drive");
    });
  });

  describe("focus in and back", () => {
    // A page with the button that opens the show, as the gallery has one.
    function Host({ entries, title = "Iceland" }: { entries: SlideshowEntry[]; title?: string }) {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Play slideshow
          </button>
          {open && (
            <SlideshowPlayer
              title={title}
              entries={entries}
              settings={GALLERY_SETTINGS}
              currentUserId="me"
              onClose={() => setOpen(false)}
            />
          )}
        </>
      );
    }

    async function openFromButton(entries: SlideshowEntry[], title?: string) {
      render(<Host entries={entries} title={title} />, { wrapper: withVideoSound(false) });
      const opener = screen.getByRole("button", { name: "Play slideshow" });
      opener.focus();
      fireEvent.click(opener);
      await settle();
      await clock.frame();
      return opener;
    }

    it("takes the focus as it opens, as a dialog named after the gallery", async () => {
      await openFromButton(photos("a", "b"));
      const dialog = screen.getByRole("dialog", { name: "Slideshow: Iceland" });
      expect(dialog).toBe(root());
      expect(dialog).toHaveFocus();
      expect(dialog).toHaveAttribute("aria-modal", "true");
      // A view of the app, not one of its dialogs: its own listeners take the keys.
      expect(dialog).not.toHaveAttribute("data-app-dialog");
    });

    it("is named Slideshow for a gallery without a title", async () => {
      await openFromButton(photos("a", "b"), "");
      expect(screen.getByRole("dialog", { name: "Slideshow" })).toHaveFocus();
    });

    it("gives Tab the Pause button first", async () => {
      await openFromButton(photos("a", "b"));
      await userEvent.tab();
      expect(barButton("Pause")).toHaveFocus();
    });

    it("wraps Shift+Tab from Pause to the last control, and Tab back", async () => {
      await openFromButton(photos("a", "b"));
      barButton("Pause").focus();
      await userEvent.tab({ shift: true });
      expect(barButton("Close slideshow")).toHaveFocus();
      await userEvent.tab();
      expect(barButton("Pause")).toHaveFocus();
    });

    it("wraps to the map's last button, and to its pill while the map is hidden", async () => {
      await openFromButton([photo("a", {}, { lat: 64.1, lng: -21.9 }), photo("b")]);
      barButton("Pause").focus();
      await userEvent.tab({ shift: true });
      expect(screen.getByRole("button", { name: "Hide map" })).toHaveFocus();

      fireEvent.click(screen.getByRole("button", { name: "Hide map" }));
      barButton("Pause").focus();
      await userEvent.tab({ shift: true });
      // Not one of the corner buttons, which stay mounted in the hidden map's box.
      expect(screen.getByRole("button", { name: "Show map" })).toHaveFocus();
      await userEvent.tab();
      expect(barButton("Pause")).toHaveFocus();
    });

    it("brings Tab back in when the focus fell to the page", async () => {
      await openFromButton(photos("a", "b"));
      act(() => (document.activeElement as HTMLElement).blur());
      expect(document.body).toHaveFocus();
      await userEvent.tab();
      expect(barButton("Pause")).toHaveFocus();
    });

    it("gives the focus back to the button that opened it", async () => {
      const opener = await openFromButton(photos("a", "b"));
      expect(opener).not.toHaveFocus();
      fireEvent.click(barButton("Close slideshow"));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(opener).toHaveFocus();
    });
  });

  describe("the back gesture", () => {
    const depth = () => ((window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] as number) ?? 0;
    const location = () => window.location.pathname + window.location.search;

    it("owns a history entry while it is open, under the page's URL", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/trips/t1?item=a");
      const before = depth();
      const { unmount } = await open(photos("a", "b"));
      await settleHistory();
      expect(depth()).toBe(before + 1);
      expect(location()).toBe("/trips/t1?item=a");

      press("ArrowRight");
      await settleHistory();
      expect(location()).toBe("/trips/t1?item=a");

      unmount();
      await settleHistory();
      expect(depth()).toBe(before);
      expect(location()).toBe("/trips/t1?item=a");
    });

    // A saved slideshow (#103): a reload or a copied link opens it again.
    it("shows its own URL on its entry when given one, and gives the page's back when it closes", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/albums");
      const before = depth();
      const show = "/albums/0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11/slideshows/7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
      const { unmount } = await open(photos("a", "b"), { url: show });
      await settleHistory();
      expect(depth()).toBe(before + 1);
      expect(location()).toBe(show);

      press("ArrowRight");
      await settleHistory();
      expect(location()).toBe(show);

      unmount();
      await settleHistory();
      expect(depth()).toBe(before);
      expect(location()).toBe("/albums");
    });

    it("closes on back, with the entry it was on", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/trips/t1?item=a");
      const { onClose } = await open(photos("a", "b", "c"));
      await settleHistory();
      press("ArrowRight");

      act(() => window.history.back());
      await settleHistory();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(1);
      expect(location()).toBe("/trips/t1?item=a");
    });

    it("closes on Escape, with the entry it was on", async () => {
      const { onClose } = await open(photos("a", "b", "c"), { startIndex: 1 });
      press("ArrowRight");
      press("Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(2);
    });

    it("closes on the bar's Close button", async () => {
      const { onClose } = await open(photos("a", "b", "c"));
      await clock.advance(5600);
      fireEvent.click(barButton("Close slideshow"));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(1);
    });

    it("closes on the end card's Close button, on the last entry", async () => {
      const { onClose } = await open(photos("a", "b"));
      await clock.advance(10_000);
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(1);
    });

    it("leaves full screen on Escape before it closes", async () => {
      const { onClose } = await open(photos("a", "b"));
      const exitFullscreen = vi.fn(() => Promise.resolve());
      own(document, "fullscreenElement", root());
      own(document, "exitFullscreen", exitFullscreen);

      press("Escape");
      expect(exitFullscreen).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();

      // Out of full screen, the next Escape closes the show.
      own(document, "fullscreenElement", null);
      press("Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("leaves Escape to a dialog that is open over the show", async () => {
      const { onClose } = await open(photos("a", "b"));
      const over = document.createElement("div");
      over.setAttribute("data-app-dialog", "");
      over.setAttribute("data-state", "open");
      document.body.append(over);
      try {
        press("Escape");
        press("ArrowRight");
        expect(onClose).not.toHaveBeenCalled();
        expect(counter()).toBe("1 / 2");
      } finally {
        over.remove();
      }
    });
  });

  // A press and a release in place: a click of the mouse, or a finger's tap.
  function tap(el: Element, pointerType: "touch" | "mouse" = "mouse") {
    pointer(el, "pointerdown", 1, 400, 200, pointerType);
    pointer(el, "pointerup", 1, 400, 200, pointerType);
  }

  // The play or pause icon that pops up in the middle of the picture.
  const flash = () => screen.queryByTestId("playback-flash");
  const sphereClip = (id: string, item?: Partial<SlideshowEntry["item"]>) =>
    makeEntry(id, { media_type: "video_360", ...item });
  // The Play button over the picture of a show the browser would not start, with the sentence
  // that says why it is there.
  const bigPlay = () => within(root()).queryByRole("button", { name: "Play", description: PRESS_PLAY });

  // Opens a show on a video the browser refuses to play until the page has had a click.
  async function openRefused(entries: SlideshowEntry[]) {
    const mounted = mount(entries);
    await settle();
    const video = videoOf(entries[0].item.id);
    videos.refuse(video);
    loadVideo(video);
    await settle();
    await clock.frame();
    return { ...mounted, video };
  }

  describe("sound", () => {
    it("plays the first video with sound when the Video sound setting says with sound", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")], { startMuted: false });
      expect(callsOn(videos.play, video)).toBe(1);
      expect(video.muted).toBe(false);
      expect(barButton("Mute")).toBeInTheDocument();
    });

    it("plays the first video muted when the setting says muted, until M gives it its sound", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")], { startMuted: true });
      expect(callsOn(videos.play, video)).toBe(1);
      expect(video.muted).toBe(true);
      expect(barButton("Unmute")).toBeInTheDocument();

      press("m");
      expect(video.muted).toBe(false);
      expect(barButton("Mute")).toBeInTheDocument();
    });

    it("keeps an entry without sound muted whatever M says", async () => {
      const { video } = await openOnVideo([clip("quiet", { sound: false }), clip("loud")]);
      // The show has its sound: only this entry is silent.
      expect(barButton("Mute")).toBeInTheDocument();
      expect(video.muted).toBe(true);

      press("m");
      expect(barButton("Unmute")).toBeInTheDocument();
      expect(video.muted).toBe(true);
      press("m");
      expect(barButton("Mute")).toBeInTheDocument();
      expect(video.muted).toBe(true);

      // The entry after it has sound, and plays with it.
      const next = videoOf("loud");
      loadVideo(next);
      await settle();
      setVideoTime(video, 10, true);
      await clock.frame();
      expect(counter()).toBe("2 / 2");
      expect(callsOn(videos.play, next)).toBe(1);
      expect(next.muted).toBe(false);
    });

    it("offers Play when the browser refuses to start a video, and does not mute the show", async () => {
      const { video } = await openRefused([clip("v"), photo("b")]);
      expect(callsOn(videos.play, video)).toBe(1);
      expect(video.paused).toBe(true);
      expect(root()).toHaveAttribute("data-paused", "blocked");
      expect(bigPlay()).toBeInTheDocument();
      // The show keeps its sound: it waits for the click and does not start silent instead.
      expect(video.muted).toBe(false);
      expect(barButton("Mute")).toBeInTheDocument();

      await clock.advance(10_000);
      expect(counter()).toBe("1 / 2");
      expect(callsOn(videos.play, video)).toBe(1);
      expect(root()).toHaveAttribute("data-paused", "blocked");
    });

    it("plays the video inside the click on Play, with its sound, and the show goes on", async () => {
      const { video } = await openRefused([clip("v"), photo("b")]);
      // A click is what the browser waited for.
      videos.allow(video);
      fireEvent.click(bigPlay()!);
      // Before the click returns: only there may a browser let it play with sound.
      expect(callsOn(videos.play, video)).toBe(2);
      expect(video.paused).toBe(false);
      expect(video.muted).toBe(false);
      await settle();
      expect(root()).toHaveAttribute("data-paused", "");
      expect(bigPlay()).not.toBeInTheDocument();
      expect(playButton()).toHaveAccessibleName("Pause");

      setVideoTime(video, 10, true);
      await clock.frame();
      expect(counter()).toBe("2 / 2");
    });
  });

  describe("subtitles", () => {
    let stub: ReturnType<typeof stubTextTracks>;
    const overlay = () => within(root()).queryByTestId("subtitles");
    const captions = () => within(bar()).queryByRole("button", { name: /subtitles/i, hidden: true });

    // Each item's languages; an item that is not named has none.
    function serveSubtitles(languages: Record<string, string[]>) {
      listSubtitles.mockImplementation(async (id) =>
        (languages[id] ?? []).map((language) => ({ language, cues: 1, updated_at: "v1" })),
      );
    }

    // Steps to a video that is next, whose first frame arrives.
    async function stepToVideo(id: string) {
      loadVideo(videoOf(id));
      await settle();
      press("ArrowRight");
      await settle();
      return videoOf(id);
    }

    beforeEach(() => {
      stub = stubTextTracks();
    });

    afterEach(() => {
      cleanup();
      act(() => chooseSubtitles(undefined));
      stub.restore();
    });

    it("are drawn by the show over its stage, of the video on it", async () => {
      serveSubtitles({ a: ["en", "hu"] });
      const { video } = await openOnVideo([clip("a"), photo("b")]);
      await settle();
      // No browser controls, no browser drawing.
      expect(trackModes(video)).toBe("en:hidden hu:disabled");
      act(() => textTrack(video, "en").due(fakeCue("Hello")));
      expect(overlay()).toHaveTextContent("Hello");
      // Beside the stage, which a fade and an entry's camera path move: over the bar's band in the
      // DOM, and under the map, which a mouse can enlarge over them.
      expect(stage()).not.toContainElement(overlay());
      expect(overlay()).toHaveClass("z-[900]", "pointer-events-none");
      expect(bar().compareDocumentPosition(overlay()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      // The cue goes with its video.
      press("ArrowRight");
      await settle();
      expect(overlay()).not.toBeInTheDocument();
      expect(video.querySelectorAll("track")).toHaveLength(0);
    });

    it("are drawn the same way over a 360° video", async () => {
      serveSubtitles({ drive: ["en"] });
      const { video } = await openOnVideo([sphereClip("drive"), photo("b")]);
      await settle();
      expect(trackModes(video)).toBe("en:hidden");
      act(() => textTrack(video, "en").due(fakeCue("Look left")));
      expect(overlay()).toHaveTextContent("Look left");
      expect(stage()).not.toContainElement(overlay());
    });

    it("follow the show over its two video elements, each with its own entry's alone", async () => {
      serveSubtitles({ a: ["en"], b: ["hu"], c: ["en", "de"] });
      const { video: first } = await openOnVideo([clip("a"), clip("b"), clip("c")]);
      await settle();
      expect(trackModes(first)).toBe("en:hidden");

      const second = await stepToVideo("b");
      expect(second).not.toBe(first);
      expect(trackModes(second)).toBe("hu:hidden");
      expect(first.querySelectorAll("track")).toHaveLength(0);

      // The first element again, with another video and that one's tracks.
      const third = await stepToVideo("c");
      expect(third).toBe(first);
      expect(trackModes(third)).toBe("en:hidden de:disabled");
      expect([...third.querySelectorAll("track")].map((t) => t.getAttribute("src"))).toEqual([
        expect.stringContaining("/media/c/subtitles/en"),
        expect.stringContaining("/media/c/subtitles/de"),
      ]);
      expect(second.querySelectorAll("track")).toHaveLength(0);
    });

    it("are asked for as their video comes on show, and never for a photo", async () => {
      await open([photo("a"), clip("b"), sphere("c")]);
      expect(listSubtitles).not.toHaveBeenCalled();
      await stepToVideo("b");
      expect(listSubtitles).toHaveBeenCalledExactlyOnceWith("b", expect.any(AbortSignal));
      press("ArrowRight");
      await settle();
      expect(counter()).toBe("3 / 3");
      expect(listSubtitles).toHaveBeenCalledTimes(1);
    });

    it("are changed by C and by the bar's button, and the choice goes along to the next video", async () => {
      serveSubtitles({ a: ["en", "hu"], b: ["en", "hu"] });
      const { video } = await openOnVideo([clip("a"), clip("b")]);
      await settle();
      expect(captions()).toHaveAccessibleName("Subtitles: English");

      // Not left to the browser.
      expect(press("c")).toBe(false);
      expect(trackModes(video)).toBe("en:disabled hu:hidden");
      expect(captions()).toHaveAccessibleName("Subtitles: Hungarian");
      expect(overlay()).toHaveTextContent("Subtitles: Hungarian");

      const next = await stepToVideo("b");
      expect(trackModes(next)).toBe("en:disabled hu:hidden");
      // What was said of the one before is not said of this one.
      expect(overlay()).toHaveTextContent("");

      fireEvent.click(captions()!);
      expect(trackModes(next)).toBe("en:disabled hu:disabled");
      expect(captions()).toHaveAccessibleName("Subtitles: off");
      // The show plays on.
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("have a button in the bar from the first video with any, which then stays in its place", async () => {
      serveSubtitles({ b: ["en"] });
      await open([photo("a"), clip("b"), photo("c")]);
      expect(captions()).not.toBeInTheDocument();
      // C is the page's where there is nothing to change.
      expect(press("c")).toBe(true);

      await stepToVideo("b");
      expect(captions()).toHaveAccessibleName("Subtitles: English");
      expect(captions()).not.toHaveAttribute("aria-disabled");

      press("ArrowRight");
      await settle();
      expect(counter()).toBe("3 / 3");
      expect(captions()).toHaveAccessibleName("No subtitles");
      expect(captions()).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(captions()!);
      expect(press("c")).toBe(true);

      // And is of use again on the way back.
      press("ArrowLeft");
      await settle();
      expect(captions()).toHaveAccessibleName("Subtitles: English");
    });

    it("bring the bar back on C, whose button shows what is on now", async () => {
      serveSubtitles({ a: ["en"] });
      await openOnVideo([clip("a"), photo("b")]);
      await clock.advance(3100);
      expect(bar()).toHaveClass("opacity-0");
      press("c");
      expect(bar()).not.toHaveClass("opacity-0");
      expect(captions()).toHaveAccessibleName("Subtitles: off");
    });

    it("leave C to a dialog that is open over the show", async () => {
      serveSubtitles({ a: ["en", "hu"] });
      const { video } = await openOnVideo([clip("a"), photo("b")], {
        beside: (
          <Dialog open>
            <DialogContent>
              <DialogTitle>Albums</DialogTitle>
              <DialogDescription>Pick some</DialogDescription>
            </DialogContent>
          </Dialog>
        ),
      });
      await settle();
      expect(press("c")).toBe(true);
      expect(trackModes(video)).toBe("en:hidden hu:disabled");
    });

    it("stay clear of the map, whatever size the viewer gives it", async () => {
      serveSubtitles({ a: ["en"] });
      const located = makeEntry("a", { media_type: "video", lat: 47.5, lng: 19.05 });
      await openOnVideo([located, photo("b")]);
      await settle();
      const map = (name: string) => fireEvent.click(within(root()).getByRole("button", { name }));
      // Beside the small map where there is room for both, and above it on a phone.
      expect(overlay()).toHaveClass("lg:pr-[19.5rem]", "bottom-[calc(7rem+max(30vw,8.5rem))]");
      map("Enlarge map");
      expect(overlay()).toHaveClass("lg:pr-[37.5rem]", "bottom-[calc(7rem+55vh)]");
      map("Hide map");
      expect(overlay()).toHaveClass("sm:px-24", "bottom-[9.75rem]");
    });

    it("stand right above the bar in a show without a map", async () => {
      serveSubtitles({ a: ["en"] });
      await openOnVideo([clip("a"), photo("b")]);
      await settle();
      expect(overlay()).toHaveClass("bottom-[6.5rem]", "sm:bottom-16", "short:bottom-16");
    });
  });

  describe("what a show holds at once", () => {
    it("plays a photo, a 360° photo, a 360° video and a photo through with one WebGL context at a time and two video elements", async () => {
      await open([photo("a"), sphere("s"), sphereClip("drive"), photo("z")]);
      expect(rendered.live).toBe(0);

      // The photo fades to black, then the sphere is made.
      await clock.advance(5000);
      await clock.advance(300);
      expect(counter()).toBe("2 / 4");
      expect(layer(1)!.querySelector("canvas")).not.toBeNull();
      expect(rendered.live).toBe(1);

      // The 360° photo's context is given up before the 360° video's is made.
      const video = videoOf("drive");
      loadVideo(video, { width: 5760, height: 2880 });
      await clock.advance(5000);
      await clock.advance(300);
      expect(counter()).toBe("3 / 4");
      expect(layer(2)!.querySelector("canvas")).not.toBeNull();
      expect(callsOn(videos.play, video)).toBe(1);
      expect(rendered.live).toBe(1);

      setVideoTime(video, 10, true);
      await clock.frame();
      await clock.advance(300);
      expect(counter()).toBe("4 / 4");
      expect(onStage()).toEqual([3]);
      expect(rendered.live).toBe(0);

      await clock.advance(5300);
      expect(root()).toHaveAttribute("data-phase", "ended");
      // Never two contexts at once, and no video element beyond the two the show opened with.
      expect(rendered.peak).toBe(1);
      expect(media.videos).toHaveLength(2);
    });
  });

  describe("a 360° video on the sphere", () => {
    // Along its own keyframes the view turns a tenth of a radian a second, a little above the
    // horizon, at 60°.
    const keyframes: OrientationKeyframe[] = [
      { time: 0, yaw: 0.4, pitch: 0.1, fov: 60 },
      { time: 10, yaw: 1.4, pitch: 0.1, fov: 60 },
    ];

    // The pitch the sphere was last drawn with.
    const pitch = () => new THREE.Euler().setFromQuaternion(rendered.camera!.quaternion, "YXZ").x;

    // A show that opens on a 360° video whose default view looks somewhere else altogether.
    async function openOnDrive() {
      getKeyframes.mockResolvedValue(keyframes);
      const { video } = await openOnVideo([sphereClip("drive", { initial_yaw: -2 }), photo("b")]);
      return { video, canvas: layer(0)!.querySelector("canvas")! };
    }

    it("has its first frame on the sphere when the viewer steps to it in a paused show", async () => {
      await open([photo("a"), sphereClip("drive")]);
      const video = videoOf("drive");
      loadVideo(video, { width: 5760, height: 2880 });
      await settle();

      pressSpace();
      press("ArrowRight");
      expect(counter()).toBe("2 / 2");
      expect(root()).toHaveAttribute("data-paused", "user");
      expect(layer(1)!.querySelector("canvas")).not.toBeNull();
      // It never played: the frame it was sought to is all it has, and that one is uploaded.
      expect(callsOn(videos.play, video)).toBe(0);
      expect(video.paused).toBe(true);
      const texture = renderedMesh().material.map!;
      expect(texture.image).toBe(video);
      expect(texture.version).toBeGreaterThan(0);
    });

    it("has its first frame on the sphere when that frame arrives after the step", async () => {
      await open([photo("a"), sphereClip("drive")]);
      const video = videoOf("drive");
      pressSpace();
      press("ArrowRight");
      expect(root()).toHaveAttribute("data-phase", "loading");

      loadVideo(video, { width: 5760, height: 2880 });
      await settle();
      await clock.frame();
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(root()).toHaveAttribute("data-paused", "user");
      expect(callsOn(videos.play, video)).toBe(0);
      expect(renderedMesh().material.map!.version).toBeGreaterThan(0);
    });

    it("opens on the view its keyframes give at the start, and follows them as it plays", async () => {
      const { video } = await openOnDrive();
      expect(getKeyframes).toHaveBeenCalledWith("drive");
      expect(yaw()).toBeCloseTo(0.4, 6);
      expect(pitch()).toBeCloseTo(0.1, 6);
      // On a landscape stage the camera's field of view is the view's.
      expect(rendered.camera!.fov).toBeCloseTo(60, 6);

      setVideoTime(video, 5);
      await clock.frame();
      expect(yaw()).toBeCloseTo(0.9, 6);
    });

    it("holds a view the viewer dragged to for five seconds of playing, and is back on the path a second later", async () => {
      const { video, canvas } = await openOnDrive();
      setVideoTime(video, 2);
      await clock.frame();
      expect(yaw()).toBeCloseTo(0.6, 6);

      pointer(canvas, "pointerdown", 1, 600, 200);
      pointer(canvas, "pointermove", 1, 300, 200);
      pointer(canvas, "pointerup", 1, 300, 200);
      await clock.frame();
      const dragged = yaw();
      expect(Math.abs(dragged - 0.6)).toBeGreaterThan(0.1);

      // The video plays on underneath, and the view stays where the viewer left it.
      setVideoTime(video, 4);
      await clock.advance(4900);
      expect(yaw()).toBeCloseTo(dragged, 6);
      await clock.advance(100);
      expect(yaw()).toBeCloseTo(dragged, 6);

      // Then the path takes the view back: on its way after half a second, there after one.
      await clock.advance(500);
      expect(Math.abs(yaw() - dragged)).toBeGreaterThan(0.01);
      expect(Math.abs(yaw() - 0.8)).toBeGreaterThan(0.01);
      await clock.advance(500);
      expect(yaw()).toBeCloseTo(0.8, 6);
      expect(pitch()).toBeCloseTo(0.1, 6);

      setVideoTime(video, 6);
      await clock.frame();
      expect(yaw()).toBeCloseTo(1, 6);
      // A drag is no tap and no swipe: the show played on, on the same slide.
      expect(root()).toHaveAttribute("data-paused", "");
      expect(counter()).toBe("1 / 2");
    });
  });

  describe("the bar getting out of the way", () => {
    // One long slide, so nothing but the bar changes while a test waits.
    const LONG = { settings: { photo_s: 60 } };

    // Only see-through, and the mouse pointer gone with it.
    function expectBarHidden() {
      expect(bar()).toHaveClass("opacity-0");
      expect(bar()).toHaveClass("pointer-events-none");
      expect(root()).toHaveClass("cursor-none");
    }

    function expectBarShown() {
      expect(bar()).not.toHaveClass("opacity-0");
      expect(bar()).not.toHaveClass("pointer-events-none");
      expect(root()).not.toHaveClass("cursor-none");
    }

    it("hides after three seconds of a running slide without a pointer, and the mouse pointer with it", async () => {
      await open(photos("a", "b"), LONG);
      expectBarShown();
      await clock.advance(2900);
      expectBarShown();
      await clock.advance(100);
      expectBarHidden();
      // Out of sight only: it is still there for a keyboard and a screen reader.
      expect(bar()).not.toHaveAttribute("hidden");
      expect(bar()).not.toHaveAttribute("inert");
      expect(bar()).not.toHaveAttribute("aria-hidden");
    });

    it("comes back when the pointer moves, for another three seconds", async () => {
      await open(photos("a", "b"), LONG);
      await clock.advance(3000);
      expectBarHidden();

      pointer(stage(), "pointermove", 1, 400, 200, "mouse");
      expectBarShown();
      await clock.advance(2900);
      expectBarShown();
      await clock.advance(100);
      expectBarHidden();
    });

    it("comes back on a key that steps the show, mutes it or resumes it", async () => {
      await open(photos("a", "b", "c"), LONG);
      await clock.advance(3000);
      expectBarHidden();

      // Where the step led is in the bar.
      press("ArrowRight");
      expectBarShown();
      expect(counter()).toBe("2 / 3");
      await clock.advance(3000);
      expectBarHidden();

      fireEvent.keyDown(window, { key: "m" });
      expectBarShown();
      await clock.advance(3000);
      expectBarHidden();

      // A show resumed after a long pause keeps its bar for three seconds more.
      pressSpace();
      await clock.advance(10000);
      pressSpace();
      await clock.advance(2900);
      expectBarShown();
      await clock.advance(100);
      expectBarHidden();
    });

    it("comes back on Tab, which puts the focus on it", async () => {
      await open(photos("a", "b"), LONG);
      await clock.advance(3000);
      expectBarHidden();

      await userEvent.tab();
      expectBarShown();
      expect(barButton("Pause")).toHaveFocus();
    });

    it("stays while the show is paused", async () => {
      await open(photos("a", "b"), LONG);
      await clock.advance(3000);
      expectBarHidden();

      pressSpace();
      expectBarShown();
      await clock.advance(10_000);
      expectBarShown();
    });

    it("stays while a slide is loading", async () => {
      images.hold(url("b"));
      await open(photos("a", "b", "c"));
      await clock.advance(3000);
      expectBarHidden();

      await clock.advance(2000);
      expect(root()).toHaveAttribute("data-phase", "loading");
      expectBarShown();
      await clock.advance(10_000);
      expect(root()).toHaveAttribute("data-phase", "loading");
      expectBarShown();
    });

    it("stays while the mouse rests on it, and its three seconds start when the mouse leaves", async () => {
      await open(photos("a", "b"), LONG);
      fireEvent.pointerEnter(bar(), { pointerType: "mouse" });
      await clock.advance(10_000);
      expectBarShown();

      fireEvent.pointerLeave(bar(), { pointerType: "mouse" });
      await clock.advance(2900);
      expectBarShown();
      await clock.advance(100);
      expectBarHidden();
    });
  });

  describe("the info line", () => {
    const TAKEN = "2025-06-03T12:05:00Z";
    // As the gallery shows a capture time: in the browser's zone, which the text names.
    const takenText = () => formatInstant(TAKEN, browserTimeZone(), { seconds: false });

    // The box in the stage's top left corner, a child of the player's own.
    const infoLine = () =>
      [...root().children].find((el) => el.classList.contains("left-2") && el.classList.contains("top-2")) ?? null;
    const infoLines = () => [...(infoLine()?.querySelectorAll("p") ?? [])].map((p) => p.textContent);

    it("says when the item was taken, in the browser's time zone", async () => {
      await open([photo("a", {}, { taken_at: TAKEN }), photo("b")]);
      expect(takenText()).toContain(browserTimeZone());
      expect(infoLines()).toEqual([takenText()]);
    });

    it("says whose item it is on another member's item, and follows the show from slide to slide", async () => {
      await open([
        photo("mine", {}, { taken_at: TAKEN }),
        photo("bobs", {}, { taken_at: TAKEN, owner_id: "bob", owner_name: "Bob" }),
        photo("undated", {}, { owner_id: "bob", owner_name: "Bob" }),
        photo("plain"),
      ]);
      expect(infoLines()).toEqual([takenText()]);

      press("ArrowRight");
      expect(infoLines()).toEqual([takenText(), "Shared by Bob"]);
      press("ArrowRight");
      expect(infoLines()).toEqual(["Shared by Bob"]);
      // The viewer's own item without a date has nothing to say.
      press("ArrowRight");
      expect(infoLine()).toBeNull();
    });

    it("has nothing to say about the viewer's own undated item", async () => {
      await open(photos("a", "b"));
      expect(infoLine()).toBeNull();
      expect(within(root()).queryByText(/Shared by/)).not.toBeInTheDocument();
    });

    it("is hidden and shown again by the bar's Info button, for the rest of the show", async () => {
      await open([photo("a", {}, { taken_at: TAKEN }), photo("b", {}, { taken_at: TAKEN })]);
      const hide = barButton("Hide info");
      expect(hide).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(hide);
      expect(infoLine()).toBeNull();
      expect(barButton("Show info")).toHaveAttribute("aria-pressed", "false");
      press("ArrowRight");
      expect(infoLine()).toBeNull();

      fireEvent.click(barButton("Show info"));
      expect(infoLines()).toEqual([takenText()]);
      expect(barButton("Hide info")).toHaveAttribute("aria-pressed", "true");
    });

    it("stays while the bar is hidden", async () => {
      await open([photo("a", {}, { taken_at: TAKEN }), photo("b")], { settings: { photo_s: 60 } });
      await clock.advance(3000);
      expect(bar()).toHaveClass("opacity-0");
      expect(infoLines()).toEqual([takenText()]);
    });
  });

  describe("full screen", () => {
    let requestFullscreen: ReturnType<typeof vi.fn<() => Promise<void>>>;

    // A browser that has full screen, and lets this page use it when `enabled`.
    function browserWithFullscreen(enabled: boolean) {
      own(document, "fullscreenEnabled", enabled);
    }

    beforeEach(() => {
      requestFullscreen = vi.fn<() => Promise<void>>(() => Promise.resolve());
      own(HTMLElement.prototype, "requestFullscreen", requestFullscreen);
    });

    afterEach(() => {
      Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
      Reflect.deleteProperty(document, "fullscreenEnabled");
    });

    // The browser went into or out of full screen and says so.
    function fullscreenIs(element: Element | null) {
      own(document, "fullscreenElement", element);
      act(() => {
        document.dispatchEvent(new Event("fullscreenchange"));
      });
    }

    it.each(["f", "F"])("puts the whole player full screen on %s", async (key) => {
      browserWithFullscreen(true);
      await open(photos("a", "b"));
      press(key);
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      // The player's own box, so the bar, the map and the notices come along.
      expect(requestFullscreen.mock.contexts[0]).toBe(root());
    });

    it("leaves F with Ctrl to the browser", async () => {
      browserWithFullscreen(true);
      await open(photos("a", "b"));
      press("f", { ctrlKey: true });
      expect(requestFullscreen).not.toHaveBeenCalled();
    });

    it("puts the whole player full screen on the bar's button", async () => {
      browserWithFullscreen(true);
      await open(photos("a", "b"));
      fireEvent.click(barButton("Full screen"));
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(requestFullscreen.mock.contexts[0]).toBe(root());
    });

    it("names its button by whether the player is full screen, and leaves full screen from there", async () => {
      browserWithFullscreen(true);
      const exitFullscreen = vi.fn(() => Promise.resolve());
      own(document, "exitFullscreen", exitFullscreen);
      await open(photos("a", "b"));
      expect(barButton("Full screen")).toBeInTheDocument();

      fullscreenIs(root());
      expect(barButton("Exit full screen")).toBeInTheDocument();
      fireEvent.click(barButton("Exit full screen"));
      press("f");
      expect(exitFullscreen).toHaveBeenCalledTimes(2);
      expect(requestFullscreen).not.toHaveBeenCalled();

      fullscreenIs(null);
      expect(barButton("Full screen")).toBeInTheDocument();
    });

    it("goes on as it was when the browser refuses full screen", async () => {
      browserWithFullscreen(true);
      requestFullscreen.mockImplementation(() => Promise.reject(new TypeError("Fullscreen request denied")));
      await open(photos("a", "b"));
      press("f");
      await settle();
      expect(requestFullscreen).toHaveBeenCalledTimes(1);
      expect(barButton("Full screen")).toBeInTheDocument();
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("has no button and does nothing on F where the page may not go full screen", async () => {
      browserWithFullscreen(false);
      await open(photos("a", "b"));
      expect(within(bar()).queryByRole("button", { name: /full screen/i, hidden: true })).not.toBeInTheDocument();
      press("f");
      press("F");
      expect(requestFullscreen).not.toHaveBeenCalled();
    });

    it("has no button and does nothing on F in a browser without full screen", async () => {
      // Nothing says the page may: the browser does not know the word.
      await open(photos("a", "b"));
      expect(within(bar()).queryByRole("button", { name: /full screen/i, hidden: true })).not.toBeInTheDocument();
      press("f");
      expect(requestFullscreen).not.toHaveBeenCalled();
    });
  });

  describe("the screen's wake lock", () => {
    // A browser's lock on the screen, as far as the show reads it.
    class FakeLock extends EventTarget {
      released = false;
      release = vi.fn(async () => {
        if (this.released) return;
        this.released = true;
        this.dispatchEvent(new Event("release"));
      });
    }

    let locks: FakeLock[];
    let request: ReturnType<typeof vi.fn<(type?: WakeLockType) => Promise<FakeLock>>>;
    // The locks the page holds now: one keeps the screen on.
    const held = () => locks.filter((lock) => !lock.released).length;

    beforeEach(() => {
      locks = [];
      request = vi.fn<(type?: WakeLockType) => Promise<FakeLock>>(() => {
        const lock = new FakeLock();
        locks.push(lock);
        return Promise.resolve(lock);
      });
      own(navigator, "wakeLock", { request });
    });

    afterEach(() => {
      Reflect.deleteProperty(navigator, "wakeLock");
    });

    it("keeps the screen on while the show plays, with one lock for the whole show", async () => {
      await open(photos("a", "b", "c"));
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith("screen");
      expect(held()).toBe(1);

      await clock.advance(5600);
      expect(counter()).toBe("2 / 3");
      expect(request).toHaveBeenCalledTimes(1);
      expect(held()).toBe(1);
    });

    it("gives the lock back on a pause and asks for one again on Play", async () => {
      await open(photos("a", "b"));
      pressSpace();
      await settle();
      expect(locks[0].release).toHaveBeenCalledTimes(1);
      expect(held()).toBe(0);

      pressSpace();
      await settle();
      expect(request).toHaveBeenCalledTimes(2);
      expect(held()).toBe(1);
    });

    it("gives the lock back when the show ends, and asks again on Play again", async () => {
      await open(photos("a", "b"));
      await clock.advance(10_000);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(held()).toBe(0);

      fireEvent.click(barButton("Play again"));
      await settle();
      expect(request).toHaveBeenCalledTimes(2);
      expect(held()).toBe(1);
    });

    it("gives the lock back when the show closes", async () => {
      const { unmount } = await open(photos("a", "b"));
      expect(held()).toBe(1);
      unmount();
      await settle();
      expect(locks[0].release).toHaveBeenCalledTimes(1);
      expect(held()).toBe(0);
    });

    it("asks for a lock again when the tab is shown again", async () => {
      await open(photos("a", "b"));
      setHidden(true);
      await settle();
      expect(held()).toBe(0);

      setHidden(false);
      await settle();
      expect(request).toHaveBeenCalledTimes(2);
      expect(held()).toBe(1);
    });

    it("lets the screen dim after a minute on one slide that does not load, and holds it again once a slide comes", async () => {
      // Only the minute is counted on a timer: everything else in the show runs on its frames.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        images.hold(url("a"));
        images.hold(url("b"));
        mount(photos("a", "b", "c"));
        await settle();
        await clock.frame();
        expect(root()).toHaveAttribute("data-phase", "loading");
        expect(held()).toBe(1);

        act(() => {
          vi.advanceTimersByTime(59_900);
        });
        await settle();
        expect(held()).toBe(1);

        // Another slide that does not load has a minute of its own.
        press("ArrowRight");
        act(() => {
          vi.advanceTimersByTime(59_900);
        });
        await settle();
        expect(counter()).toBe("2 / 3");
        expect(root()).toHaveAttribute("data-phase", "loading");
        expect(held()).toBe(1);

        act(() => {
          vi.advanceTimersByTime(100);
        });
        await settle();
        expect(held()).toBe(0);
        // The show itself still waits, playing: only the screen is let go.
        expect(root()).toHaveAttribute("data-phase", "loading");
        expect(root()).toHaveAttribute("data-paused", "");

        await images.release(url("b"));
        await clock.frame();
        expect(root()).toHaveAttribute("data-phase", "running");
        expect(request).toHaveBeenCalledTimes(2);
        expect(held()).toBe(1);
      } finally {
        // Before the show is closed: what follows the test waits on real timers.
        vi.useRealTimers();
      }
    });
  });

  describe("a URL that has aged", () => {
    it("asks for a video's URL again before the video plays, once the one in hand is eleven minutes old", async () => {
      let today = Date.parse("2026-01-01T12:00:00Z");
      vi.spyOn(Date, "now").mockImplementation(() => today);
      // Every answer is another URL, as every signature is.
      const asked: string[] = [];
      const signed = (id: string, nth: number) => `${url(id)}?signed=${nth}`;
      getMediaUrl.mockImplementation(async (id) => {
        asked.push(id);
        return signed(id, asked.filter((other) => other === id).length);
      });
      const loading = (address: string) => media.videos.find((el) => el.getAttribute("src") === address);

      await open([photo("a"), clip("v"), photo("c")]);
      const first = loading(signed("v", 1))!;
      loadVideo(first);
      await settle();
      expect(asked.filter((id) => id === "v")).toHaveLength(1);

      // The video is sought and waiting; its turn comes eleven minutes after its URL was signed.
      today += 11 * 60_000;
      await clock.advance(5000);
      expect(counter()).toBe("2 / 3");
      expect(asked.filter((id) => id === "v")).toHaveLength(2);
      expect(videos.play).not.toHaveBeenCalled();
      expect(root()).toHaveAttribute("data-phase", "loading");
      expect(loading(signed("v", 1))).toBeUndefined();

      const second = loading(signed("v", 2))!;
      loadVideo(second);
      await clock.advance(300);
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(pictureOf(1)).toBe(second);
      expect(callsOn(videos.play, second)).toBe(1);
      // A photo is whole once it is loaded: nothing asks for its URL again.
      expect(asked.filter((id) => id === "c")).toHaveLength(1);
    });
  });

  describe("a tap on the picture", () => {
    it("pauses on a click and shows that it did, and resumes on the next", async () => {
      await open(photos("a", "b"));
      expect(flash()).not.toBeInTheDocument();

      tap(layer(0)!);
      expect(root()).toHaveAttribute("data-paused", "user");
      expect(playButton()).toHaveAccessibleName("Play");
      expect(flash()).toHaveAttribute("data-kind", "pause");

      tap(layer(0)!);
      expect(root()).toHaveAttribute("data-paused", "");
      expect(playButton()).toHaveAccessibleName("Pause");
      expect(flash()).toHaveAttribute("data-kind", "play");
    });

    it("pauses and resumes a video on a finger's tap, once each", async () => {
      const { video } = await openOnVideo([clip("v"), photo("b")]);
      tap(layer(0)!, "touch");
      expect(callsOn(videos.pause, video)).toBe(1);
      expect(video.paused).toBe(true);
      expect(flash()).toHaveAttribute("data-kind", "pause");

      tap(layer(0)!, "touch");
      expect(callsOn(videos.play, video)).toBe(2);
      expect(video.paused).toBe(false);
      expect(flash()).toHaveAttribute("data-kind", "play");
      await settle();
      expect(root()).toHaveAttribute("data-paused", "");
    });

    it("shows what Space did, too", async () => {
      await open(photos("a", "b"));
      pressSpace();
      expect(flash()).toHaveAttribute("data-kind", "pause");
      pressSpace();
      expect(flash()).toHaveAttribute("data-kind", "play");
    });

    it("shows no flash for the bar's button, which shows it itself", async () => {
      await open(photos("a", "b"));
      fireEvent.click(playButton());
      expect(root()).toHaveAttribute("data-paused", "user");
      expect(playButton()).toHaveAccessibleName("Play");
      expect(flash()).not.toBeInTheDocument();

      fireEvent.click(playButton());
      expect(root()).toHaveAttribute("data-paused", "");
      expect(flash()).not.toBeInTheDocument();
    });
  });

  describe("playing again from the end", () => {
    // A show of three that was opened on its second entry and has played to its end.
    async function ended() {
      const mounted = await open(photos("a", "b", "c"), { startIndex: 1 });
      await clock.advance(10_000);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(counter()).toBe("3 / 3");
      return mounted;
    }

    // The show plays from the entry it was opened on, and goes on from there.
    async function expectPlayingFromItsStart() {
      expect(counter()).toBe("2 / 3");
      await settle();
      await clock.frame();
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(root()).toHaveAttribute("data-paused", "");
      expect(onStage()).toEqual([1]);
      expect(playButton()).toHaveAccessibleName("Pause");
      expect(screen.queryByRole("button", { name: "Close" })).not.toBeInTheDocument();

      await clock.advance(5000);
      expect(counter()).toBe("3 / 3");
      expect(root()).toHaveAttribute("data-phase", "running");
    }

    it("starts again on Space, on the entry the show was opened on", async () => {
      await ended();
      pressSpace();
      await expectPlayingFromItsStart();
    });

    it("starts again on a tap on the last picture", async () => {
      await ended();
      tap(layer(2)!, "touch");
      await expectPlayingFromItsStart();
    });

    it("starts again on the bar's Play again", async () => {
      await ended();
      fireEvent.click(barButton("Play again"));
      await expectPlayingFromItsStart();
    });

    it("starts again on the end card's Play again", async () => {
      await ended();
      const onCard = screen.getAllByRole("button", { name: "Play again" }).find((button) => !bar().contains(button))!;
      fireEvent.click(onCard);
      await expectPlayingFromItsStart();
    });

    it("shows the picture again in a show of one entry, for its whole time", async () => {
      await open([photo("a")]);
      await clock.advance(5000);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(fill().style.transform).toBe("scaleX(1)");
      const before = layer(0)!;

      pressSpace();
      expect(fill().style.transform).toBe("scaleX(0)");
      await settle();
      await clock.frame();
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(counter()).toBe("1 / 1");
      // A slide of its own, at its first view: not the one that had come to its end.
      expect(before.isConnected).toBe(false);
      expect(onStage()).toEqual([0]);
      expect(layer(0)).not.toBe(before);
      expect(drawnTransform(pictureOf(0)!)).toBe(transformAt(autoFlatPath(0), 0));

      await clock.advance(4900);
      expect(root()).toHaveAttribute("data-phase", "running");
      await clock.advance(100);
      expect(root()).toHaveAttribute("data-phase", "ended");
    });

    it("plays the clip again from its start in a show of one video", async () => {
      const { video } = await openOnVideo([clip("v", { clip_start_s: 2, clip_end_s: 5 })]);
      setVideoTime(video, 5);
      await clock.frame();
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(video.paused).toBe(true);

      pressSpace();
      await settle();
      // The video is loaded anew, and sought to where the clip starts.
      const again = videoOf("v");
      loadVideo(again);
      await settle();
      await clock.frame();
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(pictureOf(0)).toBe(again);
      expect(again.currentTime).toBe(2);
      expect(again.paused).toBe(false);
      expect(media.videos.filter((el) => !el.paused)).toEqual([again]);
    });
  });

  describe("what is announced", () => {
    const TAKEN = "2025-06-03T12:05:00Z";

    it("names the slide a step shows: what it is, when it was taken and whose it is", async () => {
      await open([
        photo("a"),
        makeEntry("v", { media_type: "video", taken_at: TAKEN, owner_id: "bob", owner_name: "Bob" }),
      ]);
      expect(announced()).toBe("");
      press("ArrowRight");
      const taken = formatInstant(TAKEN, browserTimeZone(), { seconds: false });
      expect(announced()).toBe(`Slide 2 of 2: video, ${taken}, shared by Bob`);
    });

    it("says that the show is paused and on which slide, and that it plays again", async () => {
      await open(photos("a", "b"));
      pressSpace();
      expect(announced()).toBe(`${PAUSED_PREFIX}Slide 1 of 2: photo`);
      pressSpace();
      expect(announced()).toBe(PLAYING);

      // Whichever way the viewer pauses and resumes.
      tap(layer(0)!);
      expect(announced()).toBe(`${PAUSED_PREFIX}Slide 1 of 2: photo`);
      fireEvent.click(playButton());
      expect(announced()).toBe(PLAYING);
      fireEvent.click(playButton());
      expect(announced()).toBe(`${PAUSED_PREFIX}Slide 1 of 2: photo`);
    });

    it("says that the show has ended, and that it plays again after Play again", async () => {
      await open(photos("a", "b"));
      await clock.advance(9900);
      expect(announced()).toBe("");
      await clock.advance(100);
      expect(root()).toHaveAttribute("data-phase", "ended");
      expect(announced()).toBe(SHOW_ENDED);

      fireEvent.click(barButton("Play again"));
      expect(announced()).toBe(PLAYING);
    });

    it("says that the browser wants a click when it refuses to start a video, and that the show plays after it", async () => {
      const { video } = await openRefused([clip("v"), photo("b")]);
      expect(announced()).toBe(PRESS_PLAY);

      videos.allow(video);
      fireEvent.click(bigPlay()!);
      expect(announced()).toBe(PLAYING);
    });
  });

  describe("closing and opening again", () => {
    const show = () => [sphere("s"), clip("v"), photo("c")];

    it("leaves nothing of a closed show behind", async () => {
      const first = await open(show());
      loadVideo(videoOf("v"));
      await clock.advance(1000);
      expect(rendered.live).toBe(1);
      expect(media.videos.some((video) => video.hasAttribute("src"))).toBe(true);
      expect(media.images.some((img) => img.hasAttribute("src"))).toBe(true);
      const frames = vi.mocked(requestAnimationFrame);
      const waitingFrame = frames.mock.results[frames.mock.results.length - 1].value as number;

      first.unmount();
      await settle();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      // No WebGL context, and no element that still loads or holds anything.
      expect(rendered.live).toBe(0);
      expect(media.videos).toHaveLength(2);
      for (const video of media.videos) {
        expect(video).not.toHaveAttribute("src");
        expect(video.paused).toBe(true);
      }
      for (const img of media.images) expect(img).not.toHaveAttribute("src");

      // The frame it waited for is called off, and it asks for no other and draws nothing more.
      expect(cancelAnimationFrame).toHaveBeenCalledWith(waitingFrame);
      const asked = frames.mock.calls.length;
      const drawn = rendered.count;
      await clock.advance(1000);
      expect(frames.mock.calls).toHaveLength(asked);
      expect(rendered.count).toBe(drawn);

      // Nothing of it listens any more: keys and the tab reach nobody.
      const played = videos.play.mock.calls.length;
      const paused = videos.pause.mock.calls.length;
      pressSpace();
      press("ArrowRight");
      press("Escape");
      setHidden(true);
      setHidden(false);
      await clock.advance(500);
      expect(first.onClose).not.toHaveBeenCalled();
      expect(videos.play.mock.calls).toHaveLength(played);
      expect(videos.pause.mock.calls).toHaveLength(paused);
      expect(frames.mock.calls).toHaveLength(asked);
    });

    // Every listener put on the window, the document, a media element or a canvas from now on.
    // left(): those that were not taken off again, as "keydown on window".
    function watchListeners() {
      const spies = [
        { on: true, spy: vi.spyOn(EventTarget.prototype, "addEventListener") },
        { on: false, spy: vi.spyOn(EventTarget.prototype, "removeEventListener") },
        // Calls on the window do not go through the prototype in a test, so it is watched itself.
        { on: true, spy: vi.spyOn(window, "addEventListener") },
        { on: false, spy: vi.spyOn(window, "removeEventListener") },
      ];
      const watched = (target: unknown) =>
        target === window ||
        target === document ||
        target instanceof HTMLMediaElement ||
        target instanceof HTMLImageElement ||
        target instanceof HTMLCanvasElement;
      const captures = (options: unknown) =>
        options === true ||
        (typeof options === "object" && options !== null && (options as AddEventListenerOptions).capture === true);
      const nameOf = (target: unknown) =>
        target === window ? "window" : target === document ? "document" : (target as Element).tagName.toLowerCase();

      return {
        left(): string[] {
          const calls = spies
            .flatMap(({ on, spy }) =>
              spy.mock.calls.map((args: unknown[], i) => ({
                on,
                target: spy.mock.contexts[i] as unknown,
                type: args[0],
                listener: args[1],
                capture: captures(args[2]),
                order: spy.mock.invocationCallOrder[i],
              })),
            )
            .filter((call) => watched(call.target))
            .sort((a, b) => a.order - b.order);
          const there: typeof calls = [];
          for (const call of calls) {
            const at = there.findIndex(
              (other) =>
                other.target === call.target &&
                other.type === call.type &&
                other.listener === call.listener &&
                other.capture === call.capture,
            );
            // The same listener put on twice is there once.
            if (call.on && at < 0) there.push(call);
            else if (!call.on && at >= 0) there.splice(at, 1);
          }
          return there.map((call) => `${String(call.type)} on ${nameOf(call.target)}`);
        },
      };
    }

    it("takes every listener it put on the window, the document and its media off again", async () => {
      // A first show, so that whatever the app listens to for as long as it lives is in place.
      (await open(show())).unmount();
      await settleHistory();

      const listeners = watchListeners();
      const { unmount } = await open(show());
      loadVideo(videoOf("v"));
      await clock.advance(1000);
      // Everything that listens has been at work: a drag on the sphere, a step onto the video, a
      // pause.
      const canvas = layer(0)!.querySelector("canvas")!;
      pointer(canvas, "pointerdown", 1, 600, 200);
      pointer(canvas, "pointermove", 1, 300, 200);
      pointer(canvas, "pointerup", 1, 300, 200);
      press("ArrowRight");
      await clock.advance(500);
      pressSpace();
      await settle();
      expect(counter()).toBe("2 / 3");
      // While it is open it listens: to keys, to the tab, and to the video on show.
      expect(listeners.left()).toEqual(
        expect.arrayContaining(["keydown on window", "visibilitychange on document", "pause on video"]),
      );

      unmount();
      await settleHistory();
      expect(listeners.left()).toEqual([]);
    });

    it("opens again after it was closed, as a show of its own", async () => {
      const first = await open(show());
      await clock.advance(1000);
      first.unmount();
      // The entry the first show owned is gone before the next one takes its own.
      await settleHistory();

      const second = await open(show());
      expect(root()).toHaveAttribute("data-phase", "running");
      expect(counter()).toBe("1 / 3");
      expect(layer(0)!.querySelector("canvas")).not.toBeNull();
      expect(rendered.live).toBe(1);
      expect(rendered.peak).toBe(1);
      // Two video elements of its own; the first show's two stay empty.
      expect(media.videos).toHaveLength(4);
      expect(media.videos.slice(0, 2).some((video) => video.hasAttribute("src"))).toBe(false);

      // It steps, plays its video once, pauses once and closes once.
      const video = videoOf("v");
      expect(media.videos.indexOf(video)).toBeGreaterThanOrEqual(2);
      loadVideo(video);
      await settle();
      press("ArrowRight");
      expect(counter()).toBe("2 / 3");
      expect(callsOn(videos.play, video)).toBe(1);
      expect(rendered.live).toBe(0);
      pressSpace();
      expect(root()).toHaveAttribute("data-paused", "user");
      expect(callsOn(videos.pause, video)).toBe(1);
      press("Escape");
      expect(second.onClose).toHaveBeenCalledTimes(1);
      expect(second.onClose).toHaveBeenCalledWith(1);
      expect(first.onClose).not.toHaveBeenCalled();
    });

    it("runs one show when it is mounted, taken down and mounted again in one go, as a development build does", async () => {
      const onClose = vi.fn<(index: number) => void>();
      render(
        <StrictMode>
          <SlideshowPlayer
            title="Iceland"
            entries={show()}
            settings={GALLERY_SETTINGS}
            currentUserId="me"
            onClose={onClose}
          />
        </StrictMode>,
        { wrapper: withVideoSound(false) },
      );
      await settle();
      await clock.frame();

      // The show that was taken down left its two video elements empty and no context behind.
      expect(media.videos).toHaveLength(4);
      expect(media.videos.slice(0, 2).some((video) => video.hasAttribute("src"))).toBe(false);
      expect(rendered.live).toBe(1);
      expect(rendered.peak).toBe(1);
      expect(onStage()).toEqual([0]);
      expect(counter()).toBe("1 / 3");

      // One loop draws the sphere once a frame, and one listener takes each key once.
      const drawn = rendered.count;
      await clock.frame();
      expect(rendered.count).toBe(drawn + 1);
      pressSpace();
      expect(root()).toHaveAttribute("data-paused", "user");
      press("ArrowRight");
      expect(counter()).toBe("2 / 3");
      press("Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith(1);
    });
  });

  describe("a long, erratic viewing", () => {
    // A small seeded generator: the same seed is the same walk, so a failure can be played again.
    function seeded(seed: number): () => number {
      let state = seed >>> 0;
      return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }

    // Every kind beside every other: two videos in a row, two spheres in a row, and an item that
    // is gone in the middle.
    const mixed = [
      photo("p0"),
      sphere("s1"),
      clip("v2"),
      sphereClip("w3"),
      photo("gone"),
      photo("p5"),
      sphereClip("w6"),
      sphere("s7"),
      clip("v8"),
      photo("p9"),
    ];

    // What a browser reports by itself for every video whose source was set: its metadata and a
    // first frame.
    function loadPending() {
      for (const video of media.videos) {
        const src = video.getAttribute("src");
        if (!src || video.readyState !== 0) continue;
        const wide = mixed.find((entry) => url(entry.item.id) === src)?.item.media_type === "video_360";
        loadVideo(video, wide ? { width: 5760, height: 2880 } : {});
      }
    }

    // The network drops a video that was still loading.
    function dropPending(): boolean {
      const video = media.videos.find((el) => el.hasAttribute("src") && el.readyState === 0);
      if (!video) return false;
      own(video, "error", { code: 2 });
      act(() => {
        video.dispatchEvent(new Event("error"));
      });
      return true;
    }

    it.each([5, 20261210, 987654321])(
      "never has two WebGL contexts, three slides or a third video element (seed %i)",
      async (seed) => {
        const random = seeded(seed);
        const pick = (below: number) => Math.floor(random() * below);
        getMediaUrl.mockImplementation(async (id) => {
          if (id === "gone") throw new ApiError("not found", 404);
          return url(id);
        });
        await open(mixed);
        const track = slider();
        vi.spyOn(track, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 16));

        // One thing a viewer, the browser or the network does. Returns what it was.
        async function something(): Promise<string> {
          switch (pick(14)) {
            case 0:
            case 1:
              press("ArrowRight");
              return "next";
            case 2:
              press("ArrowLeft");
              return "previous";
            case 3:
            case 4: {
              const to = pick(mixed.length);
              fireEvent.click(track, { clientX: to * 100 + 50 });
              return `jump to ${to + 1}`;
            }
            case 5:
              pressSpace();
              return "Space";
            case 6:
              tap(stage(), "touch");
              return "tap";
            case 7: {
              // A viewer who paused mostly plays on.
              if (root().dataset.paused === "") return "nothing to resume";
              fireEvent.click(playButton());
              return "Play";
            }
            case 8: {
              setHidden(true);
              await clock.advance(100);
              setHidden(false);
              return "tab hidden and shown";
            }
            case 9:
            case 10: {
              const ms = 500 + pick(12) * 500;
              await clock.advance(ms);
              return `wait ${ms} ms`;
            }
            case 11: {
              const playing = media.videos.find((video) => !video.paused);
              if (!playing) return "no video to end";
              setVideoTime(playing, playing.duration, true);
              return "video at its end";
            }
            case 12:
              return dropPending() ? "a loading video dropped" : "no video to drop";
            default:
              press("m");
              return "M";
          }
        }

        for (let n = 1; n <= 200; n++) {
          const did = await something();
          // Mostly the videos load at once; often enough one is still on its way.
          if (pick(3) > 0) loadPending();
          await clock.advance(150);

          const when = `seed ${seed}, action ${n} (${did})`;
          const { phase, paused } = root().dataset;
          const playing = media.videos.filter((video) => !video.paused).length;
          expect(rendered.peak, `${when}: WebGL contexts at once`).toBeLessThanOrEqual(1);
          expect(media.videos.length, `${when}: video elements made`).toBeLessThanOrEqual(2);
          expect(layers().length, `${when}: slides on the stage`).toBeLessThanOrEqual(2);
          expect(playing, `${when}: videos playing`).toBeLessThanOrEqual(1);
          // Nothing plays under a pause, a spinner, a notice or the end card.
          if (paused !== "" || phase !== "running") {
            expect(playing, `${when}: videos playing while ${phase}, paused "${paused}"`).toBe(0);
          }
        }

        // The walk did show 360° slides, with the two video elements the show opened with.
        expect(rendered.peak, `seed ${seed}`).toBe(1);
        expect(media.videos, `seed ${seed}`).toHaveLength(2);
      },
    );
  });
});
