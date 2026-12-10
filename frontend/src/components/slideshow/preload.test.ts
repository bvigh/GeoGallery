import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { ApiError, api } from "@/api/client";
import type { OrientationKeyframe, SlideshowEntry } from "@/types";
import type { Preloader, Prepared } from "./contracts";
import { createPreloader } from "./preload";
import { catchMedia, loadVideo, makeEntry, setVideoTime, settle, stubImages, stubVideos } from "./slideshowTestUtils";

// The loader in a browser that loads nothing by itself: an image loads when the stub lets it, a
// video reports what the test makes it report, and the clock behind a URL's age is the test's.
vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ...actual, api: { getMediaUrl: vi.fn(), getKeyframes: vi.fn() } };
});

const getMediaUrl = vi.mocked(api.getMediaUrl);
const getKeyframes = vi.mocked(api.getKeyframes);

const MINUTE = 60_000;

// The URL the n-th request for an item answers with: a new signature each time, as the server's.
const url = (id: string, n = 1) => `https://s3.example/${id}?n=${n}`;

const photo = (id: string) => makeEntry(id);
const clip = (id: string) => makeEntry(id, { media_type: "video" });
const photos = (n: number) => Array.from({ length: n }, (_, i) => photo(`p${i}`));
const clips = (n: number) => Array.from({ length: n }, (_, i) => clip(`v${i}`));

const KEYFRAMES: OrientationKeyframe[] = [
  { time: 0, yaw: 0, pitch: 0, fov: 75 },
  { time: 4, yaw: 1, pitch: 0.2, fov: 60 },
];

let now: number;
let media: ReturnType<typeof catchMedia>;
let images: ReturnType<typeof stubImages>;
let videos: ReturnType<typeof stubVideos>;
let loaders: Preloader[];

beforeEach(() => {
  now = 1_700_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  media = catchMedia();
  images = stubImages();
  videos = stubVideos();
  const asked = new Map<string, number>();
  getMediaUrl.mockReset();
  getMediaUrl.mockImplementation(async (id) => {
    const n = (asked.get(id) ?? 0) + 1;
    asked.set(id, n);
    return url(id, n);
  });
  getKeyframes.mockReset();
  getKeyframes.mockResolvedValue([]);
  loaders = [];
});

afterEach(() => {
  for (const loader of loaders) loader.dispose();
  cleanup();
  vi.restoreAllMocks();
});

function make(entries: SlideshowEntry[]): Preloader {
  const loader = createPreloader(entries);
  loaders.push(loader);
  return loader;
}

// The one image that loads the item's n-th URL now.
function imageOf(id: string, n = 1): HTMLImageElement {
  const found = media.images.filter((img) => img.getAttribute("src") === url(id, n));
  expect(found).toHaveLength(1);
  return found[0];
}

// The pool element that does, if any.
function videoOf(id: string, n = 1): HTMLVideoElement | undefined {
  return media.videos.find((video) => video.getAttribute("src") === url(id, n));
}

function loadedVideoOf(id: string, n = 1): HTMLVideoElement {
  const video = videoOf(id, n);
  if (!video) throw new Error(`no video element loads ${url(id, n)}`);
  loadVideo(video);
  return video;
}

function taken(loader: Preloader, index: number): Prepared {
  const prepared = loader.take(index);
  if (!prepared) throw new Error(`entry ${index} could not be taken`);
  return prepared;
}

function requestsFor(id: string): number {
  return getMediaUrl.mock.calls.filter(([asked]) => asked === id).length;
}

function own(el: Element, name: string, value: unknown) {
  Object.defineProperty(el, name, { value, configurable: true });
}

// The same elements, whatever the order: by identity, since two empty elements compare as equal.
function expectSame(actual: readonly unknown[], expected: readonly unknown[]) {
  expect(actual).toHaveLength(expected.length);
  for (const el of expected) expect(actual.includes(el)).toBe(true);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const statuses = (loader: Preloader, upTo: number) =>
  Array.from({ length: upTo }, (_, i) => loader.status(i));

describe("the window", () => {
  it("asks the URLs of the entry on show and the two after it, and nothing on a second call", async () => {
    const loader = make(photos(6));
    loader.want(0);
    expect(getMediaUrl.mock.calls).toEqual([["p0"], ["p1"], ["p2"]]);
    loader.want(0); // while the requests are in flight
    await settle();
    loader.want(0);
    await settle();
    expect(getMediaUrl).toHaveBeenCalledTimes(3);
    expect(statuses(loader, 6)).toEqual(["ready", "ready", "loading", "idle", "idle", "idle"]);
  });

  it("stops at the end of the show", async () => {
    const loader = make(photos(6));
    loader.want(4);
    await settle();
    expect(getMediaUrl.mock.calls).toEqual([["p4"], ["p5"]]);
    expect(loader.status(6)).toBe("idle");
  });

  it("says idle before anything was asked and for an entry outside the window", async () => {
    const loader = make(photos(6));
    expect(statuses(loader, 6)).toEqual(["idle", "idle", "idle", "idle", "idle", "idle"]);
    expect(loader.take(0)).toBeNull();
    loader.want(2);
    await settle();
    expect(statuses(loader, 6)).toEqual(["idle", "idle", "ready", "ready", "loading", "idle"]);
    expect(loader.failure(2)).toBeNull();
  });
});

describe("a flat photo", () => {
  it("is loaded without CORS and is ready once it is decoded", async () => {
    const loader = make(photos(1));
    images.hold(url("p0"));
    loader.want(0);
    await settle();
    const img = imageOf("p0");
    expect(img.crossOrigin).toBeNull();
    expect(img.hasAttribute("crossorigin")).toBe(false);
    expect(img.alt).toBe("p0.jpg");
    expect(img.draggable).toBe(false);
    expect(img.decoding).toBe("sync");
    expect(images.decode.mock.contexts).toEqual([img]);
    expect(loader.status(0)).toBe("loading");
    await images.release(url("p0"));
    expect(loader.status(0)).toBe("ready");
  });

  it("two entries ahead is only downloaded, and decoded once it is next", async () => {
    const loader = make(photos(4));
    loader.want(0);
    await settle();
    const ahead = imageOf("p2");
    expect(images.decode.mock.contexts.includes(ahead)).toBe(false);
    expect(loader.status(2)).toBe("loading");
    loader.want(1);
    expect(images.decode.mock.contexts.includes(ahead)).toBe(true);
    await settle();
    expect(loader.status(2)).toBe("ready");
    // The element it downloaded into: nothing is loaded twice.
    expect(imageOf("p2")).toBe(ahead);
    expect(requestsFor("p2")).toBe(1);
  });

  it("is ready on its load event in a browser without decode()", async () => {
    const proto = HTMLImageElement.prototype;
    const decode = Object.getOwnPropertyDescriptor(proto, "decode")!;
    Object.defineProperty(proto, "decode", { value: undefined, configurable: true, writable: true });
    try {
      const loader = make(photos(4));
      images.hold(url("p0"));
      loader.want(0);
      await settle();
      expect(loader.status(0)).toBe("loading");
      await images.release(url("p0"));
      expect(loader.status(0)).toBe("ready");
      // Two entries ahead it waits to be next, loaded or not.
      expect(loader.status(2)).toBe("loading");
      loader.want(1);
      expect(loader.status(2)).toBe("ready");
    } finally {
      Object.defineProperty(proto, "decode", decode);
    }
  });
});

describe("a 360° photo", () => {
  it("is loaded with CORS, ready on its load event and never decoded", async () => {
    const loader = make([makeEntry("s0", { media_type: "photo_360" })]);
    images.hold(url("s0"));
    loader.want(0);
    await settle();
    const img = imageOf("s0");
    expect(img.crossOrigin).toBe("anonymous");
    expect(loader.status(0)).toBe("loading");
    await images.release(url("s0"));
    expect(loader.status(0)).toBe("ready");
    expect(images.decode).not.toHaveBeenCalled();
    expect(taken(loader, 0)).toEqual({ kind: "image", el: img });
  });
});

describe("a flat video", () => {
  it("is prepared on a pool element, without CORS or controls, and is ready with its first frame", async () => {
    const loader = make(clips(1));
    const pool = [...media.videos];
    loader.want(0);
    await settle();
    const video = videoOf("v0");
    expect(video).toBeDefined();
    expect(pool.includes(video!)).toBe(true);
    expect(video!.hasAttribute("crossorigin")).toBe(false);
    expect(video!.preload).toBe("auto");
    expect(video!.playsInline).toBe(true);
    expect(video!.hasAttribute("playsinline")).toBe(true);
    expect(video!.controls).toBe(false);
    expect(video!.loop).toBe(false);
    expect(video!.muted).toBe(true);
    expect(loader.status(0)).toBe("loading");
    loadVideo(video!);
    expect(loader.status(0)).toBe("ready");
    expect(taken(loader, 0)).toEqual({ kind: "video", el: video, keyframes: null });
    expect(videos.play).not.toHaveBeenCalled();
  });

  it("never has its time set when the whole video plays", async () => {
    const loader = make(clips(1));
    loader.want(0);
    await settle();
    const setTime = vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set");
    loadedVideoOf("v0");
    expect(loader.status(0)).toBe("ready");
    expect(setTime).not.toHaveBeenCalled();
  });

  it("is sought to a clip's start once the metadata is in", async () => {
    const loader = make([makeEntry("v0", { media_type: "video" }, { clip_start_s: 2 })]);
    loader.want(0);
    await settle();
    const video = videoOf("v0")!;
    const setTime = vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set");
    expect(video.currentTime).toBe(0);
    loadVideo(video, { duration: 10 });
    expect(setTime.mock.calls).toEqual([[2]]);
    expect(video.currentTime).toBe(2);
    expect(loader.status(0)).toBe("ready");
  });

  it("is not ready while the seek to the clip's start runs", async () => {
    const loader = make([makeEntry("v0", { media_type: "video" }, { clip_start_s: 2 })]);
    loader.want(0);
    await settle();
    const video = videoOf("v0")!;
    own(video, "seeking", true);
    own(video, "duration", 10);
    own(video, "videoWidth", 1920);
    own(video, "readyState", 4);
    video.dispatchEvent(new Event("loadedmetadata"));
    video.dispatchEvent(new Event("loadeddata"));
    video.dispatchEvent(new Event("canplay"));
    expect(video.currentTime).toBe(2);
    expect(loader.status(0)).toBe("loading");
    own(video, "seeking", false);
    video.dispatchEvent(new Event("seeked"));
    expect(loader.status(0)).toBe("ready");
  });

  it("is ready on suspend after the metadata, without a frame", async () => {
    const loader = make(clips(1));
    loader.want(0);
    await settle();
    const video = videoOf("v0")!;
    video.dispatchEvent(new Event("suspend"));
    expect(loader.status(0)).toBe("loading");
    own(video, "duration", 10);
    own(video, "readyState", 1);
    video.dispatchEvent(new Event("loadedmetadata"));
    expect(loader.status(0)).toBe("loading");
    video.dispatchEvent(new Event("suspend"));
    expect(loader.status(0)).toBe("ready");
  });

  it("two entries ahead has its URL and no element", async () => {
    const loader = make([photo("p0"), photo("p1"), clip("v2")]);
    loader.want(0);
    await settle();
    expect(requestsFor("v2")).toBe(1);
    expect(media.videos.every((video) => !video.hasAttribute("src"))).toBe(true);
    expect(loader.status(2)).toBe("loading");
    loader.want(1);
    expect(videoOf("v2")).toBeDefined();
  });
});

describe("a 360° video", () => {
  it("has CORS set before its source", async () => {
    const modes: (string | null)[] = [];
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")!;
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, value: string) {
      modes.push(this.crossOrigin);
      src.set!.call(this, value);
    });
    const loader = make([makeEntry("s0", { media_type: "video_360" })]);
    loader.want(0);
    await settle();
    expect(modes).toEqual(["anonymous"]);
    expect(videoOf("s0")?.crossOrigin).toBe("anonymous");
  });

  it("takes the keyframes the item came with, without a request", async () => {
    const loader = make([makeEntry("s0", { media_type: "video_360", keyframes: KEYFRAMES })]);
    loader.want(0);
    await settle();
    const video = loadedVideoOf("s0");
    expect(loader.status(0)).toBe("ready");
    expect(taken(loader, 0)).toEqual({ kind: "video", el: video, keyframes: KEYFRAMES });
    expect(getKeyframes).not.toHaveBeenCalled();
  });

  it("fetches the keyframes otherwise, and is not ready before they are in", async () => {
    const answer = deferred<OrientationKeyframe[]>();
    getKeyframes.mockReturnValue(answer.promise);
    const loader = make([makeEntry("s0", { media_type: "video_360" })]);
    loader.want(0);
    await settle();
    expect(getKeyframes.mock.calls).toEqual([["s0"]]);
    loadedVideoOf("s0");
    expect(loader.status(0)).toBe("loading");
    answer.resolve(KEYFRAMES);
    await settle();
    expect(loader.status(0)).toBe("ready");
    expect(taken(loader, 0)).toMatchObject({ keyframes: KEYFRAMES });
  });

  it("asks the keyframes already two entries ahead", async () => {
    const loader = make([photo("p0"), photo("p1"), makeEntry("s2", { media_type: "video_360" })]);
    loader.want(0);
    expect(getKeyframes.mock.calls).toEqual([["s2"]]);
    await settle();
  });

  it("counts a failed keyframe request as no keyframes, never as a failure", async () => {
    getKeyframes.mockRejectedValue(new Error("offline"));
    const loader = make([makeEntry("s0", { media_type: "video_360" })]);
    loader.want(0);
    await settle();
    loadedVideoOf("s0");
    expect(loader.status(0)).toBe("ready");
    expect(taken(loader, 0)).toMatchObject({ keyframes: [] });
  });

  it("fetches none for an entry with its own 360° path", async () => {
    const motion = [
      { t: 0, yaw: 0, pitch: 0, fov: 75 },
      { t: 5, yaw: 2, pitch: 0, fov: 75 },
    ];
    const loader = make([makeEntry("s0", { media_type: "video_360" }, { motion })]);
    loader.want(0);
    await settle();
    loadedVideoOf("s0");
    expect(taken(loader, 0)).toMatchObject({ keyframes: null });
    expect(getKeyframes).not.toHaveBeenCalled();
  });

  it("fetches an item's keyframes once per show", async () => {
    getKeyframes.mockResolvedValue(KEYFRAMES);
    const loader = make([makeEntry("s0", { media_type: "video_360" }), ...photos(6)]);
    loader.want(0);
    await settle();
    loader.want(3);
    await settle();
    loader.want(0);
    await settle();
    loadedVideoOf("s0");
    expect(taken(loader, 0)).toMatchObject({ keyframes: KEYFRAMES });
    expect(getKeyframes).toHaveBeenCalledTimes(1);
  });

  it("leaves no CORS on the element for the flat video that gets it next", async () => {
    const loader = make([makeEntry("s0", { media_type: "video_360" }), clip("v1"), clip("v2")]);
    loader.want(0);
    await settle();
    const first = videoOf("s0")!;
    expect(first.crossOrigin).toBe("anonymous");
    loader.want(1);
    expect(first.getAttribute("src")).toBe(url("v2"));
    expect(first.hasAttribute("crossorigin")).toBe(false);
  });
});

describe("the pool of video elements", () => {
  it("is two elements, loaded when the loader is made, and never a third over ten videos", async () => {
    const loader = make(clips(10));
    expect(media.videos).toHaveLength(2);
    expectSame(videos.load.mock.contexts, media.videos);
    let held: Prepared | null = null;
    for (let i = 0; i < 10; i++) {
      // As a show steps: the slide on the stage goes, then the next entry is asked for.
      if (held) loader.release(held);
      loader.want(i);
      await settle();
      const video = loadedVideoOf(`v${i}`);
      held = taken(loader, i);
      expect(held.el).toBe(video);
    }
    expect(media.videos).toHaveLength(2);
  });

  it("has only its idle elements loaded in a gesture", async () => {
    const loader = make([clip("v0"), photo("p1"), photo("p2")]);
    loader.want(0);
    await settle();
    const busy = videoOf("v0")!;
    const idle = media.videos.filter((video) => video !== busy);
    videos.load.mockClear();
    loader.bless();
    expectSame(videos.load.mock.contexts, idle);
    expect(busy.getAttribute("src")).toBe(url("v0"));
  });

  it("gives the third video in a row an element only once the first is released", async () => {
    const loader = make(clips(4));
    loader.want(0);
    await settle();
    const first = loadedVideoOf("v0");
    const held = taken(loader, 0);
    loader.want(1);
    await settle();
    expect(videoOf("v1")).toBeDefined();
    expect(videoOf("v2")).toBeUndefined();
    expect(loader.status(2)).toBe("loading");
    expect(first.getAttribute("src")).toBe(url("v0"));
    loader.release(held);
    expect(first.getAttribute("src")).toBe(url("v2"));
    expect(loader.status(0)).toBe("idle");
    loadVideo(first);
    expect(loader.status(2)).toBe("ready");
  });

  it("gives a free element to the entry on show before the next one", async () => {
    const loader = make(clips(5));
    loader.want(0);
    await settle();
    const a = loadedVideoOf("v0");
    const b = loadedVideoOf("v1");
    const first = taken(loader, 0);
    const second = taken(loader, 1);
    loader.want(2);
    await settle();
    expect([videoOf("v2"), videoOf("v3")]).toEqual([undefined, undefined]);
    loader.release(second);
    expect(b.getAttribute("src")).toBe(url("v2"));
    expect(videoOf("v3")).toBeUndefined();
    loader.release(first);
    expect(a.getAttribute("src")).toBe(url("v3"));
  });

  it("keeps a free element for the entry on show while its URL is on the way", async () => {
    const slow = deferred<string>();
    getMediaUrl.mockImplementation((id) => (id === "v2" ? slow.promise : Promise.resolve(url(id))));
    const loader = make(clips(5));
    loader.want(0);
    await settle();
    const a = loadedVideoOf("v0");
    loadedVideoOf("v1");
    const first = taken(loader, 0);
    taken(loader, 1);
    loader.want(2);
    await settle();
    loader.release(first);
    // Entry 3 has its URL and waits; the element is entry 2's all the same.
    expect(a.hasAttribute("src")).toBe(false);
    slow.resolve(url("v2"));
    await settle();
    expect(a.getAttribute("src")).toBe(url("v2"));
    expect(videoOf("v3")).toBeUndefined();
  });

  it("takes the element back from a video that is two entries ahead after a step back", async () => {
    const loader = make(clips(4));
    loader.want(1);
    await settle();
    const ahead = loadedVideoOf("v2");
    expect(loader.status(2)).toBe("ready");
    loader.want(0);
    await settle();
    expect(ahead.getAttribute("src")).toBe(url("v0"));
    expect(videoOf("v2")).toBeUndefined();
    expect(loader.status(2)).toBe("loading");
    expect(media.videos).toHaveLength(2);
  });
});

describe("want()", () => {
  const entries = () => [photo("p0"), clip("v1"), photo("p2"), photo("p3"), photo("p4"), photo("p5")];

  it("frees what left the window", async () => {
    const loader = make(entries());
    loader.want(0);
    await settle();
    const img = imageOf("p0");
    const video = loadedVideoOf("v1");
    expect(statuses(loader, 2)).toEqual(["ready", "ready"]);
    videos.load.mockClear();
    videos.pause.mockClear();
    loader.want(3);
    expect(img.hasAttribute("src")).toBe(false);
    expect(video.hasAttribute("src")).toBe(false);
    expect(videos.pause.mock.contexts.includes(video)).toBe(true);
    expect(videos.load.mock.contexts.includes(video)).toBe(true);
    expect(statuses(loader, 2)).toEqual(["idle", "idle"]);
    // The element is free again for the next gesture to load.
    videos.load.mockClear();
    loader.bless();
    expectSame(videos.load.mock.contexts, media.videos);
  });

  it("frees a video by pausing it, removing its source, loading it and only then removing its CORS mode", async () => {
    const loader = make([makeEntry("s0", { media_type: "video_360" }), ...photos(5)]);
    loader.want(0);
    await settle();
    const video = loadedVideoOf("s0");
    const remove = vi.spyOn(video, "removeAttribute");
    videos.load.mockClear();
    videos.pause.mockClear();
    loader.want(3);
    expect(remove.mock.calls).toEqual([["src"], ["crossorigin"]]);
    const order = [
      videos.pause.mock.invocationCallOrder[0],
      remove.mock.invocationCallOrder[0],
      videos.load.mock.invocationCallOrder[0],
      remove.mock.invocationCallOrder[1],
    ];
    expect(order.every((at) => Number.isInteger(at))).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("never frees what was taken", async () => {
    const loader = make(entries());
    loader.want(0);
    await settle();
    loadedVideoOf("v1");
    const still = taken(loader, 0);
    const moving = taken(loader, 1);
    videos.load.mockClear();
    videos.pause.mockClear();
    loader.want(3);
    await settle();
    expect(still.el.getAttribute("src")).toBe(url("p0"));
    expect(moving.el.getAttribute("src")).toBe(url("v1"));
    expect(videos.pause).not.toHaveBeenCalled();
    expect(videos.load).not.toHaveBeenCalled();
    // Outside the window an entry is idle, whoever holds its media.
    expect(statuses(loader, 2)).toEqual(["idle", "idle"]);
    // Back in the window while still taken: left alone, and not prepared a second time.
    loader.want(0);
    await settle();
    expect(statuses(loader, 2)).toEqual(["ready", "ready"]);
    expect(media.images.filter((img) => img.getAttribute("src") === url("p0"))).toEqual([still.el]);
    expect(loader.take(0)).toBeNull();
    expect(loader.take(1)).toBeNull();
  });

  it("after a step back, leaves a photo that is now two entries ahead as bytes", async () => {
    const loader = make(photos(5));
    loader.want(1);
    await settle();
    const decoded = imageOf("p2");
    expect(loader.status(2)).toBe("ready");
    images.decode.mockClear();
    loader.want(0);
    await settle();
    expect(decoded.hasAttribute("src")).toBe(false);
    const again = imageOf("p2");
    expect(again).not.toBe(decoded);
    expect(images.decode.mock.contexts.includes(again)).toBe(false);
    expect(loader.status(2)).toBe("loading");
    expect(requestsFor("p2")).toBe(1);
  });
});

describe("take() and release()", () => {
  it("gives the elements the loader made, once", async () => {
    const loader = make([photo("p0"), clip("v1")]);
    loader.want(0);
    await settle();
    const img = imageOf("p0");
    const video = loadedVideoOf("v1");
    const first = taken(loader, 0);
    const second = taken(loader, 1);
    expect(first.kind).toBe("image");
    expect(first.el).toBe(img);
    expect(second.kind).toBe("video");
    expect(second.el).toBe(video);
    expect(loader.take(0)).toBeNull();
    expect(loader.take(1)).toBeNull();
  });

  it("gives nothing of an entry that is not ready", async () => {
    const loader = make(photos(3));
    images.hold(url("p0"));
    loader.want(0);
    await settle();
    expect(loader.take(0)).toBeNull();
    expect(loader.take(2)).toBeNull();
    expect(loader.take(7)).toBeNull();
  });

  it("leaves an entry released outside the window idle", async () => {
    const loader = make(photos(6));
    loader.want(0);
    await settle();
    const held = taken(loader, 0);
    loader.want(3);
    await settle();
    const made = media.images.length;
    loader.release(held);
    await settle();
    expect(held.el.hasAttribute("src")).toBe(false);
    expect(loader.status(0)).toBe("idle");
    expect(media.images).toHaveLength(made);
  });

  it("prepares an entry released inside the window again", async () => {
    const loader = make([photo("p0"), clip("v1")]);
    loader.want(0);
    await settle();
    const video = loadedVideoOf("v1");
    const still = taken(loader, 0);
    const moving = taken(loader, 1);
    videos.load.mockClear();
    videos.pause.mockClear();

    loader.release(still);
    expect(still.el.hasAttribute("src")).toBe(false);
    expect(loader.status(0)).toBe("loading");
    await settle();
    expect(loader.status(0)).toBe("ready");
    expect(taken(loader, 0).el).not.toBe(still.el);

    loader.release(moving);
    // Paused, emptied and loaded: back in the pool as a new element.
    expect(videos.pause.mock.contexts.includes(video)).toBe(true);
    expect(videos.load.mock.contexts.includes(video)).toBe(true);
    expect(video.readyState).toBe(0);
    // The entry starts again on a pool element, from its first frame.
    expect(loader.status(1)).toBe("loading");
    const again = loadedVideoOf("v1");
    expect(loader.status(1)).toBe("ready");
    expect(taken(loader, 1).el).toBe(again);
    // One URL each: both are well within their freshness.
    expect(getMediaUrl).toHaveBeenCalledTimes(2);
    expect(media.videos).toHaveLength(2);
  });

  it("does nothing for media released twice or never taken", async () => {
    const loader = make(photos(2));
    loader.want(0);
    await settle();
    const held = taken(loader, 0);
    loader.release(held);
    await settle();
    const made = media.images.length;
    loader.release(held);
    loader.release({ kind: "image", el: document.createElement("img") });
    await settle();
    expect(media.images).toHaveLength(made + 1); // the test's own
    expect(loader.status(0)).toBe("ready");
  });
});

describe("URL freshness", () => {
  it("a URL is used again within ten minutes and asked again after", async () => {
    const loader = make(photos(8));
    loader.want(0);
    await settle();
    loader.want(4);
    await settle();
    now += 9 * MINUTE;
    loader.want(0);
    await settle();
    expect(requestsFor("p0")).toBe(1);
    expect(imageOf("p0")).toBeDefined();
    expect(loader.status(0)).toBe("ready");
    loader.want(4);
    await settle();
    now += MINUTE;
    loader.want(0);
    await settle();
    expect(requestsFor("p0")).toBe(2);
    expect(imageOf("p0", 2)).toBeDefined();
    expect(loader.status(0)).toBe("ready");
  });

  it("one request is shared while it is in flight", async () => {
    const answer = deferred<string>();
    getMediaUrl.mockImplementation((id) => (id === "p0" ? answer.promise : Promise.resolve(url(id))));
    const loader = make(photos(8));
    loader.want(0);
    loader.want(5);
    loader.want(0);
    expect(requestsFor("p0")).toBe(1);
    answer.resolve(url("p0"));
    await settle();
    expect(loader.status(0)).toBe("ready");
    expect(imageOf("p0")).toBeDefined();
  });

  it("a video that comes next after its URL went stale gets a new one first", async () => {
    const loader = make([photo("p0"), photo("p1"), clip("v2")]);
    loader.want(0);
    await settle();
    now += 10 * MINUTE;
    loader.want(1);
    // No load starts on the URL it was warmed with.
    expect(media.videos.every((video) => !video.hasAttribute("src"))).toBe(true);
    await settle();
    expect(requestsFor("v2")).toBe(2);
    expect(videoOf("v2", 2)).toBeDefined();
  });

  it("a ready video is prepared again by want() once its URL is stale", async () => {
    const loader = make([clip("v0")]);
    loader.want(0);
    await settle();
    const video = loadedVideoOf("v0");
    now += 10 * MINUTE - 1;
    loader.want(0);
    expect(loader.status(0)).toBe("ready");
    now += 1;
    loader.want(0);
    expect(loader.status(0)).toBe("loading");
    expect(video.hasAttribute("src")).toBe(false);
    await settle();
    expect(requestsFor("v0")).toBe(2);
    loadedVideoOf("v0", 2);
    expect(taken(loader, 0).kind).toBe("video");
  });

  it("a ready video whose URL is stale is refused by take() and prepared again", async () => {
    const loader = make([clip("v0")]);
    loader.want(0);
    await settle();
    loadedVideoOf("v0");
    now += 10 * MINUTE;
    expect(loader.take(0)).toBeNull();
    expect(loader.status(0)).toBe("loading");
    await settle();
    expect(requestsFor("v0")).toBe(2);
    const video = loadedVideoOf("v0", 2);
    expect(taken(loader, 0).el).toBe(video);
  });

  it("a loaded photo is taken whatever the age of its URL", async () => {
    const loader = make(photos(1));
    loader.want(0);
    await settle();
    now += 30 * MINUTE;
    loader.want(0);
    expect(taken(loader, 0).kind).toBe("image");
    expect(requestsFor("p0")).toBe(1);
  });

  it("a video that waited for an element past its URL's freshness gets a new one first", async () => {
    const loader = make(clips(4));
    loader.want(0);
    await settle();
    const first = loadedVideoOf("v0");
    const held = taken(loader, 0);
    loader.want(1);
    await settle();
    now += 10 * MINUTE;
    const sources: string[] = [];
    const src = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src")!;
    vi.spyOn(HTMLMediaElement.prototype, "src", "set").mockImplementation(function (this: HTMLMediaElement, value: string) {
      sources.push(value);
      src.set!.call(this, value);
    });
    loader.release(held);
    expect(first.hasAttribute("src")).toBe(false);
    await settle();
    // No load ever started on the old URL.
    expect(sources).toEqual([url("v2", 2)]);
    expect(first.getAttribute("src")).toBe(url("v2", 2));
  });

  it("urlState() counts a URL's age from its request", async () => {
    const answer = deferred<string>();
    getMediaUrl.mockReturnValueOnce(answer.promise);
    const loader = make([clip("v0")]);
    loader.want(0);
    now += 2000;
    answer.resolve(url("v0"));
    await settle();
    loadedVideoOf("v0");
    const held = taken(loader, 0);
    now += 3000;
    expect(loader.urlState(held)).toEqual({ ageMs: 5000, refreshed: false });
    loader.release(held);
    expect(loader.urlState(held)).toEqual({ ageMs: 0, refreshed: false });
  });
});

describe("failures", () => {
  it("is gone when the URL request answers 404", async () => {
    getMediaUrl.mockRejectedValue(new ApiError("GET /media/p0/url failed: 404", 404));
    const loader = make(photos(1));
    loader.want(0);
    await settle();
    expect(loader.status(0)).toBe("failed");
    expect(loader.failure(0)).toBe("gone");
    expect(media.images).toHaveLength(0);
  });

  it("is load for any other failure of the URL request", async () => {
    getMediaUrl.mockRejectedValueOnce(new ApiError("GET /media/p0/url failed: 500", 500));
    getMediaUrl.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const loader = make(photos(2));
    loader.want(0);
    await settle();
    expect(statuses(loader, 2)).toEqual(["failed", "failed"]);
    expect([loader.failure(0), loader.failure(1)]).toEqual(["load", "load"]);
  });

  it("is format for a HEIC photo the browser refuses to decode, and load for any other photo", async () => {
    await images.refuse(url("a"));
    await images.refuse(url("b"));
    const loader = make([makeEntry("a", { filename: "a.heic" }), makeEntry("b", { filename: "b.jpg" })]);
    loader.want(0);
    await settle();
    expect(statuses(loader, 2)).toEqual(["failed", "failed"]);
    expect([loader.failure(0), loader.failure(1)]).toEqual(["format", "load"]);
    expect(media.images.every((img) => !img.hasAttribute("src"))).toBe(true);
    expect(loader.take(0)).toBeNull();
  });

  it("shows a photo that loaded but was refused an ahead-of-time decode", async () => {
    // A browser may refuse to decode a very large picture ahead of time and still paint it.
    const refusal = Object.assign(new Error("EncodingError"), { name: "EncodingError" });
    images.decode.mockImplementationOnce(() => Promise.reject(refusal));
    const loader = make(photos(1));
    loader.want(0);
    await settle();
    expect(loader.status(0)).toBe("ready");
    expect(loader.take(0)).toEqual({ kind: "image", el: imageOf("p0") });
  });

  it("waits for a photo's load when its decode was refused before it", async () => {
    images.hold(url("p0"));
    const refusal = Object.assign(new Error("EncodingError"), { name: "EncodingError" });
    images.decode.mockImplementationOnce(() => Promise.reject(refusal));
    const loader = make(photos(1));
    loader.want(0);
    await settle();
    expect(loader.status(0)).toBe("loading");
    await images.release(url("p0"));
    expect(loader.status(0)).toBe("ready");
    // decode() is not asked a second time.
    expect(images.decode).toHaveBeenCalledTimes(1);
  });

  it("is load for a photo two entries ahead whose download fails", async () => {
    await images.refuse(url("p2"));
    const loader = make(photos(3));
    loader.want(0);
    await settle();
    expect(loader.status(2)).toBe("failed");
    expect(loader.failure(2)).toBe("load");
    // It stays failed as it comes nearer: the next try is the caller's to ask for.
    loader.want(2);
    await settle();
    expect(loader.status(2)).toBe("failed");
  });

  it("is decode for a video that has a frame and no picture", async () => {
    const loader = make(clips(1));
    loader.want(0);
    await settle();
    const video = videoOf("v0")!;
    own(video, "duration", 10);
    own(video, "readyState", 2);
    own(video, "videoWidth", 0);
    video.dispatchEvent(new Event("loadedmetadata"));
    video.dispatchEvent(new Event("loadeddata"));
    expect(loader.status(0)).toBe("failed");
    expect(loader.failure(0)).toBe("decode");
  });

  it("is load for a video's network error and decode for a source it cannot play", async () => {
    const loader = make(clips(2));
    loader.want(0);
    await settle();
    const first = videoOf("v0")!;
    const second = videoOf("v1")!;
    own(first, "error", { code: 2 });
    first.dispatchEvent(new Event("error"));
    own(second, "error", { code: 4 });
    second.dispatchEvent(new Event("error"));
    expect([loader.failure(0), loader.failure(1)]).toEqual(["load", "decode"]);
    // A failed video keeps no element.
    expect(media.videos.every((video) => !video.hasAttribute("src"))).toBe(true);
    videos.load.mockClear();
    loader.bless();
    expectSame(videos.load.mock.contexts, media.videos);
  });

  it("marks a ready video failed when it is taken with an error since", async () => {
    const loader = make(clips(1));
    loader.want(0);
    await settle();
    const video = loadedVideoOf("v0");
    expect(loader.status(0)).toBe("ready");
    own(video, "error", { code: 2 });
    expect(loader.take(0)).toBeNull();
    expect(loader.status(0)).toBe("failed");
    expect(loader.failure(0)).toBe("load");
  });

  it("gives a failed video's element to the one that waits", async () => {
    const loader = make(clips(4));
    loader.want(0);
    await settle();
    loadedVideoOf("v0");
    taken(loader, 0);
    loader.want(1);
    await settle();
    const second = videoOf("v1")!;
    own(second, "error", { code: 2 });
    second.dispatchEvent(new Event("error"));
    expect(loader.failure(1)).toBe("load");
    expect(second.getAttribute("src")).toBe(url("v2"));
  });

  it("says no failure for an entry that has none", async () => {
    const loader = make(photos(2));
    expect(loader.failure(0)).toBeNull();
    loader.want(0);
    await settle();
    expect(loader.failure(0)).toBeNull();
    expect(loader.failure(5)).toBeNull();
  });
});

describe("retry()", () => {
  it("prepares an entry whose URL request failed again", async () => {
    getMediaUrl.mockRejectedValueOnce(new Error("offline"));
    const loader = make(photos(1));
    loader.want(0);
    await settle();
    expect(loader.failure(0)).toBe("load");
    expect(loader.retry(0)).toBe(true);
    expect(loader.status(0)).toBe("loading");
    expect(loader.failure(0)).toBeNull();
    await settle();
    expect(loader.status(0)).toBe("ready");
  });

  it("prepares media that did not load again, from a new URL", async () => {
    await images.refuse(url("p0"));
    const loader = make([photo("p0"), clip("v1")]);
    loader.want(0);
    await settle();
    const video = videoOf("v1")!;
    own(video, "error", { code: 2 });
    video.dispatchEvent(new Event("error"));
    expect([loader.failure(0), loader.failure(1)]).toEqual(["load", "load"]);

    expect(loader.retry(0)).toBe(true);
    expect(loader.retry(1)).toBe(true);
    await settle();
    expect(requestsFor("p0")).toBe(2);
    expect(requestsFor("v1")).toBe(2);
    expect(loader.status(0)).toBe("ready");
    expect(imageOf("p0", 2)).toBeDefined();
    loadedVideoOf("v1", 2);
    expect(loader.status(1)).toBe("ready");
  });

  it("is false, and does nothing, for gone, for format and for an entry that is not failed", async () => {
    getMediaUrl.mockRejectedValueOnce(new ApiError("GET /media/gone/url failed: 404", 404));
    await images.refuse(url("a"));
    const loader = make([photo("gone"), makeEntry("a", { filename: "a.HEIC" }), photo("p2"), photo("p3")]);
    loader.want(0);
    await settle();
    expect(loader.failure(0)).toBe("gone");
    expect(loader.retry(0)).toBe(false);
    expect(loader.status(0)).toBe("failed");

    loader.want(1);
    await settle();
    const before = ["idle", "failed", "ready", "loading"];
    expect(statuses(loader, 4)).toEqual(before);
    expect(loader.failure(1)).toBe("format");
    const asked = getMediaUrl.mock.calls.length;
    const made = media.images.length;
    expect([0, 1, 2, 3, 9].map((i) => loader.retry(i))).toEqual([false, false, false, false, false]);
    await settle();
    expect(statuses(loader, 4)).toEqual(before);
    expect(getMediaUrl).toHaveBeenCalledTimes(asked);
    expect(media.images).toHaveLength(made);
  });
});

describe("refresh()", () => {
  async function playing(loader: Preloader) {
    loader.want(0);
    await settle();
    const video = videoOf("v0")!;
    loadVideo(video, { duration: 60 });
    const held = taken(loader, 0);
    setVideoTime(video, 12.5);
    return { video, held };
  }

  it("puts a new URL on the same element, at the time it was at", async () => {
    const loader = make(clips(1));
    const { video, held } = await playing(loader);
    now += MINUTE;
    const done = vi.fn();
    const failed = vi.fn();
    void loader.refresh(held).then(done, failed);
    // Asked though the first URL is a minute old.
    expect(requestsFor("v0")).toBe(2);
    await settle();
    expect(video.getAttribute("src")).toBe(url("v0", 2));
    expect(done).not.toHaveBeenCalled();
    // A browser starts the new source at 0.
    setVideoTime(video, 0);
    loadVideo(video, { duration: 60 });
    await settle();
    expect(done).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    expect(video.currentTime).toBe(12.5);
    expect(held.el).toBe(video);
    expect(loader.urlState(held)).toEqual({ ageMs: 0, refreshed: true });
    expect(videos.play).not.toHaveBeenCalled();
    expect(media.videos).toHaveLength(2);
  });

  it("does not move the time of a video that was at its start", async () => {
    const loader = make(clips(1));
    const { video, held } = await playing(loader);
    setVideoTime(video, 0);
    const setTime = vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set");
    const done = loader.refresh(held);
    await settle();
    loadVideo(video, { duration: 60 });
    await expect(done).resolves.toBeUndefined();
    expect(setTime).not.toHaveBeenCalled();
  });

  it("rejects with load when the URL request fails, and with gone on a 404", async () => {
    const loader = make(clips(1));
    const { video, held } = await playing(loader);
    getMediaUrl.mockRejectedValueOnce(new Error("offline"));
    await expect(loader.refresh(held)).rejects.toBe("load");
    getMediaUrl.mockRejectedValueOnce(new ApiError("GET /media/v0/url failed: 404", 404));
    await expect(loader.refresh(held)).rejects.toBe("gone");
    expect(video.getAttribute("src")).toBe(url("v0"));
    expect(loader.urlState(held).refreshed).toBe(false);
  });

  it("rejects when the new source fails", async () => {
    const loader = make(clips(1));
    const { video, held } = await playing(loader);
    const outcome = loader.refresh(held).then(
      () => "resolved",
      (failure: unknown) => failure,
    );
    await settle();
    own(video, "error", { code: 2 });
    video.dispatchEvent(new Event("error"));
    await expect(outcome).resolves.toBe("load");
  });

  it("is one request for two calls at once", async () => {
    const loader = make(clips(1));
    const { video, held } = await playing(loader);
    const first = loader.refresh(held);
    const second = loader.refresh(held);
    expect(second).toBe(first);
    await settle();
    loadVideo(video, { duration: 60 });
    await expect(first).resolves.toBeUndefined();
    expect(requestsFor("v0")).toBe(2);
  });

  it("rejects with load for an image and for media that is not taken", async () => {
    const loader = make([clip("v0"), photo("p1")]);
    const { held } = await playing(loader);
    const still = taken(loader, 1);
    await expect(loader.refresh(still)).rejects.toBe("load");
    loader.release(held);
    await expect(loader.refresh(held)).rejects.toBe("load");
    expect(requestsFor("v0")).toBe(1);
  });
});

describe("late answers", () => {
  it("make no image for a URL that arrives after the window moved on", async () => {
    const late = deferred<string>();
    getMediaUrl.mockImplementation((id) => (id === "p0" ? late.promise : Promise.resolve(url(id))));
    const loader = make(photos(8));
    loader.want(0);
    loader.want(5);
    await settle();
    const made = media.images.length;
    late.resolve(url("p0"));
    await settle();
    expect(media.images).toHaveLength(made);
    expect(loader.status(0)).toBe("idle");
  });

  it("take no pool element for a video's URL that arrives after the window moved on", async () => {
    const late = deferred<string>();
    getMediaUrl.mockImplementation((id) => (id === "v0" ? late.promise : Promise.resolve(url(id))));
    const loader = make([clip("v0"), ...photos(8)]);
    loader.want(0);
    loader.want(5);
    late.resolve(url("v0"));
    await settle();
    expect(media.videos.every((video) => !video.hasAttribute("src"))).toBe(true);
    videos.load.mockClear();
    loader.bless();
    expectSame(videos.load.mock.contexts, media.videos);
  });

  it("do not make an image ready with the decode() of the one before it", async () => {
    const late = deferred<void>();
    images.decode.mockImplementationOnce(() => late.promise);
    images.hold(url("p0"));
    const loader = make(photos(8));
    loader.want(0);
    await settle();
    const first = imageOf("p0");
    loader.want(5);
    expect(first.hasAttribute("src")).toBe(false);
    loader.want(0);
    await settle();
    const second = imageOf("p0");
    late.resolve();
    await settle();
    expect(loader.status(0)).toBe("loading");
    expect(first.hasAttribute("src")).toBe(false);
    await images.release(url("p0"));
    expect(loader.status(0)).toBe("ready");
    expect(taken(loader, 0).el).toBe(second);
  });

  it("do not fail an entry with the refused decode() of the image before it", async () => {
    const late = deferred<void>();
    images.decode.mockImplementationOnce(() => late.promise);
    const loader = make(photos(8));
    loader.want(0);
    await settle();
    loader.want(5);
    loader.want(0);
    await settle();
    expect(loader.status(0)).toBe("ready");
    late.reject(new Error("EncodingError"));
    await settle();
    expect(loader.status(0)).toBe("ready");
    // Nor does it cost the entry its URL.
    loader.want(5);
    loader.want(0);
    await settle();
    expect(requestsFor("p0")).toBe(1);
  });

  it("leave a released video alone when its refresh answers", async () => {
    const loader = make([clip("v0"), ...photos(6)]);
    loader.want(0);
    await settle();
    const video = loadedVideoOf("v0");
    const held = taken(loader, 0);
    const late = deferred<string>();
    getMediaUrl.mockReturnValueOnce(late.promise);
    const outcome = loader.refresh(held).then(
      () => "resolved",
      (failure: unknown) => failure,
    );
    loader.want(4);
    loader.release(held);
    await expect(outcome).resolves.toBe("load");
    late.resolve(url("v0", 2));
    await settle();
    expect(video.hasAttribute("src")).toBe(false);
    videos.load.mockClear();
    loader.bless();
    expectSame(videos.load.mock.contexts, media.videos);
  });

  it("leave a released video alone when its refreshed source reports metadata", async () => {
    const loader = make([clip("v0"), ...photos(6)]);
    loader.want(0);
    await settle();
    const video = loadedVideoOf("v0");
    const held = taken(loader, 0);
    setVideoTime(video, 7);
    const outcome = loader.refresh(held).then(
      () => "resolved",
      (failure: unknown) => failure,
    );
    await settle();
    expect(video.getAttribute("src")).toBe(url("v0", 2));
    loader.want(4);
    loader.release(held);
    await expect(outcome).resolves.toBe("load");
    const setTime = vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set");
    video.dispatchEvent(new Event("loadedmetadata"));
    video.dispatchEvent(new Event("error"));
    expect(setTime).not.toHaveBeenCalled();
  });

  it("make and touch nothing after dispose()", async () => {
    const lateUrl = deferred<string>();
    const lateDecode = deferred<void>();
    const lateKeyframes = deferred<OrientationKeyframe[]>();
    getMediaUrl.mockImplementation((id) => (id === "p1" ? lateUrl.promise : Promise.resolve(url(id))));
    getKeyframes.mockReturnValue(lateKeyframes.promise);
    images.decode.mockImplementationOnce(() => lateDecode.promise);
    const loader = make([photo("p0"), photo("p1"), makeEntry("s2", { media_type: "video_360" })]);
    loader.want(0);
    await settle();
    // In flight: the decode of entry 0, the URL of entry 1, the keyframes of entry 2.
    expect(statuses(loader, 3)).toEqual(["loading", "loading", "loading"]);

    loader.dispose();
    const made = [media.images.length, media.videos.length];
    videos.load.mockClear();
    videos.pause.mockClear();
    lateUrl.resolve(url("p1"));
    lateDecode.resolve();
    lateKeyframes.resolve(KEYFRAMES);
    await settle();

    expect([media.images.length, media.videos.length]).toEqual(made);
    expect(media.images.every((img) => !img.hasAttribute("src"))).toBe(true);
    expect(media.videos.every((video) => !video.hasAttribute("src"))).toBe(true);
    expect(videos.load).not.toHaveBeenCalled();
    expect(videos.pause).not.toHaveBeenCalled();
    expect(statuses(loader, 3)).toEqual(["idle", "idle", "idle"]);
  });

  it("leave the video alone when its refresh answers after dispose()", async () => {
    const loader = make(clips(1));
    loader.want(0);
    await settle();
    const video = loadedVideoOf("v0");
    const held = taken(loader, 0);
    const late = deferred<string>();
    getMediaUrl.mockReturnValueOnce(late.promise);
    const outcome = loader.refresh(held).then(
      () => "resolved",
      (failure: unknown) => failure,
    );
    loader.dispose();
    await expect(outcome).resolves.toBe("load");
    videos.load.mockClear();
    late.resolve(url("v0", 2));
    await settle();
    expect(video.hasAttribute("src")).toBe(false);
    expect(videos.load).not.toHaveBeenCalled();
  });
});

describe("dispose()", () => {
  it("frees both pool elements and every image, taken or not", async () => {
    const loader = make([photo("p0"), clip("v1"), makeEntry("s2", { media_type: "video_360" }), photo("p3")]);
    loader.want(0);
    await settle();
    loadedVideoOf("v1");
    const still = taken(loader, 0);
    const moving = taken(loader, 1);
    loader.want(1);
    await settle();
    expect(media.images.map((img) => img.getAttribute("src"))).toEqual([url("p0"), url("p3")]);
    expect(media.videos.map((video) => video.getAttribute("src")).sort()).toEqual([url("s2"), url("v1")]);
    videos.load.mockClear();
    videos.pause.mockClear();

    loader.dispose();
    expect(media.images.every((img) => !img.hasAttribute("src"))).toBe(true);
    for (const video of media.videos) {
      expect(video.hasAttribute("src")).toBe(false);
      expect(video.hasAttribute("crossorigin")).toBe(false);
    }
    expectSame(videos.pause.mock.contexts, media.videos);
    expectSame(videos.load.mock.contexts, media.videos);
    expect(statuses(loader, 4)).toEqual(["idle", "idle", "idle", "idle"]);

    // Nothing is asked, made, loaded or given afterwards.
    getMediaUrl.mockClear();
    videos.load.mockClear();
    loader.want(0);
    loader.bless();
    loader.release(still);
    loader.release(moving);
    expect(loader.retry(0)).toBe(false);
    expect(loader.take(0)).toBeNull();
    loader.dispose();
    await settle();
    expect(getMediaUrl).not.toHaveBeenCalled();
    expect(videos.load).not.toHaveBeenCalled();
    expect(media.images).toHaveLength(2);
    expect(media.videos).toHaveLength(2);
  });
});
