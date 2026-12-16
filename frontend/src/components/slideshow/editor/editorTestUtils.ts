// Fixtures for the slideshow editor's tests (#103): items, stored entries and a stored slideshow as
// GET /api/slideshows/{id} gives them; the waits for the autosave and for history; the layout jsdom
// lacks, for the strip and for the stage's frame, the gestures on the frame, and a fake of the stage
// as the camera path's controls see it (#104).

import { act, fireEvent } from "@testing-library/react";
import { vi, type Mock } from "vitest";
import { settle } from "@/components/slideshow/slideshowTestUtils";
import type { StageView } from "@/lib/cameraPath";
import { slideKind } from "@/lib/slideshow";
import type { EditorEntry } from "@/lib/slideshowEdit";
import type { Point } from "@/lib/zoom";
import type { CameraPath, MediaItem, SavedSlideshow, SavedSlideshowEntry, SlideshowItemDetails } from "@/types";
import type { PathStage, PathStageBlock } from "./pathStage";
import { MEDIA_BOX } from "./stage";
import { AUTOSAVE_DELAY_MS } from "./useAutosave";

export const VIEWER = "u-alice";

type MediaType = SlideshowItemDetails["media_type"];

export interface ItemOptions {
  type?: MediaType;
  at?: string | null;
  length?: number | null;
  owner?: string;
  ownerName?: string | null;
  tile?: string | null;
}

export function makeItem(id: string, opts: ItemOptions = {}): SlideshowItemDetails {
  const type = opts.type ?? "photo";
  const video = type === "video" || type === "video_360";
  return {
    id,
    filename: `${id}.${video ? "mp4" : "jpg"}`,
    media_type: type,
    lat: 47.5,
    lng: 19.05,
    taken_at: opts.at === undefined ? "2024-05-12T10:00:00Z" : opts.at,
    owner_id: opts.owner ?? VIEWER,
    owner_name: opts.ownerName === undefined ? "Alice" : opts.ownerName,
    gps_confidence: 1,
    initial_yaw: null,
    initial_pitch: null,
    initial_fov: null,
    duration_sec: opts.length ?? null,
    width_px: 4000,
    height_px: 3000,
    tile: opts.tile === null ? null : { url: opts.tile ?? `https://s3.test/tile/${id}.webp`, width: 480, height: 360 },
  };
}

export function makeSavedEntry(item: SlideshowItemDetails, fields: Partial<SavedSlideshowEntry> = {}): SavedSlideshowEntry {
  return {
    media_id: item.id,
    duration_s: null,
    clip_start_s: null,
    clip_end_s: null,
    sound: null,
    motion: null,
    item,
    ...fields,
  };
}

export function makeShow(entries: SavedSlideshowEntry[], overrides: Partial<SavedSlideshow> = {}): SavedSlideshow {
  return {
    id: "s1",
    album_id: "a1",
    album_name: "Summer",
    name: "Lake trip",
    owner_id: VIEWER,
    owner_name: "Alice",
    is_author: true,
    can_delete: true,
    entry_count: entries.length,
    length_s: 0,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    photo_s: 5,
    transition: "fade",
    auto_motion: true,
    video_sound: true,
    trail: true,
    version: 1,
    entries,
    ...overrides,
  };
}

// A show of n photos p1…pn, a day apart from 1 May 2024.
export function photoShow(n: number, overrides: Partial<SavedSlideshow> = {}): SavedSlideshow {
  const entries = Array.from({ length: n }, (_, i) => {
    const day = new Date(Date.UTC(2024, 4, 1 + i, 10)).toISOString();
    return makeSavedEntry(makeItem(`p${i + 1}`, { at: day }));
  });
  return makeShow(entries, overrides);
}

// An item of the album as GET /api/media lists it, for the Add items dialog.
export function makeMedia(id: string, opts: ItemOptions = {}): MediaItem {
  const item = makeItem(id, opts);
  return {
    id,
    filename: item.filename,
    media_type: item.media_type,
    lat: item.lat,
    lng: item.lng,
    gps_confidence: 1,
    gps_source: "exif",
    taken_at: item.taken_at,
    storage_key: `media/${item.owner_id}/${id}`,
    trip_id: null,
    owner_id: item.owner_id,
    owner_name: item.owner_name,
    camera_model: null,
    duration_sec: item.duration_sec,
    tile: item.tile,
  };
}

// Waits out the autosave's delay on fake timers, and the save it sends.
export async function waitForSave(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS);
  });
  await settle();
}

// Lets the history entries of the views a test closed be popped: jsdom fires popstate as a task of
// its own, which a test that goes back itself would otherwise take for its own. On real timers.
export async function settleHistory(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

// jsdom has no layout. The strip's virtualizer reads its scroller's clientWidth and scrolls it with
// scrollTo, which jsdom's elements lack: every element is `width` wide and as high as the strip,
// and scrolls as far as the listbox inside it is wide.
export function stubStripLayout(width: number): void {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 104 });
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      const inner = this.querySelector<HTMLElement>(":scope > [role=listbox]");
      return inner ? parseFloat(inner.style.width) || 0 : 0;
    },
  });
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.left !== undefined) this.scrollLeft = options.left;
    this.dispatchEvent(new Event("scroll"));
  } as typeof HTMLElement.prototype.scrollTo;
}

// The prototype's own getters (always 0) again, and no scrollTo.
export function restoreLayout(): void {
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
}

// ── The stage's frame (#104) ─────────────────────────────────────────────────

// MEDIA_BOX's classes but its background: StageFrame's box merges a grey one over the black.
const STAGE_BOX_CLASSES = MEDIA_BOX.split(" ").filter((c) => !c.startsWith("bg-"));

// The width and height an element's inline style gives it in pixels, or null.
function inlinePixels(el: HTMLElement): { width: number; height: number } | null {
  const { width, height } = el.style;
  if (!width.endsWith("px") || !height.endsWith("px")) return null;
  return { width: parseFloat(width), height: parseFloat(height) };
}

type SizedName = "clientWidth" | "clientHeight" | "getBoundingClientRect";
const SIZED_NAMES: readonly SizedName[] = ["clientWidth", "clientHeight", "getBoundingClientRect"];

// What stubSizedLayout found on HTMLElement.prototype, and what it put there.
let sizedStubs: { name: SizedName; before: PropertyDescriptor | undefined; mine: PropertyDescriptor }[] = [];

// jsdom has no layout, and the stage sizes its frame from its box. The box (an element with
// MEDIA_BOX's classes, whatever its background) is `box.w` × `box.h`, read on every call, so a test
// resizes it by changing `box`. An element whose inline style gives a width and a height in pixels
// (the frame) is that size, and its getBoundingClientRect puts it at `offset` in the window, so a
// gesture measured from the window's corner or from the box rather than from the frame is off. Any
// other element is as before: 0 × 0, or what stubStripLayout made it when that ran first (then call
// restoreSizedLayout before restoreLayout).
export function stubSizedLayout(
  box: { w: number; h: number },
  offset: { left: number; top: number } = { left: 0, top: 0 },
): void {
  restoreSizedLayout();
  const proto = HTMLElement.prototype;
  const current = (name: SizedName) =>
    Object.getOwnPropertyDescriptor(proto, name) ?? Object.getOwnPropertyDescriptor(Element.prototype, name);
  const widthBefore = current("clientWidth")?.get;
  const heightBefore = current("clientHeight")?.get;
  const rectBefore = proto.getBoundingClientRect;
  const isBox = (el: HTMLElement) => STAGE_BOX_CLASSES.every((c) => el.classList.contains(c));
  const mine: Record<SizedName, PropertyDescriptor> = {
    clientWidth: {
      configurable: true,
      get(this: HTMLElement) {
        if (isBox(this)) return box.w;
        return inlinePixels(this)?.width ?? widthBefore?.call(this) ?? 0;
      },
    },
    clientHeight: {
      configurable: true,
      get(this: HTMLElement) {
        if (isBox(this)) return box.h;
        return inlinePixels(this)?.height ?? heightBefore?.call(this) ?? 0;
      },
    },
    getBoundingClientRect: {
      configurable: true,
      writable: true,
      value(this: HTMLElement) {
        const size = inlinePixels(this);
        return size ? new DOMRect(offset.left, offset.top, size.width, size.height) : rectBefore.call(this);
      },
    },
  };
  for (const name of SIZED_NAMES) {
    sizedStubs.push({ name, before: Object.getOwnPropertyDescriptor(proto, name), mine: mine[name] });
    Object.defineProperty(proto, name, mine[name]);
  }
}

// What was there before stubSizedLayout, wherever its stub is still in place: one that
// restoreLayout took away first stays away.
export function restoreSizedLayout(): void {
  const proto = HTMLElement.prototype;
  for (const { name, before, mine } of sizedStubs.reverse()) {
    const now = Object.getOwnPropertyDescriptor(proto, name);
    if (!now || now.get !== mine.get || now.value !== mine.value) continue;
    if (before) Object.defineProperty(proto, name, before);
    else delete (proto as unknown as Record<string, unknown>)[name];
  }
  sizedStubs = [];
}

// Step `step` of four from `from` to `to`; the fourth is `to` itself.
function quarterWay(from: Point, to: Point, step: number): Point {
  return { x: from.x + ((to.x - from.x) * step) / 4, y: from.y + ((to.y - from.y) * step) / 4 };
}

// One pointer on `el`, in window coordinates: down at `from`, moved in four steps to `to` with its
// button held, as browsers send a mouse's moves (the frame takes a mouse that moves with no button
// held as let go), then up. A mouse's left button by default.
export function dragAt(el: Element, from: Point, to: Point, pointerType: "mouse" | "touch" | "pen" = "mouse"): void {
  const init = (p: Point, buttons: number) => ({
    pointerId: 1,
    pointerType,
    isPrimary: true,
    button: 0,
    buttons,
    clientX: p.x,
    clientY: p.y,
  });
  fireEvent.pointerDown(el, init(from, 1));
  for (let step = 1; step <= 4; step++) fireEvent.pointerMove(el, init(quarterWay(from, to, step), 1));
  fireEvent.pointerUp(el, init(to, 0));
}

// Two fingers on `el`, in window coordinates: down at `from`, moved together in four steps to `to`,
// then lifted, the second first. The pair's midpoint moves as well as its spread wherever `from`
// and `to` say so.
export function pinchAt(el: Element, from: readonly [Point, Point], to: readonly [Point, Point]): void {
  const init = (finger: 0 | 1, p: Point, buttons: number) => ({
    pointerId: finger + 1,
    pointerType: "touch",
    isPrimary: finger === 0,
    button: 0,
    buttons,
    clientX: p.x,
    clientY: p.y,
  });
  fireEvent.pointerDown(el, init(0, from[0], 1));
  fireEvent.pointerDown(el, init(1, from[1], 1));
  for (let step = 1; step <= 4; step++) {
    for (const finger of [0, 1] as const) fireEvent.pointerMove(el, init(finger, quarterWay(from[finger], to[finger], step), 1));
  }
  fireEvent.pointerUp(el, init(1, to[1], 0));
  fireEvent.pointerUp(el, init(0, to[0], 0));
}

// A wheel turned over `el` with the pointer at (x, y) in the window, deltaY in pixels (negative, up,
// zooms in). The event comes back, so that a test can see whether its default was prevented.
export function wheelAt(el: Element, x: number, y: number, deltaY: number, ctrlKey = false): WheelEvent {
  // deltaMode 0: pixels, as a mouse wheel and a trackpad send them in Chromium.
  const e = new WheelEvent("wheel", {
    clientX: x,
    clientY: y,
    deltaY,
    deltaMode: 0,
    ctrlKey,
    bubbles: true,
    cancelable: true,
  });
  fireEvent(el, e);
  return e;
}

// ── A fake PathStage (#104) ──────────────────────────────────────────────────

// The views a fake stage answers, by the kind of its entry's slide.
export const FAKE_FLAT_VIEW: StageView = { kind: "flat", view: { x: 0.3, y: 0.6, zoom: 2 } };
export const FAKE_SPHERE_VIEW: StageView = { kind: "sphere", view: { yaw: 0.5, pitch: 0.1, fov: 60 } };

export interface FakeStage extends PathStage {
  viewNow: StageView | null;
  timeNow: number;
  readonly goTo: Mock<(t: number, motion?: CameraPath | null) => void>;
  readonly reveal: Mock<() => void>;
}

export interface FakeStageOptions {
  // Another entry's stage than the one asked for.
  entryKey?: string;
  ready?: boolean;
  blocked?: PathStageBlock | null;
  videoLength?: number | null;
  // The view it answers, null for none; left out, its kind's while it is ready.
  view?: StageView | null;
  time?: number;
}

// The stage as the camera path's controls and actions see it, for their tests without the real
// one: it records goTo and reveal, and answers the view and the time the test sets (goTo moves the
// time, as the stage's playhead does). Ready by default; one that is not is loading.
export function fakeStage(entry: EditorEntry, opts: FakeStageOptions = {}): FakeStage {
  const isReady = opts.ready ?? true;
  const ownView = slideKind(entry.item.media_type) === "sphere" ? FAKE_SPHERE_VIEW : FAKE_FLAT_VIEW;
  const stage: FakeStage = {
    entryKey: opts.entryKey ?? entry.key,
    ready: isReady,
    blocked: opts.blocked !== undefined ? opts.blocked : isReady ? null : "loading",
    videoLength: opts.videoLength ?? null,
    viewNow: "view" in opts ? (opts.view ?? null) : isReady ? ownView : null,
    timeNow: opts.time ?? 0,
    view: () => stage.viewNow,
    time: () => stage.timeNow,
    goTo: vi.fn<(t: number, motion?: CameraPath | null) => void>((t) => {
      stage.timeNow = t;
    }),
    reveal: vi.fn<() => void>(),
  };
  return stage;
}
