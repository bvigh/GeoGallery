import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup } from "@testing-library/react";
import { GALLERY_SETTINGS, slideKind, type ShowState, type SlideFailure } from "@/lib/slideshow";
import type { SlideshowEntry, SlideshowSettings } from "@/types";
import type { Preloader, Prepared, ShowEngine, Slide, SlideContext, SlideStatus } from "./contracts";
import { createShow } from "./show";
import { loadVideo, makeEntry, settle, setVideoTime, showClock, stubVideos } from "./slideshowTestUtils";

// The engine alone: the preloader and the slides are stand-ins that keep their contracts, record
// what the engine asks of them and say what a test tells them to. Video entries get real <video>
// elements, so the engine's play, pause and listeners are the real ones.

// A preloader whose statuses the test sets. Until it says otherwise every entry is prepared.
interface FakeLoader extends Preloader {
  disposed: boolean;
  wants: number[];
  takes: number[];
  released: number[];
  retries: number[];
  blessed: number;
  refreshes: { index: number; resolve: () => void; reject: (failure: SlideFailure) => void }[];
  // What an entry is once its media was released, and once it was retried.
  reprepared: SlideStatus;
  retried: SlideStatus;
  set(index: number, status: SlideStatus, failure?: SlideFailure): void;
  // The entry's video sat too long: take() refuses it and prepares it again.
  stale(index: number): void;
  // The URL behind the entry's media.
  url(index: number, ageMs: number, refreshed?: boolean): void;
  // The element take() gives, or gave, for the entry.
  video(index: number): HTMLVideoElement;
  // The refresh in flight ends: the element has a fresh URL and no error.
  finishRefresh(): Promise<void>;
}

// A slide that records where it was put.
interface FakeSlide extends Slide {
  readonly index: number;
  readonly prepared: Prepared;
  readonly context: SlideContext;
  frames: [number, number][];
  endLooks: number;
  lost: SlideFailure | null;
  disposals: number;
}

const fake = vi.hoisted(() => ({
  // want, take, create, dispose and release of every entry, in the order they happened.
  log: [] as string[],
  loaders: [] as unknown[],
  slides: [] as unknown[],
  noWebgl: new Set<number>(),
  before: null as ((loader: unknown) => void) | null,
}));

vi.mock("./preload", () => ({
  createPreloader: (entries: readonly SlideshowEntry[]) => {
    const loader = makeLoader(entries);
    fake.loaders.push(loader);
    fake.before?.(loader);
    return loader;
  },
}));

vi.mock("./slides", () => ({
  createSlide: (stage: HTMLElement, prepared: Prepared, context: SlideContext) => makeSlide(stage, prepared, context),
}));

function own(el: Element | Document, name: string, value: unknown) {
  Object.defineProperty(el, name, { value, configurable: true });
}

function makeLoader(entries: readonly SlideshowEntry[]): FakeLoader {
  const statuses = new Map<number, SlideStatus>();
  const failures = new Map<number, SlideFailure>();
  const media = new Map<number, Prepared>();
  const taken = new Map<Prepared, number>();
  const urls = new Map<number, { ageMs: number; refreshed: boolean }>();
  const stale = new Set<number>();

  function prepared(index: number): Prepared {
    let made = media.get(index);
    if (!made) {
      const type = entries[index].item.media_type;
      if (type === "video" || type === "video_360") {
        const el = document.createElement("video");
        loadVideo(el, { duration: 10 });
        made = { kind: "video", el, keyframes: type === "video_360" ? [] : null };
      } else {
        made = { kind: "image", el: document.createElement("img") };
      }
      media.set(index, made);
    }
    return made;
  }

  function indexOf(made: Prepared): number {
    const index = taken.get(made);
    if (index === undefined) throw new Error("the engine used media it has not taken");
    return index;
  }

  const loader: FakeLoader = {
    disposed: false,
    wants: [],
    takes: [],
    released: [],
    retries: [],
    blessed: 0,
    refreshes: [],
    reprepared: "ready",
    retried: "loading",
    set(index, status, failure) {
      statuses.set(index, status);
      if (failure) failures.set(index, failure);
    },
    stale(index) {
      stale.add(index);
    },
    url(index, ageMs, refreshed = false) {
      urls.set(index, { ageMs, refreshed });
    },
    video(index) {
      const made = prepared(index);
      if (made.kind !== "video") throw new Error(`entry ${index} is not a video`);
      return made.el;
    },
    async finishRefresh() {
      const refresh = loader.refreshes.shift();
      if (!refresh) throw new Error("no refresh in flight");
      urls.set(refresh.index, { ageMs: 0, refreshed: true });
      const made = media.get(refresh.index);
      if (made?.kind === "video") own(made.el, "error", null);
      refresh.resolve();
      await settle();
    },

    want(index) {
      loader.wants.push(index);
      fake.log.push(`want ${index}`);
    },
    status(index) {
      if (index < 0 || index >= entries.length) return "idle";
      return statuses.get(index) ?? "ready";
    },
    failure(index) {
      return loader.status(index) === "failed" ? (failures.get(index) ?? "load") : null;
    },
    retry(index) {
      loader.retries.push(index);
      const failure = loader.failure(index);
      if (failure === null || failure === "gone" || failure === "format") return false;
      statuses.set(index, loader.retried);
      return true;
    },
    take(index) {
      if (loader.status(index) !== "ready") return null;
      if (stale.delete(index)) {
        statuses.set(index, "loading");
        return null;
      }
      const made = prepared(index);
      if (taken.has(made)) return null;
      taken.set(made, index);
      loader.takes.push(index);
      fake.log.push(`take ${index}`);
      return made;
    },
    release(made) {
      const index = indexOf(made);
      taken.delete(made);
      media.delete(index);
      statuses.set(index, loader.reprepared);
      loader.released.push(index);
      fake.log.push(`release ${index}`);
    },
    urlState(made) {
      return urls.get(indexOf(made)) ?? { ageMs: 0, refreshed: false };
    },
    refresh(made) {
      const index = indexOf(made);
      return new Promise<void>((resolve, reject) => loader.refreshes.push({ index, resolve, reject }));
    },
    bless() {
      loader.blessed += 1;
    },
    dispose() {
      loader.disposed = true;
      fake.log.push("loader.dispose");
    },
  };
  return loader;
}

function makeSlide(stage: HTMLElement, prepared: Prepared, context: SlideContext): FakeSlide | "webgl" {
  fake.log.push(`create ${context.index}`);
  if (fake.noWebgl.has(context.index)) return "webgl";
  const layer = document.createElement("div");
  layer.dataset.slide = String(context.index);
  stage.appendChild(layer);
  const slide: FakeSlide = {
    kind: slideKind(context.entry.item.media_type),
    layer,
    index: context.index,
    prepared,
    context,
    frames: [],
    endLooks: 0,
    lost: null,
    disposals: 0,
    frame(t, lookDtMs) {
      slide.frames.push([t, lookDtMs]);
    },
    endLook() {
      slide.endLooks += 1;
    },
    failure: () => slide.lost,
    dispose() {
      slide.disposals += 1;
      if (slide.disposals > 1) return;
      layer.remove();
      fake.log.push(`dispose ${context.index}`);
    },
  };
  fake.slides.push(slide);
  return slide;
}

const TEN_MINUTES = 10 * 60 * 1000;

const photo = (id: string, fields?: Partial<Omit<SlideshowEntry, "item">>) => makeEntry(id, {}, fields);
const sphere = (id: string) => makeEntry(id, { media_type: "photo_360" });
const video = (id: string, fields?: Partial<Omit<SlideshowEntry, "item">>) =>
  makeEntry(id, { media_type: "video" }, fields);

let clock: ReturnType<typeof showClock>;
let videos: ReturnType<typeof stubVideos>;
const shows: { engine: ShowEngine; stage: HTMLElement }[] = [];

function open(
  entries: SlideshowEntry[],
  o: {
    settings?: Partial<SlideshowSettings>;
    startIndex?: number;
    startMuted?: boolean;
    reducedMotion?: boolean;
    // Runs on the loader before the engine first reads it.
    before?: (loader: FakeLoader) => void;
  } = {},
) {
  fake.before = o.before ? (loader) => o.before!(loader as FakeLoader) : null;
  const stage = document.createElement("div");
  document.body.appendChild(stage);
  const states: ShowState[] = [];
  // The <video> on the stage as each state was told, null for none.
  const videosTold: (HTMLVideoElement | null)[] = [];
  const progress: [number, number, number][] = [];
  const engine = createShow({
    stage,
    entries,
    settings: { ...GALLERY_SETTINGS, ...o.settings },
    startIndex: o.startIndex ?? 0,
    startMuted: o.startMuted ?? false,
    reducedMotion: o.reducedMotion ?? false,
    onState(state, onStage) {
      states.push(state);
      videosTold.push(onStage);
    },
    onProgress: (index, fraction, nowMs) => progress.push([index, fraction, nowMs]),
  });
  shows.push({ engine, stage });
  const loader = fake.loaders[fake.loaders.length - 1] as FakeLoader;
  return {
    engine,
    stage,
    states,
    videosTold,
    progress,
    loader,
    state: () => engine.getState(),
    // The entries whose layers are on the stage, bottom first.
    onStage: () => [...stage.children].map((el) => Number((el as HTMLElement).dataset.slide)),
    // The latest slide made for the entry.
    slide(index: number): FakeSlide {
      const made = (fake.slides as FakeSlide[]).filter((slide) => slide.index === index);
      if (made.length === 0) throw new Error(`no slide was made for entry ${index}`);
      return last(made);
    },
  };
}

const opacity = (slide: FakeSlide) => Number(slide.layer.style.opacity);

function last<T>(items: readonly T[]): T {
  return items[items.length - 1];
}

// What happened to the media and the slides: the log without what the loader was asked to want.
const stageLog = () => fake.log.filter((line) => !line.startsWith("want "));

// Where in the log something first happened; it must have.
function logged(what: string): number {
  const at = fake.log.indexOf(what);
  expect(at, `"${what}" in ${JSON.stringify(fake.log)}`).toBeGreaterThanOrEqual(0);
  return at;
}

// The first frame sets the clock's start and counts no time; a photo that opened the show has
// played for `ms` after this.
async function play(ms: number) {
  await clock.frame();
  await clock.advance(ms);
}

function setHidden(hidden: boolean) {
  own(document, "hidden", hidden);
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  clock = showClock();
  videos = stubVideos();
});

afterEach(() => {
  for (const { engine, stage } of shows.splice(0)) {
    engine.dispose();
    stage.remove();
  }
  fake.log.length = 0;
  fake.loaders.length = 0;
  fake.slides.length = 0;
  fake.noWebgl.clear();
  fake.before = null;
  delete (document as unknown as Record<string, unknown>).hidden;
  cleanup();
  vi.restoreAllMocks();
});

describe("opening", () => {
  it("asks for the entry it starts on and waits for it, then shows it in the first frame after it is prepared", async () => {
    const show = open([photo("a"), photo("b"), photo("c")], {
      startIndex: 1,
      before: (loader) => loader.set(1, "loading"),
    });
    expect(show.loader.wants).toEqual([1]);
    expect(show.state()).toMatchObject({ index: 1, seq: 1, phase: "loading", paused: null });
    expect(show.progress).toEqual([[1, 0, 0]]);
    expect(show.states).toEqual([]);

    await play(200);
    expect(show.state().phase).toBe("loading");
    expect(show.onStage()).toEqual([]);
    expect(show.loader.takes).toEqual([]);

    show.loader.set(1, "ready");
    await clock.frame();
    expect(show.state().phase).toBe("running");
    expect(show.onStage()).toEqual([1]);
    expect(show.states.map((state) => state.phase)).toEqual(["running"]);
  });

  it("puts a prepared first slide on the stage before it returns, drawn at its start", () => {
    const show = open([photo("a")]);
    expect(show.state().phase).toBe("running");
    expect(show.onStage()).toEqual([0]);
    expect(show.slide(0).frames).toEqual([[0, 0]]);
  });

  it("fades the first slide in over 250 ms from nothing", async () => {
    const show = open([photo("a"), photo("b")]);
    const slide = show.slide(0);
    expect(slide.layer.style.opacity).toBe("0");
    await clock.frame();
    expect(opacity(slide)).toBe(0);
    await clock.advance(100);
    expect(opacity(slide)).toBeCloseTo(0.4);
    await clock.advance(100);
    expect(opacity(slide)).toBeCloseTo(0.8);
    await clock.advance(50);
    expect(slide.layer.style.opacity).toBe("1");
    // The fade is over: the loader hears of the entry again.
    expect(show.loader.wants).toEqual([0, 0]);
  });

  it.each([
    ["under reduced motion", { reducedMotion: true }],
    ["in a show that cuts", { settings: { transition: "cut" as const } }],
  ])("shows the first slide at once %s", (_name, options) => {
    const show = open([photo("a")], options);
    expect(show.slide(0).layer.style.opacity).toBe("1");
  });

  it("tells a slide its entry, its place and how long a photo stays", () => {
    const entries = [photo("a", { duration_s: 8 }), video("v")];
    const show = open(entries, { startIndex: 0, reducedMotion: true });
    expect(show.slide(0).context).toEqual({
      index: 0,
      count: 2,
      entry: entries[0],
      settings: GALLERY_SETTINGS,
      reducedMotion: true,
      durationMs: 8000,
    });
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.slide(1).context).toMatchObject({ index: 1, entry: entries[1], durationMs: null });
    expect(show.slide(1).prepared).toMatchObject({ kind: "video", el: show.loader.video(1) });
  });

  it("has nothing to do in an empty show", async () => {
    const show = open([]);
    expect(show.state().phase).toBe("ended");
    await play(500);
    show.engine.dispatch({ type: "togglePause" });
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.loader.wants).toEqual([]);
    expect(show.states).toEqual([]);
    expect(show.progress).toEqual([]);
  });
});

describe("a photo's clock", () => {
  it("moves on after 5,000 ms of frames and not after 4,900, half way at 2,500", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(2500);
    expect(last(show.progress)).toEqual([0, 0.5, clock.now()]);
    expect(last(show.slide(0).frames)).toEqual([0.5, 50]);
    await clock.advance(2400);
    expect(show.state()).toMatchObject({ index: 0, seq: 1 });
    await clock.advance(100);
    expect(show.state()).toMatchObject({ index: 1, seq: 2, phase: "running" });
    // The new entry starts at 0, and the old one's last frame is not reported after it.
    expect(last(show.progress)).toEqual([1, 0, clock.now()]);
  });

  it("keeps an entry's own time", async () => {
    const show = open([photo("a", { duration_s: 2 }), photo("b")]);
    await play(1950);
    expect(show.state().index).toBe(0);
    await clock.advance(50);
    expect(show.state().index).toBe(1);
  });

  it("counts a long frame as 100 ms", async () => {
    const show = open([photo("a"), photo("b")]);
    await clock.frame();
    await clock.advance(3000, 3000);
    expect(last(show.slide(0).frames)).toEqual([100 / 5000, 100]);
    expect(show.state().index).toBe(0);
  });
});

describe("a video", () => {
  it("plays when it is mounted and moves on when it has ended", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    expect(videos.play).toHaveBeenCalledTimes(1);
    expect(videos.play.mock.contexts[0]).toBe(el);
    await clock.frame();
    setVideoTime(el, 5);
    await clock.frame();
    expect(last(show.slide(0).frames)).toEqual([5, 0]);
    expect(last(show.progress)).toEqual([0, 0.5, clock.now()]);
    expect(show.state().index).toBe(0);

    setVideoTime(el, 10, true);
    await clock.frame();
    expect(show.state().index).toBe(1);
  });

  it("moves on at its clip's end and pauses the video in that frame", async () => {
    const show = open([video("v", { clip_start_s: 1, clip_end_s: 4 }), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    setVideoTime(el, 3.9);
    videos.pause.mockClear();
    await clock.advance(50);
    expect(show.state().index).toBe(0);
    expect(videos.pause).not.toHaveBeenCalled();
    expect(last(show.progress)[1]).toBeCloseTo(2.9 / 3);

    setVideoTime(el, 4.02);
    await clock.advance(50);
    expect(videos.pause).toHaveBeenCalled();
    expect(videos.pause.mock.contexts[0]).toBe(el);
    expect(el.paused).toBe(true);
    expect(show.state().index).toBe(1);
  });

  it("draws a clip first at the time it was sought to", () => {
    const show = open([video("v", { clip_start_s: 2 })], {
      before: (loader) => setVideoTime(loader.video(0), 2),
    });
    expect(show.slide(0).frames).toEqual([[2, 0]]);
  });

  it("learns a video's length after it was mounted", async () => {
    const show = open([video("v"), photo("b")], { before: (loader) => own(loader.video(0), "duration", NaN) });
    const el = show.loader.video(0);
    await clock.frame();
    setVideoTime(el, 5);
    await clock.advance(50);
    expect(last(show.progress)).toEqual([0, 0, clock.now()]);
    own(el, "duration", 10);
    await clock.advance(50);
    expect(last(show.progress)).toEqual([0, 0.5, clock.now()]);
    expect(show.state().index).toBe(0);
  });

  it("is not moved on by time alone: 60 s of frames at one time change nothing", async () => {
    const show = open([video("v"), photo("b")]);
    setVideoTime(show.loader.video(0), 3);
    await clock.frame();
    await clock.advance(60_000, 100);
    expect(show.state()).toMatchObject({ index: 0, phase: "running", paused: null, buffering: false });
    expect(last(show.slide(0).frames)).toEqual([3, 100]);
  });

  it("says that a playing video waits for data, and that it no longer does", async () => {
    const show = open([video("v")]);
    const el = show.loader.video(0);
    await clock.frame();
    own(el, "readyState", 2);
    await clock.advance(50);
    expect(show.state().buffering).toBe(true);
    own(el, "readyState", 4);
    await clock.advance(50);
    expect(show.state().buffering).toBe(false);

    // A paused video waits for nothing.
    own(el, "readyState", 2);
    await clock.advance(50);
    expect(show.state().buffering).toBe(true);
    show.engine.dispatch({ type: "togglePause" });
    await clock.advance(50);
    expect(show.state()).toMatchObject({ paused: "user", buffering: false });
  });
});

describe("the video it tells its host of", () => {
  it("is the one on the stage, from the state that shows it to the state that does not", async () => {
    const show = open([photo("a"), video("v"), photo("b")], {
      settings: { transition: "cut" },
      before: (loader) => loader.set(1, "loading"),
    });
    expect(show.videosTold).toEqual([null]);

    show.engine.dispatch({ type: "step", delta: 1 });
    // Its slide is not there yet: there is nothing to draw over.
    expect(last(show.states)).toMatchObject({ index: 1, phase: "loading" });
    expect(last(show.videosTold)).toBeNull();

    show.loader.set(1, "ready");
    await clock.frame();
    expect(last(show.states)).toMatchObject({ index: 1, phase: "running" });
    expect(last(show.videosTold)).toBe(show.loader.video(1));

    show.engine.dispatch({ type: "togglePause" });
    expect(last(show.states).paused).toBe("user");
    expect(last(show.videosTold)).toBe(show.loader.video(1));

    show.engine.dispatch({ type: "step", delta: 1 });
    expect(last(show.states)).toMatchObject({ index: 2, phase: "running" });
    expect(last(show.videosTold)).toBeNull();
  });

  it("is not the one that is fading out, whose entry is over", async () => {
    const show = open([video("v"), photo("b")]);
    await play(300);
    setVideoTime(show.loader.video(0), 10, true);
    await clock.frame();
    expect(last(show.states)).toMatchObject({ index: 1 });
    expect(show.onStage()).toEqual([0, 1]);
    expect(last(show.videosTold)).toBeNull();

    // Nor while the next slide is still awaited.
    const late = open([video("v"), photo("b")], { before: (loader) => loader.set(1, "loading") });
    await play(300);
    setVideoTime(late.loader.video(0), 10, true);
    await clock.frame();
    expect(last(late.states)).toMatchObject({ index: 1, phase: "loading" });
    expect(late.onStage()).toEqual([0]);
    expect(last(late.videosTold)).toBeNull();
  });

  it("is none once the video failed", async () => {
    const show = open([video("v"), photo("b")]);
    expect(last(show.videosTold)).toBe(show.loader.video(0));
    show.slide(0).lost = "decode";
    await play(100);
    expect(last(show.states)).toMatchObject({ phase: "failed", failure: "decode" });
    expect(last(show.videosTold)).toBeNull();
  });
});

describe("transitions", () => {
  it("crossfades two flat slides: the incoming one rises over the outgoing one, which goes at 500 ms", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(5000);
    const a = show.slide(0);
    const b = show.slide(1);
    expect(show.onStage()).toEqual([0, 1]);
    expect(a.layer.style.opacity).toBe("1");
    expect(b.layer.style.opacity).toBe("0");
    expect(last(a.frames)).toEqual([1, 0]);
    expect(show.state()).toMatchObject({ index: 1, phase: "running" });

    await clock.advance(100);
    expect(opacity(b)).toBeCloseTo(0.2);
    // The incoming slide's clock runs from its mount; the outgoing one stands still.
    expect(last(b.frames)).toEqual([100 / 5000, 50]);
    expect(last(a.frames)).toEqual([1, 0]);
    expect(a.layer.style.opacity).toBe("1");

    await clock.advance(350);
    expect(opacity(b)).toBeCloseTo(0.9);
    expect(show.onStage()).toEqual([0, 1]);
    expect(show.loader.released).toEqual([]);

    await clock.advance(50);
    expect(show.onStage()).toEqual([1]);
    expect(b.layer.style.opacity).toBe("1");
    expect(a.disposals).toBe(1);
    expect(show.loader.released).toEqual([0]);
    expect(logged("dispose 0")).toBeLessThan(logged("release 0"));
    expect(last(b.frames)[0]).toBeCloseTo(500 / 5000);
    // Once for the new entry and once more when the outgoing slide's media is free.
    expect(show.loader.wants.slice(-2)).toEqual([1, 1]);
  });

  it("plays the incoming video through a crossfade and leaves the outgoing one paused", async () => {
    const show = open([video("v", { clip_end_s: 4 }), video("w")]);
    const v = show.loader.video(0);
    const w = show.loader.video(1);
    await clock.frame();
    setVideoTime(v, 4);
    await clock.advance(50);
    expect(show.onStage()).toEqual([0, 1]);
    expect([v.paused, w.paused]).toEqual([true, false]);
    await clock.advance(500);
    expect(show.onStage()).toEqual([1]);
    expect(show.state()).toMatchObject({ index: 1, paused: null });
  });

  it.each([
    ["a 360° photo to a flat one", sphere("a"), photo("b")],
    ["a flat photo to a 360° one", photo("a"), sphere("b")],
    ["one 360° photo to another", sphere("a"), sphere("b")],
  ])("goes through black from %s: the outgoing slide is gone before the next is made", async (_name, from, to) => {
    const show = open([from, to]);
    await play(5000);
    const a = show.slide(0);
    expect(show.onStage()).toEqual([0]);
    expect(show.loader.takes).toEqual([0]);

    await clock.advance(100);
    expect(opacity(a)).toBeCloseTo(0.6);
    await clock.advance(100);
    expect(opacity(a)).toBeCloseTo(0.2);
    expect(show.onStage()).toEqual([0]);

    await clock.advance(50);
    expect(show.onStage()).toEqual([1]);
    expect(logged("dispose 0")).toBeLessThan(logged("release 0"));
    expect(logged("release 0")).toBeLessThan(logged("create 1"));
    const b = show.slide(1);
    expect(b.layer.style.opacity).toBe("0");

    await clock.advance(100);
    expect(opacity(b)).toBeCloseTo(0.4);
    await clock.advance(150);
    expect(b.layer.style.opacity).toBe("1");
  });

  it("fades the outgoing slide to black and waits there for a slide that is not prepared", async () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(1, "loading") });
    await play(5000);
    const a = show.slide(0);
    expect(show.state()).toMatchObject({ index: 1, phase: "loading" });
    await clock.advance(200);
    expect(opacity(a)).toBeCloseTo(0.2);
    expect(show.loader.released).toEqual([]);

    await clock.advance(50);
    expect(show.onStage()).toEqual([]);
    expect(a.disposals).toBe(1);
    expect(show.loader.released).toEqual([0]);

    await clock.advance(2000);
    expect(show.onStage()).toEqual([]);
    expect(show.loader.takes).toEqual([0]);
    expect(show.state()).toMatchObject({ index: 1, phase: "loading" });

    show.loader.set(1, "ready");
    await clock.frame();
    const b = show.slide(1);
    expect(show.state().phase).toBe("running");
    expect(b.layer.style.opacity).toBe("0");
    await clock.advance(150);
    expect(opacity(b)).toBeCloseTo(0.6);
    await clock.advance(100);
    expect(b.layer.style.opacity).toBe("1");
  });

  it("fades out the old picture when a prepared video turns out to need preparing again", async () => {
    const show = open([photo("a"), video("w")]);
    await play(4950);
    show.loader.stale(1);
    await clock.advance(50);
    // No crossfade without the incoming picture: the old one never stays under the new entry.
    expect(show.state()).toMatchObject({ index: 1, phase: "loading" });
    expect(show.onStage()).toEqual([0]);
    await clock.advance(250);
    expect(show.onStage()).toEqual([]);

    show.loader.set(1, "ready");
    await clock.frame();
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("0");
  });

  it("cuts in a show without fades", async () => {
    const show = open([photo("a"), photo("b")], { settings: { transition: "cut" } });
    await play(5000);
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("1");
    expect(logged("release 0")).toBeLessThan(logged("create 1"));
  });
});

describe("the viewer's steps", () => {
  it("cuts: the slide on the stage goes before the next one comes", async () => {
    const show = open([photo("a"), photo("b"), photo("c")]);
    await play(1000);
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("1");
    expect(show.slide(1).frames).toEqual([[0, 0]]);
    expect(logged("dispose 0")).toBeLessThan(logged("release 0"));
    // The loader hears of the new entry before the old media comes back, so it does not prepare
    // the entry that left again; the old slide is gone before the new one is made.
    expect(logged("want 1")).toBeLessThan(logged("release 0"));
    expect(logged("release 0")).toBeLessThan(logged("create 1"));
    expect(show.state()).toMatchObject({ index: 1, seq: 2, phase: "running", paused: null });
    expect(last(show.progress)).toEqual([1, 0, clock.now()]);

    show.engine.dispatch({ type: "jump", index: 0 });
    expect(show.onStage()).toEqual([0]);
    expect(show.state()).toMatchObject({ index: 0, seq: 3, phase: "running" });
  });

  it("waits on a black stage for a slide that is not prepared", async () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(1, "loading") });
    await play(1000);
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.onStage()).toEqual([]);
    expect(show.state()).toMatchObject({ index: 1, phase: "loading" });
    show.loader.set(1, "ready");
    await clock.frame();
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("1");
  });

  it("leaves exactly the target after a step in the middle of a crossfade", async () => {
    const show = open([photo("a"), photo("b"), photo("c")]);
    await play(5200);
    expect(show.onStage()).toEqual([0, 1]);
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.onStage()).toEqual([2]);
    expect(show.slide(2).layer.style.opacity).toBe("1");
    expect(show.loader.released).toEqual([0, 1]);
    expect(show.slide(0).disposals).toBe(1);
    expect(show.slide(1).disposals).toBe(1);
    expect(show.state()).toMatchObject({ index: 2, phase: "running" });
  });

  it("takes nothing of the entry stepped past while the stage fades to black", async () => {
    const show = open([sphere("a"), photo("b"), photo("c")]);
    await play(5100);
    expect(show.state().index).toBe(1);
    expect(show.onStage()).toEqual([0]);
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.onStage()).toEqual([2]);
    expect(show.loader.takes).toEqual([0, 2]);
    expect(show.slide(2).layer.style.opacity).toBe("1");
  });
});

describe("pause and resume", () => {
  it("stops a photo's clock and the show's time, and still draws the slide", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(2000);
    const slide = show.slide(0);
    show.engine.dispatch({ type: "togglePause" });
    expect(show.state().paused).toBe("user");
    const drawn = slide.frames.length;
    const reported = show.progress.length;

    await clock.advance(10_000, 100);
    expect(slide.frames.length).toBe(drawn + 100);
    expect(slide.frames.slice(drawn).every(([t, lookDt]) => t === 0.4 && lookDt === 0)).toBe(true);
    expect(show.progress.length).toBe(reported);
    expect(show.state()).toMatchObject({ index: 0, phase: "running" });

    show.engine.dispatch({ type: "togglePause" });
    expect(slide.endLooks).toBe(1);
    await clock.advance(2950);
    expect(show.state().index).toBe(0);
    await clock.advance(50);
    expect(show.state().index).toBe(1);
  });

  it("stops the failure notice's clock", async () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(0, "failed", "gone") });
    expect(show.state()).toMatchObject({ phase: "failed", failure: "gone" });
    await play(1000);
    show.engine.dispatch({ type: "togglePause" });
    await clock.advance(10_000, 100);
    expect(show.state()).toMatchObject({ index: 0, phase: "failed", paused: "user" });

    show.engine.dispatch({ type: "togglePause" });
    await clock.advance(1950);
    expect(show.state().index).toBe(0);
    await clock.advance(50);
    expect(show.state().index).toBe(1);
  });

  it("pauses the video, and plays it again inside the dispatch that resumes", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    videos.pause.mockClear();
    show.engine.dispatch({ type: "togglePause" });
    expect(videos.pause.mock.contexts).toEqual([el]);
    expect(el.paused).toBe(true);
    await settle();
    expect(show.state().paused).toBe("user");
    const reported = show.progress.length;
    await clock.advance(500);
    expect(show.progress.length).toBe(reported);
    expect(show.slide(0).frames.slice(-10).every(([, lookDt]) => lookDt === 0)).toBe(true);

    videos.play.mockClear();
    const wanted = show.loader.wants.length;
    show.engine.dispatch({ type: "togglePause" });
    // No frame and no promise in between: the browser still counts this as the click.
    expect(videos.play.mock.contexts).toEqual([el]);
    expect(el.paused).toBe(false);
    expect(show.slide(0).endLooks).toBe(1);
    // What was prepared ahead may have gone stale under the pause: the loader looks again.
    expect(show.loader.wants.slice(wanted)).toEqual([0]);
    await settle();
    expect(show.state().paused).toBeNull();
  });

  it("finishes a crossfade when the show is paused in the middle of it", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(5200);
    expect(show.onStage()).toEqual([0, 1]);
    show.engine.dispatch({ type: "togglePause" });
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("1");
    expect(show.loader.released).toEqual([0]);

    await clock.advance(1000);
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("1");
  });

  it("shows the incoming slide whole, paused, when the show is paused while the stage fades to black", async () => {
    const show = open([sphere("a"), video("w")]);
    await play(5100);
    expect(show.onStage()).toEqual([0]);
    show.engine.dispatch({ type: "togglePause" });
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).layer.style.opacity).toBe("1");
    expect(show.state()).toMatchObject({ index: 1, phase: "running", paused: "user" });
    expect(videos.play).not.toHaveBeenCalled();
    expect(logged("release 0")).toBeLessThan(logged("create 1"));
  });

  it("moves on, and never plays, when it resumes on a video that has ended", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    show.engine.dispatch({ type: "togglePause" });
    await settle();
    setVideoTime(el, 10, true);
    videos.play.mockClear();
    show.engine.dispatch({ type: "togglePause" });
    expect(videos.play).not.toHaveBeenCalled();
    expect(show.state()).toMatchObject({ index: 1, paused: null });
  });

  it("mounts the target of a step while paused at its start, without playing it", async () => {
    const show = open([photo("a"), video("w"), photo("c")]);
    await play(1000);
    show.engine.dispatch({ type: "togglePause" });
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.onStage()).toEqual([1]);
    expect(show.slide(1).frames).toEqual([[0, 0]]);
    expect(show.state()).toMatchObject({ index: 1, phase: "running", paused: "user" });
    expect(videos.play).not.toHaveBeenCalled();

    await clock.advance(1000);
    expect(show.slide(1).frames.every(([t, lookDt]) => t === 0 && lookDt === 0)).toBe(true);
    expect(videos.play).not.toHaveBeenCalled();
  });
});

describe("the end", () => {
  it("keeps the last slide on the stage, drawn at its end", async () => {
    const show = open([photo("a")]);
    await play(5000);
    expect(show.state()).toMatchObject({ index: 0, phase: "ended", paused: null });
    expect(show.onStage()).toEqual([0]);
    expect(last(show.progress)).toEqual([0, 1, clock.now()]);

    const slide = show.slide(0);
    const drawn = slide.frames.length;
    const reported = show.progress.length;
    await clock.advance(500);
    expect(slide.frames.length).toBe(drawn + 10);
    expect(last(slide.frames)).toEqual([1, 50]);
    expect(show.progress.length).toBe(reported);
    expect(show.loader.released).toEqual([]);
  });

  it("plays again in a show of one entry: the slide is disposed and released, then mounted afresh", async () => {
    const show = open([photo("a")]);
    await play(5000);
    const first = show.slide(0);
    fake.log.length = 0;
    show.engine.dispatch({ type: "togglePause" });
    expect(fake.log).toEqual(["want 0", "dispose 0", "release 0", "take 0", "create 0"]);
    expect(show.slide(0)).not.toBe(first);
    expect(show.onStage()).toEqual([0]);
    expect(show.state()).toMatchObject({ index: 0, seq: 2, phase: "running", paused: null });
    expect(show.slide(0).frames).toEqual([[0, 0]]);

    await clock.advance(5000);
    expect(show.state().phase).toBe("ended");
  });

  it("shows the entry before the last paused when the viewer steps back from the end", async () => {
    const show = open([photo("a", { duration_s: 1 }), photo("b", { duration_s: 1 })], {
      settings: { transition: "cut" },
    });
    await play(2000);
    expect(show.state()).toMatchObject({ index: 1, phase: "ended" });
    show.engine.dispatch({ type: "step", delta: -1 });
    expect(show.onStage()).toEqual([0]);
    expect(show.state()).toMatchObject({ index: 0, phase: "running", paused: "user" });
    await clock.advance(2000);
    expect(show.state().index).toBe(0);
  });

  it("ends on a last entry's video paused at its clip's end", async () => {
    const show = open([video("v", { clip_end_s: 4 })]);
    const el = show.loader.video(0);
    await clock.frame();
    expect(el.paused).toBe(false);
    setVideoTime(el, 4.01);
    await clock.advance(50);
    expect(show.state().phase).toBe("ended");
    // Nothing but the engine stops a video whose file goes on after its clip.
    expect(el.paused).toBe(true);
    expect(show.onStage()).toEqual([0]);
    expect(last(show.progress)).toEqual([0, 1, clock.now()]);
  });
});

describe("failures", () => {
  it("tries media that failed ahead once more at its turn, then says the loader's failure", async () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(0, "failed", "load") });
    expect(show.loader.retries).toEqual([0]);
    expect(show.state().phase).toBe("loading");
    await play(500);
    expect(show.state().phase).toBe("loading");

    show.loader.set(0, "failed", "load");
    await clock.frame();
    expect(show.state()).toMatchObject({ index: 0, phase: "failed", failure: "load" });
    expect(show.loader.retries).toEqual([0]);
    expect(show.onStage()).toEqual([]);

    // The second try worked for the next show of the same entry.
    show.loader.set(0, "ready");
    show.engine.dispatch({ type: "replay" });
    expect(show.state()).toMatchObject({ phase: "running", failure: null });
  });

  it("does not wait for media that cannot be tried again", () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(0, "failed", "gone") });
    expect(show.loader.retries).toEqual([0]);
    expect(show.state()).toMatchObject({ phase: "failed", failure: "gone" });
  });

  it("drops the outgoing slide when the next entry's media has failed", async () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(1, "failed", "format") });
    await play(5000);
    expect(show.onStage()).toEqual([0]);
    await clock.advance(250);
    expect(show.state()).toMatchObject({ index: 1, phase: "failed", failure: "format" });
    expect(show.onStage()).toEqual([]);
    expect(show.slide(0).disposals).toBe(1);
    expect(show.loader.released).toEqual([0]);
  });

  it("gives the media back and says so when a 360° slide gets no WebGL", async () => {
    fake.noWebgl.add(1);
    const show = open([photo("a"), sphere("b")]);
    await play(5250);
    expect(show.state()).toMatchObject({ index: 1, phase: "failed", failure: "webgl" });
    expect(show.onStage()).toEqual([]);
    expect(stageLog()).toEqual(["take 0", "create 0", "dispose 0", "release 0", "take 1", "create 1", "release 1"]);
  });

  it("takes a slide that lost its picture off the stage", async () => {
    const show = open([sphere("a"), photo("b")]);
    await play(1000);
    const slide = show.slide(0);
    slide.lost = "context-lost";
    await clock.advance(50);
    expect(show.state()).toMatchObject({ index: 0, phase: "failed", failure: "context-lost" });
    expect(show.onStage()).toEqual([]);
    expect(slide.disposals).toBe(1);
    expect(show.loader.released).toEqual([0]);
  });

  it("drops the outgoing slide too when the incoming one fails in a crossfade", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(5100);
    expect(show.onStage()).toEqual([0, 1]);
    show.slide(1).lost = "context-lost";
    await clock.advance(50);
    expect(show.state()).toMatchObject({ index: 1, phase: "failed", failure: "context-lost" });
    expect(show.onStage()).toEqual([]);
    expect([...show.loader.released].sort()).toEqual([0, 1]);
  });

  it("says a video without a picture cannot be decoded", async () => {
    const show = open([video("v"), photo("b")]);
    await clock.frame();
    own(show.loader.video(0), "videoWidth", 0);
    await clock.advance(50);
    expect(show.state()).toMatchObject({ phase: "failed", failure: "decode" });
    expect(show.loader.released).toEqual([0]);
  });

  it("moves on after the notice has counted 3,000 ms of playing time", async () => {
    const show = open([photo("a"), photo("b")], { before: (loader) => loader.set(0, "failed", "gone") });
    await play(1500);
    expect(last(show.progress)).toEqual([0, 0.5, clock.now()]);
    await clock.advance(1450);
    expect(show.state()).toMatchObject({ index: 0, phase: "failed" });
    await clock.advance(50);
    expect(show.state()).toMatchObject({ index: 1, phase: "running", failure: null });
    // With nothing on the stage to fade out, the next slide only fades in.
    expect(show.slide(1).layer.style.opacity).toBe("0");
  });

  it("ends on a failed last entry with its notice kept", async () => {
    const show = open([photo("a")], { before: (loader) => loader.set(0, "failed", "gone") });
    await play(3000);
    expect(show.state()).toMatchObject({ phase: "ended", failure: "gone" });
    expect(last(show.progress)).toEqual([0, 1, clock.now()]);
  });

  it("pauses the show on the third load failure in a row", async () => {
    const show = open([photo("a"), photo("b"), photo("c"), photo("d"), photo("e")], {
      settings: { transition: "cut" },
      before: (loader) => {
        loader.retried = "failed";
        for (const index of [1, 2, 3]) loader.set(index, "failed", "load");
      },
    });
    await play(5000 + 100);
    expect(show.state()).toMatchObject({ index: 1, phase: "failed", failure: "load", paused: null });
    await clock.advance(3000 + 50);
    expect(show.state()).toMatchObject({ index: 2, phase: "failed", paused: null });
    await clock.advance(3000 + 50);
    expect(show.state()).toMatchObject({ index: 3, phase: "failed", failure: "load", paused: "user" });
    expect(show.loader.retries).toEqual([1, 2, 3]);

    // Stopped on the notice: nothing moves until the viewer plays, and then it counts in full.
    await clock.advance(5000);
    expect(show.state().index).toBe(3);
    show.engine.dispatch({ type: "togglePause" });
    await clock.advance(2950);
    expect(show.state().index).toBe(3);
    await clock.advance(50);
    expect(show.state()).toMatchObject({ index: 4, phase: "running", paused: null });
  });

  it("starts the count of load failures again after a slide that was shown", async () => {
    const entries = ["a", "b", "c", "d", "e", "f", "g"].map((id) => photo(id, { duration_s: 0.5 }));
    const show = open(entries, {
      settings: { transition: "cut" },
      before: (loader) => {
        loader.retried = "failed";
        for (const index of [1, 2, 4, 5]) loader.set(index, "failed", "load");
      },
    });
    await play(15_000);
    expect(show.state()).toMatchObject({ index: 6, phase: "ended", paused: null });
    expect(show.states.every((state) => state.paused === null)).toBe(true);
    expect(show.states.filter((state) => state.phase === "failed").map((state) => state.index)).toEqual([1, 2, 4, 5]);
  });
});

describe("a play() the browser refuses", () => {
  it("pauses the show as blocked, with the sound as it was, and plays on the viewer's press", async () => {
    const show = open([video("v"), photo("b")], { before: (loader) => videos.refuse(loader.video(0)) });
    const el = show.loader.video(0);
    expect(videos.play).toHaveBeenCalledTimes(1);
    await settle();
    expect(show.state()).toMatchObject({ index: 0, phase: "running", paused: "blocked" });
    expect(el.muted).toBe(false);

    await clock.advance(1000);
    expect(show.state().paused).toBe("blocked");

    videos.allow(el);
    show.engine.dispatch({ type: "togglePause" });
    expect(videos.play).toHaveBeenCalledTimes(2);
    await settle();
    expect(show.state().paused).toBeNull();
    expect(el.paused).toBe(false);
  });

  it("leaves a refusal alone when the show has moved on meanwhile", async () => {
    const show = open([video("v"), photo("b")], { before: (loader) => videos.refuse(loader.video(0)) });
    show.engine.dispatch({ type: "step", delta: 1 });
    await settle();
    expect(show.state()).toMatchObject({ index: 1, paused: null });
  });
});

describe("a pause or a play from outside the show", () => {
  it("takes a pause of the playing video as the show's pause", async () => {
    const show = open([video("v"), photo("b")]);
    await clock.frame();
    show.loader.video(0).pause();
    await settle();
    expect(show.state()).toMatchObject({ index: 0, paused: "user" });
  });

  it("takes that pause as the tab's when the tab is hidden", async () => {
    const show = open([video("v"), photo("b")]);
    await clock.frame();
    own(document, "hidden", true);
    show.loader.video(0).pause();
    await settle();
    expect(show.state().paused).toBe("hidden");
  });

  it("does not take the pause at a clip's end for the viewer's", async () => {
    const show = open([video("v", { clip_end_s: 4 }), video("w")]);
    await clock.frame();
    setVideoTime(show.loader.video(0), 4);
    await clock.advance(50);
    await settle();
    expect(show.state()).toMatchObject({ index: 1, paused: null });

    // Nor on the last entry, where the paused video stays on the stage.
    setVideoTime(show.loader.video(1), 10, true);
    await clock.advance(600);
    await settle();
    expect(show.state()).toMatchObject({ index: 1, phase: "ended", paused: null });
  });

  it("does not take the pause of a slide the viewer stepped away from for the viewer's", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    show.engine.dispatch({ type: "step", delta: 1 });
    await settle();
    expect(el.paused).toBe(true);
    expect(show.state()).toMatchObject({ index: 1, paused: null });
  });

  it("does not take the pause of a video that is getting a new URL for the viewer's", async () => {
    const show = open([video("v")]);
    const el = show.loader.video(0);
    await clock.frame();
    own(el, "error", { code: 2 });
    await clock.advance(50);
    expect(el.paused).toBe(true);
    expect(show.state()).toMatchObject({ paused: null, buffering: true });
  });

  it("takes a play of the paused video as the show's resume", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    show.engine.dispatch({ type: "togglePause" });
    await settle();
    expect(show.state().paused).toBe("user");

    void el.play();
    await settle();
    expect(show.state().paused).toBeNull();
    expect(el.paused).toBe(false);
    expect(show.slide(0).endLooks).toBe(1);
  });

  it("pauses the video again when it is played while the tab is hidden", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    setHidden(true);
    await settle();
    expect(show.state().paused).toBe("hidden");
    expect(el.paused).toBe(true);

    void el.play();
    await settle();
    expect(el.paused).toBe(true);
    expect(show.state().paused).toBe("hidden");
  });
});

describe("the tab", () => {
  it("pauses the show while it is hidden and resumes it when it is shown again", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(1000);
    setHidden(true);
    expect(show.state().paused).toBe("hidden");
    await clock.advance(10_000, 100);
    expect(show.state().index).toBe(0);

    setHidden(false);
    expect(show.state().paused).toBeNull();
    expect(show.slide(0).endLooks).toBe(1);
    await clock.advance(4000);
    expect(show.state().index).toBe(1);
  });

  it("pauses and plays the video with the tab", async () => {
    const show = open([video("v")]);
    const el = show.loader.video(0);
    await clock.frame();
    setHidden(true);
    expect(el.paused).toBe(true);
    videos.play.mockClear();
    setHidden(false);
    expect(videos.play.mock.contexts).toEqual([el]);
    await settle();
    expect(show.state().paused).toBeNull();
  });

  it("resumes nothing over a pause the viewer made", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(1000);
    show.engine.dispatch({ type: "togglePause" });
    setHidden(true);
    setHidden(false);
    expect(show.state().paused).toBe("user");
    await clock.advance(6000);
    expect(show.state().index).toBe(0);
  });
});

describe("a new URL for the video on the stage", () => {
  it("asks for one on a network error, says it is loading, and plays once it is there", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    setVideoTime(el, 3);
    own(el, "error", { code: 2 });
    videos.play.mockClear();
    await clock.advance(50);
    expect(show.loader.refreshes).toHaveLength(1);
    expect(el.paused).toBe(true);
    expect(show.state()).toMatchObject({ index: 0, phase: "running", paused: null, buffering: true });

    // Nothing is asked twice, and nothing fails, while the new source loads.
    await clock.advance(1000);
    expect(show.loader.refreshes).toHaveLength(1);
    expect(show.state()).toMatchObject({ phase: "running", buffering: true });
    expect(videos.play).not.toHaveBeenCalled();

    await show.loader.finishRefresh();
    expect(show.state()).toMatchObject({ phase: "running", paused: null, buffering: false });
    expect(videos.play.mock.contexts).toEqual([el]);
    expect(el.paused).toBe(false);
  });

  it("says the video cannot be loaded when the error is on a fresh URL that was a new one already", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    show.loader.url(0, 1000, true);
    own(el, "error", { code: 2 });
    await clock.advance(50);
    expect(show.loader.refreshes).toHaveLength(0);
    expect(show.state()).toMatchObject({ phase: "failed", failure: "load" });
  });

  it("asks for one after 8 s of waiting for data on a stale URL", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    show.loader.url(0, TEN_MINUTES + 1000);
    own(el, "readyState", 2);
    await clock.advance(8000);
    expect(show.state().buffering).toBe(true);
    expect(show.loader.refreshes).toHaveLength(0);
    await clock.advance(50);
    expect(show.loader.refreshes).toHaveLength(1);
  });

  it("waits for data on a fresh URL for as long as it takes", async () => {
    const show = open([video("v"), photo("b")]);
    await clock.frame();
    own(show.loader.video(0), "readyState", 2);
    await clock.advance(20_000, 100);
    expect(show.loader.refreshes).toHaveLength(0);
    expect(show.state()).toMatchObject({ index: 0, phase: "running", buffering: true });
  });

  it("asks for one before it plays when the show resumes on a stale URL", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    show.engine.dispatch({ type: "togglePause" });
    await settle();
    show.loader.url(0, TEN_MINUTES + 1000);
    videos.play.mockClear();

    show.engine.dispatch({ type: "togglePause" });
    expect(show.loader.refreshes).toHaveLength(1);
    expect(videos.play).not.toHaveBeenCalled();
    expect(show.state()).toMatchObject({ paused: null, buffering: true });

    await show.loader.finishRefresh();
    expect(videos.play.mock.contexts).toEqual([el]);
    expect(show.state().buffering).toBe(false);
  });

  it("stays paused when the new URL arrives under a pause", async () => {
    const show = open([video("v")]);
    const el = show.loader.video(0);
    await clock.frame();
    own(el, "error", { code: 2 });
    await clock.advance(50);
    show.engine.dispatch({ type: "togglePause" });
    videos.play.mockClear();
    await show.loader.finishRefresh();
    expect(videos.play).not.toHaveBeenCalled();
    expect(show.state()).toMatchObject({ paused: "user", buffering: false });

    show.engine.dispatch({ type: "togglePause" });
    expect(videos.play.mock.contexts).toEqual([el]);
  });

  it("says why when no new URL can be had", async () => {
    const show = open([video("v"), photo("b")]);
    await clock.frame();
    own(show.loader.video(0), "error", { code: 2 });
    await clock.advance(50);
    show.loader.refreshes[0].reject("gone");
    await settle();
    expect(show.state()).toMatchObject({ index: 0, phase: "failed", failure: "gone", buffering: false });
    expect(show.onStage()).toEqual([]);
    expect(show.loader.released).toEqual([0]);
  });

  it("touches nothing when the new URL arrives after the viewer stepped away", async () => {
    const show = open([video("v"), photo("b")]);
    const el = show.loader.video(0);
    await clock.frame();
    own(el, "error", { code: 2 });
    await clock.advance(50);
    show.engine.dispatch({ type: "step", delta: 1 });
    const state = show.state();
    videos.play.mockClear();
    videos.pause.mockClear();

    await show.loader.finishRefresh();
    expect(videos.play).not.toHaveBeenCalled();
    expect(videos.pause).not.toHaveBeenCalled();
    expect(show.state()).toBe(state);
    expect(show.onStage()).toEqual([1]);
  });
});

describe("sound", () => {
  it("starts a video with sound or muted as the show starts, and follows the viewer's mute", async () => {
    const show = open([video("v")]);
    const el = show.loader.video(0);
    expect(el.muted).toBe(false);
    show.engine.dispatch({ type: "toggleMute" });
    expect(el.muted).toBe(true);
    expect(show.state().muted).toBe(true);
    show.engine.dispatch({ type: "toggleMute" });
    expect(el.muted).toBe(false);

    const muted = open([video("v")], { startMuted: true });
    expect(muted.loader.video(0).muted).toBe(true);
  });

  it("keeps an entry without sound muted whatever the viewer toggles", () => {
    const show = open([video("v", { sound: false })]);
    const el = show.loader.video(0);
    expect(el.muted).toBe(true);
    show.engine.dispatch({ type: "toggleMute" });
    expect(el.muted).toBe(true);
    show.engine.dispatch({ type: "toggleMute" });
    expect(el.muted).toBe(true);
    expect(show.state().muted).toBe(false);
  });
});

describe("dispatch", () => {
  it("lets the loader ready its idle video elements on every call, whatever the event changes", () => {
    const show = open([photo("a"), photo("b")]);
    expect(show.loader.blessed).toBe(0);
    show.engine.dispatch({ type: "toggleMute" });
    show.engine.dispatch({ type: "step", delta: 1 });
    show.engine.dispatch({ type: "jump", index: 1 });
    expect(show.loader.blessed).toBe(3);
  });

  it("reports each change of state once, and nothing for an event that changes nothing", () => {
    const show = open([photo("a"), photo("b")]);
    show.states.length = 0;
    show.engine.dispatch({ type: "toggleMute" });
    expect(show.states).toEqual([show.state()]);
    show.engine.dispatch({ type: "jump", index: 0 });
    show.engine.dispatch({ type: "step", delta: -1 });
    expect(show.states).toHaveLength(1);
    // A step that also mounts the slide reports the state it ends in.
    show.engine.dispatch({ type: "step", delta: 1 });
    expect(show.states).toHaveLength(2);
    expect(show.states[1]).toBe(show.state());
    expect(show.states[1]).toMatchObject({ index: 1, phase: "running" });
  });
});

describe("dispose", () => {
  it("stops the loop, empties the stage and frees everything, once", async () => {
    const show = open([photo("a"), photo("b")]);
    await play(5100);
    expect(show.onStage()).toEqual([0, 1]);
    const requested = vi.mocked(requestAnimationFrame).mock.calls.length;
    const pending = last(vi.mocked(requestAnimationFrame).mock.results).value as number;

    show.engine.dispose();
    expect(cancelAnimationFrame).toHaveBeenCalledWith(pending);
    expect(show.onStage()).toEqual([]);
    expect((fake.slides as FakeSlide[]).map((slide) => slide.disposals)).toEqual([1, 1]);
    expect([...show.loader.released].sort()).toEqual([0, 1]);
    expect(show.loader.disposed).toBe(true);
    expect(last(fake.log)).toBe("loader.dispose");

    // No frame is queued, and the tab is no longer listened to.
    const drawn = (fake.slides as FakeSlide[]).map((slide) => slide.frames.length);
    const state = show.state();
    await clock.advance(500);
    setHidden(true);
    show.engine.dispatch({ type: "togglePause" });
    expect(vi.mocked(requestAnimationFrame).mock.calls.length).toBe(requested);
    expect((fake.slides as FakeSlide[]).map((slide) => slide.frames.length)).toEqual(drawn);
    expect(show.state()).toBe(state);
    expect(show.loader.blessed).toBe(0);

    show.engine.dispose();
    expect(fake.log.filter((line) => line === "loader.dispose")).toHaveLength(1);
    expect(show.loader.released).toHaveLength(2);
    expect((fake.slides as FakeSlide[]).map((slide) => slide.disposals)).toEqual([1, 1]);
  });

  it("takes its listeners off a video before it gives it back", async () => {
    const show = open([video("v")]);
    const el = show.loader.video(0);
    const remove = el.removeEventListener.bind(el) as (type: string, listener: EventListener) => void;
    vi.spyOn(el, "removeEventListener").mockImplementation(((type: string, listener: EventListener) => {
      fake.log.push(`unlisten ${type}`);
      remove(type, listener);
    }) as typeof el.removeEventListener);
    await clock.frame();
    show.engine.dispose();
    expect(logged("unlisten pause")).toBeLessThan(logged("release 0"));
    expect(logged("unlisten play")).toBeLessThan(logged("release 0"));

    const states = show.states.length;
    el.pause();
    void el.play();
    await settle();
    expect(show.states.length).toBe(states);
  });

  it("leaves one loader alive after a show is made, disposed and made again", async () => {
    const first = open([photo("a")]);
    first.engine.dispose();
    const second = open([photo("a")]);
    expect((fake.loaders as FakeLoader[]).map((loader) => loader.disposed)).toEqual([true, false]);
    expect(first.onStage()).toEqual([]);

    await play(1000);
    expect(first.progress).toEqual([[0, 0, 0]]);
    expect(second.state().phase).toBe("running");
    expect(second.onStage()).toEqual([0]);
  });
});
