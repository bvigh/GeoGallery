// The slideshow's loader. It holds what the show is about to need and nothing more: the entry on
// show and the next one prepared in full (a photo decoded, a video sought to its clip's start),
// the one after warmed (its URL, a 360° video's keyframes, a photo's bytes on their way). Every
// <img> and <video> of the show is made here, the videos as a pool of MAX_VIDEO_ELEMENTS that
// lives as long as the show: a phone has few video decoders, and an element that was load()-ed
// inside a click may play with sound later, when no click is at hand.
//
// It has no timer and calls nothing back: the engine (show.ts) asks status() on its own frames.
// Media changes hands by object: take() gives the element itself, release() gets it back.
import { ApiError, api } from "@/api/client";
import { spherePathOf } from "@/lib/cameraPath";
import {
  MAX_VIDEO_ELEMENTS,
  clipWindow,
  isHeic,
  isVideo,
  preloadLevel,
  requestMode,
  urlFresh,
  type SlideFailure,
} from "@/lib/slideshow";
import { videoDecodeFailed } from "@/lib/video";
import type { OrientationKeyframe, SlideshowEntry } from "@/types";
import type { Preloader, Prepared, SlideStatus } from "./contracts";

const HAVE_CURRENT_DATA = 2;

type Level = "full" | "warm";

// A presigned URL and when it was asked for. Its age counts from the request, the earliest the
// server can have signed it, so a URL is never taken for younger than it is.
interface SignedUrl {
  readonly url: string;
  readonly at: number;
}

// What the loader holds of one entry while the entry is in the window, or taken.
interface Rec {
  readonly index: number;
  readonly entry: SlideshowEntry;
  // Every answer that arrives later (a URL, keyframes, a decode) acts only when this is still the
  // number it started with: a record that is dropped or fails gets a new one.
  gen: number;
  level: Level;
  status: Exclude<SlideStatus, "idle">;
  failure: SlideFailure | null;
  signed: SignedUrl | null; // the URL its media loads from
  refreshed: boolean; // that URL came from refresh()
  img: HTMLImageElement | null;
  loaded: boolean; // the image's load event fired
  decoding: boolean; // decode() was asked of the image
  decodeRefused: boolean; // decode() was refused: the picture is decoded when it is painted
  video: HTMLVideoElement | null; // the pool element it holds
  waiting: boolean; // a video with its URL in hand that has no element yet
  metadata: boolean; // the video's metadata is in
  framed: boolean; // the video has its first frame, or will only load one when played
  // The item's own keyframes; null when the slide needs none; undefined until they are settled.
  keyframes: readonly OrientationKeyframe[] | null | undefined;
  off: (() => void) | null; // removes the loader's listeners from the element
  taken: Prepared | null; // the media is the caller's until release()
  cancelRefresh: (() => void) | null; // ends a refresh() in flight
  refreshing: Promise<void> | null;
}

function urlFailure(error: unknown): SlideFailure {
  return error instanceof ApiError && error.status === 404 ? "gone" : "load";
}

// Only Safari shows HEIC, so a HEIC photo that does not load is most likely one the browser
// cannot read.
function imageFailure(entry: SlideshowEntry): SlideFailure {
  return isHeic(entry.item.filename) ? "format" : "load";
}

function videoFailure(video: HTMLVideoElement): SlideFailure {
  return videoDecodeFailed(video) ? "decode" : "load";
}

function listen(el: HTMLElement, handlers: Record<string, () => void>): () => void {
  for (const [type, handler] of Object.entries(handlers)) el.addEventListener(type, handler);
  return () => {
    for (const [type, handler] of Object.entries(handlers)) el.removeEventListener(type, handler);
  };
}

export function createPreloader(entries: readonly SlideshowEntry[]): Preloader {
  const count = entries.length;
  const records = new Map<number, Rec>();
  const taken = new Map<Prepared, Rec>();
  // By media ID, for the whole show: an item's URL is used again while it is fresh, and its
  // keyframes are fetched once.
  const urls = new Map<string, SignedUrl>();
  const urlRequests = new Map<string, Promise<SignedUrl>>();
  const keyframes = new Map<string, readonly OrientationKeyframe[]>();
  const keyframeRequests = new Map<string, Promise<readonly OrientationKeyframe[]>>();
  // The pool elements no record holds. Every other one is some record's `video`.
  const free: HTMLVideoElement[] = [];
  let current: number | null = null; // the entry on show, as the last want() said
  let disposed = false;

  // The loader is made inside the click that opens the show, so this load() is what later lets
  // each element play with sound.
  for (let i = 0; i < MAX_VIDEO_ELEMENTS; i++) {
    const video = document.createElement("video");
    video.load();
    free.push(video);
  }

  function alive(rec: Rec, gen: number): boolean {
    return !disposed && rec.gen === gen;
  }

  function levelOf(index: number): Level | null {
    return current === null ? null : preloadLevel(index, current, count);
  }

  // ── URLs and keyframes ─────────────────────────────────────────────────────

  // A new URL for the item. Requests in flight are shared.
  function requestUrl(id: string): Promise<SignedUrl> {
    const pending = urlRequests.get(id);
    if (pending) return pending;
    const at = Date.now();
    const request: Promise<SignedUrl> = api.getMediaUrl(id).then(
      (url) => {
        if (urlRequests.get(id) === request) urlRequests.delete(id);
        const signed = { url, at };
        if (!disposed) urls.set(id, signed);
        return signed;
      },
      (error: unknown) => {
        if (urlRequests.get(id) === request) urlRequests.delete(id);
        throw error;
      },
    );
    urlRequests.set(id, request);
    return request;
  }

  // The record's URL: the one in hand while it is fresh, else a new one. No load starts on a URL
  // past its freshness, which may run out before a large file is in.
  function fetchUrl(rec: Rec): void {
    const id = rec.entry.item.id;
    const known = urls.get(id);
    if (known && urlFresh(known.at, Date.now())) {
      gotUrl(rec, known);
      return;
    }
    const gen = rec.gen;
    requestUrl(id).then(
      (signed) => {
        if (alive(rec, gen)) gotUrl(rec, signed);
      },
      (error: unknown) => {
        if (alive(rec, gen)) fail(rec, urlFailure(error));
      },
    );
  }

  function gotUrl(rec: Rec, signed: SignedUrl): void {
    rec.signed = signed;
    if (!isVideo(rec.entry.item.media_type)) {
      loadImage(rec, signed.url);
    } else if (rec.level === "full") {
      rec.waiting = true;
      assign();
    }
  }

  // A failed request counts as no keyframes: the video then plays in its default view.
  function requestKeyframes(id: string): Promise<readonly OrientationKeyframe[]> {
    const pending = keyframeRequests.get(id);
    if (pending) return pending;
    const request = api
      .getKeyframes(id)
      .then(
        (list): readonly OrientationKeyframe[] => (Array.isArray(list) ? list : []),
        (): readonly OrientationKeyframe[] => [],
      )
      .then((list) => {
        keyframeRequests.delete(id);
        if (!disposed) keyframes.set(id, list);
        return list;
      });
    keyframeRequests.set(id, request);
    return request;
  }

  // Only a 360° video without a path of its own follows the item's keyframes.
  function settleKeyframes(rec: Rec): void {
    const { item, motion } = rec.entry;
    if (item.media_type !== "video_360" || spherePathOf(motion) !== null) {
      rec.keyframes = null;
      return;
    }
    const known = item.keyframes ?? keyframes.get(item.id);
    if (known) {
      rec.keyframes = known;
      return;
    }
    const gen = rec.gen;
    void requestKeyframes(item.id).then((list) => {
      if (!alive(rec, gen)) return;
      rec.keyframes = list;
      settleVideo(rec);
    });
  }

  // ── Photos ─────────────────────────────────────────────────────────────────

  function loadImage(rec: Rec, url: string): void {
    const { item } = rec.entry;
    const img = document.createElement("img");
    img.alt = item.filename;
    // The slide shows the picture in the frame it is mounted in, not one frame later.
    img.decoding = "sync";
    img.draggable = false;
    const mode = requestMode(item.media_type);
    if (mode) img.crossOrigin = mode;
    rec.img = img;
    rec.off = listen(img, {
      load: () => {
        rec.loaded = true;
        finishImage(rec);
      },
      error: () => fail(rec, imageFailure(rec.entry)),
    });
    img.src = url;
    finishImage(rec);
  }

  // What is left to do once the bytes are asked for. A 360° photo is only loaded: uploading it as
  // a texture decodes it anyway. A flat photo that is on show or next is decoded here, so that
  // mounting it never waits; two entries ahead it is left as bytes.
  function finishImage(rec: Rec): void {
    const img = rec.img;
    if (!img || rec.status !== "loading") return;
    if (rec.entry.item.media_type === "photo_360") {
      if (rec.loaded) ready(rec);
      return;
    }
    if (rec.level !== "full") return;
    if (typeof img.decode !== "function" || rec.decodeRefused) {
      if (rec.loaded) ready(rec);
      return;
    }
    if (rec.decoding) return;
    rec.decoding = true;
    const gen = rec.gen;
    img.decode().then(
      () => {
        if (alive(rec, gen)) ready(rec);
      },
      () => {
        if (!alive(rec, gen)) return;
        // A picture the browser has loaded but would not decode ahead of time (it may refuse a
        // very large one) is shown all the same, decoded as it is painted, as the gallery shows
        // it. One it cannot read at all fires "error", which is what fails it.
        rec.decodeRefused = true;
        finishImage(rec);
      },
    );
  }

  // ── Videos ─────────────────────────────────────────────────────────────────

  // Whether the record is a video that must be loaded now and has no element to load in.
  function wantsElement(rec: Rec): boolean {
    return (
      rec.level === "full" && rec.status === "loading" && rec.video === null && isVideo(rec.entry.item.media_type)
    );
  }

  // Free pool elements go to the records that wait for one, the entry on show before the next.
  function assign(): void {
    if (current === null) return;
    let spare = free.length;
    for (let ahead = 0; ahead <= 1 && spare > 0; ahead++) {
      const rec = records.get(current + ahead);
      if (!rec || !wantsElement(rec)) continue;
      // Counted even when its URL is still on the way, so that the next entry never takes the
      // element the entry on show is about to need.
      spare--;
      if (rec.waiting) giveElement(rec);
    }
  }

  function giveElement(rec: Rec): void {
    const signed = rec.signed;
    if (!signed || !urlFresh(signed.at, Date.now())) {
      // The URL aged while the record waited for an element.
      rec.waiting = false;
      rec.signed = null;
      fetchUrl(rec);
      return;
    }
    const video = free.shift();
    if (!video) return;
    rec.waiting = false;
    loadVideo(rec, video, signed.url);
  }

  function loadVideo(rec: Rec, video: HTMLVideoElement, url: string): void {
    const mode = requestMode(rec.entry.item.media_type);
    // Before the source: the mode is read when the load starts.
    if (mode) video.crossOrigin = mode;
    else video.removeAttribute("crossorigin");
    video.preload = "auto";
    // Without it an iPhone plays a video in its own full-screen player.
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.loop = false;
    video.controls = false;
    // The engine sets the sound when it plays the video.
    video.muted = true;
    rec.video = video;
    const framed = () => {
      if (videoDecodeFailed(video)) {
        fail(rec, "decode");
        return;
      }
      rec.framed = true;
      settleVideo(rec);
    };
    // Not before the metadata, where a clip's start is set, and not while that seek runs: the
    // frame in hand would be the file's first.
    const onFrame = () => {
      if (rec.metadata && video.readyState >= HAVE_CURRENT_DATA && !video.seeking) framed();
    };
    rec.off = listen(video, {
      loadedmetadata: () => {
        rec.metadata = true;
        const clip = clipWindow(rec.entry, video.duration);
        // A whole video is left alone: a seek to 0 would only delay its first frame.
        if (clip.start > 0) video.currentTime = clip.start;
      },
      loadeddata: onFrame,
      canplay: onFrame,
      canplaythrough: onFrame,
      seeked: onFrame,
      // iOS loads no frame before play(): it stops after the metadata, and that is all there
      // is to wait for.
      suspend: () => {
        if (rec.metadata) framed();
      },
      error: () => fail(rec, videoFailure(video)),
    });
    video.src = url;
  }

  // A video is ready once it has its frame and, for a 360° one, its keyframes are settled.
  function settleVideo(rec: Rec): void {
    if (rec.status === "loading" && rec.framed && rec.keyframes !== undefined) ready(rec);
  }

  // Back to the pool, empty: the next record finds it as a new element.
  function freeVideo(video: HTMLVideoElement): void {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.removeAttribute("crossorigin");
    free.push(video);
  }

  // ── Records ────────────────────────────────────────────────────────────────

  function begin(index: number, level: Level): void {
    const rec: Rec = {
      index,
      entry: entries[index],
      gen: 0,
      level,
      status: "loading",
      failure: null,
      signed: null,
      refreshed: false,
      img: null,
      loaded: false,
      decoding: false,
      decodeRefused: false,
      video: null,
      waiting: false,
      metadata: false,
      framed: false,
      keyframes: undefined,
      off: null,
      taken: null,
      cancelRefresh: null,
      refreshing: null,
    };
    records.set(index, rec);
    settleKeyframes(rec);
    fetchUrl(rec);
  }

  // The media is whole: from here on it carries no listener of the loader's.
  function ready(rec: Rec): void {
    rec.off?.();
    rec.off = null;
    rec.status = "ready";
  }

  function freeMedia(rec: Rec): void {
    rec.off?.();
    rec.off = null;
    if (rec.img) {
      rec.img.removeAttribute("src");
      rec.img = null;
    }
    if (rec.video) {
      freeVideo(rec.video);
      rec.video = null;
    }
  }

  function fail(rec: Rec, failure: SlideFailure): void {
    // A URL whose media did not load is not offered to the next attempt.
    const id = rec.entry.item.id;
    if (rec.signed && urls.get(id) === rec.signed) urls.delete(id);
    rec.gen++;
    freeMedia(rec);
    rec.waiting = false;
    rec.signed = null;
    rec.status = "failed";
    rec.failure = failure;
    assign();
  }

  // Forgets a record: its media is freed, and nothing its requests still answer is acted on.
  function drop(rec: Rec): void {
    rec.gen++;
    rec.cancelRefresh?.();
    freeMedia(rec);
    rec.waiting = false;
    if (rec.taken) {
      taken.delete(rec.taken);
      rec.taken = null;
    }
    if (records.get(rec.index) === rec) records.delete(rec.index);
  }

  // A record two entries ahead that got further than warming, when it was nearer: it holds what
  // only the entry on show and the next may hold, a video element or a decoded photo.
  function pastWarm(rec: Rec): boolean {
    return rec.video !== null || rec.waiting || rec.decoding;
  }

  // The record is now on show or next. Without its URL there is nothing to do yet: gotUrl()
  // reads the level when the URL arrives.
  function promote(rec: Rec): void {
    rec.level = "full";
    if (rec.status !== "loading" || !rec.signed) return;
    if (rec.img) finishImage(rec);
    else if (isVideo(rec.entry.item.media_type)) rec.waiting = true;
  }

  return {
    want(index) {
      if (disposed) return;
      current = index;
      // Free first, so that what is started below finds the elements.
      for (const rec of [...records.values()]) {
        if (rec.taken) continue;
        const level = levelOf(rec.index);
        if (level === null || (level === "warm" && pastWarm(rec))) drop(rec);
      }
      for (let ahead = 0; ahead <= 2; ahead++) {
        const i = index + ahead;
        const level = levelOf(i);
        if (level === null) continue;
        const rec = records.get(i);
        if (!rec) {
          begin(i, level);
          continue;
        }
        // Taken media is the caller's, and a failure waits for retry().
        if (rec.taken || rec.status === "failed") continue;
        if (rec.level !== level) {
          if (level === "full") promote(rec);
          else rec.level = level;
        } else if (rec.video && rec.status === "ready" && rec.signed && !urlFresh(rec.signed.at, Date.now())) {
          // It waited too long: played from here, it would outlive its URL.
          drop(rec);
          begin(i, level);
        }
      }
      assign();
    },

    status(index) {
      if (levelOf(index) === null) return "idle";
      return records.get(index)?.status ?? "idle";
    },

    failure(index) {
      // A failed record is always inside the window: outside it only taken media is kept.
      const rec = records.get(index);
      return rec?.status === "failed" ? rec.failure : null;
    },

    retry(index) {
      const rec = records.get(index);
      const level = levelOf(index);
      if (disposed || !rec || level === null || rec.status !== "failed") return false;
      // An item the viewer lost and a format the browser cannot read stay as they are.
      if (rec.failure === "gone" || rec.failure === "format") return false;
      drop(rec);
      begin(index, level);
      assign();
      return true;
    },

    take(index) {
      const rec = records.get(index);
      if (disposed || !rec || rec.status !== "ready" || rec.taken) return null;
      let prepared: Prepared;
      if (rec.img) {
        prepared = { kind: "image", el: rec.img };
      } else if (rec.video) {
        // A photo is whole once loaded; a video goes on reading from its URL while it plays.
        if (!rec.signed || !urlFresh(rec.signed.at, Date.now())) {
          const level = rec.level;
          drop(rec);
          begin(index, level);
          assign();
          return null;
        }
        if (rec.video.error) {
          fail(rec, videoFailure(rec.video));
          return null;
        }
        prepared = { kind: "video", el: rec.video, keyframes: rec.keyframes ?? null };
      } else {
        return null;
      }
      rec.taken = prepared;
      taken.set(prepared, rec);
      return prepared;
    },

    release(prepared) {
      const rec = taken.get(prepared);
      if (!rec) return;
      drop(rec);
      const level = levelOf(rec.index);
      if (level) begin(rec.index, level);
      assign();
    },

    urlState(prepared) {
      const rec = taken.get(prepared);
      if (!rec?.signed) return { ageMs: 0, refreshed: false };
      return { ageMs: Date.now() - rec.signed.at, refreshed: rec.refreshed };
    },

    refresh(prepared) {
      const rec = taken.get(prepared);
      if (!rec || prepared.kind !== "video") return Promise.reject<void>("load" satisfies SlideFailure);
      if (rec.refreshing) return rec.refreshing;
      const video = prepared.el;
      // Read now: the new source starts the element again at 0.
      const time = video.currentTime;
      const gen = rec.gen;
      const promise = new Promise<void>((resolve, reject) => {
        const finish = (failure: SlideFailure | null) => {
          rec.off?.();
          rec.off = null;
          rec.cancelRefresh = null;
          rec.refreshing = null;
          if (failure) reject(failure);
          else resolve();
        };
        // The media was given back, or the show closed, before the new source was in.
        rec.cancelRefresh = () => finish("load");
        requestUrl(rec.entry.item.id).then(
          (signed) => {
            if (!alive(rec, gen)) return;
            rec.signed = signed;
            rec.refreshed = true;
            rec.off = listen(video, {
              loadedmetadata: () => {
                if (time > 0) video.currentTime = time;
                finish(null);
              },
              error: () => finish(videoFailure(video)),
            });
            video.src = signed.url;
          },
          (error: unknown) => {
            if (alive(rec, gen)) finish(urlFailure(error));
          },
        );
      });
      rec.refreshing = promise;
      return promise;
    },

    bless() {
      if (disposed) return;
      for (const video of free) video.load();
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const rec of [...records.values()]) drop(rec);
      current = null;
      urls.clear();
      urlRequests.clear();
      keyframes.clear();
      keyframeRequests.clear();
    },
  };
}
