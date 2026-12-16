// What the slideshow editor says (#103, #104): the strip's tile names, the toolbar's count, the
// notices, and the camera path's controls, keyframe list and announcements. Pure. An item's capture
// time is its day in the zone the caller passes, the browser's, as the gallery shows it; a
// keyframe's time is a time of its slide.

import { itemKind } from "@/lib/challenge";
import { formatDay } from "@/lib/grid";
import { formatCount } from "@/lib/numbers";
import { entryPathOf } from "@/lib/pathEdit";
import type { Seeded, StoreProblem } from "@/lib/pathEdit";
import {
  entrySeconds,
  formatSeconds,
  isVideoEntry,
  MAX_ENTRIES,
  MAX_KEYFRAMES,
  showSeconds,
} from "@/lib/slideshowEdit";
import type { EditorDoc, EditorEntry } from "@/lib/slideshowEdit";
import { formatDuration } from "@/lib/time";
import type { SlideshowItemDetails, SlideshowSettings } from "@/types";
import { clipTime } from "./clip";
import type { ItemKeyframes, PathStageBlock } from "./pathStage";

type LabelledEntry = Pick<EditorEntry, "item" | "duration_s" | "clip_start_s" | "clip_end_s" | "motion">;

// An entry's length as its tile shows it ("5 s", "1:05"), null for a video whose end is not known.
export function entryLength(entry: LabelledEntry, settings: Pick<SlideshowSettings, "photo_s">): string | null {
  const seconds = entrySeconds(entry, settings);
  return seconds === null ? null : formatSeconds(seconds);
}

// Whether a video entry plays a part of its video.
export function hasClip(entry: Pick<EditorEntry, "item" | "clip_start_s" | "clip_end_s">): boolean {
  return isVideoEntry(entry) && (entry.clip_start_s !== null || entry.clip_end_s !== null);
}

// A tile's accessible name: its position, the kind, the day, its length, a clip and a camera path
// of its own, and whose item it is when it is not the viewer's. "3: photo, May 12, 2024, 5 s,
// shared by Bob"; "4: 360° video, no date, length not known, clip".
export function entryLabel(
  entry: LabelledEntry,
  position: number,
  settings: Pick<SlideshowSettings, "photo_s">,
  { viewerId, timeZone }: { viewerId: string; timeZone: string },
): string {
  const parts = [itemKind(entry.item.media_type)];
  parts.push((entry.item.taken_at && formatDay(entry.item.taken_at, timeZone)) || "no date");
  parts.push(entryLength(entry, settings) ?? "length not known");
  if (hasClip(entry)) parts.push("clip");
  // Only a path the item's kind plays: the player ignores one of the other kind, and neither
  // setMotion nor the server stores one.
  if (entryPathOf(entry.item.media_type, entry.motion) !== null) parts.push("own camera path");
  if (entry.item.owner_id !== viewerId) parts.push(`shared by ${entry.item.owner_name ?? "another user"}`);
  return `${position}: ${parts.join(", ")}`;
}

// A show's length rounded for the toolbar: whole seconds below a minute, then whole minutes ("45
// s", "4 min", "1 h 20 min").
export function aboutLength(seconds: number): string {
  const s = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  if (s < 59.5) return `${Math.max(1, Math.round(s))} s`;
  return formatDuration(Math.round(s / 60) * 60);
}

function plural(n: number, one: string, many: string): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

// The toolbar's count: "12 entries · about 4 min". Videos whose length is not known are named
// apart, as nothing can be added for them: "3 entries · about 1 min, plus 2 videos of unknown
// length".
export function showSummary(doc: EditorDoc): string {
  const n = doc.entries.length;
  if (n === 0) return "No entries";
  const { seconds, unknown } = showSeconds(doc);
  const parts: string[] = [];
  if (seconds > 0) parts.push(`about ${aboutLength(seconds)}`);
  if (unknown > 0) {
    const videos = plural(unknown, "video", "videos");
    parts.push(seconds > 0 ? `plus ${videos} of unknown length` : `${videos} of unknown length`);
  }
  return [plural(n, "entry", "entries"), parts.join(", ")].filter(Boolean).join(" · ");
}

// After a save left out entries whose items had left the album.
export function droppedNotice(dropped: number): string {
  return dropped === 1
    ? "1 entry was removed: its item left the album."
    : `${formatCount(dropped)} entries were removed: their items left the album.`;
}

// Why Add is off in the Add items dialog: past MAX_ENTRIES. null when the picked items fit.
export function addRefusal(picked: number, room: number): string | null {
  if (picked <= room) return null;
  if (room <= 0) return `This slideshow is full: it holds at most ${formatCount(MAX_ENTRIES)} entries.`;
  return `A slideshow holds at most ${formatCount(MAX_ENTRIES)} entries: there is room for ${plural(room, "more item", "more items")}.`;
}

// The Add button's words.
export function addLabel(picked: number): string {
  return picked === 0 ? "Add items" : `Add ${plural(picked, "item", "items")}`;
}

// What an item of the Add items dialog says when the show has it already: "In show", "×2".
export function inShowMark(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? "In show" : `×${formatCount(count)}`;
}

// The same for its accessible name.
export function inShowSpoken(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? "in the show" : `in the show ${formatCount(count)} times`;
}

export const CONFLICT = "This slideshow was changed in another tab or window.";
export const CONFLICT_DETAIL = "Your changes here are not saved. Reload to edit it as it is now.";
export const RELOAD_FAILED = "Could not load the slideshow again.";
export const UNSAVED_CONFIRM = "Your latest changes are not saved. Close the editor and lose them?";
export const NO_ENTRIES = "This slideshow has no entries yet. Add items to it.";
export const NOTHING_SELECTED = "Select an entry in the strip to change it.";

// ── The camera path (#104) ───────────────────────────────────────────────────
// "Own" is always the entry's ("a path of its own", "Own path for this entry"). A 360° video's
// keyframes, which an entry without a path follows, are "the video's keyframes", never its own,
// so the author does not take the one for the other.

// The row under the stage's timeline. The hints write the zoom-out key as the minus sign (U+2212),
// the pair of +: a hyphen there would read as a dash.
export const PATH_HEADING = "Camera path";
export const FLAT_FRAME_HINT =
  "Zoom with the wheel, a pinch or + and −, then drag or use the arrow keys to frame the picture.";
export const SPHERE_FRAME_HINT =
  "Drag or use the arrow keys to look around, and zoom with the wheel, a pinch or + and −.";
// The hint while a flat video plays: its next frame would drop a view the author moved to.
export const PAUSE_TO_FRAME = "Pause the video to frame it.";
export const SET_START_VIEW = "Set start view";
export const ADD_KEYFRAME = "Add keyframe";
// The middle button's name while the playhead is on a keyframe, which a store would replace.
export const REPLACE_KEYFRAME = "Replace keyframe";
export const SET_END_VIEW = "Set end view";
// The preview shapes' legend.
export const PREVIEW_ON = "Preview on";

// Why a store is refused (storeRefusal): the stage's block, then pathEdit's StoreProblem.
export const PATH_LOADING = "The picture is still loading.";
// The stage's own words over a picture that could not be loaded, which the stores repeat.
export const PICTURE_FAILED = "Could not load this picture.";
export const PATH_NO_VIEW = "There is no 360° view here to store: this browser cannot show it.";
export const OWN_KEYFRAMES_LOADING = "The video's keyframes are still loading.";
export const OWN_KEYFRAMES_FAILED = "The video's keyframes could not be loaded.";
export const END_UNKNOWN = "The video's length is not known yet.";
export const PATH_FULL = `A path holds at most ${MAX_KEYFRAMES} keyframes. Update or delete one.`;

// The panel's Keyframes section.
export const KEYFRAMES_HEADING = "Keyframes";
export const CLEAR_PATH = "Clear path";
export const NO_OWN_PATH = "This entry has no path of its own.";
export const OWN_PATH = "Own path for this entry";
export const OWN_PATH_HINT =
  "Copies the video's keyframes within the clip into this entry, to change them here. The video's keyframes stay as they are.";
export const OWN_NONE = "The video has no keyframes.";
export const PATH_DEFAULT_AGAIN = "The entry plays the default motion again.";
// Under the section's sentence while a store would start a path from nothing.
export const PATH_HOWTO =
  "To make a path, frame the picture and press Set start view, then frame the end and press Set end view. The show moves from one view to the other.";
// A video keyframe's mark when its time lies outside the clip the entry plays: the show never
// reaches that time.
export const OUTSIDE_CLIP = "outside the clip";

// A full path that is the 360° video's own keyframes within the clip, not yet the entry's: there
// is nothing of the entry's to update or delete until the copy makes them its own.
export const PATH_FULL_SEEDED = `The video's keyframes within the clip make a full path of ${MAX_KEYFRAMES}. Press ${OWN_PATH}, then update or delete one.`;

const STORE_REFUSALS: Record<StoreProblem | PathStageBlock, string> = {
  loading: PATH_LOADING,
  failed: PICTURE_FAILED,
  "no-view": PATH_NO_VIEW,
  "own-loading": OWN_KEYFRAMES_LOADING,
  "own-failed": OWN_KEYFRAMES_FAILED,
  "end-unknown": END_UNKNOWN,
  full: PATH_FULL,
  "seeded-full": PATH_FULL_SEEDED,
};

// Why a store cannot be made now, said under the store buttons.
export function storeRefusal(problem: StoreProblem | PathStageBlock): string {
  return STORE_REFUSALS[problem];
}

// Why Own path for this entry is refused when the clip holds more of the video's keyframes than
// a path does.
export function ownTooMany(count: number): string {
  return `A path for this clip needs ${formatCount(count)} keyframes; a path holds at most ${MAX_KEYFRAMES}.`;
}

// "1 keyframe", "12 keyframes".
export function keyframeCount(n: number): string {
  return plural(n, "keyframe", "keyframes");
}

// Whole seconds on a clock, as clipTime writes them ("0:05", "1:05", "1:02:03") and formatSeconds
// does from a minute on.
function clock(whole: number): string {
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// A time to the hundredth: clipTime's form on a video ("0:02.46"), formatSeconds' on a photo
// ("2.46 s", then "1:05.20" from a minute on). The hundredths are always written, so a row given
// them never reads like a row without.
function withHundredths(seconds: number, video: boolean): string {
  const hundredths = Math.round((Number.isFinite(seconds) && seconds > 0 ? seconds : 0) * 100);
  const whole = Math.floor(hundredths / 100);
  const fraction = String(hundredths % 100).padStart(2, "0");
  return !video && whole < 60 ? `${whole}.${fraction} s` : `${clock(whole)}.${fraction}`;
}

// Each keyframe's time as the keyframe list shows it: a video's in the clip editor's form
// ("0:02.5"), a photo's as seconds of its slide, which lasts photoSeconds ("2.5 s": t is a fraction
// of it). Two neighbours that would read the same are both given hundredths ("0:02.46" and
// "0:02.54"): a store keeps keyframes more than KEYFRAME_TOLERANCE_S (0.05 s) apart, which tenths,
// or a photo's whole seconds from a minute on, do not always tell apart. A time alone, as an
// announcement says it, keeps the plain form.
export function keyframeTimes(ts: readonly number[], video: boolean, photoSeconds: number): string[] {
  const seconds = ts.map((t) => (video ? t : t * photoSeconds));
  const plain = seconds.map((s) => (video ? clipTime(s) : formatSeconds(s)));
  return seconds.map((s, i) => {
    const alike = (i > 0 && plain[i - 1] === plain[i]) || (i + 1 < plain.length && plain[i + 1] === plain[i]);
    return alike ? withHundredths(s, video) : plain[i];
  });
}

// The Keyframes section's sentence: the entry's own path (motionPathLength keyframes; null: none),
// or what the entry plays without one. The stage never plays the show's automatic zoom or turn, so
// the sentence says that those are the show's.
export function pathSummary(
  entry: { readonly item: Pick<SlideshowItemDetails, "media_type"> },
  motionPathLength: number | null,
  settings: Pick<SlideshowSettings, "auto_motion">,
  itemKeyframes: ItemKeyframes,
): string {
  // A path of no keyframes is none: the player plays the default motion for it.
  if (motionPathLength !== null && motionPathLength > 0) {
    return motionPathLength === 1
      ? "This entry's path: one keyframe, a still view."
      : `This entry's path: ${keyframeCount(motionPathLength)}.`;
  }
  switch (entry.item.media_type) {
    case "photo":
      return settings.auto_motion
        ? "No path of its own: in the show, it plays the slow automatic zoom."
        : "No path of its own: it shows the whole picture, still.";
    case "video":
      return "No path of its own: it shows the whole picture.";
    case "photo_360":
      return settings.auto_motion
        ? "No path of its own: in the show, it turns slowly from the item's default view."
        : "No path of its own: it stays in the item's default view.";
    case "video_360":
      if (itemKeyframes.status === "loading") {
        return "No path of its own: it follows the video's keyframes, which are still loading.";
      }
      if (itemKeyframes.status === "failed") return "No path of its own. The video's keyframes could not be loaded.";
      if (itemKeyframes.status === "ready" && itemKeyframes.keyframes.length > 0) {
        return `No path of its own: it follows the video's ${keyframeCount(itemKeyframes.keyframes.length)}.`;
      }
      return "No path of its own: it stays in the item's default view.";
  }
}

// What the editor's status line says after a store, an Update, a Delete, Clear path, the copy of
// the video's keyframes, or an undo or redo of one of them. `time` is the keyframe's time as
// keyframeTimes shows it alone.

// A store that added a keyframe: count is the path's keyframes after it, and seeded what the path
// started from besides the entry's own.
export function keyframeAdded(time: string, count: number, seeded: Seeded): string {
  if (seeded === null) return `Keyframe added at ${time}. ${keyframeCount(count)}.`;
  if ("copied" in seeded) {
    return `Keyframe added at ${time}. The path starts from the video's keyframes: ${keyframeCount(count)}.`;
  }
  return `Keyframe added at ${time}. The video's keyframes are too many to copy, so the path starts with this one.`;
}

// A store that replaced the keyframe at the playhead, which keeps its time: count is the path's
// keyframes after it. On a 360° video without a path of its own the store starts from the video's
// keyframes within the clip (seeded), so the keyframe it replaced may be one of those: the words
// then say that the path starts from them, as an added keyframe's do, or the sentence would read as
// a change of the video's own keyframes. Too many to copy never comes with a replace: the path then
// starts empty, with nothing to replace.
export function keyframeReplaced(time: string, count: number, seeded: Seeded): string {
  if (seeded !== null && "copied" in seeded) {
    return `Keyframe at ${time} replaced. The path starts from the video's keyframes: ${keyframeCount(count)}.`;
  }
  return `Keyframe at ${time} replaced.`;
}

export function keyframeUpdated(time: string): string {
  return `Keyframe at ${time} updated.`;
}

// left: the keyframes still in the path. With none left, the time no longer matters: the path is
// gone.
export function keyframeDeleted(time: string, left: number): string {
  return left > 0
    ? `Keyframe at ${time} deleted. ${formatCount(left)} left.`
    : `Keyframe deleted. ${PATH_DEFAULT_AGAIN}`;
}

export function pathCleared(): string {
  return `Path cleared. ${PATH_DEFAULT_AGAIN}`;
}

export function ownCopied(count: number): string {
  return `Copied the video's keyframes: ${keyframeCount(count)}.`;
}

// summary: the active entry's pathSummary after the undo or redo.
export function pathUndone(redo: boolean, summary: string): string {
  return `${redo ? "Redone" : "Undone"}: a camera path change. ${summary}`;
}

// The keyframe list's buttons, named by position (i counts from 1 of n) as well as by time, so two
// rows whose times read alike never share a name. `outside`: the keyframe lies outside the clip
// the entry plays, which the row marks beside its time (OUTSIDE_CLIP); the names say so too, since
// a screen reader moving from button to button never reads the mark.
const outsideNote = (outside: boolean) => (outside ? `, ${OUTSIDE_CLIP}` : "");

export function goToLabel(i: number, n: number, time: string, outside = false): string {
  return `Go to keyframe ${i} of ${n}, at ${time}${outsideNote(outside)}`;
}

export function updateLabel(i: number, n: number, outside = false): string {
  return `Update keyframe ${i} of ${n}${outside ? `, ${OUTSIDE_CLIP},` : ""} to the view on the stage`;
}

export function deleteLabel(i: number, n: number, time: string, outside = false): string {
  return `Delete keyframe ${i} of ${n}, at ${time}${outsideNote(outside)}`;
}

// The read-only list of a 360° video's keyframes, which the entry follows without a path of its own.
export function ownGoToLabel(i: number, n: number, time: string, outside = false): string {
  return `Go to the video's keyframe ${i} of ${n}, at ${time}${outsideNote(outside)}`;
}

// The panel's note when the selection is not exactly the entry on the stage: the Keyframes section
// is the active entry's, whatever else is selected.
export function activeEntryNote(position: number): string {
  return `Entry ${position}, on the stage.`;
}

// A photo's playhead: "2.5 s of 5 s". t is a fraction of its slide, which lasts photoSeconds.
export function photoPlayheadText(t: number, photoSeconds: number): string {
  return `${formatSeconds(t * photoSeconds)} of ${formatSeconds(photoSeconds)}`;
}
