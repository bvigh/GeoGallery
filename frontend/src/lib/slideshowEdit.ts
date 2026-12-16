// The editor of a saved slideshow, without its screen (#103; docs/slideshow.md, Step 2, "The
// editor"): what the author is editing (EditorDoc), the selection and the undo history around it
// (EditorState), every change as an action of editorReducer, and the arithmetic and words the
// editor's panel and strip show. Pure: no DOM, no clock and no request. The editor
// (components/slideshow/editor/) renders it, and useAutosave sends toSaveInput(doc) to the server.

import { MAX_FLAT_ZOOM, MIN_FLAT_ZOOM } from "@/lib/cameraPath";
import { MAX_PHOTO_S, MIN_PHOTO_S, isVideo, slideKind } from "@/lib/slideshow";
import type {
  CameraPath,
  FlatKeyframe,
  MediaItem,
  MediaTile,
  SavedSlideshow,
  SlideshowEntry,
  SlideshowEntryInput,
  SlideshowItemDetails,
  SlideshowSaveInput,
  SlideshowSettings,
  SphereKeyframe,
} from "@/types";

export { MAX_PHOTO_S, MIN_PHOTO_S };

// ── Limits ───────────────────────────────────────────────────────────────────
// Each is the server's (PUT /api/slideshows/{id}), so a doc the reducer accepts is a body the
// server takes.

// The most entries a slideshow holds. add and duplicate past it do nothing; the editor disables
// them first (canAdd, canDuplicate).
export const MAX_ENTRIES = 1000;
// The shortest clip, end minus start (0 without one), compared in floating point as the server
// compares it.
export const MIN_CLIP_S = 0.5;
// The latest clip start or end the server takes, and the latest time of a video's keyframe: a
// day of video.
export const MAX_CLIP_S = 86_400;
// The name's longest, in characters (code points), after trimming: an album's rule.
export const MAX_NAME_CHARS = 200;
// How many edits undo goes back. Older ones are forgotten.
export const MAX_UNDO = 200;
// The most keyframes an entry's camera path holds (#104).
export const MAX_KEYFRAMES = 32;
// The field of view a 360° keyframe may hold, in degrees: the 360° viewers' own range.
export const MIN_PATH_FOV = 30;
export const MAX_PATH_FOV = 110;

// ── State ────────────────────────────────────────────────────────────────────

// One entry of the show being edited. The fields after `item` are the stored ones (null: the
// show's default, or the whole video). key names the entry for the editing session only: two
// entries of one item have different keys, a copy gets a new one, and it is never stored.
export interface EditorEntry {
  readonly key: string;
  readonly media_id: string;
  readonly item: SlideshowItemDetails;
  readonly duration_s: number | null; // photos
  readonly clip_start_s: number | null; // videos
  readonly clip_end_s: number | null; // videos
  readonly sound: boolean | null; // videos
  readonly motion: CameraPath | null;
}

// What the author edits, and what is saved: the name as typed, the settings and the entries in
// show order. Every edit makes a new doc; an entry that did not change keeps its object, so two
// docs share their unchanged entries.
export interface EditorDoc {
  readonly name: string;
  readonly settings: SlideshowSettings;
  readonly entries: readonly EditorEntry[];
}

export interface EditorState {
  readonly doc: EditorDoc;
  // The selected entries' keys, in strip order. Never a key that is not in doc.
  readonly selected: readonly string[];
  // Where a Shift-click or Shift+arrow range starts.
  readonly anchor: string | null;
  // The entry the stage and the panel show, and the strip's focus. Null only when the show is
  // empty. It need not be selected: Ctrl+arrows move it alone, and Ctrl-click can untick it.
  readonly active: string | null;
  readonly past: readonly EditorDoc[]; // oldest first; at most MAX_UNDO
  readonly future: readonly EditorDoc[]; // the next redo first
  // The coalesce string of the last edit: a following edit with the same one replaces its result
  // instead of becoming an undo step of its own (typing the name).
  readonly coalesce: string | null;
  // The number in the next entry key made.
  readonly nextKey: number;
}

// only: a click, or an arrow key (the entry alone). toggle: Ctrl or Cmd-click, Space. range:
// Shift-click or Shift+arrow, from the anchor to the key.
export type SelectMode = "only" | "toggle" | "range";
// after-selection: after the last selected entry, at the end when nothing is selected. by-time:
// each where its capture time fits.
export type AddPlacement = "after-selection" | "by-time";

// Every change of the editor. An action that changes nothing returns the very state it was given,
// so React renders nothing for it and no undo step is made.
export type EditorAction =
  // ── The selection: never an undo step, and it ends a coalesced edit.
  // The key's entry becomes active; the selection follows the mode.
  | { type: "select"; key: string; mode: SelectMode }
  // Every entry (Ctrl+A); the active entry stays.
  | { type: "selectAll" }
  // Nothing selected; the active entry stays.
  | { type: "selectNone" }
  // The focus alone (Ctrl+arrows): the selection stays.
  | { type: "setActive"; key: string }
  // ── Edits: each is an undo step. The optional coalesce string merges a run of edits with the
  // same string into one step: the name typed letter by letter, a clip handle dragged.
  // The selected entries one place earlier or later, as a block (Alt+arrows); a selection with
  // gaps closes up behind its leading entry. The selection stays.
  | { type: "move"; delta: -1 | 1 }
  // A drop: the entries of `keys`, in strip order, go before the entry that was at `index` in
  // the strip before the drop (the strip's length: at the end). They end up selected.
  | { type: "moveTo"; keys: readonly string[]; index: number }
  // The selected entries go; the entry after the last of them becomes active and selected.
  | { type: "remove" }
  // A copy of each selected entry right after it, with its settings and a new key; the copies
  // end up selected, the active entry's copy active. Nothing past MAX_ENTRIES.
  | { type: "duplicate" }
  // New entries of these items, in the order given, selected; the first of them in the strip
  // active. Nothing past MAX_ENTRIES.
  | { type: "add"; items: readonly SlideshowItemDetails[]; placement: AddPlacement }
  // By capture time, undated last, then by media ID: the order a new slideshow is made in.
  | { type: "sortByTime" }
  // The photos' own time among the keys (null: the show's); a time out of bounds changes nothing.
  | { type: "setDuration"; keys: readonly string[]; value: number | null; coalesce?: string }
  // A video's clip (null and null: the whole video); one clipProblem refuses changes nothing.
  | { type: "setClip"; key: string; start: number | null; end: number | null; coalesce?: string }
  // The entry's camera path (null: the default motion); one pathProblem refuses for the entry's
  // item changes nothing, and so does the path it has, by value. Never coalesced: each store of
  // the camera path controls is a step of its own. The array given is the one stored, so the
  // caller that dispatched it can tell it by identity.
  | { type: "setMotion"; key: string; motion: CameraPath | null }
  // The videos' sound among the keys (null: the show's).
  | { type: "setSound"; keys: readonly string[]; value: boolean | null }
  // The show's settings in the patch; a value out of bounds changes nothing.
  | { type: "setSettings"; patch: Partial<SlideshowSettings>; coalesce?: string }
  // The name as typed; toSaveInput trims it.
  | { type: "rename"; name: string; coalesce?: string }
  // The doc before the last edit, or after the last undo. The selected entries still in it stay
  // selected; when the active entry is not in it, the entry now at its place becomes active and
  // selected.
  | { type: "undo" }
  | { type: "redo" }
  // ── From outside the editing: never an undo step, and they change the history too.
  // Items that left the album (a save dropped their entries): their entries go everywhere.
  | { type: "dropMedia"; mediaIds: readonly string[] }
  // New tiles by media ID (the strip fetched the slideshow again for fresh tile URLs).
  | { type: "setTiles"; tiles: Readonly<Record<string, MediaTile | null>> }
  // The slideshow loaded again (the conflict's Reload): as initialEditor, with keys never used
  // before in this editor.
  | { type: "reset"; show: SavedSlideshow };

// ── Kinds of entry ───────────────────────────────────────────────────────────

type HasItem = { readonly item: Pick<SlideshowItemDetails, "media_type"> };

export function isPhotoEntry(entry: HasItem): boolean {
  return entry.item.media_type === "photo" || entry.item.media_type === "photo_360";
}

export function isVideoEntry(entry: HasItem): boolean {
  return entry.item.media_type === "video" || entry.item.media_type === "video_360";
}

export function is360Entry(entry: HasItem): boolean {
  return entry.item.media_type === "photo_360" || entry.item.media_type === "video_360";
}

// ── Making the state ─────────────────────────────────────────────────────────

function keyOf(n: number): string {
  return `e${n}`;
}

function settingsOf(show: SlideshowSettings): SlideshowSettings {
  return {
    photo_s: show.photo_s,
    transition: show.transition,
    auto_motion: show.auto_motion,
    video_sound: show.video_sound,
    trail: show.trail,
  };
}

function editorFor(show: SavedSlideshow, firstKey: number): EditorState {
  let nextKey = firstKey;
  const entries = (show.entries ?? []).map(
    (e): EditorEntry => ({
      key: keyOf(nextKey++),
      media_id: e.media_id,
      item: e.item,
      duration_s: e.duration_s ?? null,
      clip_start_s: e.clip_start_s ?? null,
      clip_end_s: e.clip_end_s ?? null,
      sound: e.sound ?? null,
      motion: e.motion ?? null,
    }),
  );
  const first = entries[0]?.key ?? null;
  return {
    doc: { name: show.name, settings: settingsOf(show), entries },
    selected: first === null ? [] : [first],
    anchor: first,
    active: first,
    past: [],
    future: [],
    coalesce: null,
    nextKey,
  };
}

// The editor of a slideshow as GET /api/slideshows/{id} gave it: no history, the first entry
// active and selected when there is one.
export function initialEditor(show: SavedSlideshow): EditorState {
  return editorFor(show, 0);
}

// The doc of a slideshow as stored, for comparing with what is being edited (sameContent): what
// initialEditor(show).doc holds, keys aside.
export function docOfShow(show: SavedSlideshow): EditorDoc {
  return initialEditor(show).doc;
}

// An item of GET /api/media (the Add items dialog's list) as an entry's item. The list carries no
// pixel size, which nothing in the editor reads.
export function itemDetailsOf(media: MediaItem): SlideshowItemDetails {
  return {
    id: media.id,
    filename: media.filename,
    media_type: media.media_type,
    lat: media.lat,
    lng: media.lng,
    taken_at: media.taken_at,
    owner_id: media.owner_id,
    owner_name: media.owner_name,
    gps_confidence: media.gps_confidence ?? null,
    initial_yaw: media.initial_yaw ?? null,
    initial_pitch: media.initial_pitch ?? null,
    initial_fov: media.initial_fov ?? null,
    duration_sec: media.duration_sec ?? null,
    width_px: null,
    height_px: null,
    tile: media.tile ?? null,
  };
}

// ── Reading the state ────────────────────────────────────────────────────────

// The position of the active entry in the show, -1 when there is none.
export function activeIndex(state: EditorState): number {
  return state.active === null ? -1 : state.doc.entries.findIndex((e) => e.key === state.active);
}

export function activeEntry(state: EditorState): EditorEntry | null {
  return state.doc.entries[activeIndex(state)] ?? null;
}

// The selected entries, in show order.
export function selectedEntries(state: EditorState): EditorEntry[] {
  const selected = new Set(state.selected);
  return state.doc.entries.filter((e) => selected.has(e.key));
}

export function canUndo(state: EditorState): boolean {
  return state.past.length > 0;
}

export function canRedo(state: EditorState): boolean {
  return state.future.length > 0;
}

// Whether n more entries fit: the Add items dialog's "Add N items" is off past MAX_ENTRIES.
export function canAdd(state: EditorState, n: number): boolean {
  return n >= 0 && state.doc.entries.length + n <= MAX_ENTRIES;
}

export function canDuplicate(state: EditorState): boolean {
  return state.selected.length > 0 && canAdd(state, state.selected.length);
}

// Whether Move earlier or Move later would change the order.
export function canMove(state: EditorState, delta: -1 | 1): boolean {
  return moved(state.doc.entries, new Set(state.selected), delta) !== null;
}

// Whether Sort by time would change the order.
export function isInTimeOrder(doc: EditorDoc): boolean {
  return sortedByTime(doc.entries) === null;
}

// How many entries each item has, by media ID: the Add items dialog marks an item "In show", or
// "×2" for two.
export function mediaCounts(doc: EditorDoc): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of doc.entries) counts.set(e.media_id, (counts.get(e.media_id) ?? 0) + 1);
  return counts;
}

// ── Lengths ──────────────────────────────────────────────────────────────────

// How long an entry plays, in seconds, by the rule the server's length_s follows: a photo its
// own time, else the show's; a video from its clip's start (0 without one) to its clip's end,
// cut at the video's length when the server measured it, else to that length. null for a video
// whose end is unknown: most stored videos have no measured length.
export function entrySeconds(
  entry: Pick<EditorEntry, "item" | "duration_s" | "clip_start_s" | "clip_end_s">,
  settings: Pick<SlideshowSettings, "photo_s">,
): number | null {
  if (!isVideoEntry(entry)) return entry.duration_s ?? settings.photo_s;
  const length = entry.item.duration_sec;
  const start = entry.clip_start_s ?? 0;
  let end: number | null;
  if (entry.clip_end_s !== null) end = length !== null ? Math.min(entry.clip_end_s, length) : entry.clip_end_s;
  else end = length;
  return end === null ? null : Math.max(0, end - start);
}

// The whole show's length: the entries whose length is known added up, and how many videos are
// left out because theirs is not.
export function showSeconds(doc: EditorDoc): { seconds: number; unknown: number } {
  let seconds = 0;
  let unknown = 0;
  for (const entry of doc.entries) {
    const s = entrySeconds(entry, doc.settings);
    if (s === null) unknown++;
    else seconds += s;
  }
  return { seconds, unknown };
}

// A length as the strip and the panel show it: "5 s" and "2.5 s" below a minute (tenths kept,
// for a photo's time), then "1:05" and "1:02:03" in whole seconds. A negative or non-finite
// length reads "0 s".
export function formatSeconds(s: number): string {
  const seconds = Number.isFinite(s) && s > 0 ? s : 0;
  const tenths = Math.round(seconds * 10) / 10;
  if (tenths < 60) return `${Number.isInteger(tenths) ? tenths : tenths.toFixed(1)} s`;
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

const SECONDS_TEXT = /^(\d+(?:[.,]\d*)?|[.,]\d+)\s*s?$/i;
const CLOCK_TEXT = /^(?:(\d+):)?(\d+):([0-5]?\d(?:[.,]\d*)?)$/;

function decimal(text: string): number {
  return Number(text.replace(",", "."));
}

// A typed number of seconds: "5", "2.5" or "2,5", "5 s", "1:05", "1:02:03". null for an empty
// field (the default); "invalid" for anything else, a negative number included. The bounds are
// the caller's (parsePhotoDuration, clipProblem).
export function parseSeconds(text: string): number | null | "invalid" {
  const t = text.trim();
  if (t === "") return null;
  let value: number;
  const plain = SECONDS_TEXT.exec(t);
  const clock = plain ? null : CLOCK_TEXT.exec(t);
  if (plain) {
    value = decimal(plain[1]);
  } else if (clock) {
    const [, h, m, s] = clock;
    if (h !== undefined && Number(m) > 59) return "invalid";
    value = Number(h ?? 0) * 3600 + Number(m) * 60 + decimal(s);
  } else {
    return "invalid";
  }
  return Number.isFinite(value) ? value : "invalid";
}

// What a photo's Duration field says: its time, null for the show's default, or why the text is
// refused (which the field says, and does not commit).
export function parsePhotoDuration(text: string): { value: number | null } | { problem: string } {
  const value = parseSeconds(text);
  if (value === "invalid") return { problem: "Enter a number of seconds, such as 5 or 2.5." };
  if (value !== null && !photoSecondsFit(value)) {
    return { problem: `A photo stays ${MIN_PHOTO_S} to ${MAX_PHOTO_S} seconds.` };
  }
  return { value };
}

function photoSecondsFit(value: number): boolean {
  return Number.isFinite(value) && value >= MIN_PHOTO_S && value <= MAX_PHOTO_S;
}

// Why the server would refuse this clip, or null when it takes it (null and null: the whole
// video). An end without a start is measured from 0, as the server and the player count it, so an
// end alone is at least MIN_CLIP_S. The editor checks the video's own length itself: the server
// cannot, so a start without an end is never too late here.
export function clipProblem(start: number | null, end: number | null): string | null {
  if (start !== null && !(Number.isFinite(start) && start >= 0 && start <= MAX_CLIP_S)) {
    return "The clip's start must be within the video.";
  }
  if (end !== null && !(Number.isFinite(end) && end > 0 && end <= MAX_CLIP_S)) {
    return "The clip's end must be within the video.";
  }
  if (end !== null && !(end - (start ?? 0) >= MIN_CLIP_S)) {
    return `A clip is at least ${MIN_CLIP_S} seconds long.`;
  }
  return null;
}

// Nudges `value` by the smallest steps that make `fits` true; a few steps always do.
function nudge(value: number, step: 1 | -1, fits: (v: number) => boolean): number {
  let v = value;
  for (let i = 0; i < 8 && !fits(v); i++) v += step * Number.EPSILON * Math.max(1, Math.abs(v));
  return v;
}

// The earliest end a clip starting at `start` may have. start + MIN_CLIP_S is not always it:
// floating point makes 2.3 − 1.8 0.4999…, which the server refuses, so the end is nudged up until
// the difference passes as the server computes it.
export function earliestClipEnd(start: number): number {
  return nudge(start + MIN_CLIP_S, 1, (end) => end - start >= MIN_CLIP_S);
}

// The latest start a clip ending at `end` may have (never below 0), nudged as earliestClipEnd's.
export function latestClipStart(end: number): number {
  return Math.max(0, nudge(end - MIN_CLIP_S, -1, (start) => end - start >= MIN_CLIP_S));
}

const FLAT_KEYS = ["t", "x", "y", "zoom"] as const;
const SPHERE_KEYS = ["t", "yaw", "pitch", "fov"] as const;

// The kind of one keyframe: a plain object with exactly the four keys of a flat or a 360°
// keyframe, every value a finite number, as the server reads it from JSON. null for anything else.
function keyframeKind(keyframe: unknown): "flat" | "sphere" | null {
  if (typeof keyframe !== "object" || keyframe === null) return null;
  const proto: unknown = Object.getPrototypeOf(keyframe);
  if (proto !== Object.prototype && proto !== null) return null;
  const values = keyframe as Record<string, unknown>;
  const keys = Object.keys(values);
  if (keys.length !== 4 || !keys.every((k) => Number.isFinite(values[k]))) return null;
  if (FLAT_KEYS.every((k) => keys.includes(k))) return "flat";
  if (SPHERE_KEYS.every((k) => keys.includes(k))) return "sphere";
  return null;
}

// Why the server would refuse this camera path on an entry of this kind of item, or null when it
// takes it (null: the default motion). The server's rules (parseCameraPath and
// slideshowEntryFitsItem): 1 to MAX_KEYFRAMES keyframes of one kind, the kind of the item (flat
// keyframes on a flat photo or video, 360° ones on a 360° item: the player's slideKind), times
// from 0 to a day and strictly ascending, at most 1 on a photo (a fraction of its slide), and
// each view within its bounds. Every bound is inclusive. They are checked in that order, which is
// not quite the server's (it checks each view before the order of the times, and the item last):
// a path that breaks two rules may be refused here for the other one. The paths refused are the
// same.
export function pathProblem(mediaType: SlideshowItemDetails["media_type"], motion: CameraPath | null): string | null {
  if (motion === null) return null;
  if (!Array.isArray(motion) || motion.length === 0) return "A camera path has at least one keyframe.";
  if (motion.length > MAX_KEYFRAMES) return `A camera path holds at most ${MAX_KEYFRAMES} keyframes.`;
  // Array.from reads a hole as undefined: every and map would skip it, and JSON sends it as null,
  // which the server refuses.
  const keyframes: readonly unknown[] = Array.from<unknown>(motion);
  const kind = keyframeKind(keyframes[0]);
  if (kind === null || !keyframes.every((k) => keyframeKind(k) === kind)) {
    return "A camera path's keyframes are all of one kind, with four numbers each.";
  }
  if (kind !== slideKind(mediaType)) return "This camera path is for another kind of item.";
  const times = (keyframes as readonly { t: number }[]).map((k) => k.t);
  if (!times.every((t, i) => t >= 0 && t <= MAX_CLIP_S && (i === 0 || t > times[i - 1]))) {
    return "A camera path's times run forward, from 0.";
  }
  if (!isVideo(mediaType) && times.some((t) => t > 1)) {
    return "A photo's camera path runs from 0 to 1.";
  }
  const within = (value: number, lo: number, hi: number) => value >= lo && value <= hi;
  const inBounds =
    kind === "flat"
      ? (keyframes as readonly FlatKeyframe[]).every(
          (k) => within(k.x, 0, 1) && within(k.y, 0, 1) && within(k.zoom, MIN_FLAT_ZOOM, MAX_FLAT_ZOOM),
        )
      : (keyframes as readonly SphereKeyframe[]).every(
          // A yaw may wind up to two turns either way; the pitch stops at the poles.
          (k) =>
            within(k.yaw, -4 * Math.PI, 4 * Math.PI) &&
            within(k.pitch, -Math.PI / 2, Math.PI / 2) &&
            within(k.fov, MIN_PATH_FOV, MAX_PATH_FOV),
        );
  return inBounds ? null : "A keyframe's view is out of bounds.";
}

// Why the server would refuse this name, or null. The name is sent trimmed.
export function nameProblem(name: string): string | null {
  const chars = [...name.trim()].length;
  if (chars === 0) return "A slideshow needs a name.";
  if (chars > MAX_NAME_CHARS) return `A slideshow's name is at most ${MAX_NAME_CHARS} characters.`;
  return null;
}

// ── Saving and playing ───────────────────────────────────────────────────────

// The PUT /api/slideshows/{id} body for this doc: the stored fields of each entry, in show order,
// and the name trimmed. A field the item's kind does not take (a photo's time on a video, a clip
// or sound on a photo) is sent as null, so no state can make a body the server refuses for it.
export function toSaveInput(doc: EditorDoc, version: number): SlideshowSaveInput {
  return {
    version,
    name: doc.name.trim(),
    ...settingsOf(doc.settings),
    entries: doc.entries.map((e): SlideshowEntryInput => {
      const video = isVideoEntry(e);
      return {
        media_id: e.media_id,
        duration_s: video ? null : e.duration_s,
        clip_start_s: video ? e.clip_start_s : null,
        clip_end_s: video ? e.clip_end_s : null,
        sound: video ? e.sound : null,
        motion: e.motion,
      };
    }),
  };
}

// The doc's entries as SlideshowPlayer plays them (Play, Play from here).
export function toPlayerEntries(doc: EditorDoc): SlideshowEntry[] {
  return doc.entries.map((e) => ({
    item: e.item,
    duration_s: e.duration_s,
    clip_start_s: e.clip_start_s,
    clip_end_s: e.clip_end_s,
    sound: e.sound,
    motion: e.motion,
  }));
}

function sameKeyframes(a: CameraPath, b: CameraPath): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] as unknown as Record<string, unknown>;
    const y = b[i] as unknown as Record<string, unknown>;
    const keys = Object.keys(x);
    if (keys.length !== Object.keys(y).length || keys.some((k) => x[k] !== y[k])) return false;
  }
  return true;
}

function sameMotion(a: CameraPath | null, b: CameraPath | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return sameKeyframes(a, b);
}

function sameSettings(a: SlideshowSettings, b: SlideshowSettings): boolean {
  return (
    a.photo_s === b.photo_s &&
    a.transition === b.transition &&
    a.auto_motion === b.auto_motion &&
    a.video_sound === b.video_sound &&
    a.trail === b.trail
  );
}

// Whether two docs save as the same slideshow: the trimmed name, the settings and each entry's
// stored fields in order. Keys and items are left out: a doc loaded again, with new keys, equals
// the one it was saved from. useAutosave's dirty is !sameContent(doc, the last stored doc).
export function sameContent(a: EditorDoc, b: EditorDoc): boolean {
  if (a === b) return true;
  if (a.name.trim() !== b.name.trim() || !sameSettings(a.settings, b.settings)) return false;
  if (a.entries.length !== b.entries.length) return false;
  for (let i = 0; i < a.entries.length; i++) {
    const x = a.entries[i];
    const y = b.entries[i];
    if (x === y) continue;
    if (
      x.media_id !== y.media_id ||
      x.duration_s !== y.duration_s ||
      x.clip_start_s !== y.clip_start_s ||
      x.clip_end_s !== y.clip_end_s ||
      x.sound !== y.sound ||
      !sameMotion(x.motion, y.motion)
    ) {
      return false;
    }
  }
  return true;
}

// The doc without the entries of these items. The same doc when none is in it; the entries kept
// are the same objects.
export function withoutMedia(doc: EditorDoc, mediaIds: Iterable<string>): EditorDoc {
  const gone = new Set(mediaIds);
  if (gone.size === 0) return doc;
  const entries = doc.entries.filter((e) => !gone.has(e.media_id));
  return entries.length === doc.entries.length ? doc : { ...doc, entries };
}

// The items whose entries a save dropped because they had left the album: those sent and not in
// the stored slideshow. Empty unless result.dropped is above 0. The editor dispatches dropMedia
// with them and says how many entries went (result.dropped).
export function droppedMediaIds(sent: EditorDoc, result: Pick<SavedSlideshow, "entries"> & { dropped?: number }): string[] {
  if (!(result.dropped && result.dropped > 0)) return [];
  const kept = new Set(result.entries.map((e) => e.media_id));
  const dropped = new Set<string>();
  for (const e of sent.entries) if (!kept.has(e.media_id)) dropped.add(e.media_id);
  return [...dropped];
}

// ── Order ────────────────────────────────────────────────────────────────────

// A capture time as [milliseconds, microseconds past them]: the server keeps microseconds and
// sorts by them, and Date.parse drops all but the milliseconds. null when undated or unreadable.
function instantOf(takenAt: string | null): readonly [number, number] | null {
  if (!takenAt) return null;
  const ms = Date.parse(takenAt);
  if (!Number.isFinite(ms)) return null;
  const fraction = /T[^.]*\.(\d+)/.exec(takenAt)?.[1] ?? "";
  return [ms, Number(fraction.slice(3, 6).padEnd(3, "0"))];
}

// Earlier first; undated after every dated time.
function compareInstants(a: readonly [number, number] | null, b: readonly [number, number] | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return a[0] - b[0] || a[1] - b[1];
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The entries in the order a new slideshow is made in (taken_at, undated last, then the media
// ID, as Postgres orders UUIDs); entries of one item keep their order. null when already in it.
function sortedByTime(entries: readonly EditorEntry[]): EditorEntry[] | null {
  const instants = new Map<EditorEntry, readonly [number, number] | null>();
  for (const e of entries) instants.set(e, instantOf(e.item.taken_at));
  const sorted = [...entries].sort(
    (a, b) => compareInstants(instants.get(a)!, instants.get(b)!) || compareIds(a.media_id, b.media_id),
  );
  return sorted.every((e, i) => e === entries[i]) ? null : sorted;
}

// The entries with the selected ones moved one place as a block: for -1 the first selected entry
// moves one place earlier and the others close up behind it, in their order; for +1 the last one
// moves one place later and the others close up before it. A selection that is not contiguous
// becomes so even at the strip's end. null when the order would not change.
function moved(entries: readonly EditorEntry[], selected: ReadonlySet<string>, delta: -1 | 1): EditorEntry[] | null {
  const block: EditorEntry[] = [];
  const rest: EditorEntry[] = [];
  let first = -1;
  let last = -1;
  entries.forEach((e, i) => {
    if (selected.has(e.key)) {
      block.push(e);
      if (first < 0) first = i;
      last = i;
    } else {
      rest.push(e);
    }
  });
  if (block.length === 0) return null;
  const start = delta < 0 ? Math.max(0, first - 1) : Math.min(entries.length - 1, last + 1) - block.length + 1;
  const next = [...rest.slice(0, start), ...block, ...rest.slice(start)];
  return next.every((e, i) => e === entries[i]) ? null : next;
}

// ── The reducer ──────────────────────────────────────────────────────────────

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

// The state with this selection, or the same state when nothing changed. Not an edit: the
// coalescing of typing ends here, so the name typed after a click is an undo step of its own.
function withSelection(
  state: EditorState,
  selected: readonly string[],
  anchor: string | null,
  active: string | null,
): EditorState {
  if (sameList(selected, state.selected) && anchor === state.anchor && active === state.active) return state;
  return { ...state, selected, anchor, active, coalesce: null };
}

function inStripOrder(doc: EditorDoc, keys: Iterable<string>): string[] {
  const set = new Set(keys);
  return doc.entries.filter((e) => set.has(e.key)).map((e) => e.key);
}

// An edit: the doc before it goes onto the undo history (the oldest one dropped past MAX_UNDO)
// and redo is forgotten. With the coalesce string of the last edit, the edit replaces that one's
// result instead. The same state when the doc did not change.
function commit(
  state: EditorState,
  doc: EditorDoc,
  selection: Partial<Pick<EditorState, "selected" | "anchor" | "active" | "nextKey">> = {},
  coalesce: string | null = null,
): EditorState {
  if (doc === state.doc) return state;
  const merge = coalesce !== null && coalesce === state.coalesce && state.past.length > 0;
  const past = merge ? state.past : [...state.past, state.doc].slice(-MAX_UNDO);
  return { ...state, ...selection, doc, past, future: [], coalesce };
}

// The doc with these entries changed; the same doc when change returned each entry as it was.
function mapEntries(doc: EditorDoc, keys: readonly string[], change: (e: EditorEntry) => EditorEntry): EditorDoc {
  const set = new Set(keys);
  let changed = false;
  const entries = doc.entries.map((e) => {
    if (!set.has(e.key)) return e;
    const next = change(e);
    if (next !== e) changed = true;
    return next;
  });
  return changed ? { ...doc, entries } : doc;
}

// The selection fitted to a doc that undo, redo or a dropped item put in place: the selected
// keys still there; the active entry if it is still there, else the one now at `fallback` (its
// old position) or the last; the active entry selected when nothing else is.
function fitSelection(state: EditorState, doc: EditorDoc, fallback: number): EditorState {
  const keys = new Set(doc.entries.map((e) => e.key));
  const selected = inStripOrder(doc, state.selected);
  let active = state.active !== null && keys.has(state.active) ? state.active : null;
  if (active === null && doc.entries.length > 0) {
    active = selected[0] ?? doc.entries[Math.min(Math.max(fallback, 0), doc.entries.length - 1)].key;
  }
  const finalSelected = selected.length === 0 && active !== null ? [active] : selected;
  const anchor = state.anchor !== null && keys.has(state.anchor) ? state.anchor : active;
  return { ...state, doc, selected: finalSelected, anchor, active };
}

function newEntry(item: SlideshowItemDetails, key: string): EditorEntry {
  return {
    key,
    media_id: item.id,
    item,
    duration_s: null,
    clip_start_s: null,
    clip_end_s: null,
    sound: null,
    motion: null,
  };
}

function add(state: EditorState, items: readonly SlideshowItemDetails[], placement: AddPlacement): EditorState {
  if (items.length === 0 || !canAdd(state, items.length)) return state;
  let nextKey = state.nextKey;
  const added = items.map((item) => newEntry(item, keyOf(nextKey++)));
  let entries: EditorEntry[];
  if (placement === "by-time") {
    entries = [...state.doc.entries];
    const instants = entries.map((e) => instantOf(e.item.taken_at));
    for (const entry of added) {
      // Before the first entry captured later (an undated entry counts as later than any time):
      // after the entries of the same time, so items added together keep their order.
      const at = instantOf(entry.item.taken_at);
      const found = at === null ? -1 : instants.findIndex((t) => compareInstants(t, at) > 0);
      const i = found < 0 ? entries.length : found;
      entries.splice(i, 0, entry);
      instants.splice(i, 0, at);
    }
  } else {
    const selected = new Set(state.selected);
    let last = -1;
    state.doc.entries.forEach((e, i) => {
      if (selected.has(e.key)) last = i;
    });
    const at = last < 0 ? state.doc.entries.length : last + 1;
    entries = [...state.doc.entries.slice(0, at), ...added, ...state.doc.entries.slice(at)];
  }
  const doc = { ...state.doc, entries };
  const selected = inStripOrder(doc, added.map((e) => e.key));
  return commit(state, doc, { selected, anchor: selected[0], active: selected[0], nextKey });
}

function duplicate(state: EditorState): EditorState {
  if (!canDuplicate(state)) return state;
  const selected = new Set(state.selected);
  let nextKey = state.nextKey;
  const copies: string[] = [];
  let activeCopy: string | null = null;
  const entries: EditorEntry[] = [];
  for (const e of state.doc.entries) {
    entries.push(e);
    if (!selected.has(e.key)) continue;
    const copy = { ...e, key: keyOf(nextKey++) };
    entries.push(copy);
    copies.push(copy.key);
    if (e.key === state.active) activeCopy = copy.key;
  }
  const active = activeCopy ?? copies[0];
  return commit(state, { ...state.doc, entries }, { selected: copies, anchor: active, active, nextKey });
}

function remove(state: EditorState): EditorState {
  if (state.selected.length === 0) return state;
  const selected = new Set(state.selected);
  let last = -1;
  state.doc.entries.forEach((e, i) => {
    if (selected.has(e.key)) last = i;
  });
  const entries = state.doc.entries.filter((e) => !selected.has(e.key));
  // The entry after the last one removed takes the focus, else the last one left.
  const next = state.doc.entries[last + 1] ?? entries[entries.length - 1];
  const active = next?.key ?? null;
  return commit(state, { ...state.doc, entries }, { selected: active === null ? [] : [active], anchor: active, active });
}

function moveTo(state: EditorState, keys: readonly string[], index: number): EditorState {
  const dragged = new Set(keys);
  const entries = state.doc.entries;
  const block = entries.filter((e) => dragged.has(e.key));
  if (block.length === 0 || !Number.isFinite(index)) return state;
  const at = Math.min(Math.max(Math.trunc(index), 0), entries.length);
  // Before the first entry at or after `at` that is not dragged: a drop onto the dragged
  // entries themselves leaves them where they are.
  const before = entries.slice(at).find((e) => !dragged.has(e.key));
  const rest = entries.filter((e) => !dragged.has(e.key));
  const i = before ? rest.indexOf(before) : rest.length;
  const next = [...rest.slice(0, i), ...block, ...rest.slice(i)];
  if (next.every((e, j) => e === entries[j])) return state;
  const moved = block.map((e) => e.key);
  // The dragged entries end up selected, as a file manager leaves a dragged file.
  const active = state.active !== null && dragged.has(state.active) ? state.active : moved[0];
  return commit(state, { ...state.doc, entries: next }, { selected: moved, anchor: moved[0], active });
}

function select(state: EditorState, key: string, mode: SelectMode): EditorState {
  const index = state.doc.entries.findIndex((e) => e.key === key);
  if (index < 0) return state;
  if (mode === "only") return withSelection(state, [key], key, key);
  if (mode === "toggle") {
    const on = state.selected.includes(key);
    const keys = on ? state.selected.filter((k) => k !== key) : [...state.selected, key];
    return withSelection(state, inStripOrder(state.doc, keys), key, key);
  }
  const anchor = [state.anchor, state.active].find(
    (k): k is string => k !== null && state.doc.entries.some((e) => e.key === k),
  ) ?? key;
  const from = state.doc.entries.findIndex((e) => e.key === anchor);
  const [lo, hi] = from <= index ? [from, index] : [index, from];
  return withSelection(state, state.doc.entries.slice(lo, hi + 1).map((e) => e.key), anchor, key);
}

function setSettings(state: EditorState, patch: Partial<SlideshowSettings>, coalesce: string | null): EditorState {
  const s = state.doc.settings;
  const next: SlideshowSettings = { ...s };
  if (patch.photo_s !== undefined) {
    if (!photoSecondsFit(patch.photo_s)) return state;
    next.photo_s = patch.photo_s;
  }
  if (patch.transition !== undefined) {
    if (patch.transition !== "cut" && patch.transition !== "fade") return state;
    next.transition = patch.transition;
  }
  for (const flag of ["auto_motion", "video_sound", "trail"] as const) {
    const value = patch[flag];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return state;
    next[flag] = value;
  }
  if (sameSettings(s, next)) return state;
  return commit(state, { ...state.doc, settings: next }, {}, coalesce);
}

// Undo and redo: the doc of one end of the history in place, the current one onto the other.
function travel(state: EditorState, back: boolean): EditorState {
  const from = back ? state.past : state.future;
  if (from.length === 0) return state;
  const doc = back ? from[from.length - 1] : from[0];
  const position = activeIndex(state);
  const moved: EditorState = back
    ? { ...state, past: from.slice(0, -1), future: [state.doc, ...state.future], coalesce: null }
    : { ...state, past: [...state.past, state.doc].slice(-MAX_UNDO), future: from.slice(1), coalesce: null };
  return fitSelection(moved, doc, position);
}

// Whether two docs are the same edit: the same name, settings and entry objects.
function sameDocObjects(a: EditorDoc, b: EditorDoc): boolean {
  return (
    a === b ||
    (a.name === b.name &&
      sameSettings(a.settings, b.settings) &&
      a.entries.length === b.entries.length &&
      a.entries.every((e, i) => e === b.entries[i]))
  );
}

// Items that left the album: their entries go from the doc and from every doc of the history,
// and a step of the history that no longer changes anything goes with them, so undo never does
// nothing visible.
function dropMedia(state: EditorState, mediaIds: readonly string[]): EditorState {
  const gone = new Set(mediaIds);
  if (gone.size === 0) return state;
  const strip = (d: EditorDoc) => withoutMedia(d, gone);
  const doc = strip(state.doc);
  const past = state.past.map(strip);
  const future = state.future.map(strip);
  if (doc === state.doc && past.every((d, i) => d === state.past[i]) && future.every((d, i) => d === state.future[i])) {
    return state;
  }
  const keptPast: EditorDoc[] = [];
  past.forEach((d, i) => {
    if (!sameDocObjects(d, past[i + 1] ?? doc)) keptPast.push(d);
  });
  const keptFuture: EditorDoc[] = [];
  future.forEach((d, i) => {
    if (!sameDocObjects(d, future[i - 1] ?? doc)) keptFuture.push(d);
  });
  return fitSelection({ ...state, past: keptPast, future: keptFuture }, doc, activeIndex(state));
}

// New tile URLs by media ID (the strip asked for the slideshow again after a tile's URL ran
// out), in every doc of the history. Saves nothing: an item is not stored.
function setTiles(state: EditorState, tiles: Readonly<Record<string, MediaTile | null>>): EditorState {
  const renewed = new Map<EditorEntry, EditorEntry>();
  const renew = (e: EditorEntry): EditorEntry => {
    if (!Object.prototype.hasOwnProperty.call(tiles, e.media_id)) return e;
    const tile = tiles[e.media_id];
    const old = e.item.tile ?? null;
    if (old === tile || (old !== null && tile !== null && old.url === tile.url && old.width === tile.width && old.height === tile.height)) {
      return e;
    }
    let next = renewed.get(e);
    if (!next) {
      next = { ...e, item: { ...e.item, tile } };
      renewed.set(e, next);
    }
    return next;
  };
  const renewDoc = (d: EditorDoc): EditorDoc => {
    const entries = d.entries.map(renew);
    return entries.every((e, i) => e === d.entries[i]) ? d : { ...d, entries };
  };
  const doc = renewDoc(state.doc);
  if (doc === state.doc && renewed.size === 0) return state;
  return { ...state, doc, past: state.past.map(renewDoc), future: state.future.map(renewDoc) };
}

function validDuration(value: number | null): boolean {
  return value === null || photoSecondsFit(value);
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  const doc = state.doc;
  switch (action.type) {
    case "select":
      return select(state, action.key, action.mode);
    case "selectAll": {
      if (doc.entries.length === 0) return state;
      const first = doc.entries[0].key;
      return withSelection(state, doc.entries.map((e) => e.key), state.anchor ?? first, state.active ?? first);
    }
    case "selectNone":
      return withSelection(state, [], null, state.active);
    case "setActive":
      return doc.entries.some((e) => e.key === action.key)
        ? withSelection(state, state.selected, state.anchor, action.key)
        : state;
    case "move": {
      const next = moved(doc.entries, new Set(state.selected), action.delta);
      return next ? commit(state, { ...doc, entries: next }) : state;
    }
    case "moveTo":
      return moveTo(state, action.keys, action.index);
    case "remove":
      return remove(state);
    case "duplicate":
      return duplicate(state);
    case "add":
      return add(state, action.items, action.placement);
    case "sortByTime": {
      const sorted = sortedByTime(doc.entries);
      if (!sorted) return state;
      // The only edit that reorders selected entries among themselves: the selection follows the
      // new strip order.
      const next = { ...doc, entries: sorted };
      return commit(state, next, { selected: inStripOrder(next, state.selected) });
    }
    case "setDuration": {
      if (!validDuration(action.value)) return state;
      const next = mapEntries(doc, action.keys, (e) =>
        isPhotoEntry(e) && e.duration_s !== action.value ? { ...e, duration_s: action.value } : e,
      );
      return commit(state, next, {}, action.coalesce ?? null);
    }
    case "setClip": {
      const { start, end } = action;
      if (clipProblem(start, end) !== null) return state;
      const next = mapEntries(doc, [action.key], (e) =>
        isVideoEntry(e) && (e.clip_start_s !== start || e.clip_end_s !== end)
          ? { ...e, clip_start_s: start, clip_end_s: end }
          : e,
      );
      return commit(state, next, {}, action.coalesce ?? null);
    }
    case "setMotion": {
      const { motion } = action;
      const next = mapEntries(doc, [action.key], (e) =>
        pathProblem(e.item.media_type, motion) === null && !sameMotion(e.motion, motion) ? { ...e, motion } : e,
      );
      return commit(state, next);
    }
    case "setSound": {
      const next = mapEntries(doc, action.keys, (e) =>
        isVideoEntry(e) && e.sound !== action.value ? { ...e, sound: action.value } : e,
      );
      return commit(state, next);
    }
    case "setSettings":
      return setSettings(state, action.patch, action.coalesce ?? null);
    case "rename":
      return action.name === doc.name ? state : commit(state, { ...doc, name: action.name }, {}, action.coalesce ?? null);
    case "undo":
      return travel(state, true);
    case "redo":
      return travel(state, false);
    case "dropMedia":
      return dropMedia(state, action.mediaIds);
    case "setTiles":
      return setTiles(state, action.tiles);
    case "reset":
      // Keys go on from the old ones, so nothing the screen keeps by key mistakes a new entry
      // for an old one.
      return editorFor(action.show, state.nextKey);
  }
}
