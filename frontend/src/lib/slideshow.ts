// The pure parts of a slideshow (docs/slideshow.md, Step 1): what a show's state is and how it
// changes, its clock arithmetic, which transition and which motion a slide gets, what is loaded
// ahead, and every word the player says. No DOM and no clock of its own: the player's engine
// (components/slideshow/show.ts) feeds it frame times and events.

import { autoFlatPath, flatPathOf, spherePathOf } from "@/lib/cameraPath";
import { FRESH_URLS_MS, itemKind } from "@/lib/challenge";
import { formatInstant } from "@/lib/time";
import type { FlatKeyframe, MediaItem, SlideshowEntry, SlideshowItem, SlideshowSettings, SphereKeyframe } from "@/types";

export type MediaType = MediaItem["media_type"];
// How a slide is drawn: a flat picture moved by a transform, or a sphere seen from inside.
export type SlideKind = "flat" | "sphere";

// ── Gallery play ─────────────────────────────────────────────────────────────

// What a gallery plays with: nothing of it is stored.
export const GALLERY_SETTINGS: Readonly<SlideshowSettings> = Object.freeze({
  photo_s: 5,
  transition: "fade",
  auto_motion: true,
  video_sound: true,
  trail: true,
});

// A gallery's items as a show's entries: the same order, the same item objects, a new array.
export function galleryEntries(items: readonly MediaItem[]): SlideshowEntry[] {
  return items.map((item) => ({ item }));
}

export function isVideo(type: MediaType): boolean {
  return type === "video" || type === "video_360";
}

export function slideKind(type: MediaType): SlideKind {
  return type === "photo_360" || type === "video_360" ? "sphere" : "flat";
}

// ── Constants ────────────────────────────────────────────────────────────────

// A crossfade. A fade through black is half of it out and half of it in.
export const FADE_MS = 500;
// How long a slide that cannot be shown says so, in playing time, before the show moves on.
export const FAILURE_NOTICE_MS = 3000;
// The bar hides this long after the last pointer movement while a slide runs.
export const BAR_HIDE_MS = 3000;
// A longer frame (a busy page, a tab shown again) counts as this much, so no slide is skipped.
export const MAX_FRAME_MS = 100;
export const MIN_PHOTO_S = 0.5;
export const MAX_PHOTO_S = 600;
// A playing video that waits this long for data on a URL past its freshness gets a new one.
export const STALL_REFRESH_MS = 8000;
// This many items in a row that cannot be loaded pause the show: the network is most likely gone.
export const LOAD_FAILURES_TO_PAUSE = 3;
// The screen wake lock is given up after this long on one slide that does not load.
export const WAKE_LOADING_MS = 60_000;
// The progress bar draws a separator between entries up to this many of them.
export const SEGMENT_GAPS_MAX = 100;
// One playing and one sought ahead: phones run out of decoders beyond that.
export const MAX_VIDEO_ELEMENTS = 2;

// ── State machine ────────────────────────────────────────────────────────────

// Of the entry at `index`: its media is not on the stage yet; it is; it cannot be shown (the
// notice counts down); the show is over, with the last slide still on screen.
export type Phase = "loading" | "running" | "failed" | "ended";
// user: Space, the bar's button, a tap, or a pause from outside the page (a headset key).
// hidden: the tab is not shown. blocked: the browser refused to play without a click.
export type PauseCause = "user" | "hidden" | "blocked";
// gone: the URL request answered 404. load: any other URL, network or media error. format: a
// HEIC photo this browser cannot decode. decode: a video without a picture (videoDecodeFailed).
// webgl: no WebGL context. context-lost: the browser took the context away.
export type SlideFailure = "gone" | "load" | "format" | "decode" | "webgl" | "context-lost";

export interface ShowState {
  readonly count: number;
  readonly startIndex: number; // clamped; Play again returns here
  readonly index: number; // the entry on show, or the one the show waits for
  // The slide instance: +1 whenever the entry on show changes and on Play again. Engine events
  // carry it, so one that belongs to an earlier slide changes nothing.
  readonly seq: number;
  readonly phase: Phase; // of the entry at index
  readonly paused: PauseCause | null; // null: playing. Apart from phase: a show can be paused while loading
  readonly muted: boolean; // the viewer's mute (M); an entry's own silence comes on top
  readonly failure: SlideFailure | null; // while "failed"; kept in "ended" after a failed last entry
  readonly buffering: boolean; // the running video waits for data, or is getting a new URL
  readonly trailFrom: number; // the lowest entry shown since the show (re)started
}

// What the engine reports about the slide numbered `seq`, and about the tab.
export type EngineShowEvent =
  | { type: "ready"; seq: number } // the slide is on the stage
  | { type: "failed"; seq: number; failure: SlideFailure }
  | { type: "done"; seq: number } // photo time out, clip end, video end, or the notice's 3 s
  | { type: "buffering"; seq: number; on: boolean }
  | { type: "blocked"; seq: number } // the browser refused play()
  | { type: "autoPause"; seq: number } // the video was paused from outside; too many load failures
  | { type: "autoResume"; seq: number } // the video was played from outside
  | { type: "hidden" }
  | { type: "visible" }; // the tab
export type UserShowEvent =
  | { type: "step"; delta: 1 | -1 }
  | { type: "jump"; index: number }
  | { type: "togglePause" }
  | { type: "toggleMute" }
  | { type: "replay" };
export type ShowEvent = EngineShowEvent | UserShowEvent;

// A show of `count` entries opened on `startIndex` (clamped into it), playing. An empty show has
// already ended.
export function initialShow(count: number, startIndex: number, muted: boolean): ShowState {
  const last = Math.max(count - 1, 0);
  const index = Number.isFinite(startIndex) ? Math.min(Math.max(Math.trunc(startIndex), 0), last) : 0;
  return {
    count,
    startIndex: index,
    index,
    seq: 1,
    phase: count > 0 ? "loading" : "ended",
    paused: null,
    muted,
    failure: null,
    buffering: false,
    trailFrom: index,
  };
}

function show(s: ShowState, index: number): ShowState {
  return {
    ...s,
    index,
    seq: s.seq + 1,
    phase: "loading",
    failure: null,
    buffering: false,
    trailFrom: Math.min(s.trailFrom, index),
  };
}

function advance(s: ShowState): ShowState {
  // The last slide stays on screen; a failed last entry keeps its failure.
  return s.index >= s.count - 1 ? { ...s, phase: "ended", buffering: false } : show(s, s.index + 1);
}

function goTo(s: ShowState, index: number): ShowState {
  if (!Number.isInteger(index) || index < 0 || index >= s.count || index === s.index) return s;
  // A step keeps the show paused or playing as it was; from the end it does not start it again.
  return { ...show(s, index), paused: s.phase === "ended" ? "user" : s.paused };
}

function replay(s: ShowState): ShowState {
  if (s.count === 0) return s;
  return { ...show(s, s.startIndex), paused: null, trailFrom: s.startIndex };
}

// Returns the same object when nothing changes, so a caller can tell by identity.
export function showReducer(s: ShowState, e: ShowEvent): ShowState {
  switch (e.type) {
    case "ready":
      return e.seq === s.seq && s.phase === "loading" ? { ...s, phase: "running" } : s;
    case "failed":
      return e.seq === s.seq && (s.phase === "loading" || s.phase === "running")
        ? { ...s, phase: "failed", failure: e.failure, buffering: false }
        : s;
    case "done":
      // A paused show stays on its slide, and on its failure notice.
      return e.seq === s.seq && s.paused === null && (s.phase === "running" || s.phase === "failed") ? advance(s) : s;
    case "buffering":
      return e.seq === s.seq && s.phase === "running" && s.buffering !== e.on ? { ...s, buffering: e.on } : s;
    case "blocked":
      return e.seq === s.seq && s.paused === null && s.phase !== "ended" ? { ...s, paused: "blocked" } : s;
    case "autoPause":
      return e.seq === s.seq && s.paused === null && s.phase !== "ended" ? { ...s, paused: "user" } : s;
    case "autoResume":
      return e.seq === s.seq && s.paused !== null && s.phase !== "ended" ? { ...s, paused: null } : s;
    case "hidden":
      return s.paused === null && s.phase !== "ended" ? { ...s, paused: "hidden" } : s;
    case "visible":
      // Only the pause the hidden tab made: one the user made stays.
      return s.paused === "hidden" ? { ...s, paused: null } : s;
    case "step":
      return goTo(s, s.index + e.delta);
    case "jump":
      return goTo(s, e.index);
    case "togglePause":
      if (s.phase === "ended") return replay(s);
      return { ...s, paused: s.paused === null ? "user" : null };
    case "toggleMute":
      return { ...s, muted: !s.muted };
    case "replay":
      return replay(s);
  }
}

// Whether the show is going: the wake lock is held and the bar may hide.
export function isPlaying(state: ShowState): boolean {
  return state.paused === null && state.phase !== "ended";
}

// ── Clock ────────────────────────────────────────────────────────────────────

// The show time one frame adds: 0 for the first frame and for a clock that went back, and at
// most MAX_FRAME_MS.
export function frameDelta(nowMs: number, lastMs: number | null): number {
  if (lastMs === null || !(nowMs > lastMs)) return 0;
  return Math.min(nowMs - lastMs, MAX_FRAME_MS);
}

// How long a photo stays: the entry's own time, else the show's, within MIN_PHOTO_S..MAX_PHOTO_S.
export function photoMs(entry: SlideshowEntry, settings: SlideshowSettings): number {
  const seconds = entry.duration_s ?? settings.photo_s;
  if (!Number.isFinite(seconds)) return GALLERY_SETTINGS.photo_s * 1000;
  return Math.min(MAX_PHOTO_S, Math.max(MIN_PHOTO_S, seconds)) * 1000;
}

// The part of a video an entry plays, in seconds. end is Infinity while the length is unknown.
export interface ClipWindow {
  start: number;
  end: number;
}

function finiteOr(value: number | null | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// An entry's clip inside the file's real length (the server cannot check it: most stored videos
// have no known length). A clip that does not exist in this file (it starts at or past the end,
// or is shorter than a tenth of a second) plays the whole video. While the length is unknown
// (NaN before the metadata, Infinity for a stream) the end is the entry's own or Infinity, and
// the video's `ended` covers the rest.
export function clipWindow(
  entry: Pick<SlideshowEntry, "clip_start_s" | "clip_end_s">,
  durationS: number,
): ClipWindow {
  const start = Math.max(0, finiteOr(entry.clip_start_s, 0));
  if (!Number.isFinite(durationS) || durationS <= 0) {
    return { start, end: finiteOr(entry.clip_end_s, Infinity) };
  }
  const end = Math.min(finiteOr(entry.clip_end_s, durationS), durationS);
  if (start >= end - 0.1) return { start: 0, end: durationS };
  return { start, end };
}

// How far through its clip a video is, 0 to 1; 0 while the clip's end is unknown.
export function clipProgress(currentTimeS: number, win: ClipWindow): number {
  if (!Number.isFinite(win.end)) return 0;
  if (!(win.end > win.start)) return 1;
  const fraction = (currentTimeS - win.start) / (win.end - win.start);
  return Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
}

// ── Transitions ──────────────────────────────────────────────────────────────

// cut: at once. fade: a crossfade of two flat slides. black: the outgoing slide fades to black,
// then the incoming one fades in, so a sphere's WebGL context is gone before the next is made.
export type TransitionKind = "cut" | "fade" | "black";

// from: the kind of the slide on the stage, null when there is none (the start, after a failure).
// by: "user" for a step, a jump and Play again; "auto" for the opening and an advance by the
// clock. fades: the show's transition is a fade and the user did not ask for reduced motion.
// ready: the incoming slide's media is prepared.
// The user's steps are cuts: someone who presses → wants the next slide now. A crossfade needs
// both pictures at once, so it is only for two flat slides with the incoming one ready.
export function transitionKind(o: {
  from: SlideKind | null;
  to: SlideKind;
  by: "auto" | "user";
  paused: boolean;
  fades: boolean;
  ready: boolean;
}): TransitionKind {
  if (o.by === "user" || o.paused || !o.fades) return "cut";
  if (o.from === "flat" && o.to === "flat" && o.ready) return "fade";
  return "black";
}

// ── Motion ───────────────────────────────────────────────────────────────────

// What moves the view of a slide. Time is a fraction of the slide on a photo, seconds on a video.
export type SlideMotion =
  // path null: still, at fit.
  | { kind: "flat"; path: readonly FlatKeyframe[] | null }
  // path: the entry's own. own: follow the item's own keyframes (a 360° video without an entry
  // path). turn: the automatic turn (a 360° photo without a path). None of the three: the default
  // view, which a drag never loses to a path.
  | { kind: "sphere"; path: readonly SphereKeyframe[] | null; own: boolean; turn: boolean };

// An entry's own path and an item's own keyframes play under reduced motion too: they are
// content. Only the automatic motion is left out. A motion of the wrong kind for the item is
// ignored.
export function slideMotion(
  entry: SlideshowEntry,
  position: number,
  settings: SlideshowSettings,
  reducedMotion: boolean,
): SlideMotion {
  const type = entry.item.media_type;
  const automatic = settings.auto_motion && !reducedMotion;
  if (slideKind(type) === "flat") {
    const path = flatPathOf(entry.motion) ?? (type === "photo" && automatic ? autoFlatPath(position) : null);
    return { kind: "flat", path };
  }
  const path = spherePathOf(entry.motion);
  return {
    kind: "sphere",
    path,
    own: type === "video_360" && path === null,
    turn: type === "photo_360" && path === null && automatic,
  };
}

// ── Sound ────────────────────────────────────────────────────────────────────

// Whether an entry's video is silent: the viewer muted the show, or the entry (else the show's
// setting) has no sound. M never unmutes an entry that is silent.
export function videoMuted(showMuted: boolean, entry: SlideshowEntry, settings: SlideshowSettings): boolean {
  return showMuted || !(entry.sound ?? settings.video_sound);
}

// ── Preloading and URLs ──────────────────────────────────────────────────────

// How the gallery's viewer for this type loads it: "anonymous" for 360° items (a WebGL texture
// needs CORS), null for flat ones. The show must ask the same way: two presigned URLs made in the
// same second are one string, and a browser that cached it without the CORS header refuses to
// serve it to a CORS request.
export function requestMode(type: MediaType): "anonymous" | null {
  return slideKind(type) === "sphere" ? "anonymous" : null;
}

// What to hold of entry `index` while `current` is on show: the entry on show and the next one in
// full, the one after warm (its URL and bytes, nothing decoded), nothing of the rest.
export function preloadLevel(index: number, current: number, count: number): "full" | "warm" | null {
  if (!Number.isInteger(index) || index < 0 || index >= count) return null;
  if (index === current || index === current + 1) return "full";
  if (index === current + 2) return "warm";
  return null;
}

// Whether a presigned URL fetched at `fetchedAt` may still start a load: for 10 of its 15 minutes.
export function urlFresh(fetchedAt: number, nowMs: number): boolean {
  return nowMs - fetchedAt < FRESH_URLS_MS;
}

const MEDIA_ERR_NETWORK = 2;
const MEDIA_ERR_DECODE = 3;

// Whether a video on the stage gets a new URL at its current time. errorCode: video.error?.code or
// null; stalledMs: how long it has waited for data while playing; urlAgeMs: the age of its URL;
// refreshed: the URL in use came from such a refresh.
// A URL from a refresh is refreshed again only once it is stale, so a long video can be given any
// number of URLs while a dead source cannot loop. A decode error is the file's, never the URL's.
// A network error always is worth a new URL; any other error (Chrome reports an expired URL as
// "source not supported") and a long wait only on a stale URL.
export function shouldRefresh(o: {
  errorCode: number | null;
  stalledMs: number;
  urlAgeMs: number;
  refreshed: boolean;
}): boolean {
  const stale = o.urlAgeMs >= FRESH_URLS_MS;
  if (o.refreshed && !stale) return false;
  if (o.errorCode === MEDIA_ERR_DECODE) return false;
  if (o.errorCode === MEDIA_ERR_NETWORK) return true;
  if (o.errorCode !== null) return stale;
  return stale && o.stalledMs >= STALL_REFRESH_MS;
}

// A HEIC or HEIF photo by its name: only Safari shows them.
export function isHeic(filename: string): boolean {
  return /\.hei[cf]$/i.test(filename);
}

// ── Map ──────────────────────────────────────────────────────────────────────

function located(entry: SlideshowEntry | undefined): entry is SlideshowEntry {
  return entry !== undefined && entry.item.lat !== null && entry.item.lng !== null;
}

// Where the corner map's green marker is. at: the last entry at or before `index` that has a
// position, -1 when there is none. dimmed: the current entry itself has no position.
export function mapFocus(entries: readonly SlideshowEntry[], index: number): { at: number; dimmed: boolean } {
  for (let at = Math.min(index, entries.length - 1); at >= 0; at--) {
    if (located(entries[at])) return { at, dimmed: at !== index };
  }
  return { at: -1, dimmed: true };
}

// The [lat, lng] of the located entries from `from` to `to` inclusive, in show order: the corner
// map's line. Only the entries' own positions, never a track.
export function trailPositions(entries: readonly SlideshowEntry[], from: number, to: number): [number, number][] {
  const positions: [number, number][] = [];
  for (let i = Math.max(from, 0); i <= Math.min(to, entries.length - 1); i++) {
    const entry = entries[i];
    if (located(entry)) positions.push([entry.item.lat!, entry.item.lng!]);
  }
  return positions;
}

// ── Bar and words ────────────────────────────────────────────────────────────

// The bar's counter: "12 / 85".
export function counterLabel(index: number, count: number): string {
  return `${index + 1} / ${count}`;
}

// The same for assistive technology: "12 of 85".
export function slideValueText(index: number, count: number): string {
  return `${index + 1} of ${count}`;
}

// The entry under x of a progress track `width` px wide.
export function segmentAt(x: number, width: number, count: number): number {
  if (!(width > 0) || count <= 0) return 0;
  const at = Math.floor((x / width) * count);
  return Number.isFinite(at) ? Math.min(count - 1, Math.max(0, at)) : 0;
}

// The info line of a slide. date: the capture time in `timeZone`, as the gallery shows it; null
// when undated. sharedBy: whose item it is, on another member's item; null on the viewer's own.
export function slideInfo(
  item: SlideshowItem,
  viewerId: string,
  timeZone: string,
): { date: string | null; sharedBy: string | null } {
  return {
    date: item.taken_at ? formatInstant(item.taken_at, timeZone, { seconds: false }) : null,
    sharedBy: item.owner_id !== viewerId ? `Shared by ${item.owner_name ?? "another user"}` : null,
  };
}

// What a slide is called when it is announced: "Slide 12 of 85: photo, 3 Jun 2025, 14:05
// Europe/Budapest, shared by Bob". The parts a slide lacks are left out.
export function slideLabel(
  entries: readonly SlideshowEntry[],
  index: number,
  viewerId: string,
  timeZone: string,
): string {
  const position = `Slide ${slideValueText(index, entries.length)}`;
  const entry = entries[index];
  if (!entry) return position;
  const { date, sharedBy } = slideInfo(entry.item, viewerId, timeZone);
  const parts = [itemKind(entry.item.media_type), date, sharedBy && `shared${sharedBy.slice("Shared".length)}`];
  return `${position}: ${parts.filter(Boolean).join(", ")}`;
}

// What the failure notice says. null where a component of the viewers already has the words: a
// video the browser cannot decode (VideoDecodeNotice) and a device without WebGL (WebGLNotice).
export function failureText(failure: SlideFailure, item: SlideshowItem): string | null {
  switch (failure) {
    case "gone":
      return "You no longer have access to this item.";
    case "load":
      return isVideo(item.media_type) ? "This video could not be loaded." : "This photo could not be loaded.";
    case "format":
      return "This browser cannot show HEIC photos.";
    case "context-lost":
      return "The 360° view stopped: the browser lost its graphics context.";
    case "decode":
    case "webgl":
      return null;
  }
}

// What the player announces to assistive technology, and says on screen.
export const PAUSED_PREFIX = "Paused. ";
export const PLAYING = "Playing.";
export const SHOW_ENDED = "The slideshow has ended.";
export const PRESS_PLAY = "Your browser needs a click before it plays this. Press Play.";
export const LOADING = "Loading…";
