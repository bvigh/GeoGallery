// Shared by the slideshow's tests. jsdom loads no image and plays no video, and a show runs on
// animation frames: these give a test the frames, the clock and the media, one step at a time.
import { act } from "@testing-library/react";
import { vi, type Mock } from "vitest";
import { manualFrames } from "@/components/viewer/viewerTestUtils";
import type { SlideshowEntry, SlideshowItem } from "@/types";

// Lets pending promise chains run (the preloader's awaits), inside act(). Microtasks only, so it
// works with fake timers too.
export async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
}

// The show's frames and the clock they read: manualFrames() and performance.now() on a variable.
// advance(ms, step = 50): until ms have passed, moves the clock by step, runs one frame and
// settles promises. frame(): one frame at the current time, then settle. A step of 50 ms is under
// the longest frame a show counts in full, so nothing is cut short.
export function showClock(startMs = 1000) {
  let now = startMs;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const frames = manualFrames();
  async function frame() {
    frames.run();
    await settle();
  }
  return {
    now: () => now,
    async advance(ms: number, stepMs = 50) {
      let left = ms;
      while (left > 0) {
        const step = Math.min(stepMs, left);
        now += step;
        left -= step;
        await frame();
      }
    },
    frame,
  };
}

// Every <img> and <video> made with document.createElement from now on, in order.
export function catchMedia(): { images: HTMLImageElement[]; videos: HTMLVideoElement[] } {
  const images: HTMLImageElement[] = [];
  const videos: HTMLVideoElement[] = [];
  const create = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const el = create(tag, options);
    if (el instanceof HTMLImageElement) images.push(el);
    if (el instanceof HTMLVideoElement) videos.push(el);
    return el;
  }) as typeof document.createElement);
  return { images, videos };
}

function own(el: Element, name: string, value: unknown) {
  Object.defineProperty(el, name, { value, configurable: true });
}

function domError(name: string): Error {
  const error = new Error(name);
  error.name = name;
  return error;
}

type ImageLoad = {
  url: string;
  state: "pending" | "loaded" | "failed";
  waiters: { resolve: () => void; reject: (e: Error) => void }[];
};

// jsdom has no img.decode(), fires no load event and knows no natural size. From now on an image
// loads one microtask after its src is set: "load" fires, the natural size is 4000 × 3000 (or
// what size(url) said) and decode() resolves. hold(url) keeps an image of that URL pending until
// release(url), which loads it, or refuse(url), which fails it: "error" fires and decode()
// rejects with an EncodingError. refuse(url) without a hold fails every later load of the URL.
// The src setter is a spy, so vi.restoreAllMocks() undoes it; decode() stays defined afterwards,
// as it is in every browser.
export function stubImages() {
  const loads = new WeakMap<HTMLImageElement, ImageLoad>();
  const pending = new Set<HTMLImageElement>();
  const held = new Set<string>();
  const refused = new Set<string>();
  const sizes = new Map<string, { width: number; height: number }>();
  const proto = HTMLImageElement.prototype as HTMLImageElement & { decode?: () => Promise<void> };
  const srcSetter = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!.set!;

  function finish(img: HTMLImageElement, load: ImageLoad, ok: boolean) {
    // The src changed or was removed meanwhile: that load was dropped, as a browser drops it.
    if (loads.get(img) !== load || load.state !== "pending") return;
    pending.delete(img);
    if (!img.hasAttribute("src")) return;
    load.state = ok ? "loaded" : "failed";
    if (ok) {
      const size = sizes.get(load.url) ?? { width: 4000, height: 3000 };
      own(img, "naturalWidth", size.width);
      own(img, "naturalHeight", size.height);
      own(img, "complete", true);
      img.dispatchEvent(new Event("load"));
      for (const waiter of load.waiters) waiter.resolve();
    } else {
      img.dispatchEvent(new Event("error"));
      for (const waiter of load.waiters) waiter.reject(domError("EncodingError"));
    }
    load.waiters = [];
  }

  vi.spyOn(HTMLImageElement.prototype, "src", "set").mockImplementation(function (this: HTMLImageElement, url: string) {
    srcSetter.call(this, url);
    const load: ImageLoad = { url, state: "pending", waiters: [] };
    loads.set(this, load);
    pending.add(this);
    own(this, "complete", false);
    if (held.has(url)) return;
    queueMicrotask(() => finish(this, load, !refused.has(url)));
  });

  if (typeof proto.decode !== "function") {
    Object.defineProperty(proto, "decode", { value: () => Promise.resolve(), configurable: true, writable: true });
  }
  const decode = vi.spyOn(proto as Required<typeof proto>, "decode").mockImplementation(function (this: HTMLImageElement) {
    const load = loads.get(this);
    if (!load || load.state === "failed") return Promise.reject(domError("EncodingError"));
    if (load.state === "loaded") return Promise.resolve();
    return new Promise<void>((resolve, reject) => load.waiters.push({ resolve, reject }));
  });

  function settleHeld(url: string, ok: boolean) {
    held.delete(url);
    for (const img of [...pending]) {
      const load = loads.get(img);
      if (load?.url === url) finish(img, load, ok);
    }
  }

  return {
    decode,
    hold(url: string) {
      held.add(url);
    },
    async release(url: string) {
      act(() => settleHeld(url, true));
      await settle();
    },
    async refuse(url: string) {
      refused.add(url);
      act(() => settleHeld(url, false));
      await settle();
    },
    size(url: string, width: number, height: number) {
      sizes.set(url, { width, height });
    },
  };
}

const MEDIA_STATE = ["readyState", "duration", "videoWidth", "videoHeight", "ended", "seeking", "error"];

// play(), pause() and load() of every media element. `paused` follows the first two at once;
// their "play" and "pause" events are queued (a microtask), as a browser queues them. load()
// empties the element as a browser does: paused, no metadata, no frame, time 0, and no event.
// refuse(video): play() rejects with a NotAllowedError for that element until allow(video).
export function stubVideos(): {
  play: Mock;
  pause: Mock;
  load: Mock;
  refuse(video: HTMLVideoElement): void;
  allow(video: HTMLVideoElement): void;
} {
  const refused = new WeakSet<HTMLMediaElement>();
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    if (refused.has(this)) return Promise.reject(domError("NotAllowedError"));
    if (this.paused) {
      own(this, "paused", false);
      queueMicrotask(() => this.dispatchEvent(new Event("play")));
    }
    return Promise.resolve();
  });
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    if (this.paused) return;
    own(this, "paused", true);
    queueMicrotask(() => this.dispatchEvent(new Event("pause")));
  });
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (this: HTMLMediaElement) {
    own(this, "paused", true);
    const state = this as unknown as Record<string, unknown>;
    for (const name of MEDIA_STATE) delete state[name];
    this.currentTime = 0;
  });
  return {
    play: play as unknown as Mock,
    pause: pause as unknown as Mock,
    load: load as unknown as Mock,
    refuse: (video) => refused.add(video),
    allow: (video) => refused.delete(video),
  };
}

// Metadata and a first frame, as a browser reports them: defines duration (default 10), videoWidth
// and videoHeight (default 1920 × 1080) and readyState 4, then fires loadedmetadata, loadeddata
// and canplay, and seeked when a listener of loadedmetadata moved the time (a clip's start).
export function loadVideo(
  video: HTMLVideoElement,
  { duration = 10, width = 1920, height = 1080 }: { duration?: number; width?: number; height?: number } = {},
): void {
  act(() => {
    own(video, "duration", duration);
    own(video, "videoWidth", width);
    own(video, "videoHeight", height);
    own(video, "readyState", 4);
    video.dispatchEvent(new Event("loadedmetadata"));
    video.dispatchEvent(new Event("loadeddata"));
    video.dispatchEvent(new Event("canplay"));
    if (video.currentTime !== 0) video.dispatchEvent(new Event("seeked"));
  });
}

// Sets currentTime (and `ended`). Fires nothing: the show reads the time in its own frame.
export function setVideoTime(video: HTMLVideoElement, seconds: number, ended = false): void {
  video.currentTime = seconds;
  own(video, "ended", ended);
}

const EXTENSION: Record<SlideshowItem["media_type"], string> = {
  photo: "jpg",
  photo_360: "jpg",
  video: "mp4",
  video_360: "mp4",
};

// An entry of the viewer's own ("me"), undated and unlocated photo `id`, with what a test changes.
export function makeEntry(
  id: string,
  item: Partial<SlideshowItem> = {},
  fields: Partial<Omit<SlideshowEntry, "item">> = {},
): SlideshowEntry {
  const mediaType = item.media_type ?? "photo";
  return {
    item: {
      id,
      filename: `${id}.${EXTENSION[mediaType]}`,
      media_type: mediaType,
      lat: null,
      lng: null,
      taken_at: null,
      owner_id: "me",
      owner_name: "Me",
      ...item,
    },
    ...fields,
  };
}
