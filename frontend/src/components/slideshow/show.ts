// The slideshow's engine: the show's state, its one animation-frame loop and whatever is on the
// stage. The preloader prepares the media and a slide draws it; the engine owns what neither does:
// a photo's clock, a video's play and pause, the transition from one slide to the next, and what
// happens when a slide cannot be shown. The state changes only through showReducer, so the rules
// of a show are in lib/slideshow.ts and this file is their effect on the stage. Every wait reads
// the frame time: there is no timer here, so a hidden tab or a busy page stretches nothing.
import {
  clipProgress,
  clipWindow,
  FADE_MS,
  FAILURE_NOTICE_MS,
  frameDelta,
  initialShow,
  LOAD_FAILURES_TO_PAUSE,
  photoMs,
  shouldRefresh,
  showReducer,
  slideKind,
  STALL_REFRESH_MS,
  transitionKind,
  urlFresh,
  videoMuted,
  type ClipWindow,
  type ShowEvent,
  type ShowState,
  type SlideFailure,
  type UserShowEvent,
} from "@/lib/slideshow";
import { videoDecodeFailed } from "@/lib/video";
import { isNotAllowed } from "@/lib/videoSound";
import type { Prepared, ShowEngine, ShowEngineOptions, Slide } from "./contracts";
import { createPreloader } from "./preload";
import { createSlide } from "./slides";

// HTMLMediaElement.HAVE_FUTURE_DATA: below it a playing video has no next frame to show.
const HAVE_FUTURE_DATA = 3;
const HALF_FADE_MS = FADE_MS / 2;

const FAILURES: readonly string[] = ["gone", "load", "format", "decode", "webgl", "context-lost"];

// What a refused refresh was refused with; anything that is not one of the show's failures counts
// as a load failure.
function asFailure(reason: unknown): SlideFailure {
  return typeof reason === "string" && FAILURES.includes(reason) ? (reason as SlideFailure) : "load";
}

// A slide on the stage, with the media it shows.
interface Mounted {
  readonly seq: number; // the state's seq when it was mounted: what its events carry
  readonly index: number;
  readonly prepared: Prepared;
  readonly slide: Slide;
  readonly video: HTMLVideoElement | null;
  readonly durationMs: number; // how long a photo stays; unused for a video
  clip: ClipWindow; // the part of a video to play; unused for a photo
  elapsedMs: number; // a photo's playing time so far
  t: number; // where the slide was last put: a photo's fraction, a video's seconds
  // The engine wants the video playing. It is set before the element is touched, so the pause
  // event that follows one of the engine's own pauses is never taken for somebody else's.
  wantPlaying: boolean;
  refreshing: boolean; // the video is getting a new URL
  stallMs: number; // how long the playing video has waited for data
  unlisten: () => void;
}

// fade: the incoming slide's opacity rises over the outgoing one. black: the outgoing slide fades
// out in the first half and the incoming one fades in in the second. ms: the show time so far.
interface Fade {
  kind: "fade" | "black";
  ms: number;
}

export function createShow(options: ShowEngineOptions): ShowEngine {
  const { stage, entries, settings, reducedMotion } = options;
  const loader = createPreloader(entries);
  const fades = settings.transition === "fade" && !reducedMotion;

  let state: ShowState = initialShow(entries.length, options.startIndex, options.startMuted);
  let notified = state;
  // The slide of state.index, once it is on the stage.
  let cur: Mounted | null = null;
  // The slide before it, frozen, for as long as a fade shows it.
  let out: Mounted | null = null;
  let fade: Fade | null = null;
  let noticeMs = 0; // how long the failure notice has counted, in playing time
  let loadFailures = 0; // load failures since a slide was last shown
  let retriedSeq = 0; // the slide whose failed media was already asked for a second time
  let last: number | null = null; // the last frame's time
  let raf = 0;
  let disposed = false;

  function notify() {
    if (state === notified) return;
    notified = state;
    options.onState(state, cur?.video ?? null);
  }

  // The only way the state changes. A change has one effect on the stage; an effect may apply
  // further events, and the caller is told the state they led to.
  function apply(event: ShowEvent, by: "auto" | "user" = "auto") {
    const before = state;
    const after = showReducer(before, event);
    if (after === before) return;
    state = after;
    if (after.seq !== before.seq) enter(by);
    else if (before.paused === null && after.paused !== null) paused();
    else if (before.paused !== null && after.paused === null) resumed();
    else if (after.muted !== before.muted) setMuted();
    notify();
  }

  function isCurrent(m: Mounted): boolean {
    return !disposed && cur === m && state.seq === m.seq;
  }

  // ── Slides on and off the stage ────────────────────────────────────────────

  function freeze(m: Mounted) {
    m.wantPlaying = false;
    m.video?.pause();
  }

  // Off the stage and back to the preloader. The listeners go first: releasing a video pauses it.
  function drop(m: Mounted) {
    m.wantPlaying = false;
    m.unlisten();
    m.slide.dispose();
    loader.release(m.prepared);
  }

  function dropOut() {
    if (out === null) return;
    const gone = out;
    out = null;
    drop(gone);
  }

  // A pause or a play the engine did not ask for (a headset key, a call, the browser) becomes the
  // show's own, so the bar and the video never disagree.
  function listen(m: Mounted, video: HTMLVideoElement): () => void {
    const onPause = () => {
      if (disposed || cur !== m || !video.paused || video.ended || !m.wantPlaying) return;
      if (state.paused !== null || state.phase !== "running") return;
      m.wantPlaying = false;
      apply(document.hidden ? { type: "hidden" } : { type: "autoPause", seq: m.seq });
    };
    const onPlay = () => {
      if (disposed || cur !== m || video.paused || state.paused === null) return;
      // Nothing may play unseen, or under a notice.
      if (document.hidden || state.phase !== "running") video.pause();
      else apply({ type: "autoResume", seq: m.seq });
    };
    video.addEventListener("pause", onPause);
    video.addEventListener("play", onPlay);
    return () => {
      video.removeEventListener("pause", onPause);
      video.removeEventListener("play", onPlay);
    };
  }

  // The outgoing slide is still fading to black. The next one waits for it: two 360° slides at
  // once would be two WebGL contexts, and a black stage is where a slide that is late is awaited.
  function fadingOut(): boolean {
    return fade !== null && fade.kind === "black" && fade.ms < HALF_FADE_MS;
  }

  // Puts the entry on show on the stage once its media is prepared. Called when the entry changes
  // and on every frame until it is there, so a slide is up in the frame its media is ready.
  function tryMount() {
    if (disposed || cur !== null || state.phase !== "loading" || fadingOut()) return;
    const index = state.index;
    const status = loader.status(index);
    if (status === "failed") {
      // Media that failed while it was prepared ahead gets one more try now that it is its turn.
      if (retriedSeq !== state.seq) {
        retriedSeq = state.seq;
        if (loader.retry(index)) return;
      }
      fail(loader.failure(index) ?? "load");
      return;
    }
    if (status !== "ready") return;
    const prepared = loader.take(index);
    if (prepared === null) return;
    // Only a crossfade shows two slides at once. Any other outgoing slide goes first, so its
    // WebGL context and its decoded picture are free before the next slide is made.
    if (fade === null || fade.kind !== "fade") dropOut();

    const entry = entries[index];
    const video = prepared.kind === "video" ? prepared.el : null;
    const durationMs = video === null ? photoMs(entry, settings) : null;
    const slide = createSlide(stage, prepared, {
      index,
      count: entries.length,
      entry,
      settings,
      reducedMotion,
      durationMs,
    });
    if (slide === "webgl") {
      loader.release(prepared);
      fail("webgl");
      return;
    }
    slide.layer.style.opacity = fade === null ? "1" : "0";
    const m: Mounted = {
      seq: state.seq,
      index,
      prepared,
      slide,
      video,
      durationMs: durationMs ?? 0,
      clip: video === null ? { start: 0, end: 0 } : clipWindow(entry, video.duration),
      elapsedMs: 0,
      t: video === null ? 0 : video.currentTime,
      wantPlaying: false,
      refreshing: false,
      stallMs: 0,
      unlisten: () => {},
    };
    if (video !== null) m.unlisten = listen(m, video);
    cur = m;
    // Drawn before the browser paints, so the slide never shows an empty layer.
    slide.frame(m.t, 0);
    apply({ type: "ready", seq: m.seq });
    loadFailures = 0;
    if (video !== null && state.paused === null) start(m, video);
  }

  // The entry on show cannot be shown: the stage goes black under the notice.
  function fail(failure: SlideFailure) {
    if (state.phase !== "loading" && state.phase !== "running") return;
    dropOut();
    if (cur !== null) {
      const failed = cur;
      cur = null;
      drop(failed);
    }
    fade = null;
    const seq = state.seq;
    apply({ type: "failed", seq, failure });
    if (failure !== "load") return;
    loadFailures += 1;
    if (loadFailures < LOAD_FAILURES_TO_PAUSE) return;
    // The network is most likely gone: the show stops on this notice and does not walk through
    // every entry it has left.
    loadFailures = 0;
    apply({ type: "autoPause", seq });
  }

  // ── Video ──────────────────────────────────────────────────────────────────

  function start(m: Mounted, video: HTMLVideoElement) {
    // A refresh in flight starts the video itself once it is done.
    if (m.refreshing) return;
    // play() on a video at its end would run it again from 0.
    if (video.ended || video.currentTime >= m.clip.end) {
      apply({ type: "done", seq: m.seq });
      return;
    }
    // A video that waited paused past its URL's life gets a new one before it stalls on the old.
    const url = loader.urlState(m.prepared);
    if (
      !urlFresh(0, url.ageMs) &&
      shouldRefresh({
        errorCode: video.error?.code ?? null,
        stalledMs: Infinity,
        urlAgeMs: url.ageMs,
        refreshed: url.refreshed,
      })
    ) {
      refresh(m, video);
      return;
    }
    m.wantPlaying = true;
    video.muted = videoMuted(state.muted, entries[m.index], settings);
    // Called here and now: inside the click or key that resumed the show, where a browser allows
    // sound.
    Promise.resolve(video.play()).catch((reason: unknown) => {
      // Any other rejection is a pause or a new source that got there first; a real media error
      // shows on the element and is read in the frame.
      if (!isCurrent(m) || !isNotAllowed(reason)) return;
      m.wantPlaying = false;
      apply({ type: "blocked", seq: m.seq });
    });
  }

  // A new URL for the video on the stage, at the time it is at.
  function refresh(m: Mounted, video: HTMLVideoElement) {
    m.refreshing = true;
    m.wantPlaying = false;
    m.stallMs = 0;
    video.pause();
    apply({ type: "buffering", seq: m.seq, on: true });
    loader.refresh(m.prepared).then(
      () => {
        if (!isCurrent(m)) return;
        m.refreshing = false;
        apply({ type: "buffering", seq: m.seq, on: false });
        if (state.paused === null) start(m, video);
      },
      (reason: unknown) => {
        if (!isCurrent(m)) return;
        m.refreshing = false;
        fail(asFailure(reason));
      },
    );
  }

  function setMuted() {
    if (cur !== null && cur.video !== null) {
      cur.video.muted = videoMuted(state.muted, entries[cur.index], settings);
    }
  }

  // ── Transitions ────────────────────────────────────────────────────────────

  // Ends a fade at once: the outgoing slide goes and the incoming one is fully shown. There are
  // never three slides, and a paused stage never shows two half-shown pictures.
  function finishFade() {
    dropOut();
    if (cur !== null) cur.slide.layer.style.opacity = "1";
    fade = null;
  }

  function stepFade(showDt: number) {
    if (fade === null) return;
    if (fade.kind === "black" && fade.ms < HALF_FADE_MS) {
      fade.ms = Math.min(HALF_FADE_MS, fade.ms + showDt);
      if (fade.ms >= HALF_FADE_MS) dropOut();
      else if (out !== null) out.slide.layer.style.opacity = String(1 - fade.ms / HALF_FADE_MS);
      return;
    }
    // The incoming slide's half runs from its mount: until then the stage waits, black.
    if (cur === null) return;
    fade.ms += showDt;
    if (fade.ms >= FADE_MS) {
      finishFade();
      // The outgoing slide's media is free: what waited for it can be prepared.
      loader.want(state.index);
      return;
    }
    const shown = fade.kind === "fade" ? fade.ms / FADE_MS : (fade.ms - HALF_FADE_MS) / HALF_FADE_MS;
    cur.slide.layer.style.opacity = String(shown);
  }

  // The entry on show changed (or the show plays again): the slide on the stage leaves and the
  // new entry's comes, at once when its media is prepared.
  function enter(by: "auto" | "user") {
    finishFade();
    noticeMs = 0;
    if (cur !== null) {
      freeze(cur);
      out = cur;
      cur = null;
    }
    const index = state.index;
    const kind = transitionKind({
      from: out === null ? null : out.slide.kind,
      to: slideKind(entries[index].item.media_type),
      by,
      paused: state.paused !== null,
      fades,
      ready: loader.status(index) === "ready",
    });
    // Before the outgoing slide's media goes back: the preloader then knows which entry is on
    // show, and does not start preparing the one that left only to free it a moment later.
    loader.want(index);
    if (kind === "cut") dropOut();
    // With nothing to fade out, a fade through black is only its second half.
    fade = kind === "cut" ? null : { kind, ms: kind === "black" && out === null ? HALF_FADE_MS : 0 };
    options.onProgress(index, 0, last ?? 0);
    // Prepared media is on the stage before a click or key that asked for it returns.
    tryMount();
    // A crossfade whose incoming picture is not there after all (its video's URL went stale
    // while it waited) would leave the old picture under the new slide's labels: it fades out.
    if (fade !== null && fade.kind === "fade" && cur === null) fade = { kind: "black", ms: 0 };
  }

  function paused() {
    finishFade();
    // A slide that is prepared shows its first view under the pause.
    tryMount();
    if (cur !== null) freeze(cur);
  }

  function resumed() {
    // A long pause may have outlived the URLs of what was prepared ahead.
    loader.want(state.index);
    const m = cur;
    if (m === null) {
      tryMount();
      return;
    }
    // A view the viewer turned while paused goes back to its path from here.
    m.slide.endLook();
    if (m.video !== null) start(m, m.video);
  }

  // ── The frame ──────────────────────────────────────────────────────────────

  function tickPhoto(m: Mounted, dt: number, playing: boolean): number | null {
    if (!playing) return null;
    m.elapsedMs = Math.min(m.durationMs, m.elapsedMs + dt);
    m.t = m.elapsedMs / m.durationMs;
    if (m.elapsedMs >= m.durationMs) apply({ type: "done", seq: m.seq });
    return m.t;
  }

  function tickVideo(m: Mounted, video: HTMLVideoElement, dt: number, playing: boolean): number | null {
    // While the source is replaced the element's time is not the slide's: the view stays put.
    if (m.refreshing) return null;
    m.t = video.currentTime;
    if (!Number.isFinite(m.clip.end)) m.clip = clipWindow(entries[m.index], video.duration);

    const error = video.error;
    if (error || m.stallMs >= STALL_REFRESH_MS) {
      // Asked before the error is read as the file's: Chrome reports an expired URL as a source it
      // does not support, which is also what a codec it lacks looks like.
      const url = loader.urlState(m.prepared);
      if (
        shouldRefresh({
          errorCode: error ? error.code : null,
          stalledMs: m.stallMs,
          urlAgeMs: url.ageMs,
          refreshed: url.refreshed,
        })
      ) {
        refresh(m, video);
        return null;
      }
    }
    if (videoDecodeFailed(video)) {
      fail("decode");
      return null;
    }
    if (error) {
      fail("load");
      return null;
    }

    // The one place a clip's end is noticed: as fine as a display frame, and once.
    if (playing && (video.ended || m.t >= m.clip.end)) {
      m.wantPlaying = false;
      video.pause();
      apply({ type: "done", seq: m.seq });
      return 1;
    }
    // A video that waits for data stops the show by itself: nothing else moves a video slide. A
    // paused video waits for nothing, so a pause also ends the wait the viewer was shown.
    const waiting = !video.paused && video.readyState < HAVE_FUTURE_DATA;
    m.stallMs = waiting ? m.stallMs + dt : 0;
    if (state.buffering !== waiting) apply({ type: "buffering", seq: m.seq, on: waiting });
    return playing ? clipProgress(m.t, m.clip) : null;
  }

  // Moves the entry on show by one frame. Returns how far through it the show is, 0 to 1, or null
  // in a frame that moved nothing.
  function tick(dt: number): number | null {
    const playing = state.paused === null;
    if (state.phase === "failed") {
      if (!playing) return null;
      noticeMs += dt;
      if (noticeMs < FAILURE_NOTICE_MS) return noticeMs / FAILURE_NOTICE_MS;
      noticeMs = FAILURE_NOTICE_MS;
      apply({ type: "done", seq: state.seq });
      return 1;
    }
    const m = cur;
    if (m === null || state.phase !== "running") return null;
    const lost = m.slide.failure();
    if (lost !== null) {
      fail(lost);
      return null;
    }
    return m.video === null ? tickPhoto(m, dt, playing) : tickVideo(m, m.video, dt, playing);
  }

  function frame(now: number) {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    const dt = frameDelta(now, last);
    last = now;
    // Show time: it stands still while the show is paused, and so does everything that reads it.
    const showDt = state.paused === null ? dt : 0;

    stepFade(showDt);
    tryMount();
    const seq = state.seq;
    const phase = state.phase;
    const fraction = tick(dt);
    // Every frame, paused or not: a slide follows a resized window, and a sphere a drag.
    if (cur !== null) cur.slide.frame(cur.t, showDt);
    if (out !== null) out.slide.frame(out.t, 0);
    // Not for an entry the show has just left or that has just failed. The frame that ends the
    // show is reported, so the last entry's progress is seen to arrive.
    if (fraction !== null && state.seq === seq && (state.phase === phase || state.phase === "ended")) {
      options.onProgress(state.index, fraction, now);
    }
  }

  function onVisibility() {
    apply({ type: document.hidden ? "hidden" : "visible" });
  }

  function dispatch(event: UserShowEvent) {
    if (disposed) return;
    // The caller is inside a click, tap or key: the one moment a browser lets a video element be
    // readied to play with sound later.
    loader.bless();
    apply(event, "user");
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(raf);
    document.removeEventListener("visibilitychange", onVisibility);
    if (cur !== null) drop(cur);
    cur = null;
    dropOut();
    fade = null;
    loader.dispose();
  }

  // An empty show has ended before it began.
  if (state.phase !== "ended") enter("auto");
  document.addEventListener("visibilitychange", onVisibility);
  raf = requestAnimationFrame(frame);

  return { getState: () => state, dispatch, dispose };
}
