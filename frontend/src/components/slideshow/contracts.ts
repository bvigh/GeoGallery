// The contracts between the parts of the slideshow player: the preloader (preload.ts), a slide
// (slides.ts) and the engine (show.ts). Types only.
import type { OrientationKeyframe, SlideshowEntry, SlideshowSettings } from "@/types";
import type { ShowState, SlideFailure, SlideKind, UserShowEvent } from "@/lib/slideshow";

// ── Preloader ────────────────────────────────────────────────────────────────
// The media of one entry, ready to show: the decoded <img> or the sought <video> itself. The slide
// shows this element (or uses it as its texture source); nothing is loaded twice.
export type Prepared =
  | { readonly kind: "image"; readonly el: HTMLImageElement }
  // keyframes: the item's own, for a video_360 whose entry has no 360° path ([] when it has none
  // or they could not be read); null for a flat video and for an entry with its own path.
  | { readonly kind: "video"; readonly el: HTMLVideoElement; readonly keyframes: readonly OrientationKeyframe[] | null };
export type SlideStatus = "idle" | "loading" | "ready" | "failed";

export interface Preloader {
  // Entry `index` is on show. Frees every record outside preloadLevel's window that is not taken,
  // THEN starts what the window wants (index and index + 1 in full, index + 2 warm), prepares
  // again an untaken ready video whose URL is no longer fresh, and gives free pool elements to the
  // records that wait for one (index before index + 1). Idempotent; cheap to call again.
  want(index: number): void;
  // "ready" only once everything "full" asks for is done. "idle": nothing asked. Outside the window: "idle".
  status(index: number): SlideStatus;
  failure(index: number): SlideFailure | null; // while "failed": gone, load, format or decode
  // A failed entry is prepared again from the start. false, and nothing done, when it is not
  // failed or its failure is "gone" or "format".
  retry(index: number): boolean;
  // The media of a ready entry, now the caller's until release(). null when it is not ready, and
  // for a video whose URL is no longer fresh or whose element has an error: that one is prepared
  // again (status "loading") or marked failed first.
  take(index: number): Prepared | null;
  // Gives media back: an image loses its src, a video is paused, loses its src, is load()-ed and
  // returns to the pool. The record is "idle" again and, when still in the window, prepared again.
  // The caller has removed its own listeners and taken the element out of its layer.
  release(prepared: Prepared): void;
  // For taken media: the age of the URL behind it and whether that URL came from refresh().
  urlState(prepared: Prepared): { ageMs: number; refreshed: boolean };
  // A new URL on the same taken video element, sought to the time it was at. Resolves once the new
  // source has its metadata and the seek is set; rejects with a SlideFailure. Does not play.
  refresh(prepared: Prepared): Promise<void>;
  // Inside a click, tap or key handler: load() on the pool elements no record holds.
  bless(): void;
  // Frees everything; no continuation of a request in flight touches or makes an element afterwards.
  dispose(): void;
}

// ── Slide ────────────────────────────────────────────────────────────────────
export interface SlideContext {
  index: number;            // the entry's position: automatic motion is derived from it
  count: number;
  entry: SlideshowEntry;
  settings: SlideshowSettings;
  reducedMotion: boolean;
  durationMs: number | null; // a photo's slide length (the turn needs seconds); null for a video
}

// A slide's picture. It owns its layer and, for 360°, its WebGL context. It owns no clock, never
// plays, pauses or mutes a video, and never frees the media: the engine does all three.
export interface Slide {
  readonly kind: SlideKind;
  // Fills the stage: position absolute, inset 0, black background. The engine sets its opacity.
  readonly layer: HTMLDivElement;
  // Puts the view at path time t and draws. t: a fraction 0..1 of the slide for a photo, the
  // video's currentTime in seconds for a video. lookDtMs: show time since the last frame (0 while
  // paused), which runs the hold and the blend after a drag. Reads the stage's size on every call,
  // so a resize is followed, paused or not. Writes a flat transform only when it changed.
  frame(t: number, lookDtMs: number): void;
  // The show resumed: a hold after a drag ends now and the path blends back from the view on screen.
  endLook(): void;
  // "context-lost" once the browser took the WebGL context; else null.
  failure(): SlideFailure | null;
  // Removes the layer, disposes a sphere's context and texture, and leaves the media element
  // detached and untouched. Idempotent.
  dispose(): void;
}

// ── Engine ───────────────────────────────────────────────────────────────────
export interface ShowEngineOptions {
  stage: HTMLElement;                 // empty, positioned; the engine owns its children
  entries: readonly SlideshowEntry[]; // read once
  settings: SlideshowSettings;
  startIndex: number;
  startMuted: boolean;
  reducedMotion: boolean;
  // Every change of state, synchronously, with the new state.
  onState(state: ShowState): void;
  // Once on every change of entry (fraction 0) and on every frame while a slide runs or a failure
  // notice counts. fraction: 0..1 of the entry. nowMs: the frame's timestamp.
  onProgress(index: number, fraction: number, nowMs: number): void;
}

export interface ShowEngine {
  getState(): ShowState;
  // From a click, tap or key handler. Synchronous, the DOM included: a video resumed here has its
  // play() called before dispatch returns.
  dispatch(event: UserShowEvent): void;
  // Stops the loop, removes every layer, frees every element and the context. Idempotent.
  dispose(): void;
}
