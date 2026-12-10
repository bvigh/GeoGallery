import { describe, expect, it } from "vitest";
import { autoFlatPath } from "@/lib/cameraPath";
import { FRESH_URLS_MS } from "@/lib/challenge";
import {
  BAR_HIDE_MS,
  FADE_MS,
  FAILURE_NOTICE_MS,
  GALLERY_SETTINGS,
  LOADING,
  LOAD_FAILURES_TO_PAUSE,
  MAX_FRAME_MS,
  MAX_PHOTO_S,
  MAX_VIDEO_ELEMENTS,
  MIN_PHOTO_S,
  PAUSED_PREFIX,
  PLAYING,
  PRESS_PLAY,
  SEGMENT_GAPS_MAX,
  SHOW_ENDED,
  STALL_REFRESH_MS,
  WAKE_LOADING_MS,
  clipProgress,
  clipWindow,
  counterLabel,
  failureText,
  frameDelta,
  galleryEntries,
  initialShow,
  isHeic,
  isPlaying,
  isVideo,
  mapFocus,
  photoMs,
  preloadLevel,
  requestMode,
  segmentAt,
  shouldRefresh,
  showReducer,
  slideInfo,
  slideKind,
  slideLabel,
  slideMotion,
  slideValueText,
  trailPositions,
  transitionKind,
  urlFresh,
  videoMuted,
  type ClipWindow,
  type MediaType,
  type PauseCause,
  type Phase,
  type ShowEvent,
  type ShowState,
  type SlideFailure,
  type SlideKind,
  type SlideMotion,
  type TransitionKind,
} from "@/lib/slideshow";
import { formatInstant } from "@/lib/time";
import type {
  CameraPath,
  FlatKeyframe,
  MediaItem,
  SlideshowEntry,
  SlideshowItem,
  SlideshowSettings,
  SphereKeyframe,
} from "@/types";

const TYPES: MediaType[] = ["photo", "video", "photo_360", "video_360"];
const PAUSES: PauseCause[] = ["user", "hidden", "blocked"];

// The viewer's own ("me") undated, unlocated photo, with what a test changes.
function item(fields: Partial<SlideshowItem> = {}): SlideshowItem {
  return {
    id: "a",
    filename: "a.jpg",
    media_type: "photo",
    lat: null,
    lng: null,
    taken_at: null,
    owner_id: "me",
    owner_name: "Me",
    ...fields,
  };
}

function entry(itemFields: Partial<SlideshowItem> = {}, fields: Partial<Omit<SlideshowEntry, "item">> = {}): SlideshowEntry {
  return { item: item(itemFields), ...fields };
}

function settings(fields: Partial<SlideshowSettings> = {}): SlideshowSettings {
  return { ...GALLERY_SETTINGS, ...fields };
}

// An item as a gallery lists it.
function mediaItem(id: string, media_type: MediaType): MediaItem {
  return {
    id,
    filename: `${id}.jpg`,
    media_type,
    lat: null,
    lng: null,
    gps_confidence: null,
    gps_source: null,
    taken_at: null,
    storage_key: `media/me/${id}`,
    trip_id: null,
    owner_id: "me",
    owner_name: "Me",
  };
}

describe("GALLERY_SETTINGS", () => {
  it("plays a gallery with five seconds a photo, a fade, automatic motion, sound and the trail", () => {
    expect(GALLERY_SETTINGS).toEqual({
      photo_s: 5,
      transition: "fade",
      auto_motion: true,
      video_sound: true,
      trail: true,
    });
  });

  it("cannot be changed by a show", () => {
    expect(Object.isFrozen(GALLERY_SETTINGS)).toBe(true);
  });
});

describe("galleryEntries", () => {
  it("keeps the order and the item objects, in a new array", () => {
    const items = [mediaItem("c", "video"), mediaItem("a", "photo"), mediaItem("b", "photo_360")];

    const entries = galleryEntries(items);

    expect(entries).not.toBe(items);
    expect(entries).toHaveLength(3);
    entries.forEach((made, i) => expect(made.item).toBe(items[i]));
  });

  it("sets nothing but the item, so every entry plays by the show's settings", () => {
    expect(galleryEntries([mediaItem("a", "video")])[0]).toStrictEqual({ item: mediaItem("a", "video") });
  });

  it("makes no entry of an empty gallery", () => {
    expect(galleryEntries([])).toEqual([]);
  });
});

describe("isVideo and slideKind", () => {
  it.each<[MediaType, boolean, SlideKind]>([
    ["photo", false, "flat"],
    ["video", true, "flat"],
    ["photo_360", false, "sphere"],
    ["video_360", true, "sphere"],
  ])("%s: isVideo %s, slideKind %s", (type, video, kind) => {
    expect(isVideo(type)).toBe(video);
    expect(slideKind(type)).toBe(kind);
  });
});

describe("initialShow", () => {
  it("opens on the start entry, loading and playing", () => {
    expect(initialShow(5, 2, false)).toStrictEqual({
      count: 5,
      startIndex: 2,
      index: 2,
      seq: 1,
      phase: "loading",
      paused: null,
      muted: false,
      failure: null,
      buffering: false,
      trailFrom: 2,
    });
  });

  it("starts muted when asked to", () => {
    expect(initialShow(5, 0, true).muted).toBe(true);
  });

  it.each<[string, number, number, number]>([
    ["the first entry", 5, 0, 0],
    ["the last entry", 5, 4, 4],
    ["a negative start", 5, -3, 0],
    ["a start past the end", 5, 9, 4],
    ["a start just past the end", 5, 5, 4],
    ["a start that is not a whole number", 5, 2.7, 2],
    ["a start that is not a number", 5, NaN, 0],
    ["a show of one", 1, 3, 0],
  ])("clamps %s into the show", (_name, count, start, want) => {
    const state = initialShow(count, start, false);

    expect(state.index).toBe(want);
    expect(state.startIndex).toBe(want);
    expect(state.trailFrom).toBe(want);
    expect(state.phase).toBe("loading");
  });

  it("has already ended when the show is empty", () => {
    expect(initialShow(0, 3, false)).toStrictEqual({
      count: 0,
      startIndex: 0,
      index: 0,
      seq: 1,
      phase: "ended",
      paused: null,
      muted: false,
      failure: null,
      buffering: false,
      trailFrom: 0,
    });
  });
});

// The slide the reducer's cases are about.
const SEQ = 7;

// A show of five entries that opened on the second and now runs the third, playing, with what a
// case changes. Frozen, so a reducer that wrote to its input would throw.
function state(fields: Partial<ShowState> = {}): ShowState {
  return Object.freeze({ ...initialShow(5, 1, false), index: 2, seq: SEQ, phase: "running" as const, ...fields });
}

const LOADING_SLIDE = { phase: "loading" } as const;
const FAILED_SLIDE = { phase: "failed", failure: "load" } as const;
const ENDED = { index: 4, phase: "ended" } as const;
// What every change of entry sets, besides the entry.
const NEXT_SLIDE = { seq: SEQ + 1, phase: "loading", failure: null, buffering: false } as const;

const ready: ShowEvent = { type: "ready", seq: SEQ };
const done: ShowEvent = { type: "done", seq: SEQ };
const blocked: ShowEvent = { type: "blocked", seq: SEQ };
const autoPause: ShowEvent = { type: "autoPause", seq: SEQ };
const autoResume: ShowEvent = { type: "autoResume", seq: SEQ };
const hidden: ShowEvent = { type: "hidden" };
const visible: ShowEvent = { type: "visible" };
const next: ShowEvent = { type: "step", delta: 1 };
const previous: ShowEvent = { type: "step", delta: -1 };
const togglePause: ShowEvent = { type: "togglePause" };
const toggleMute: ShowEvent = { type: "toggleMute" };
const replay: ShowEvent = { type: "replay" };
const failed = (failure: SlideFailure): ShowEvent => ({ type: "failed", seq: SEQ, failure });
const buffering = (on: boolean): ShowEvent => ({ type: "buffering", seq: SEQ, on });
const jump = (index: number): ShowEvent => ({ type: "jump", index });

// One case: the state's changes from `state()`, the event, and what the event changes, or "same"
// when the reducer must hand back the very object it was given.
type Row = [name: string, from: Partial<ShowState>, event: ShowEvent, want: Partial<ShowState> | "same"];

function reducerCases(rows: Row[]) {
  it.each(rows)("%s", (_name, fields, event, want) => {
    const from = state(fields);

    const got = showReducer(from, event);

    if (want === "same") {
      expect(got).toBe(from);
    } else {
      expect(got).not.toBe(from);
      expect(got).toStrictEqual({ ...from, ...want });
    }
  });
}

describe("showReducer: ready", () => {
  reducerCases([
    ["puts a loading slide on show", LOADING_SLIDE, ready, { phase: "running" }],
    ["shows a slide that loaded while the show is paused, and keeps the pause", { ...LOADING_SLIDE, paused: "user" }, ready, { phase: "running" }],
    ["changes nothing on a slide that already runs", {}, ready, "same"],
    ["changes nothing on a slide that failed", FAILED_SLIDE, ready, "same"],
    ["changes nothing once the show has ended", ENDED, ready, "same"],
  ]);
});

describe("showReducer: failed", () => {
  reducerCases([
    ["fails a loading slide with its reason", LOADING_SLIDE, failed("gone"), { phase: "failed", failure: "gone" }],
    ["fails a running slide with its reason", {}, failed("context-lost"), { phase: "failed", failure: "context-lost" }],
    ["ends the buffering of a running video that fails", { buffering: true }, failed("decode"), { phase: "failed", failure: "decode", buffering: false }],
    ["fails a slide while the show is paused, and keeps the pause", { paused: "hidden" }, failed("load"), { phase: "failed", failure: "load" }],
    ["keeps the first reason of a slide that fails twice", FAILED_SLIDE, failed("webgl"), "same"],
    ["changes nothing once the show has ended", ENDED, failed("load"), "same"],
  ]);
});

describe("showReducer: done", () => {
  reducerCases([
    ["advances from a running slide", {}, done, { ...NEXT_SLIDE, index: 3 }],
    ["advances from a failed slide and drops its failure", FAILED_SLIDE, done, { ...NEXT_SLIDE, index: 3 }],
    ["starts the next slide without the last one's buffering", { buffering: true }, done, { ...NEXT_SLIDE, index: 3 }],
    ["keeps where the trail starts on an advance", { trailFrom: 0 }, done, { ...NEXT_SLIDE, index: 3 }],
    ["ends the show on the last entry, which stays on show", { index: 4 }, done, { phase: "ended" }],
    ["ends the show without buffering", { index: 4, buffering: true }, done, { phase: "ended", buffering: false }],
    ["keeps a failed last entry's failure when the show ends", { index: 4, phase: "failed", failure: "gone" }, done, { phase: "ended" }],
    ["changes nothing while the slide still loads", LOADING_SLIDE, done, "same"],
    ["changes nothing once the show has ended", ENDED, done, "same"],
  ]);

  describe.each(PAUSES)("while paused (%s)", (paused) => {
    reducerCases([
      ["stays on the running slide", { paused }, done, "same"],
      ["stays on the failure notice", { ...FAILED_SLIDE, paused }, done, "same"],
      ["does not end the show on the last entry", { index: 4, paused }, done, "same"],
    ]);
  });
});

describe("showReducer: an event of another slide", () => {
  // Each event in a state where it applies, so only the slide it names decides.
  const cases: [name: string, from: Partial<ShowState>, make: (seq: number) => ShowEvent][] = [
    ["ready", LOADING_SLIDE, (seq) => ({ type: "ready", seq })],
    ["failed", {}, (seq) => ({ type: "failed", seq, failure: "load" })],
    ["done", {}, (seq) => ({ type: "done", seq })],
    ["buffering", {}, (seq) => ({ type: "buffering", seq, on: true })],
    ["blocked", {}, (seq) => ({ type: "blocked", seq })],
    ["autoPause", {}, (seq) => ({ type: "autoPause", seq })],
    ["autoResume", { paused: "user" }, (seq) => ({ type: "autoResume", seq })],
  ];

  it.each(cases)("%s of an earlier slide returns the same object", (_name, fields, make) => {
    const from = state(fields);

    expect(showReducer(from, make(SEQ - 1))).toBe(from);
    expect(showReducer(from, make(1))).toBe(from);
  });

  it.each(cases)("%s of a slide that is not on show yet returns the same object", (_name, fields, make) => {
    const from = state(fields);

    expect(showReducer(from, make(SEQ + 1))).toBe(from);
  });

  it.each(cases)("%s of the slide on show applies in the same state", (_name, fields, make) => {
    const from = state(fields);

    expect(showReducer(from, make(SEQ))).not.toBe(from);
  });
});

describe("showReducer: buffering", () => {
  reducerCases([
    ["turns on while the slide runs", {}, buffering(true), { buffering: true }],
    ["turns off again", { buffering: true }, buffering(false), { buffering: false }],
    ["turns on while the show is paused", { paused: "user" }, buffering(true), { buffering: true }],
    ["changes nothing when it is already on", { buffering: true }, buffering(true), "same"],
    ["changes nothing when it is already off", {}, buffering(false), "same"],
    ["changes nothing while the slide loads", LOADING_SLIDE, buffering(true), "same"],
    ["changes nothing on a slide that failed", FAILED_SLIDE, buffering(true), "same"],
    ["changes nothing once the show has ended", ENDED, buffering(true), "same"],
  ]);
});

describe("showReducer: blocked", () => {
  reducerCases([
    ["pauses a playing show on a running slide", {}, blocked, { paused: "blocked" }],
    ["pauses a playing show on a loading slide", LOADING_SLIDE, blocked, { paused: "blocked" }],
    ["changes nothing in a show the user paused", { paused: "user" }, blocked, "same"],
    ["changes nothing in a show the hidden tab paused", { paused: "hidden" }, blocked, "same"],
    ["changes nothing in a show that is blocked already", { paused: "blocked" }, blocked, "same"],
    ["changes nothing once the show has ended", ENDED, blocked, "same"],
  ]);
});

describe("showReducer: autoPause", () => {
  reducerCases([
    ["pauses a playing show as the user would", {}, autoPause, { paused: "user" }],
    ["pauses a playing show on a failure notice", FAILED_SLIDE, autoPause, { paused: "user" }],
    ["changes nothing in a show the user paused", { paused: "user" }, autoPause, "same"],
    ["leaves a pause of the hidden tab as it is", { paused: "hidden" }, autoPause, "same"],
    ["leaves a blocked show as it is", { paused: "blocked" }, autoPause, "same"],
    ["changes nothing once the show has ended", ENDED, autoPause, "same"],
  ]);
});

describe("showReducer: autoResume", () => {
  reducerCases([
    ["lifts the user's pause", { paused: "user" }, autoResume, { paused: null }],
    ["lifts the hidden tab's pause", { paused: "hidden" }, autoResume, { paused: null }],
    ["lifts a blocked show's pause", { paused: "blocked" }, autoResume, { paused: null }],
    ["changes nothing in a playing show", {}, autoResume, "same"],
    ["changes nothing once the show has ended", ENDED, autoResume, "same"],
    ["never starts an ended show", { ...ENDED, paused: "user" }, autoResume, "same"],
  ]);
});

describe("showReducer: hidden and visible", () => {
  reducerCases([
    ["a hidden tab pauses a playing show", {}, hidden, { paused: "hidden" }],
    ["a hidden tab pauses a show that is loading", LOADING_SLIDE, hidden, { paused: "hidden" }],
    ["a hidden tab pauses a failure notice", FAILED_SLIDE, hidden, { paused: "hidden" }],
    ["a hidden tab changes nothing over the user's pause", { paused: "user" }, hidden, "same"],
    ["a hidden tab changes nothing over a blocked show", { paused: "blocked" }, hidden, "same"],
    ["a tab hidden twice changes nothing", { paused: "hidden" }, hidden, "same"],
    ["a hidden tab changes nothing once the show has ended", ENDED, hidden, "same"],
    ["a tab shown again resumes the pause it made", { paused: "hidden" }, visible, { paused: null }],
    ["a tab shown again keeps the user's pause", { paused: "user" }, visible, "same"],
    ["a tab shown again keeps a blocked show paused", { paused: "blocked" }, visible, "same"],
    ["a tab shown again changes nothing in a playing show", {}, visible, "same"],
    ["a tab shown again changes nothing once the show has ended", ENDED, visible, "same"],
  ]);

  it("hides and shows the tab over a user's pause without resuming it", () => {
    const paused = state({ paused: "user" });

    const whileHidden = showReducer(paused, hidden);
    const shownAgain = showReducer(whileHidden, visible);

    expect(whileHidden).toBe(paused);
    expect(shownAgain).toBe(paused);
  });

  it("hides and shows the tab over a playing show, which plays again as it was", () => {
    const playing = state();

    const whileHidden = showReducer(playing, hidden);
    const shownAgain = showReducer(whileHidden, visible);

    expect(whileHidden.paused).toBe("hidden");
    expect(shownAgain).toStrictEqual(playing);
  });
});

describe("showReducer: step and jump", () => {
  reducerCases([
    ["a step forward shows the next entry", {}, next, { ...NEXT_SLIDE, index: 3 }],
    ["a step back shows the entry before", {}, previous, { ...NEXT_SLIDE, index: 1 }],
    ["a jump shows the entry it names", {}, jump(4), { ...NEXT_SLIDE, index: 4 }],
    ["a jump to the first entry", {}, jump(0), { ...NEXT_SLIDE, index: 0, trailFrom: 0 }],
    ["a step from a slide that still loads", LOADING_SLIDE, next, { ...NEXT_SLIDE, index: 3 }],
    ["a step from a failed slide drops its failure", FAILED_SLIDE, next, { ...NEXT_SLIDE, index: 3 }],
    ["a step from a buffering video drops the buffering", { buffering: true }, previous, { ...NEXT_SLIDE, index: 1 }],
    ["a step before the start entry lowers where the trail starts", { index: 1 }, previous, { ...NEXT_SLIDE, index: 0, trailFrom: 0 }],
    ["a jump before the start entry lowers where the trail starts", { index: 3 }, jump(0), { ...NEXT_SLIDE, index: 0, trailFrom: 0 }],
    ["a step forward keeps where the trail starts", { index: 0, trailFrom: 0 }, next, { ...NEXT_SLIDE, index: 1 }],
    ["a step back above the trail's start keeps it", { index: 4, trailFrom: 1 }, previous, { ...NEXT_SLIDE, index: 3 }],
    ["a step past the last entry returns the same object", { index: 4 }, next, "same"],
    ["a step before the first entry returns the same object", { index: 0, trailFrom: 0 }, previous, "same"],
    ["a jump to the entry on show returns the same object", {}, jump(2), "same"],
    ["a jump to 2.5 returns the same object", {}, jump(2.5), "same"],
    ["a jump before the first entry returns the same object", {}, jump(-1), "same"],
    ["a jump past the last entry returns the same object", {}, jump(5), "same"],
    ["a jump to something that is not a number returns the same object", {}, jump(NaN), "same"],
    ["a jump to infinity returns the same object", {}, jump(Infinity), "same"],
    ["a step back from the end shows the entry paused", ENDED, previous, { ...NEXT_SLIDE, index: 3, paused: "user" }],
    ["a jump from the end shows the entry paused", ENDED, jump(0), { ...NEXT_SLIDE, index: 0, paused: "user", trailFrom: 0 }],
    ["a step back from an end on a failed entry drops the failure", { ...ENDED, failure: "gone" }, previous, { ...NEXT_SLIDE, index: 3, paused: "user" }],
    ["a step forward at the end returns the same object", ENDED, next, "same"],
    ["a jump to the last entry at the end returns the same object", ENDED, jump(4), "same"],
  ]);

  describe.each(PAUSES)("in a show that is paused (%s)", (paused) => {
    reducerCases([
      ["a step forward keeps the pause", { paused }, next, { ...NEXT_SLIDE, index: 3 }],
      ["a step back keeps the pause", { paused }, previous, { ...NEXT_SLIDE, index: 1 }],
      ["a jump keeps the pause", { paused }, jump(0), { ...NEXT_SLIDE, index: 0, trailFrom: 0 }],
    ]);
  });

  it("keeps a playing show playing", () => {
    expect(showReducer(state(), next).paused).toBeNull();
    expect(showReducer(state(), jump(0)).paused).toBeNull();
  });
});

describe("showReducer: togglePause", () => {
  describe.each<Phase>(["loading", "running", "failed"])("on a %s slide", (phase) => {
    const slide = phase === "failed" ? FAILED_SLIDE : { phase };

    reducerCases([
      ["pauses a playing show as the user's", slide, togglePause, { paused: "user" }],
      ["resumes the user's pause", { ...slide, paused: "user" }, togglePause, { paused: null }],
      ["resumes the hidden tab's pause", { ...slide, paused: "hidden" }, togglePause, { paused: null }],
      ["resumes a blocked show", { ...slide, paused: "blocked" }, togglePause, { paused: null }],
    ]);
  });
});

describe("showReducer: playing again", () => {
  const again = { ...NEXT_SLIDE, index: 1, paused: null, trailFrom: 1 } as const;

  reducerCases([
    ["togglePause at the end starts again from the start entry", ENDED, togglePause, again],
    ["replay at the end starts again from the start entry", ENDED, replay, again],
    ["togglePause at the end resets a trail that went before the start", { ...ENDED, trailFrom: 0 }, togglePause, again],
    ["replay at the end resets a trail that went before the start", { ...ENDED, trailFrom: 0 }, replay, again],
    ["togglePause at the end drops a failed last entry's failure", { ...ENDED, failure: "load" }, togglePause, again],
    ["replay in the middle of a show goes back to the start entry", { index: 3, trailFrom: 0 }, replay, again],
    ["replay in a paused show plays", { index: 3, paused: "user" }, replay, again],
    ["replay on the start entry itself is a new slide", { index: 1 }, replay, again],
    ["replay keeps the viewer's mute", { ...ENDED, muted: true }, replay, again],
  ]);

  it.each<[string, ShowEvent]>([
    ["togglePause", togglePause],
    ["replay", replay],
  ])("%s at the end of a show of one shows its entry as a new slide", (_name, event) => {
    const ended = Object.freeze({ ...initialShow(1, 0, false), seq: SEQ, phase: "ended" as const });

    expect(showReducer(ended, event)).toStrictEqual({
      count: 1,
      startIndex: 0,
      index: 0,
      seq: SEQ + 1,
      phase: "loading",
      paused: null,
      muted: false,
      failure: null,
      buffering: false,
      trailFrom: 0,
    });
  });

  it.each<[string, ShowEvent]>([
    ["togglePause", togglePause],
    ["replay", replay],
  ])("%s in an empty show returns the same object: there is no entry to load", (_name, event) => {
    const empty = Object.freeze(initialShow(0, 0, false));

    expect(showReducer(empty, event)).toBe(empty);
  });
});

describe("showReducer: toggleMute", () => {
  reducerCases([
    ["mutes a show with sound", {}, toggleMute, { muted: true }],
    ["gives a muted show its sound back", { muted: true }, toggleMute, { muted: false }],
    ["mutes a paused show without resuming it", { paused: "user" }, toggleMute, { muted: true }],
    ["mutes a show that is loading", LOADING_SLIDE, toggleMute, { muted: true }],
    ["mutes a show that has ended, for the next play", ENDED, toggleMute, { muted: true }],
  ]);
});

describe("showReducer: what an event leaves alone", () => {
  // A buffering video in a muted show whose trail went before the start entry.
  const busy = { buffering: true, muted: true, trailFrom: 0 } as const;
  const quiet = { muted: true, trailFrom: 0 } as const;

  reducerCases([
    ["togglePause pauses and keeps the rest", busy, togglePause, { paused: "user" }],
    ["togglePause resumes and keeps the rest", { ...busy, paused: "user" }, togglePause, { paused: null }],
    ["a hidden tab pauses and keeps the rest", busy, hidden, { paused: "hidden" }],
    ["a tab shown again resumes and keeps the rest", { ...busy, paused: "hidden" }, visible, { paused: null }],
    ["blocked pauses and keeps the rest", busy, blocked, { paused: "blocked" }],
    ["autoPause pauses and keeps the rest", busy, autoPause, { paused: "user" }],
    ["autoResume resumes and keeps the rest", { ...busy, paused: "blocked" }, autoResume, { paused: null }],
    ["toggleMute keeps the buffering and the trail", busy, toggleMute, { muted: false }],
    ["ready keeps the mute and the trail", { ...LOADING_SLIDE, ...quiet }, ready, { phase: "running" }],
    ["failed keeps the mute and the trail", quiet, failed("load"), { phase: "failed", failure: "load" }],
    ["done keeps the mute and the trail", quiet, done, { ...NEXT_SLIDE, index: 3 }],
    ["a step keeps the mute", quiet, next, { ...NEXT_SLIDE, index: 3 }],
    ["a jump keeps the mute", quiet, jump(4), { ...NEXT_SLIDE, index: 4 }],
    ["buffering keeps the mute and the trail", quiet, buffering(true), { buffering: true }],
  ]);
});

describe("showReducer: a whole show", () => {
  it("plays three entries from the second to the end, steps back and plays again", () => {
    let show = initialShow(3, 1, true);
    const apply = (event: ShowEvent) => {
      show = showReducer(show, event);
      return show;
    };

    expect(apply({ type: "ready", seq: 1 })).toMatchObject({ index: 1, seq: 1, phase: "running" });
    expect(apply({ type: "done", seq: 1 })).toMatchObject({ index: 2, seq: 2, phase: "loading" });

    // The first slide's clock reports once more, after its slide went.
    const waiting = show;
    expect(apply({ type: "done", seq: 1 })).toBe(waiting);

    expect(apply({ type: "failed", seq: 2, failure: "gone" })).toMatchObject({ phase: "failed", failure: "gone" });
    expect(isPlaying(show)).toBe(true);
    expect(apply({ type: "done", seq: 2 })).toMatchObject({ index: 2, seq: 2, phase: "ended", failure: "gone", paused: null });
    expect(isPlaying(show)).toBe(false);

    expect(apply(previous)).toMatchObject({ index: 1, seq: 3, phase: "loading", paused: "user", failure: null, trailFrom: 1 });
    expect(apply(previous)).toMatchObject({ index: 0, seq: 4, paused: "user", trailFrom: 0 });
    expect(apply(togglePause)).toMatchObject({ index: 0, seq: 4, paused: null });
    expect(isPlaying(show)).toBe(true);

    expect(apply(replay)).toStrictEqual({
      count: 3,
      startIndex: 1,
      index: 1,
      seq: 5,
      phase: "loading",
      paused: null,
      muted: true,
      failure: null,
      buffering: false,
      trailFrom: 1,
    });
  });
});

describe("isPlaying", () => {
  it.each<[Phase, PauseCause | null, boolean]>([
    ["loading", null, true],
    ["running", null, true],
    ["failed", null, true],
    ["ended", null, false],
    ["loading", "user", false],
    ["running", "user", false],
    ["running", "hidden", false],
    ["running", "blocked", false],
    ["failed", "user", false],
    ["ended", "user", false],
  ])("phase %s, paused %s: %s", (phase, paused, want) => {
    expect(isPlaying(state({ phase, paused }))).toBe(want);
  });
});

describe("frameDelta", () => {
  it.each<[string, number, number | null, number]>([
    ["the first frame", 5000, null, 0],
    ["a frame of 16 ms", 5016, 5000, 16],
    ["a frame of a fraction of a millisecond", 5000.5, 5000, 0.5],
    ["a frame of exactly the cap", 5100, 5000, MAX_FRAME_MS],
    ["a frame longer than the cap", 5101, 5000, MAX_FRAME_MS],
    ["a tab shown again after a minute", 65_000, 5000, MAX_FRAME_MS],
    ["a clock that went back", 4000, 5000, 0],
    ["two frames at one time", 5000, 5000, 0],
    ["a time that is not a number", NaN, 5000, 0],
  ])("%s", (_name, now, last, want) => {
    expect(frameDelta(now, last)).toBe(want);
  });

  it("counts a long frame as a tenth of a second", () => {
    expect(MAX_FRAME_MS).toBe(100);
  });
});

describe("photoMs", () => {
  it.each<[string, Partial<Omit<SlideshowEntry, "item">>, number, number]>([
    ["the show's setting", {}, 5, 5000],
    ["another setting", {}, 8, 8000],
    ["the setting when the entry's own is null", { duration_s: null }, 8, 8000],
    ["the entry's own time over the setting", { duration_s: 12 }, 5, 12_000],
    ["an entry's time of a second and a half", { duration_s: 1.5 }, 5, 1500],
    ["the shortest time for a shorter setting", {}, 0.1, MIN_PHOTO_S * 1000],
    ["the shortest time for a setting of 0", {}, 0, MIN_PHOTO_S * 1000],
    ["the shortest time for a negative entry's own", { duration_s: -4 }, 5, MIN_PHOTO_S * 1000],
    ["the shortest time itself", { duration_s: MIN_PHOTO_S }, 5, 500],
    ["the longest time for a longer setting", {}, 3600, MAX_PHOTO_S * 1000],
    ["the longest time for a longer entry's own", { duration_s: 601 }, 5, MAX_PHOTO_S * 1000],
    ["the longest time itself", { duration_s: MAX_PHOTO_S }, 5, 600_000],
    ["five seconds for a setting that is not a number", {}, NaN, 5000],
    ["five seconds for an entry's own that is not a number", { duration_s: NaN }, 8, 5000],
    ["five seconds for an infinite time", { duration_s: Infinity }, 8, 5000],
  ])("gives %s", (_name, fields, photo_s, want) => {
    expect(photoMs(entry({}, fields), settings({ photo_s }))).toBe(want);
  });
});

describe("clipWindow", () => {
  type Clip = Pick<SlideshowEntry, "clip_start_s" | "clip_end_s">;

  it.each<[string, Clip, ClipWindow]>([
    ["the whole video without a clip", {}, { start: 0, end: 30 }],
    ["the whole video for a clip of nulls", { clip_start_s: null, clip_end_s: null }, { start: 0, end: 30 }],
    ["a clip", { clip_start_s: 4, clip_end_s: 10 }, { start: 4, end: 10 }],
    ["a clip of half a second", { clip_start_s: 4, clip_end_s: 4.5 }, { start: 4, end: 4.5 }],
    ["from a start to the end", { clip_start_s: 4 }, { start: 4, end: 30 }],
    ["from the beginning to an end", { clip_end_s: 10 }, { start: 0, end: 10 }],
    ["up to the file's length for an end past it", { clip_start_s: 4, clip_end_s: 50 }, { start: 4, end: 30 }],
    ["the whole video for a start past its length", { clip_start_s: 40, clip_end_s: 50 }, { start: 0, end: 30 }],
    ["the whole video for a start at its very end", { clip_start_s: 30 }, { start: 0, end: 30 }],
    ["the whole video for a start within a tenth of a second of its end", { clip_start_s: 29.95 }, { start: 0, end: 30 }],
    ["the whole video for a clip shorter than a tenth of a second", { clip_start_s: 4, clip_end_s: 4.05 }, { start: 0, end: 30 }],
    ["the whole video for an end before the start", { clip_start_s: 10, clip_end_s: 4 }, { start: 0, end: 30 }],
    ["the whole video for a negative end", { clip_end_s: -5 }, { start: 0, end: 30 }],
    ["a negative start as the beginning", { clip_start_s: -3, clip_end_s: 10 }, { start: 0, end: 10 }],
    ["the whole video for a clip that is not a number", { clip_start_s: NaN, clip_end_s: NaN }, { start: 0, end: 30 }],
  ])("plays %s", (_name, clip, want) => {
    expect(clipWindow(clip, 30)).toStrictEqual(want);
  });

  describe.each<[string, number]>([
    ["is not known yet (NaN)", NaN],
    ["is a stream's (Infinity)", Infinity],
    ["reads 0", 0],
  ])("while the length %s", (_name, duration) => {
    it.each<[string, Clip, ClipWindow]>([
      ["has no end without a clip", {}, { start: 0, end: Infinity }],
      ["keeps the clip's own start and end", { clip_start_s: 4, clip_end_s: 10 }, { start: 4, end: 10 }],
      ["keeps a start without an end", { clip_start_s: 4, clip_end_s: null }, { start: 4, end: Infinity }],
      ["keeps an end without a start", { clip_end_s: 10 }, { start: 0, end: 10 }],
      ["starts a negative start at the beginning", { clip_start_s: -3 }, { start: 0, end: Infinity }],
    ])("%s", (_case, clip, want) => {
      expect(clipWindow(clip, duration)).toStrictEqual(want);
    });
  });

  it("reads only the clip of an entry", () => {
    expect(clipWindow(entry({ media_type: "video" }, { clip_start_s: 2, clip_end_s: 6, duration_s: 99 }), 30)).toStrictEqual({
      start: 2,
      end: 6,
    });
  });
});

describe("clipProgress", () => {
  it.each<[string, number, ClipWindow, number]>([
    ["the start", 4, { start: 4, end: 10 }, 0],
    ["the middle", 7, { start: 4, end: 10 }, 0.5],
    ["a quarter", 5.5, { start: 4, end: 10 }, 0.25],
    ["the end", 10, { start: 4, end: 10 }, 1],
    ["past the end", 12, { start: 4, end: 10 }, 1],
    ["before the start", 2, { start: 4, end: 10 }, 0],
    ["the middle of a whole video", 15, { start: 0, end: 30 }, 0.5],
    ["an infinite end", 50, { start: 0, end: Infinity }, 0],
    ["an infinite end after a start", 50, { start: 4, end: Infinity }, 0],
    ["a time that is not a number", NaN, { start: 4, end: 10 }, 0],
    ["a clip without a length", 5, { start: 5, end: 5 }, 1],
  ])("at %s", (_name, time, win, want) => {
    expect(clipProgress(time, win)).toBeCloseTo(want, 12);
  });
});

describe("transitionKind", () => {
  const FROMS: (SlideKind | null)[] = [null, "flat", "sphere"];
  const KINDS: SlideKind[] = ["flat", "sphere"];
  const BOOLS = [false, true];

  // An advance by the clock in a playing show that fades. Every other combination is a cut.
  const ADVANCES: [from: SlideKind | null, to: SlideKind, ready: boolean, want: TransitionKind][] = [
    [null, "flat", false, "black"],
    [null, "flat", true, "black"],
    [null, "sphere", false, "black"],
    [null, "sphere", true, "black"],
    ["flat", "flat", false, "black"],
    ["flat", "flat", true, "fade"],
    ["flat", "sphere", false, "black"],
    ["flat", "sphere", true, "black"],
    ["sphere", "flat", false, "black"],
    ["sphere", "flat", true, "black"],
    ["sphere", "sphere", false, "black"],
    ["sphere", "sphere", true, "black"],
  ];

  // The title reads the first four of a row; `from` itself comes last.
  it.each(ADVANCES.map(([from, to, ready, want]) => [from ?? "an empty stage", to, ready, want, from] as const))(
    "an advance from %s to %s (ready: %s) is %s",
    (_name, to, ready, want, from) => {
      expect(transitionKind({ from, to, by: "auto", paused: false, fades: true, ready })).toBe(want);
    },
  );

  it("gives every combination its kind: a cut for the user's step, a paused show and a show without fades", () => {
    const seen = { cut: 0, fade: 0, black: 0 };
    for (const from of FROMS) {
      for (const to of KINDS) {
        for (const by of ["auto", "user"] as const) {
          for (const paused of BOOLS) {
            for (const fades of BOOLS) {
              for (const ready of BOOLS) {
                const o = { from, to, by, paused, fades, ready };
                const advance = ADVANCES.find((row) => row[0] === from && row[1] === to && row[2] === ready);
                const want = by === "auto" && !paused && fades ? advance?.[3] : "cut";

                const got = transitionKind(o);

                expect(got, JSON.stringify(o)).toBe(want);
                seen[got]++;
              }
            }
          }
        }
      }
    }
    expect(seen).toEqual({ cut: 84, fade: 1, black: 11 });
  });

  it.each<[string, { by: "auto" | "user"; paused: boolean; fades: boolean }]>([
    ["the user's step", { by: "user", paused: false, fades: true }],
    ["an advance in a paused show", { by: "auto", paused: true, fades: true }],
    ["an advance in a show that does not fade", { by: "auto", paused: false, fades: false }],
  ])("cuts between two ready flat slides on %s", (_name, o) => {
    expect(transitionKind({ from: "flat", to: "flat", ready: true, ...o })).toBe("cut");
  });
});

describe("slideMotion", () => {
  const FLAT_PATH: FlatKeyframe[] = [
    { t: 0, x: 0.5, y: 0.5, zoom: 1 },
    { t: 1, x: 0.3, y: 0.6, zoom: 2 },
  ];
  const SPHERE_PATH: SphereKeyframe[] = [
    { t: 0, yaw: 0, pitch: 0, fov: 80 },
    { t: 1, yaw: 1, pitch: 0.2, fov: 60 },
  ];
  const POSITION = 3;
  const AUTO = autoFlatPath(POSITION);

  // moving: with automatic motion. still: without it (the setting off, or reduced motion).
  const CASES: [type: MediaType, name: string, motion: CameraPath | null | undefined, moving: SlideMotion, still: SlideMotion][] = [
    ["photo", "no path", undefined, { kind: "flat", path: AUTO }, { kind: "flat", path: null }],
    ["photo", "a null path", null, { kind: "flat", path: AUTO }, { kind: "flat", path: null }],
    ["photo", "an empty path", [], { kind: "flat", path: AUTO }, { kind: "flat", path: null }],
    ["photo", "a flat path", FLAT_PATH, { kind: "flat", path: FLAT_PATH }, { kind: "flat", path: FLAT_PATH }],
    ["photo", "a 360° path", SPHERE_PATH, { kind: "flat", path: AUTO }, { kind: "flat", path: null }],
    ["video", "no path", undefined, { kind: "flat", path: null }, { kind: "flat", path: null }],
    ["video", "a flat path", FLAT_PATH, { kind: "flat", path: FLAT_PATH }, { kind: "flat", path: FLAT_PATH }],
    ["video", "a 360° path", SPHERE_PATH, { kind: "flat", path: null }, { kind: "flat", path: null }],
    [
      "photo_360",
      "no path",
      undefined,
      { kind: "sphere", path: null, own: false, turn: true },
      { kind: "sphere", path: null, own: false, turn: false },
    ],
    [
      "photo_360",
      "a 360° path",
      SPHERE_PATH,
      { kind: "sphere", path: SPHERE_PATH, own: false, turn: false },
      { kind: "sphere", path: SPHERE_PATH, own: false, turn: false },
    ],
    [
      "photo_360",
      "a flat path",
      FLAT_PATH,
      { kind: "sphere", path: null, own: false, turn: true },
      { kind: "sphere", path: null, own: false, turn: false },
    ],
    [
      "video_360",
      "no path",
      undefined,
      { kind: "sphere", path: null, own: true, turn: false },
      { kind: "sphere", path: null, own: true, turn: false },
    ],
    [
      "video_360",
      "a 360° path",
      SPHERE_PATH,
      { kind: "sphere", path: SPHERE_PATH, own: false, turn: false },
      { kind: "sphere", path: SPHERE_PATH, own: false, turn: false },
    ],
    [
      "video_360",
      "a flat path",
      FLAT_PATH,
      { kind: "sphere", path: null, own: true, turn: false },
      { kind: "sphere", path: null, own: true, turn: false },
    ],
  ];

  const of = (type: MediaType, motion: CameraPath | null | undefined) =>
    entry({ media_type: type }, motion === undefined ? {} : { motion });

  it.each(CASES)("%s with %s", (type, _name, motion, moving) => {
    expect(slideMotion(of(type, motion), POSITION, settings(), false)).toStrictEqual(moving);
  });

  it.each(CASES)("%s with %s, with automatic motion off", (type, _name, motion, _moving, still) => {
    expect(slideMotion(of(type, motion), POSITION, settings({ auto_motion: false }), false)).toStrictEqual(still);
  });

  it.each(CASES)("%s with %s, under reduced motion", (type, _name, motion, _moving, still) => {
    expect(slideMotion(of(type, motion), POSITION, settings(), true)).toStrictEqual(still);
    expect(slideMotion(of(type, motion), POSITION, settings({ auto_motion: false }), true)).toStrictEqual(still);
  });

  it("hands on the entry's own path as it is stored", () => {
    const flat = slideMotion(of("photo", FLAT_PATH), POSITION, settings(), true);
    const sphere = slideMotion(of("video_360", SPHERE_PATH), POSITION, settings(), true);

    expect(flat.path).toBe(FLAT_PATH);
    expect(sphere.path).toBe(SPHERE_PATH);
  });

  it.each([0, 1, 2, 9, 4999])("moves a photo at position %i along that position's automatic path", (position) => {
    expect(slideMotion(of("photo", undefined), position, settings(), false)).toStrictEqual({
      kind: "flat",
      path: autoFlatPath(position),
    });
  });

  it("moves two photos in a row differently", () => {
    const first = slideMotion(of("photo", undefined), 0, settings(), false);
    const second = slideMotion(of("photo", undefined), 1, settings(), false);

    expect(first.path).not.toEqual(second.path);
  });
});

describe("videoMuted", () => {
  const silent = settings({ video_sound: false });
  const withSound = settings({ video_sound: true });

  it.each<[string, boolean | null | undefined]>([
    ["an entry that says nothing of its sound", undefined],
    ["an entry whose sound is null", null],
  ])("follows the show's setting for %s", (_name, sound) => {
    const video = entry({ media_type: "video" }, sound === undefined ? {} : { sound });

    expect(videoMuted(false, video, withSound)).toBe(false);
    expect(videoMuted(false, video, silent)).toBe(true);
    expect(videoMuted(true, video, withSound)).toBe(true);
    expect(videoMuted(true, video, silent)).toBe(true);
  });

  it.each<[boolean, boolean, boolean, boolean]>([
    // the viewer's mute, the entry's sound, the show's setting, muted
    [false, true, true, false],
    [false, true, false, false],
    [false, false, true, true],
    [false, false, false, true],
    [true, true, true, true],
    [true, true, false, true],
    [true, false, true, true],
    [true, false, false, true],
  ])("viewer muted %s, entry's sound %s, show's sound %s: muted %s", (showMuted, sound, video_sound, want) => {
    expect(videoMuted(showMuted, entry({ media_type: "video_360" }, { sound }), settings({ video_sound }))).toBe(want);
  });
});

describe("requestMode", () => {
  it.each<[MediaType, "anonymous" | null]>([
    ["photo", null],
    ["video", null],
    ["photo_360", "anonymous"],
    ["video_360", "anonymous"],
  ])("%s is requested with crossOrigin %s", (type, want) => {
    expect(requestMode(type)).toBe(want);
  });

  it("asks for a sphere's media with CORS and for flat media without, whatever the type", () => {
    for (const type of TYPES) {
      expect(requestMode(type)).toBe(slideKind(type) === "sphere" ? "anonymous" : null);
    }
  });
});

describe("preloadLevel", () => {
  it.each<[string, number, number, number, "full" | "warm" | null]>([
    ["the entry on show at the start", 0, 0, 10, "full"],
    ["the second entry at the start", 1, 0, 10, "full"],
    ["the third entry at the start", 2, 0, 10, "warm"],
    ["the fourth entry at the start", 3, 0, 10, null],
    ["the entry before the one on show", 4, 5, 10, null],
    ["the entry on show in the middle", 5, 5, 10, "full"],
    ["the next entry in the middle", 6, 5, 10, "full"],
    ["the entry after the next in the middle", 7, 5, 10, "warm"],
    ["the entry three ahead in the middle", 8, 5, 10, null],
    ["the first entry from the middle", 0, 5, 10, null],
    ["the entry on show, the last but one", 8, 8, 10, "full"],
    ["the last entry from the last but one", 9, 8, 10, "full"],
    ["an entry past the end from the last but one", 10, 8, 10, null],
    ["the last entry on show", 9, 9, 10, "full"],
    ["one past the last entry on show", 10, 9, 10, null],
    ["two past the last entry on show", 11, 9, 10, null],
    ["an entry before the first", -1, 0, 10, null],
    ["an index before the first that would be the next one", -1, -2, 10, null],
    ["an index that is not a whole number", 0.5, 0, 10, null],
    ["an index that is not a number", NaN, 0, 10, null],
    ["the only entry of a show of one", 0, 0, 1, "full"],
    ["the entry after the only one", 1, 0, 1, null],
    ["an entry of an empty show", 0, 0, 0, null],
  ])("%s", (_name, index, current, count, want) => {
    expect(preloadLevel(index, current, count)).toBe(want);
  });

  it("holds at most three entries at any point of a show", () => {
    for (let current = 0; current < 6; current++) {
      const held = Array.from({ length: 6 }, (_unused, index) => preloadLevel(index, current, 6)).filter(Boolean);
      expect(held.length).toBeLessThanOrEqual(3);
      expect(held.filter((level) => level === "full").length).toBeLessThanOrEqual(2);
    }
  });
});

describe("urlFresh", () => {
  const FETCHED = 1_750_000_000_000;

  it.each<[string, number, boolean]>([
    ["at once", 0, true],
    ["after five minutes", 5 * 60_000, true],
    ["a millisecond short of ten minutes", 10 * 60_000 - 1, true],
    ["at ten minutes", 10 * 60_000, false],
    ["a millisecond past ten minutes", 10 * 60_000 + 1, false],
    ["after the fifteen minutes it is signed for", 15 * 60_000, false],
  ])("%s", (_name, age, want) => {
    expect(urlFresh(FETCHED, FETCHED + age)).toBe(want);
  });

  it("is fresh for as long as a challenge's URLs are", () => {
    expect(urlFresh(0, FRESH_URLS_MS - 1)).toBe(true);
    expect(urlFresh(0, FRESH_URLS_MS)).toBe(false);
  });
});

describe("shouldRefresh", () => {
  const FRESH = 60_000;
  const STALE = FRESH_URLS_MS;
  const NETWORK = 2;
  const DECODE = 3;
  const NOT_SUPPORTED = 4;
  const ABORTED = 1;

  it.each<[string, { errorCode: number | null; stalledMs: number; urlAgeMs: number; refreshed: boolean }, boolean]>([
    // A URL that came from a refresh is not refreshed again while it is fresh.
    ["a network error on a fresh URL from a refresh", { errorCode: NETWORK, stalledMs: 0, urlAgeMs: FRESH, refreshed: true }, false],
    ["an unsupported source on a fresh URL from a refresh", { errorCode: NOT_SUPPORTED, stalledMs: 0, urlAgeMs: FRESH, refreshed: true }, false],
    ["a long wait on a fresh URL from a refresh", { errorCode: null, stalledMs: 60_000, urlAgeMs: FRESH, refreshed: true }, false],
    ["a URL from a refresh a millisecond short of stale", { errorCode: NETWORK, stalledMs: 0, urlAgeMs: STALE - 1, refreshed: true }, false],
    // Once it is stale, it is a URL like any other.
    ["a network error on a stale URL from a refresh", { errorCode: NETWORK, stalledMs: 0, urlAgeMs: STALE, refreshed: true }, true],
    ["an unsupported source on a stale URL from a refresh", { errorCode: NOT_SUPPORTED, stalledMs: 0, urlAgeMs: STALE, refreshed: true }, true],
    ["a long wait on a stale URL from a refresh", { errorCode: null, stalledMs: STALL_REFRESH_MS, urlAgeMs: STALE, refreshed: true }, true],
    // A decode error is the file's.
    ["a decode error on a fresh URL", { errorCode: DECODE, stalledMs: 0, urlAgeMs: FRESH, refreshed: false }, false],
    ["a decode error on a stale URL", { errorCode: DECODE, stalledMs: 60_000, urlAgeMs: STALE, refreshed: false }, false],
    ["a decode error on a stale URL from a refresh", { errorCode: DECODE, stalledMs: 0, urlAgeMs: STALE, refreshed: true }, false],
    // A network error always gets a new URL.
    ["a network error on a fresh URL", { errorCode: NETWORK, stalledMs: 0, urlAgeMs: FRESH, refreshed: false }, true],
    ["a network error on a new URL", { errorCode: NETWORK, stalledMs: 0, urlAgeMs: 0, refreshed: false }, true],
    ["a network error on a stale URL", { errorCode: NETWORK, stalledMs: 0, urlAgeMs: STALE, refreshed: false }, true],
    // Any other error only on a stale URL.
    ["an unsupported source on a fresh URL", { errorCode: NOT_SUPPORTED, stalledMs: 0, urlAgeMs: FRESH, refreshed: false }, false],
    ["an unsupported source a millisecond short of stale", { errorCode: NOT_SUPPORTED, stalledMs: 0, urlAgeMs: STALE - 1, refreshed: false }, false],
    ["an unsupported source on a stale URL", { errorCode: NOT_SUPPORTED, stalledMs: 0, urlAgeMs: STALE, refreshed: false }, true],
    ["an aborted load on a fresh URL", { errorCode: ABORTED, stalledMs: 0, urlAgeMs: FRESH, refreshed: false }, false],
    ["an aborted load on a stale URL", { errorCode: ABORTED, stalledMs: 0, urlAgeMs: STALE, refreshed: false }, true],
    ["an error code no browser documents on a fresh URL", { errorCode: 9, stalledMs: 0, urlAgeMs: FRESH, refreshed: false }, false],
    ["an error code no browser documents on a stale URL", { errorCode: 9, stalledMs: 0, urlAgeMs: STALE + 1, refreshed: false }, true],
    // Without an error: a long wait on a stale URL.
    ["a long wait on a fresh URL", { errorCode: null, stalledMs: 60_000, urlAgeMs: FRESH, refreshed: false }, false],
    ["a short wait on a stale URL", { errorCode: null, stalledMs: STALL_REFRESH_MS - 1, urlAgeMs: STALE, refreshed: false }, false],
    ["no wait on a stale URL", { errorCode: null, stalledMs: 0, urlAgeMs: STALE, refreshed: false }, false],
    ["a wait of eight seconds on a stale URL", { errorCode: null, stalledMs: STALL_REFRESH_MS, urlAgeMs: STALE, refreshed: false }, true],
    ["a resume on a stale URL, which counts as an endless wait", { errorCode: null, stalledMs: Infinity, urlAgeMs: STALE, refreshed: false }, true],
    ["a resume on a fresh URL", { errorCode: null, stalledMs: Infinity, urlAgeMs: FRESH, refreshed: false }, false],
  ])("%s", (_name, o, want) => {
    expect(shouldRefresh(o)).toBe(want);
  });

  it("waits eight seconds for a stalled video", () => {
    expect(STALL_REFRESH_MS).toBe(8000);
  });
});

describe("isHeic", () => {
  it.each<[string, boolean]>([
    ["IMG_0001.heic", true],
    ["IMG_0001.HEIC", true],
    ["IMG_0001.heif", true],
    ["IMG_0001.HeIf", true],
    ["two.dots.heic", true],
    [".heic", true],
    ["IMG_0001.jpg", false],
    ["IMG_0001.heic.jpg", false],
    ["heic.jpg", false],
    ["IMG_0001.heics", false],
    ["IMG_0001heic", false],
    ["IMG_0001.hei", false],
    ["", false],
  ])("%s: %s", (filename, want) => {
    expect(isHeic(filename)).toBe(want);
  });
});

// A show whose second, fifth and seventh entries have a position. The fifth is where the equator
// meets the prime meridian, and the sixth has half a position.
const PLACES: SlideshowEntry[] = [
  entry({ id: "a" }),
  entry({ id: "b", lat: 47.5, lng: 19.05 }),
  entry({ id: "c" }),
  entry({ id: "d" }),
  entry({ id: "e", lat: 0, lng: 0 }),
  entry({ id: "f", lat: 48.2, lng: null }),
  entry({ id: "g", lat: -33.9, lng: 151.2 }),
];

describe("mapFocus", () => {
  it.each<[string, number, { at: number; dimmed: boolean }]>([
    ["a located entry", 1, { at: 1, dimmed: false }],
    ["an unlocated entry right after a located one", 2, { at: 1, dimmed: true }],
    ["an unlocated entry two after a located one", 3, { at: 1, dimmed: true }],
    ["an unlocated entry with none located before it", 0, { at: -1, dimmed: true }],
    ["an entry at latitude 0 and longitude 0", 4, { at: 4, dimmed: false }],
    ["an entry with a latitude and no longitude", 5, { at: 4, dimmed: true }],
    ["the last entry", 6, { at: 6, dimmed: false }],
    ["an index past the end", 9, { at: 6, dimmed: true }],
  ])("%s", (_name, index, want) => {
    expect(mapFocus(PLACES, index)).toStrictEqual(want);
  });

  it("finds a located first entry, from itself and from the unlocated entry after it", () => {
    const fromTheStart = [entry({ lat: 47.5, lng: 19.05 }), entry()];

    expect(mapFocus(fromTheStart, 0)).toStrictEqual({ at: 0, dimmed: false });
    expect(mapFocus(fromTheStart, 1)).toStrictEqual({ at: 0, dimmed: true });
  });

  it("has no entry to show in an empty show", () => {
    expect(mapFocus([], 0)).toStrictEqual({ at: -1, dimmed: true });
  });

  it("has no entry to show when none has a position", () => {
    expect(mapFocus([entry(), entry(), entry()], 2)).toStrictEqual({ at: -1, dimmed: true });
  });
});

describe("trailPositions", () => {
  it.each<[string, number, number, [number, number][]]>([
    ["the whole show, without its unlocated entries", 0, 6, [[47.5, 19.05], [0, 0], [-33.9, 151.2]]],
    ["a part of the show", 1, 4, [[47.5, 19.05], [0, 0]]],
    ["a part that ends on an unlocated entry", 4, 5, [[0, 0]]],
    ["a part without a located entry", 2, 3, []],
    ["one located entry", 1, 1, [[47.5, 19.05]]],
    ["one unlocated entry", 2, 2, []],
    ["a start after the end", 4, 1, []],
    ["bounds outside the show", -3, 99, [[47.5, 19.05], [0, 0], [-33.9, 151.2]]],
  ])("%s", (_name, from, to, want) => {
    expect(trailPositions(PLACES, from, to)).toStrictEqual(want);
  });

  it("is empty for an empty show", () => {
    expect(trailPositions([], 0, 0)).toStrictEqual([]);
  });

  it("keeps the show's order, not the order on the map", () => {
    const backAndForth = [entry({ lat: 10, lng: 20 }), entry({ lat: -5, lng: 3 }), entry({ lat: 10, lng: 20 })];

    expect(trailPositions(backAndForth, 0, 2)).toStrictEqual([[10, 20], [-5, 3], [10, 20]]);
  });
});

describe("counterLabel and slideValueText", () => {
  it.each<[number, number, string, string]>([
    [0, 1, "1 / 1", "1 of 1"],
    [0, 85, "1 / 85", "1 of 85"],
    [11, 85, "12 / 85", "12 of 85"],
    [84, 85, "85 / 85", "85 of 85"],
    [4999, 5000, "5000 / 5000", "5000 of 5000"],
  ])("entry %i of %i reads %s and %s", (index, count, counter, valueText) => {
    expect(counterLabel(index, count)).toBe(counter);
    expect(slideValueText(index, count)).toBe(valueText);
  });
});

describe("segmentAt", () => {
  it.each<[string, number, number, number, number]>([
    ["the left edge", 0, 200, 4, 0],
    ["the end of the first entry's part", 49.9, 200, 4, 0],
    ["the start of the second entry's part", 50, 200, 4, 1],
    ["the middle of the track", 100, 200, 4, 2],
    ["just before the right edge", 199.9, 200, 4, 3],
    ["the right edge", 200, 200, 4, 3],
    ["past the width", 250, 200, 4, 3],
    ["left of the track", -10, 200, 4, 0],
    ["the left edge of one entry", 0, 200, 1, 0],
    ["the middle of one entry", 100, 200, 1, 0],
    ["the right edge of one entry", 200, 200, 1, 0],
    ["the left edge of 5,000 entries", 0, 1000, 5000, 0],
    ["a third of a pixel into 5,000 entries", 0.3, 1000, 5000, 1],
    ["the middle of 5,000 entries", 500, 1000, 5000, 2500],
    ["just before the right edge of 5,000 entries", 999.9, 1000, 5000, 4999],
    ["the right edge of 5,000 entries", 1000, 1000, 5000, 4999],
    ["a width of 0", 50, 0, 4, 0],
    ["a negative width", 50, -200, 4, 0],
    ["a width that is not a number", 50, NaN, 4, 0],
    ["an x that is not a number", NaN, 200, 4, 0],
    ["an empty show", 50, 200, 0, 0],
  ])("%s", (_name, x, width, count, want) => {
    expect(segmentAt(x, width, count)).toBe(want);
  });
});

// Half past midnight on 4 June in Budapest, and still 3 June in New York.
const TAKEN_AT = "2025-06-03T22:30:40Z";
const BUDAPEST = "Europe/Budapest";
const NEW_YORK = "America/New_York";
const IN_BUDAPEST = formatInstant(TAKEN_AT, BUDAPEST, { seconds: false });

describe("slideInfo", () => {
  it.each<[string, Partial<SlideshowItem>, { date: string | null; sharedBy: string | null }]>([
    ["an own dated item", { taken_at: TAKEN_AT }, { date: IN_BUDAPEST, sharedBy: null }],
    ["an own undated item", {}, { date: null, sharedBy: null }],
    [
      "another member's dated item",
      { taken_at: TAKEN_AT, owner_id: "bob", owner_name: "Bob" },
      { date: IN_BUDAPEST, sharedBy: "Shared by Bob" },
    ],
    ["another member's undated item", { owner_id: "bob", owner_name: "Bob" }, { date: null, sharedBy: "Shared by Bob" }],
    [
      "an item of another member without a name",
      { taken_at: TAKEN_AT, owner_id: "bob", owner_name: null },
      { date: IN_BUDAPEST, sharedBy: "Shared by another user" },
    ],
    ["an own item whose owner has no name", { owner_name: null }, { date: null, sharedBy: null }],
  ])("%s", (_name, fields, want) => {
    expect(slideInfo(item(fields), "me", BUDAPEST)).toStrictEqual(want);
  });

  it("names the zone and leaves out the seconds", () => {
    const { date } = slideInfo(item({ taken_at: TAKEN_AT }), "me", BUDAPEST);

    expect(date).toMatch(/ Europe\/Budapest$/);
    expect(date).not.toBe(formatInstant(TAKEN_AT, BUDAPEST));
    expect(date).not.toContain(":40");
  });

  it("reads the clock of the zone it is given", () => {
    const dated = item({ taken_at: TAKEN_AT });
    // The date and time without the zone's name after them.
    const clock = (zone: string) => slideInfo(dated, "me", zone).date!.slice(0, -(zone.length + 1));

    expect(slideInfo(dated, "me", NEW_YORK).date).toBe(formatInstant(TAKEN_AT, NEW_YORK, { seconds: false }));
    expect(clock(BUDAPEST)).not.toBe(clock(NEW_YORK));
    expect(clock(BUDAPEST)).toMatch(/\b0?4\b/);
    expect(clock(NEW_YORK)).toMatch(/\b0?3\b/);
  });

  it("tells an own item by the viewer's ID, not by the name", () => {
    const sameName = item({ owner_id: "other-me", owner_name: "Me" });

    expect(slideInfo(sameName, "me", BUDAPEST).sharedBy).toBe("Shared by Me");
    expect(slideInfo(sameName, "other-me", BUDAPEST).sharedBy).toBeNull();
  });
});

describe("slideLabel", () => {
  const SHOW: SlideshowEntry[] = [
    entry({ id: "a", media_type: "photo_360", taken_at: TAKEN_AT, owner_id: "bob", owner_name: "Bob" }),
    entry({ id: "b", media_type: "photo", taken_at: TAKEN_AT }),
    entry({ id: "c", media_type: "video" }),
    entry({ id: "d", media_type: "video_360", owner_id: "carol", owner_name: null }),
    entry({ id: "e", media_type: "video", taken_at: TAKEN_AT, owner_id: "bob", owner_name: null }),
  ];

  it.each<[string, number, string]>([
    ["an own dated photo", 1, `Slide 2 of 5: photo, ${IN_BUDAPEST}`],
    ["an own undated video", 2, "Slide 3 of 5: video"],
    ["another member's dated 360° photo", 0, `Slide 1 of 5: 360° photo, ${IN_BUDAPEST}, shared by Bob`],
    ["an undated 360° video of a member without a name", 3, "Slide 4 of 5: 360° video, shared by another user"],
    ["a dated video of a member without a name", 4, `Slide 5 of 5: video, ${IN_BUDAPEST}, shared by another user`],
  ])("%s", (_name, index, want) => {
    expect(slideLabel(SHOW, index, "me", BUDAPEST)).toBe(want);
  });

  it("gives the date in the zone it is given", () => {
    expect(slideLabel(SHOW, 1, "me", NEW_YORK)).toBe(
      `Slide 2 of 5: photo, ${formatInstant(TAKEN_AT, NEW_YORK, { seconds: false })}`,
    );
  });

  it("calls an item the viewer's own by the viewer's ID", () => {
    expect(slideLabel(SHOW, 0, "bob", BUDAPEST)).toBe(`Slide 1 of 5: 360° photo, ${IN_BUDAPEST}`);
  });

  it("names only the position where the show has no entry", () => {
    expect(slideLabel(SHOW, 5, "me", BUDAPEST)).toBe("Slide 6 of 5");
  });

  it("follows the word for a pause", () => {
    expect(PAUSED_PREFIX + slideLabel(SHOW, 2, "me", BUDAPEST)).toBe("Paused. Slide 3 of 5: video");
  });
});

describe("failureText", () => {
  const GONE = "You no longer have access to this item.";
  const NO_PHOTO = "This photo could not be loaded.";
  const NO_VIDEO = "This video could not be loaded.";
  const HEIC = "This browser cannot show HEIC photos.";
  const CONTEXT = "The 360° view stopped: the browser lost its graphics context.";

  it.each<[SlideFailure, MediaType, string | null]>([
    ["gone", "photo", GONE],
    ["gone", "video", GONE],
    ["gone", "photo_360", GONE],
    ["gone", "video_360", GONE],
    ["load", "photo", NO_PHOTO],
    ["load", "photo_360", NO_PHOTO],
    ["load", "video", NO_VIDEO],
    ["load", "video_360", NO_VIDEO],
    ["format", "photo", HEIC],
    ["format", "video", HEIC],
    ["context-lost", "photo_360", CONTEXT],
    ["context-lost", "video_360", CONTEXT],
    // The viewers' own notices say these.
    ["decode", "photo", null],
    ["decode", "video", null],
    ["decode", "video_360", null],
    ["webgl", "photo", null],
    ["webgl", "photo_360", null],
    ["webgl", "video_360", null],
  ])("%s on a %s", (failure, media_type, want) => {
    expect(failureText(failure, item({ media_type }))).toBe(want);
  });

  it("has words or a notice of the viewers' for every failure and type", () => {
    const failures: SlideFailure[] = ["gone", "load", "format", "decode", "webgl", "context-lost"];
    for (const failure of failures) {
      for (const media_type of TYPES) {
        const text = failureText(failure, item({ media_type }));
        if (failure === "decode" || failure === "webgl") expect(text).toBeNull();
        else expect(text).toMatch(/\.$/);
      }
    }
  });
});

describe("the player's words", () => {
  it("says what the show is doing", () => {
    expect(PLAYING).toBe("Playing.");
    expect(PAUSED_PREFIX).toBe("Paused. ");
    expect(SHOW_ENDED).toBe("The slideshow has ended.");
    expect(PRESS_PLAY).toBe("Your browser needs a click before it plays this. Press Play.");
    expect(LOADING).toBe("Loading…");
  });
});

describe("the show's times", () => {
  it("fades for half a second and shows a failure and the bar for three", () => {
    expect(FADE_MS).toBe(500);
    expect(FAILURE_NOTICE_MS).toBe(3000);
    expect(BAR_HIDE_MS).toBe(3000);
  });

  it("gives up on the network after three items, on the screen after a minute of loading", () => {
    expect(LOAD_FAILURES_TO_PAUSE).toBe(3);
    expect(WAKE_LOADING_MS).toBe(60_000);
  });

  it("draws separators up to a hundred entries and plays on two video elements", () => {
    expect(SEGMENT_GAPS_MAX).toBe(100);
    expect(MAX_VIDEO_ELEMENTS).toBe(2);
  });

  it("keeps a gallery's photo time inside what a photo may take", () => {
    expect(GALLERY_SETTINGS.photo_s).toBeGreaterThanOrEqual(MIN_PHOTO_S);
    expect(GALLERY_SETTINGS.photo_s).toBeLessThanOrEqual(MAX_PHOTO_S);
  });
});
