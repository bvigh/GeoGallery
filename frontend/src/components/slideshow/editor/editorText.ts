// What the slideshow editor says (#103): the strip's tile names, the toolbar's count, the notices.
// Pure. Times are days in the zone the caller passes, the browser's, as the gallery shows them.

import { itemKind } from "@/lib/challenge";
import { formatDay } from "@/lib/grid";
import { formatCount } from "@/lib/numbers";
import { entrySeconds, formatSeconds, isVideoEntry, MAX_ENTRIES, showSeconds } from "@/lib/slideshowEdit";
import type { EditorDoc, EditorEntry } from "@/lib/slideshowEdit";
import { formatDuration } from "@/lib/time";
import type { SlideshowSettings } from "@/types";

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
  if (entry.motion !== null) parts.push("own camera path");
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
