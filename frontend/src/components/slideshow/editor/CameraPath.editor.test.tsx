import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { api } from "@/api/client";
import { catchMedia, loadVideo, setVideoTime, settle, showClock, stubImages, stubVideos } from "@/components/slideshow/slideshowTestUtils";
import { drawnTransform, rendered, resetRendered, stubPointerCapture } from "@/components/viewer/viewerTestUtils";
import { pathFromItemKeyframes } from "@/lib/pathEdit";
import type {
  FlatKeyframe,
  OrientationKeyframe,
  SavedSlideshow,
  SavedSlideshowEntry,
  SlideshowItemDetails,
  SlideshowSaveInput,
  SphereKeyframe,
} from "@/types";
import {
  dragAt,
  makeItem,
  makeSavedEntry,
  makeShow,
  pinchAt,
  restoreLayout,
  restoreSizedLayout,
  settleHistory,
  stubSizedLayout,
  stubStripLayout,
  VIEWER,
  waitForSave,
  wheelAt,
} from "./editorTestUtils";
import { SlideshowEditor } from "./SlideshowEditor";
import { AUTOSAVE_DELAY_MS } from "./useAutosave";

// The camera path through the real editor (#104; docs/slideshow.md, Step 3): what the stage's frame,
// the camera path's row under it and the panel's Keyframes section do to an entry, as the PUT the
// autosave sends shows it. Only the API is mocked. three.js runs on a renderer that only records,
// images load by themselves and videos report what a test makes them report. jsdom has no layout:
// every element is 800 × 104 (stubStripLayout, for the strip) but the stage's box, 800 × 450, in
// which the frame takes the preview's shape (stubSizedLayout).

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    SLIDESHOW_STALE: actual.SLIDESHOW_STALE,
    SLIDESHOW_ITEMS_CHANGED: actual.SLIDESHOW_ITEMS_CHANGED,
    // The two writes of an item's own keyframes and default view are here too, so that a check
    // that they were never called passes rather than throws.
    api: {
      getSlideshow: vi.fn(),
      saveSlideshow: vi.fn(),
      getMediaUrls: vi.fn(),
      listMediaPage: vi.fn(),
      getKeyframes: vi.fn(),
      replaceKeyframes: vi.fn(),
      updateViewSettings: vi.fn(),
    },
  };
});

vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

// The player over the editor: these tests never open it.
vi.mock("@/components/slideshow/SlideshowPlayer", () => ({
  SlideshowPlayer: () => <div role="dialog" aria-label="The show" />,
}));

const mockApi = vi.mocked(api);

type MediaType = SlideshowItemDetails["media_type"];

const mediaUrl = (id: string) => `https://s3.test/media/${id}`;
const previewUrl = (id: string) => `https://s3.test/preview/${id}.jpg`;

// What a key on the frame turns a sphere by.
const TURN = (5 * Math.PI) / 180;

// The keys of the PUT body, of each entry in it and of each kind of keyframe, in the order sent.
const SAVE_KEYS = ["version", "name", "photo_s", "transition", "auto_motion", "video_sound", "trail", "entries"];
const ENTRY_KEYS = ["media_id", "duration_s", "clip_start_s", "clip_end_s", "sound", "motion"];
const FLAT_KEYS = ["t", "x", "y", "zoom"];
const SPHERE_KEYS = ["t", "yaw", "pitch", "fov"];

const isVideoKind = (kind: MediaType) => kind === "video" || kind === "video_360";
const isSphereKind = (kind: MediaType) => kind === "photo_360" || kind === "video_360";

// An entry of the viewer's own item of this kind: a video 20 s long, played from 2 s to 12 s; a 360°
// item with a default view of its own (yaw 1, pitch 0.2, 60°).
function entryOf(kind: MediaType, id = "x1", fields: Partial<SavedSlideshowEntry> = {}): SavedSlideshowEntry {
  const video = isVideoKind(kind);
  const item: SlideshowItemDetails = {
    ...makeItem(id, { type: kind, length: video ? 20 : null }),
    ...(isSphereKind(kind) ? { initial_yaw: 1, initial_pitch: 0.2, initial_fov: 60 } : {}),
  };
  return makeSavedEntry(item, { ...(video ? { clip_start_s: 2, clip_end_s: 12 } : {}), ...fields });
}

// A 360° video's own keyframes as GET /api/media/{id}/keyframes gives them, frozen: the editor only
// ever reads them, and a write into the array or a keyframe would throw.
function frozenKeyframes(list: OrientationKeyframe[]): OrientationKeyframe[] {
  return Object.freeze(list.map((k) => Object.freeze({ ...k }))) as OrientationKeyframe[];
}

const near = (n: number) => expect.closeTo(n, 6);

function flatAt(t: number, x: number, y: number, zoom: number) {
  return { t: near(t), x: near(x), y: near(y), zoom: near(zoom) };
}

function sphereAt(t: number, yaw: number, pitch: number, fov: number) {
  return { t: near(t), yaw: near(yaw), pitch: near(pitch), fov: near(fov) };
}

// Every body the editor sent to PUT /api/slideshows/{id}, as sent.
const puts: SlideshowSaveInput[] = [];

// The server stores what is sent, numbers the versions and gives each entry its item back.
function renderEditor(show: SavedSlideshow) {
  const items = new Map(show.entries.map((e) => [e.media_id, e.item]));
  mockApi.saveSlideshow.mockImplementation(async (_id, input) => {
    puts.push(JSON.parse(JSON.stringify(input)) as SlideshowSaveInput);
    return {
      ...show,
      name: input.name,
      photo_s: input.photo_s,
      transition: input.transition,
      auto_motion: input.auto_motion,
      video_sound: input.video_sound,
      trail: input.trail,
      version: input.version + 1,
      entry_count: input.entries.length,
      entries: input.entries.map((e) => ({
        media_id: e.media_id,
        duration_s: e.duration_s ?? null,
        clip_start_s: e.clip_start_s ?? null,
        clip_end_s: e.clip_end_s ?? null,
        sound: e.sound ?? null,
        motion: e.motion ?? null,
        item: items.get(e.media_id)!,
      })),
      dropped: 0,
    };
  });
  return render(<SlideshowEditor initial={show} url={null} currentUserId={VIEWER} onClose={vi.fn()} />);
}

// The motion of an entry in the last PUT.
const putMotion = (index = 0) => puts[puts.length - 1].entries[index].motion;

// What the editor's polite status line says.
const said = () => document.querySelector('p[role="status"].sr-only')?.textContent ?? "";
// The stage's frame, which the slide draws in, and its size.
const frame = () => document.querySelector<HTMLElement>('[aria-roledescription="camera view"]')!;
const size = () => [frame().clientWidth, frame().clientHeight];
// The camera path's row under the stage, and its store buttons by name.
const store = (name: string) => within(screen.getByRole("group", { name: "Camera path" })).getByRole("button", { name });
const radio = (label: string) => screen.getByRole("radio", { name: label });
// The editor's Preview column: the stage, the clip editor or the photo's playhead, the row under it.
const preview = () => screen.getByRole("region", { name: "Preview" });
// The panel's Keyframes section, and its sentence on what the entry plays.
const keyframes = () => screen.getByRole("region", { name: "Keyframes" });
const pathSentence = () => keyframes().querySelector("p.text-sm")!.textContent;
const panel = () => screen.getByRole("complementary", { name: "Entry settings" });
const option = (n: number) =>
  screen.getByRole("listbox", { name: "Entries" }).querySelector<HTMLElement>(`[data-index="${n - 1}"]`)!;
const headerButton = (name: string) => within(screen.getByRole("banner")).getByRole("button", { name });
// A photo's range input, or a video's playhead in its clip editor.
const playhead = () => screen.getByRole("slider", { name: "Playhead" });
const canvas = () => document.querySelector("canvas")!;

// Keys on the stage's frame, each taken by it (its default prevented): they only move the view.
function frameKeys(...keys: string[]) {
  for (const key of keys) expect(fireEvent.keyDown(frame(), { key })).toBe(false);
}

// The view the sphere was last drawn with: yaw and pitch in radians, the camera's FOV in degrees
// (on a landscape stage the view's own).
function drawnView() {
  const camera = rendered.camera;
  if (!camera) throw new Error("nothing rendered");
  const euler = new THREE.Euler().setFromQuaternion(camera.quaternion, "YXZ");
  return { yaw: euler.y, pitch: euler.x, fov: camera.fov };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

let clock: ReturnType<typeof showClock>;
let media: ReturnType<typeof catchMedia>;
let images: ReturnType<typeof stubImages>;
let unstubCapture: () => void;

// Until the active entry's stage can give a view: its picture in, or its video's first frame (20 s
// long, as loadVideo reports it), and a frame drawn.
async function stageReady(kind: MediaType) {
  await settle();
  if (isVideoKind(kind)) loadVideo(media.videos[media.videos.length - 1], { duration: 20 });
  await settle();
  await clock.frame();
}

beforeEach(() => {
  vi.resetAllMocks();
  resetRendered();
  puts.length = 0;
  clock = showClock();
  media = catchMedia();
  images = stubImages();
  stubVideos();
  unstubCapture = stubPointerCapture();
  stubStripLayout(800);
  stubSizedLayout({ w: 800, h: 450 });
  mockApi.getMediaUrls.mockImplementation(async (id) => ({ url: mediaUrl(id), preview_url: previewUrl(id) }));
  mockApi.getKeyframes.mockResolvedValue([]);
  // The autosave's second; the frames run on showClock.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
  const writes = [...mockApi.replaceKeyframes.mock.calls, ...mockApi.updateViewSettings.mock.calls];
  vi.useRealTimers();
  // Before the stubs go: the stage pauses and empties its video as it unmounts.
  cleanup();
  vi.restoreAllMocks();
  restoreSizedLayout();
  restoreLayout();
  unstubCapture();
  await settleHistory();
  // The item's own keyframes and default view are its owner's: the editor never writes them.
  expect(writes).toEqual([]);
});

describe("the camera path in the editor", () => {
  // The views the frame's keys make: + then → from the entry's default view for the start, then from
  // that start + then ← (flat) or ↑ then − (360°) for the end. A flat picture fills the 4:3 frame
  // across, so a step of a tenth of the frame is a tenth of the picture over its zoom.
  const FLAT_START = { x: 0.58, y: 0.5, zoom: 1.25 };
  const FLAT_END = { x: 0.516, y: 0.5, zoom: 1.5625 };
  const SPHERE_START = { yaw: 1 - TURN, pitch: 0.2, fov: 54 };
  const SPHERE_END = { yaw: 1 - TURN, pitch: 0.2 + TURN, fov: 60 };

  it.each(["photo", "video", "photo_360", "video_360"] as const)(
    "stores a %s's start and end views, made with the frame's keys, and saves exactly them once",
    async (kind) => {
      // The 360° video's item has no keyframes of its own (none inline, and the server has none).
      renderEditor(makeShow([entryOf(kind)]));
      await stageReady(kind);
      const video = isVideoKind(kind);
      const sphere = isSphereKind(kind);
      // A photo's path time is a fraction of its slide (5 s); a video's is its own seconds, over the clip.
      const [start, end] = video ? [2, 12] : [0, 1];
      const [startText, endText] = video ? ["0:02.0", "0:12.0"] : ["0 s", "5 s"];

      frameKeys("+", "ArrowRight");
      fireEvent.click(store("Set start view"));
      expect(said()).toBe(`Keyframe added at ${startText}. 1 keyframe.`);
      // The playhead went to the keyframe: the middle button would replace it now.
      expect(store("Replace keyframe")).toBeInTheDocument();
      await advance(AUTOSAVE_DELAY_MS / 2);
      expect(puts).toEqual([]);

      if (sphere) frameKeys("ArrowUp", "-");
      else frameKeys("+", "ArrowLeft");
      fireEvent.click(store("Set end view"));
      expect(said()).toBe(`Keyframe added at ${endText}. 2 keyframes.`);
      expect(pathSentence()).toBe("This entry's path: 2 keyframes.");

      // One save, a second after the last change.
      await advance(AUTOSAVE_DELAY_MS - 1);
      expect(puts).toEqual([]);
      await advance(1);
      await settle();
      expect(puts).toHaveLength(1);
      const motion = sphere
        ? [
            sphereAt(start, SPHERE_START.yaw, SPHERE_START.pitch, SPHERE_START.fov),
            sphereAt(end, SPHERE_END.yaw, SPHERE_END.pitch, SPHERE_END.fov),
          ]
        : [
            flatAt(start, FLAT_START.x, FLAT_START.y, FLAT_START.zoom),
            flatAt(end, FLAT_END.x, FLAT_END.y, FLAT_END.zoom),
          ];
      expect(puts[0]).toEqual({
        version: 1,
        name: "Lake trip",
        photo_s: 5,
        transition: "fade",
        auto_motion: true,
        video_sound: true,
        trail: true,
        entries: [
          {
            media_id: "x1",
            duration_s: null,
            clip_start_s: video ? 2 : null,
            clip_end_s: video ? 12 : null,
            sound: null,
            motion,
          },
        ],
      });
      expect(Object.keys(puts[0])).toEqual(SAVE_KEYS);
      expect(Object.keys(puts[0].entries[0])).toEqual(ENTRY_KEYS);
      // Exactly the four keys of its kind, as the server takes a keyframe.
      for (const kf of puts[0].entries[0].motion!) expect(Object.keys(kf)).toEqual(sphere ? SPHERE_KEYS : FLAT_KEYS);

      // Nothing more to send.
      await waitForSave();
      expect(puts).toHaveLength(1);
    },
  );

  it.each(["photo", "video"] as const)(
    "adds a keyframe at a %s's playhead, then replaces it there, one save each",
    async (kind) => {
      const video = kind === "video";
      // From a close look left of the middle to one right of it, over the photo's slide or the clip.
      const [start, end] = video ? [2, 12] : [0, 1];
      const path: FlatKeyframe[] = [
        { t: start, x: 0.4, y: 0.5, zoom: 2 },
        { t: end, x: 0.6, y: 0.5, zoom: 2 },
      ];
      renderEditor(makeShow([entryOf(kind, "x1", { motion: path })]));
      await stageReady(kind);
      // The playhead starts on the first keyframe, so the middle button replaces it there.
      expect(store("Replace keyframe")).toBeInTheDocument();

      // Half way: 2.5 s of the photo's 5, or 7 s, half way through the clip from its start.
      if (video) {
        for (let i = 0; i < 5; i++) fireEvent.keyDown(playhead(), { key: "ArrowRight", shiftKey: true });
        expect(playhead()).toHaveAttribute("aria-valuenow", "7");
      } else {
        fireEvent.change(playhead(), { target: { value: "25" } });
        expect(playhead()).toHaveAttribute("aria-valuetext", "2.5 s of 5 s");
      }
      await clock.frame();
      // Between the two keyframes it adds one.
      expect(store("Add keyframe")).toBeInTheDocument();
      const middle = video ? 7 : 0.5;
      const middleText = video ? "0:07.0" : "2.5 s";

      // On the path half way the view is { 0.5, 0.5, 2 }; → looks a twentieth of the picture right.
      frameKeys("ArrowRight");
      fireEvent.click(store("Add keyframe"));
      expect(said()).toBe(`Keyframe added at ${middleText}. 3 keyframes.`);
      await waitForSave();
      expect(puts).toHaveLength(1);
      expect(putMotion()).toEqual([path[0], flatAt(middle, 0.55, 0.5, 2), path[1]]);

      // On the keyframe now: the middle button replaces it, which keeps its time.
      frameKeys("+");
      fireEvent.click(store("Replace keyframe"));
      expect(said()).toBe(`Keyframe at ${middleText} replaced.`);
      await waitForSave();
      expect(puts).toHaveLength(2);
      expect(putMotion()).toEqual([path[0], flatAt(middle, 0.55, 0.5, 2.5), path[1]]);
    },
  );

  it.each(["photo", "video"] as const)(
    "moves a %s's view by the wheel, a drag, a pinch and the keys, and changes nothing of the entry",
    async (kind) => {
      renderEditor(makeShow([entryOf(kind)]));
      await stageReady(kind);
      const sentence = pathSentence();
      const picture = () => frame().querySelector<HTMLElement>(kind === "video" ? "video" : "img")!;
      const transforms = [drawnTransform(picture())];
      // The picture moved in the frame, as the slide writes it on the next frame.
      async function expectMoved() {
        await clock.frame();
        const transform = drawnTransform(picture());
        expect(transform).not.toBe(transforms[transforms.length - 1]);
        transforms.push(transform);
      }

      // The frame's own wheel listener keeps the page from scrolling.
      expect(wheelAt(frame(), 300, 225, -100).defaultPrevented).toBe(true);
      await expectMoved();
      dragAt(frame(), { x: 300, y: 225 }, { x: 200, y: 225 });
      await expectMoved();
      pinchAt(frame(), [{ x: 250, y: 225 }, { x: 350, y: 225 }], [{ x: 200, y: 225 }, { x: 400, y: 225 }]);
      await expectMoved();
      frameKeys("+", "ArrowDown");
      await expectMoved();

      // Only the buttons store a view: nothing to save, nothing to undo, nothing said.
      await waitForSave();
      expect(puts).toEqual([]);
      expect(mockApi.saveSlideshow).not.toHaveBeenCalled();
      expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");
      expect(said()).toBe("");
      expect(pathSentence()).toBe(sentence);
    },
  );

  it.each(["photo_360", "video_360"] as const)(
    "turns a %s's view by the keys and a drag, and changes nothing of the entry",
    async (kind) => {
      renderEditor(makeShow([entryOf(kind)]));
      await stageReady(kind);
      const sentence = pathSentence();
      expect(drawnView()).toEqual({ yaw: near(1), pitch: near(0.2), fov: near(60) });

      frameKeys("ArrowLeft", "ArrowUp", "+");
      await clock.frame();
      expect(drawnView()).toEqual({ yaw: near(1 + TURN), pitch: near(0.2 + TURN), fov: near(54) });
      const keyed = drawnView().yaw;
      // A mouse drag on the sphere looks around, and the view stays there.
      dragAt(canvas(), { x: 400, y: 200 }, { x: 300, y: 200 });
      await clock.frame();
      const dragged = drawnView().yaw;
      expect(Math.abs(dragged - keyed)).toBeGreaterThan(0.01);
      await clock.advance(2_000, 100);
      expect(drawnView().yaw).toBeCloseTo(dragged, 6);

      await waitForSave();
      expect(puts).toEqual([]);
      expect(mockApi.saveSlideshow).not.toHaveBeenCalled();
      expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");
      expect(said()).toBe("");
      expect(pathSentence()).toBe(sentence);
    },
  );

  it("previews the entry on the shape chosen, kept across entries and never stored", async () => {
    renderEditor(makeShow([entryOf("photo", "p1"), entryOf("photo", "p2")]));
    await stageReady("photo");
    expect(radio("Your screen")).toBeChecked();
    // jsdom's window is 1024 × 768 and its screen has no size: "Your screen" is 4:3.
    expect(size()).toEqual([600, 450]);
    fireEvent.click(radio("9:16"));
    // The tallest 9:16 rectangle in the 800 × 450 box.
    expect(size()).toEqual([253, 450]);
    // Only the preview changed: nothing to save, nothing to undo.
    await waitForSave();
    expect(puts).toEqual([]);
    expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(option(2));
    await stageReady("photo");
    expect(radio("9:16")).toBeChecked();
    expect(size()).toEqual([253, 450]);
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe added at 0 s. 1 keyframe.");
    await waitForSave();
    expect(puts).toHaveLength(1);
    const body = puts[0];
    expect(Object.keys(body)).toEqual(SAVE_KEYS);
    for (const entry of body.entries) expect(Object.keys(entry)).toEqual(ENTRY_KEYS);
    // The whole picture, as the show interpolates it on any screen: the shape is nowhere in it.
    expect(body.entries.map((e) => e.motion)).toEqual([null, [{ t: 0, x: 0.5, y: 0.5, zoom: 1 }]]);
    expect(JSON.stringify(body)).not.toMatch(/9:16|16:9|screen|shape|aspect/i);
  });

  it("starts every editor on the author's screen: the shape is never kept past the editor", async () => {
    const first = renderEditor(makeShow([entryOf("photo")]));
    await stageReady("photo");
    fireEvent.click(radio("9:16"));
    expect(size()).toEqual([253, 450]);
    first.unmount();
    // The closed editor's history entry is popped before the next one opens.
    vi.useRealTimers();
    await settleHistory();

    renderEditor(makeShow([entryOf("photo")]));
    await stageReady("photo");
    expect(radio("Your screen")).toBeChecked();
    expect(size()).toEqual([600, 450]);
  });

  it("saves an Update, a Delete and Clear path from the Keyframes section, each said", async () => {
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.4, y: 0.5, zoom: 2 },
      { t: 1, x: 0.6, y: 0.5, zoom: 2 },
    ];
    renderEditor(makeShow([entryOf("photo", "x1", { motion: path })]));
    await stageReady("photo");
    const section = () => within(keyframes());

    fireEvent.click(section().getByRole("button", { name: "Go to keyframe 2 of 2, at 5 s" }));
    expect(playhead()).toHaveAttribute("aria-valuetext", "5 s of 5 s");
    frameKeys("+");
    fireEvent.click(section().getByRole("button", { name: "Update keyframe 2 of 2 to the view on the stage" }));
    expect(said()).toBe("Keyframe at 5 s updated.");
    await waitForSave();
    expect(puts).toHaveLength(1);
    expect(putMotion()).toEqual([path[0], flatAt(1, 0.6, 0.5, 2.5)]);

    fireEvent.click(section().getByRole("button", { name: "Delete keyframe 1 of 2, at 0 s" }));
    expect(said()).toBe("Keyframe at 0 s deleted. 1 left.");
    expect(pathSentence()).toBe("This entry's path: one keyframe, a still view.");
    await waitForSave();
    expect(puts).toHaveLength(2);
    expect(putMotion()).toEqual([flatAt(1, 0.6, 0.5, 2.5)]);

    fireEvent.click(section().getByRole("button", { name: "Clear path" }));
    expect(said()).toBe("Path cleared. The entry plays the default motion again.");
    expect(pathSentence()).toBe("No path of its own: in the show, it plays the slow automatic zoom.");
    await waitForSave();
    expect(puts).toHaveLength(3);
    expect(putMotion()).toBeNull();
  });

  it("undoes and redoes a store as one step and says so, while another step's undo stays silent", async () => {
    renderEditor(makeShow([entryOf("photo")]));
    await stageReady("photo");
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe added at 0 s. 1 keyframe.");
    await waitForSave();
    expect(putMotion()).toEqual([{ t: 0, x: 0.5, y: 0.5, zoom: 1 }]);

    // Ctrl+Z on the frame is the editor's: the frame takes no key with Ctrl held.
    frame().focus();
    expect(fireEvent.keyDown(frame(), { key: "z", ctrlKey: true })).toBe(false);
    expect(said()).toBe(
      "Undone: a camera path change. No path of its own: in the show, it plays the slow automatic zoom.",
    );
    expect(pathSentence()).toBe("No path of its own: in the show, it plays the slow automatic zoom.");
    await waitForSave();
    expect(putMotion()).toBeNull();

    fireEvent.click(headerButton("Redo"));
    expect(said()).toBe("Redone: a camera path change. This entry's path: one keyframe, a still view.");
    await waitForSave();
    expect(putMotion()).toEqual([{ t: 0, x: 0.5, y: 0.5, zoom: 1 }]);
    expect(puts).toHaveLength(3);

    // A step that leaves the path as it is says nothing of it when undone.
    const field = within(panel()).getByLabelText("Duration (seconds)");
    fireEvent.change(field, { target: { value: "7" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.click(headerButton("Undo"));
    expect(field).toHaveValue("");
    expect(said()).toBe("Redone: a camera path change. This entry's path: one keyframe, a still view.");
  });

  it("refuses a 33rd keyframe, saying why and sending nothing, and replaces one of the 32", async () => {
    const full: FlatKeyframe[] = Array.from({ length: 32 }, (_, i) => ({ t: i / 31, x: 0.5, y: 0.5, zoom: 1 }));
    renderEditor(makeShow([entryOf("photo", "x1", { motion: full })]));
    await stageReady("photo");
    // Between two keyframes (2.42 s and 2.58 s), more than the twentieth of a second from either.
    fireEvent.change(playhead(), { target: { value: "25" } });
    await clock.frame();
    const add = store("Add keyframe");
    expect(add).toHaveAttribute("aria-disabled", "true");
    expect(add).toHaveAccessibleDescription("A path holds at most 32 keyframes. Update or delete one.");
    // The ends replace the keyframes there, which a full path still takes.
    expect(store("Set start view")).not.toHaveAttribute("aria-disabled");
    expect(store("Set end view")).not.toHaveAttribute("aria-disabled");
    add.focus();
    fireEvent.click(add);
    expect(add).toHaveFocus();
    expect(said()).toBe("");
    await waitForSave();
    expect(puts).toEqual([]);
    expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(within(keyframes()).getByRole("button", { name: "Go to keyframe 17 of 32, at 2.6 s" }));
    frameKeys("+");
    fireEvent.click(store("Replace keyframe"));
    expect(said()).toBe("Keyframe at 2.6 s replaced.");
    await waitForSave();
    expect(puts).toHaveLength(1);
    const motion = putMotion() as FlatKeyframe[];
    expect(motion).toHaveLength(32);
    expect(motion[16]).toEqual(flatAt(16 / 31, 0.5, 0.5, 1.25));
    expect(motion.filter((_, i) => i !== 16)).toEqual(full.filter((_, i) => i !== 16));
  });

  it("says in the settings that the automatic motion is for entries without a camera path of their own", async () => {
    renderEditor(makeShow([entryOf("photo")]));
    await settle();
    fireEvent.click(headerButton("Settings"));
    expect(
      screen.getByText("A slow zoom on photos, a turn on 360° photos, where an entry has no camera path of its own."),
    ).toBeInTheDocument();
  });

  it("says a store's sentence again when the next store's is the same", async () => {
    renderEditor(makeShow([entryOf("photo")]));
    await stageReady("photo");
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe added at 0 s. 1 keyframe.");
    frameKeys("+");
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe at 0 s replaced.");
    // The same sentence once more: another text, or a screen reader would not read it again.
    frameKeys("+");
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe at 0 s replaced.\u00a0");
    frameKeys("+");
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe at 0 s replaced.");
  });

  it("says nothing of a path when an undo or a redo shows another entry, and says a redo by Ctrl+Y", async () => {
    const path: FlatKeyframe[] = [{ t: 0, x: 0.4, y: 0.5, zoom: 2 }];
    renderEditor(makeShow([entryOf("photo", "p1", { motion: path }), entryOf("photo", "p2")]));
    await stageReady("photo");
    // The copy, with the path, goes on the stage; undone, another entry is shown there. No camera
    // path changed, so nothing is said, nor when the copy comes back.
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Entries" })).getByRole("button", { name: "Duplicate" }));
    await stageReady("photo");
    fireEvent.click(headerButton("Undo"));
    await stageReady("photo");
    expect(said()).toBe("");
    fireEvent.click(headerButton("Redo"));
    await stageReady("photo");
    expect(said()).toBe("");

    // Undo and redo keep the selection: the second photo, without a path, is still on the stage. A
    // store there undone by the button and redone by Ctrl+Y is said both times.
    expect(option(3)).toHaveAttribute("aria-selected", "true");
    fireEvent.click(store("Set start view"));
    expect(said()).toBe("Keyframe added at 0 s. 1 keyframe.");
    fireEvent.click(headerButton("Undo"));
    expect(said()).toBe(
      "Undone: a camera path change. No path of its own: in the show, it plays the slow automatic zoom.",
    );
    frame().focus();
    expect(fireEvent.keyDown(frame(), { key: "y", ctrlKey: true })).toBe(false);
    expect(said()).toBe("Redone: a camera path change. This entry's path: one keyframe, a still view.");
  });

  it("shows the Keyframes section of the entry on the stage whatever is selected, saying which entry it is", async () => {
    renderEditor(makeShow([entryOf("photo", "p1"), entryOf("photo", "p2"), entryOf("photo", "p3")]));
    await stageReady("photo");
    // The one entry selected is the one on the stage: nothing to say.
    expect(within(keyframes()).queryByText(/, on the stage\.$/)).toBeNull();
    fireEvent.click(option(3), { shiftKey: true });
    await stageReady("photo");
    expect(within(panel()).getByRole("heading", { level: 3 })).toHaveTextContent("3 entries selected");
    expect(within(keyframes()).getByText("Entry 3, on the stage.")).toBeVisible();
  });

  it("stores a playing video's view at the time it is at as the store is pressed", async () => {
    renderEditor(makeShow([entryOf("video_360", "w1")]));
    await stageReady("video_360");
    const video = media.videos[media.videos.length - 1];
    await act(async () => {
      await video.play();
    });
    await settle();
    // Played on to 6.24 s since its last timeupdate, which said 2 s.
    act(() => setVideoTime(video, 6.24));
    fireEvent.click(store("Add keyframe"));
    expect(said()).toBe("Keyframe added at 0:06.2. 1 keyframe.");
    await waitForSave();
    expect(putMotion()).toEqual([expect.objectContaining({ t: near(6.24) })]);
  });

  it("turns a playing 360° video's view with the frame's keys, as a drag does", async () => {
    renderEditor(makeShow([entryOf("video_360", "w1")]));
    await stageReady("video_360");
    const video = media.videos[media.videos.length - 1];
    await act(async () => {
      await video.play();
    });
    await settle();
    expect(video.paused).toBe(false);
    frameKeys("ArrowLeft");
    await clock.frame();
    expect(drawnView().yaw).toBeCloseTo(1 + TURN, 6);
  });

  it.each(["photo", "video"] as const)(
    "brings a %s's stage into sight for Go to and Update: in a phone's column, the list is under it",
    async (kind) => {
      // jsdom has no scrollIntoView.
      const had = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
      const scroll = vi.fn();
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: scroll });
      try {
        const [start, end] = kind === "video" ? [2, 12] : [0, 1];
        const path: FlatKeyframe[] = [
          { t: start, x: 0.4, y: 0.5, zoom: 2 },
          { t: end, x: 0.6, y: 0.5, zoom: 2 },
        ];
        renderEditor(makeShow([entryOf(kind, "x1", { motion: path })]));
        await stageReady(kind);
        scroll.mockClear();
        fireEvent.click(within(keyframes()).getByRole("button", { name: /^Go to keyframe 2 of 2/ }));
        expect(scroll.mock.contexts).toContain(frame());
        expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
        scroll.mockClear();
        fireEvent.click(within(keyframes()).getByRole("button", { name: "Update keyframe 1 of 2 to the view on the stage" }));
        expect(scroll.mock.contexts).toContain(frame());
      } finally {
        if (had) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", had);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollIntoView;
      }
    },
  );

  it.each(["photo", "photo_360"] as const)(
    "keeps Space on a %s's frame from scrolling the column, changing nothing",
    async (kind) => {
      renderEditor(makeShow([entryOf(kind, "x1")]));
      await stageReady(kind);
      frame().focus();
      expect(fireEvent.keyDown(frame(), { key: " ", code: "Space" })).toBe(false);
      await advance(1500);
      expect(puts).toEqual([]);
      expect(frame()).toHaveFocus();
    },
  );

  it("plays a video with Space on its frame", async () => {
    renderEditor(makeShow([entryOf("video", "v1")]));
    await stageReady("video");
    const video = media.videos[media.videos.length - 1];
    frame().focus();
    expect(fireEvent.keyDown(frame(), { key: " ", code: "Space" })).toBe(false);
    await settle();
    expect(video.paused).toBe(false);
  });

  it("keeps the focus on the stage when an undo shows another entry there", async () => {
    renderEditor(makeShow([entryOf("photo", "p1"), entryOf("photo", "p2")]));
    await stageReady("photo");
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Entries" })).getByRole("button", { name: "Duplicate" }));
    await stageReady("photo");
    // A view stored on the copy from its button, which keeps the focus, and undone.
    store("Set start view").focus();
    fireEvent.click(store("Set start view"));
    expect(fireEvent.keyDown(store("Set start view"), { key: "z", ctrlKey: true })).toBe(false);
    expect(store("Set start view")).toHaveFocus();
    // The copy undone: another entry's stage takes its place, and the focus goes to its frame.
    expect(fireEvent.keyDown(store("Set start view"), { key: "z", ctrlKey: true })).toBe(false);
    await stageReady("photo");
    expect(frame()).toHaveFocus();
  });

  it("says why nothing can be stored or gone to while the picture cannot be loaded, until Try again brings it", async () => {
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.4, y: 0.5, zoom: 2 },
      { t: 1, x: 0.6, y: 0.5, zoom: 2 },
    ];
    // URLs that have run out: the picture fails, and only new URLs bring it.
    const expired = `${previewUrl("x1")}?expired`;
    mockApi.getMediaUrls.mockResolvedValueOnce({ url: mediaUrl("x1"), preview_url: expired });
    await images.refuse(expired);
    renderEditor(makeShow([entryOf("photo", "x1", { motion: path })]));
    await settle();
    // The stage's own sentence, over the picture.
    expect(within(preview()).getByText("Could not load this picture.", { selector: "p" })).toBeInTheDocument();
    for (const name of ["Set start view", "Replace keyframe", "Set end view"]) {
      expect(store(name)).toHaveAttribute("aria-disabled", "true");
      expect(store(name)).toHaveAccessibleDescription("Could not load this picture.");
    }
    for (const button of [
      within(keyframes()).getByRole("button", { name: /^Go to keyframe 1 of 2/ }),
      within(keyframes()).getByRole("button", { name: "Update keyframe 1 of 2 to the view on the stage" }),
    ]) {
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveAccessibleDescription("Could not load this picture.");
    }

    fireEvent.click(within(preview()).getByRole("button", { name: "Try again" }));
    await stageReady("photo");
    expect(frame().querySelector("img")).toHaveAttribute("src", previewUrl("x1"));
    expect(store("Set start view")).not.toHaveAttribute("aria-disabled");
    expect(within(keyframes()).getByRole("button", { name: /^Go to keyframe 1 of 2/ })).not.toHaveAttribute("aria-disabled");
  });

  it("says why nothing can be stored or gone to when an entry's URLs could not be had", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.4, y: 0.5, zoom: 2 },
      { t: 1, x: 0.6, y: 0.5, zoom: 2 },
    ];
    mockApi.getMediaUrls.mockRejectedValueOnce(new Error("offline"));
    renderEditor(makeShow([entryOf("photo", "x1", { motion: path })]));
    await settle();
    expect(within(preview()).getByText("Could not load this item.")).toBeInTheDocument();
    const goTo = within(keyframes()).getByRole("button", { name: /^Go to keyframe 1 of 2/ });
    expect(goTo).toHaveAttribute("aria-disabled", "true");
    expect(goTo).toHaveAccessibleDescription("Could not load this picture.");
  });

  describe("a 360° video's own keyframes", () => {
    // The video's keyframes, from 0 s to 12 s, a quarter turn apart in steps; the entry plays the
    // clip from 2 s to 10 s.
    const OWN: OrientationKeyframe[] = [
      { time: 0, yaw: 0.4, pitch: 0.1, fov: 60 },
      { time: 4, yaw: 0.8, pitch: 0.1, fov: 60 },
      { time: 8, yaw: 1.2, pitch: 0.1, fov: 60 },
      { time: 12, yaw: 1.6, pitch: 0.1, fov: 60 },
    ];
    const CLIP = { clip_start_s: 2, clip_end_s: 10 };

    // The path the entry follows from them over its clip: those within it, and one at each end
    // where the video moves past it.
    function copiedPath(): SphereKeyframe[] {
      const copied = pathFromItemKeyframes(OWN, { start: 2, end: 10 });
      if (!("path" in copied)) throw new Error("the clip copies none of the video's keyframes");
      return copied.path;
    }

    it("lists them read-only and copies those within the clip into the entry, the item's own untouched", async () => {
      const own = frozenKeyframes(OWN);
      mockApi.getKeyframes.mockResolvedValue(own);
      renderEditor(makeShow([entryOf("video_360", "w1", CLIP)]));
      await stageReady("video_360");
      const section = within(keyframes());
      expect(pathSentence()).toBe("No path of its own: it follows the video's 4 keyframes.");
      // Go to only: the video's keyframes are its owner's, never changed here.
      const list = section.getByRole("list", { name: "The video's keyframes" });
      expect(within(list).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
        "Go to the video's keyframe 1 of 4, at 0:00.0, outside the clip",
        "Go to the video's keyframe 2 of 4, at 0:04.0",
        "Go to the video's keyframe 3 of 4, at 0:08.0",
        "Go to the video's keyframe 4 of 4, at 0:12.0, outside the clip",
      ]);
      expect(within(list).getAllByRole("listitem").map((row) => row.textContent?.includes("outside the clip"))).toEqual([
        true,
        false,
        false,
        true,
      ]);
      // Nothing of the entry's own yet: no keyframes of its own, and no path to clear.
      expect(section.queryByRole("list", { name: "Keyframes" })).toBeNull();
      expect(section.getByRole("button", { name: "Clear path" })).toHaveAttribute("aria-disabled", "true");

      const copy = section.getByRole("button", { name: "Own path for this entry" });
      copy.focus();
      fireEvent.click(copy);
      expect(said()).toBe("Copied the video's keyframes: 4 keyframes.");
      expect(pathSentence()).toBe("This entry's path: 4 keyframes.");
      // The focus on the copy's first keyframe, where the author goes on to change it.
      expect(section.getByRole("button", { name: "Go to keyframe 1 of 4, at 0:02.0" })).toHaveFocus();
      await waitForSave();
      expect(puts).toHaveLength(1);
      // Those at 4 s and 8 s, and the video's view at the clip's ends between theirs.
      expect(putMotion()).toEqual([
        sphereAt(2, 0.6, 0.1, 60),
        sphereAt(4, 0.8, 0.1, 60),
        sphereAt(8, 1.2, 0.1, 60),
        sphereAt(10, 1.4, 0.1, 60),
      ]);
      expect(putMotion()).toEqual(copiedPath());
      for (const kf of putMotion()!) expect(Object.keys(kf)).toEqual(SPHERE_KEYS);

      // The item's own keyframes as they came, frozen, and nothing written to the item.
      expect(own).toEqual(OWN);
      expect(Object.isFrozen(own) && own.every((k) => Object.isFrozen(k))).toBe(true);
      expect(mockApi.replaceKeyframes).not.toHaveBeenCalled();
      expect(mockApi.updateViewSettings).not.toHaveBeenCalled();
    });

    it("adds a keyframe between two of them as one undo step, the path starting from those within the clip", async () => {
      const own = frozenKeyframes(OWN);
      mockApi.getKeyframes.mockResolvedValue(own);
      renderEditor(makeShow([entryOf("video_360", "w1", CLIP)]));
      await stageReady("video_360");
      // From the clip's start to 6 s, half way between the video's keyframes at 4 s and 8 s.
      for (let i = 0; i < 4; i++) fireEvent.keyDown(playhead(), { key: "ArrowRight", shiftKey: true });
      await clock.frame();
      expect(drawnView()).toEqual({ yaw: near(1), pitch: near(0.1), fov: near(60) });

      frameKeys("+");
      fireEvent.click(store("Add keyframe"));
      expect(said()).toBe("Keyframe added at 0:06.0. The path starts from the video's keyframes: 5 keyframes.");
      await waitForSave();
      expect(puts).toHaveLength(1);
      const copied = copiedPath();
      expect(putMotion()).toEqual([...copied.slice(0, 2), sphereAt(6, 1, 0.1, 54), ...copied.slice(2)]);

      fireEvent.click(headerButton("Undo"));
      expect(said()).toBe("Undone: a camera path change. No path of its own: it follows the video's 4 keyframes.");
      await waitForSave();
      expect(puts).toHaveLength(2);
      expect(putMotion()).toBeNull();
      expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");
      expect(own).toEqual(OWN);
    });

    it("refuses every store while they load, saying why, and sends nothing", async () => {
      mockApi.getKeyframes.mockReturnValue(new Promise<OrientationKeyframe[]>(() => {}));
      renderEditor(makeShow([entryOf("video_360", "w1", CLIP)]));
      await settle();
      expect(pathSentence()).toBe("No path of its own: it follows the video's keyframes, which are still loading.");
      for (const name of ["Set start view", "Add keyframe", "Set end view"]) {
        const button = store(name);
        expect(button).toHaveAttribute("aria-disabled", "true");
        expect(button).toHaveAccessibleDescription("The video's keyframes are still loading.");
        button.focus();
        fireEvent.click(button);
        expect(button).toHaveFocus();
      }
      expect(said()).toBe("");
      await waitForSave();
      expect(puts).toEqual([]);
      expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");
    });

    // The whole video, from 0 s; and a clip from 2 s to 10 s, the video's keyframes at its ends.
    it.each<[string, number, number, Partial<SavedSlideshowEntry>, string]>([
      ["the whole video", 0, 5, { clip_start_s: null, clip_end_s: null }, "0:00.0"],
      ["a clip", 2, 6, CLIP, "0:02.0"],
    ])(
      "says that the first Set start view starts the path from them when one is at the start of %s",
      async (_played, start, mid, clip, text) => {
        mockApi.getKeyframes.mockResolvedValue(
          frozenKeyframes([
            { time: start, yaw: 0.4, pitch: 0, fov: 60 },
            { time: mid, yaw: 1, pitch: 0, fov: 60 },
            { time: 10, yaw: 1.4, pitch: 0, fov: 60 },
          ]),
        );
        renderEditor(makeShow([entryOf("video_360", "w1", clip)]));
        await stageReady("video_360");
        // The playhead is on the video's keyframe at the start, which a store there replaces.
        expect(playhead()).toHaveAttribute("aria-valuenow", String(start));
        expect(store("Replace keyframe")).toBeInTheDocument();
        frameKeys("+");
        fireEvent.click(store("Set start view"));
        expect(said()).toBe(`Keyframe at ${text} replaced. The path starts from the video's keyframes: 3 keyframes.`);
        await waitForSave();
        expect(puts).toHaveLength(1);
        expect(putMotion()).toEqual([sphereAt(start, 0.4, 0, 54), sphereAt(mid, 1, 0, 60), sphereAt(10, 1.4, 0, 60)]);
      },
    );

    it("asks for them once per item, across two entries of one video", async () => {
      mockApi.getKeyframes.mockResolvedValue(frozenKeyframes(OWN.slice(0, 2)));
      renderEditor(
        makeShow([entryOf("video_360", "w1", CLIP), entryOf("photo", "p1"), entryOf("video_360", "w1", CLIP)]),
      );
      await settle();
      expect(pathSentence()).toBe("No path of its own: it follows the video's 2 keyframes.");
      fireEvent.click(option(2));
      await settle();
      fireEvent.click(option(3));
      // The other entry of the item: its keyframes are there in the render that shows it.
      expect(pathSentence()).toBe("No path of its own: it follows the video's 2 keyframes.");
      await settle();
      expect(mockApi.getKeyframes.mock.calls.map(([id]) => id)).toEqual(["w1"]);
    });
  });
});
