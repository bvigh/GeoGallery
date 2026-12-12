import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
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

// The helpers the slideshow's tests stand on: each must behave as a browser does where the tests
// rely on it.
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("showClock", () => {
  it("runs one frame per step, at the time it says", async () => {
    const clock = showClock(1000);
    const seen: number[] = [];
    const loop = (t: number) => {
      seen.push(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    await clock.advance(120);
    expect(seen).toEqual([1050, 1100, 1120]);
    expect(clock.now()).toBe(1120);
    expect(performance.now()).toBe(1120);
    await clock.frame();
    expect(seen).toHaveLength(4);
  });
});

describe("catchMedia", () => {
  it("lists the images and videos made from then on, in order", () => {
    const media = catchMedia();
    const img = document.createElement("img");
    const video = document.createElement("video");
    document.createElement("div");
    expect(media.images).toEqual([img]);
    expect(media.videos).toEqual([video]);
  });
});

describe("stubImages", () => {
  it("loads an image a microtask after its src is set, with a size, and resolves decode()", async () => {
    const images = stubImages();
    images.size("https://s3.example/wide", 6000, 2000);
    const img = document.createElement("img");
    const onLoad = vi.fn();
    img.addEventListener("load", onLoad);
    img.src = "https://s3.example/wide";
    expect(onLoad).not.toHaveBeenCalled();
    const decoded = vi.fn();
    void img.decode().then(decoded);
    await settle();
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(decoded).toHaveBeenCalledTimes(1);
    expect([img.naturalWidth, img.naturalHeight, img.complete]).toEqual([6000, 2000, true]);
    await expect(img.decode()).resolves.toBeUndefined();

    const other = document.createElement("img");
    other.src = "https://s3.example/other";
    await settle();
    expect([other.naturalWidth, other.naturalHeight]).toEqual([4000, 3000]);
  });

  it("holds an image until it is released", async () => {
    const images = stubImages();
    images.hold("https://s3.example/a");
    const img = document.createElement("img");
    const onLoad = vi.fn();
    img.addEventListener("load", onLoad);
    img.src = "https://s3.example/a";
    const decoded = vi.fn();
    void img.decode().then(decoded);
    await settle();
    expect(onLoad).not.toHaveBeenCalled();
    expect(decoded).not.toHaveBeenCalled();
    await images.release("https://s3.example/a");
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(decoded).toHaveBeenCalledTimes(1);
  });

  it("refuses a held image and every later load of that URL", async () => {
    const images = stubImages();
    images.hold("https://s3.example/a.heic");
    const img = document.createElement("img");
    const onError = vi.fn();
    img.addEventListener("error", onError);
    img.src = "https://s3.example/a.heic";
    const refusal = vi.fn();
    void img.decode().catch(refusal);
    await images.refuse("https://s3.example/a.heic");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(refusal.mock.calls[0][0]).toMatchObject({ name: "EncodingError" });

    const again = document.createElement("img");
    again.src = "https://s3.example/a.heic";
    await settle();
    await expect(again.decode()).rejects.toMatchObject({ name: "EncodingError" });
  });

  it("drops a load whose src was replaced or removed meanwhile", async () => {
    const images = stubImages();
    images.hold("https://s3.example/a");
    const img = document.createElement("img");
    const onLoad = vi.fn();
    img.addEventListener("load", onLoad);
    img.src = "https://s3.example/a";
    img.src = "https://s3.example/b";
    await images.release("https://s3.example/a");
    expect(onLoad).toHaveBeenCalledTimes(1); // b's

    const freed = document.createElement("img");
    const freedLoad = vi.fn();
    freed.addEventListener("load", freedLoad);
    freed.src = "https://s3.example/c";
    freed.removeAttribute("src");
    await settle();
    expect(freedLoad).not.toHaveBeenCalled();
  });
});

describe("stubVideos", () => {
  it("follows play and pause at once and queues their events", async () => {
    const videos = stubVideos();
    const video = document.createElement("video");
    const events: string[] = [];
    video.addEventListener("play", () => events.push("play"));
    video.addEventListener("pause", () => events.push("pause"));
    const played = video.play();
    expect(video.paused).toBe(false);
    video.pause();
    expect(video.paused).toBe(true);
    expect(events).toEqual([]);
    await expect(played).resolves.toBeUndefined();
    await settle();
    expect(events).toEqual(["play", "pause"]);
    video.pause();
    await settle();
    expect(events).toEqual(["play", "pause"]);
    expect(videos.play).toHaveBeenCalledTimes(1);
    expect(videos.pause).toHaveBeenCalledTimes(2);
  });

  it("refuses play() for one element until it is allowed", async () => {
    const videos = stubVideos();
    const video = document.createElement("video");
    const other = document.createElement("video");
    videos.refuse(video);
    await expect(video.play()).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(video.paused).toBe(true);
    await expect(other.play()).resolves.toBeUndefined();
    videos.allow(video);
    await expect(video.play()).resolves.toBeUndefined();
    expect(video.paused).toBe(false);
  });

  it("empties an element on load()", async () => {
    const videos = stubVideos();
    const video = document.createElement("video");
    loadVideo(video, { duration: 30 });
    await video.play();
    setVideoTime(video, 12, true);
    video.load();
    expect(videos.load).toHaveBeenCalledTimes(1);
    expect([video.paused, video.readyState, video.currentTime, video.ended, video.videoWidth]).toEqual([
      true, 0, 0, false, 0,
    ]);
    expect(video.duration).toBeNaN();
  });
});

describe("loadVideo and setVideoTime", () => {
  it("reports metadata and a frame, and a seek a listener made", () => {
    const video = document.createElement("video");
    const events: string[] = [];
    for (const type of ["loadedmetadata", "loadeddata", "canplay", "seeked"]) {
      video.addEventListener(type, () => events.push(type));
    }
    loadVideo(video);
    expect(events).toEqual(["loadedmetadata", "loadeddata", "canplay"]);
    expect([video.duration, video.videoWidth, video.videoHeight, video.readyState]).toEqual([10, 1920, 1080, 4]);

    const clip = document.createElement("video");
    const clipEvents: string[] = [];
    clip.addEventListener("loadedmetadata", () => {
      clip.currentTime = 2;
    });
    clip.addEventListener("seeked", () => clipEvents.push("seeked"));
    loadVideo(clip, { duration: 60, width: 5760, height: 2880 });
    expect(clipEvents).toEqual(["seeked"]);
    expect([clip.currentTime, clip.duration, clip.videoWidth]).toEqual([2, 60, 5760]);
  });

  it("moves the time without an event", () => {
    const video = document.createElement("video");
    const onTime = vi.fn();
    video.addEventListener("timeupdate", onTime);
    setVideoTime(video, 4.5);
    expect([video.currentTime, video.ended]).toEqual([4.5, false]);
    setVideoTime(video, 10, true);
    expect([video.currentTime, video.ended]).toEqual([10, true]);
    expect(onTime).not.toHaveBeenCalled();
  });
});

describe("makeEntry", () => {
  it("makes the viewer's own undated, unlocated photo, with what the test changes", () => {
    expect(makeEntry("a")).toEqual({
      item: { id: "a", filename: "a.jpg", media_type: "photo", lat: null, lng: null, taken_at: null, owner_id: "me", owner_name: "Me" },
    });
    const clip = makeEntry("v", { media_type: "video", owner_id: "bob" }, { clip_start_s: 2 });
    expect(clip.item.filename).toBe("v.mp4");
    expect(clip.item.owner_id).toBe("bob");
    expect(clip.clip_start_s).toBe(2);
  });
});
