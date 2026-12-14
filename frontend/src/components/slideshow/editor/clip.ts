// The arithmetic of a video entry's clip in the editor (#103; docs/slideshow.md, Step 2, "Video
// clip"): where the handles, the I and O keys and the Start and End fields put the clip. Pure. The
// reducer's setClip refuses what the server would (clipProblem); these give it only clips it takes.

import { clipProblem, earliestClipEnd, latestClipStart, MIN_CLIP_S, parseSeconds } from "@/lib/slideshowEdit";

// A clip as the entry stores it and setClip takes it: null for an open end (from the start of the
// video, to its end).
export interface Clip {
  start: number | null;
  end: number | null;
}

// Within this of the shortest clip counts as the shortest clip: 2.3 typed after a start of 1.8 is
// meant as half a second, though floating point makes it 0.4999…
const TYPED_SLACK_S = 1e-6;

// The video's length as the editor knows it: what the browser read from the file once its metadata
// loaded, else the server's measurement (most stored videos have none). null when neither is known.
export function videoLength(fromFile: number | null, measured: number | null): number | null {
  if (fromFile !== null && Number.isFinite(fromFile) && fromFile > 0) return fromFile;
  return measured !== null && Number.isFinite(measured) && measured > 0 ? measured : null;
}

// The clip as it plays: from its start (0 without one) to its end (the video's end without one,
// null while that is not known). An end past the video's length is cut to it, as the player cuts it.
export function playedClip(clip: Clip, length: number | null): { start: number; end: number | null } {
  const start = clip.start ?? 0;
  let end = clip.end ?? length;
  if (end !== null && length !== null) end = Math.min(end, length);
  return { start, end };
}

// How near the video's end an end counts as the end: half a tenth. A handle lands on a tenth, so a
// handle dragged, nudged or taken with End to the end of a video of 12.345 s lands on 12.3, and the
// End field shows that length as "12.3".
const END_SNAP_S = 0.05;
// Floating point: 20 − 19.95 is 0.0500…07, which is still half a tenth.
const END_SNAP_SLACK_S = 1e-9;

// A clip stored as simply as it plays: a start at 0 is no start, and an end within half a tenth of
// the video's end, or past it, is no end. A clip dragged, nudged or typed out to the whole video
// stores none, and the strip shows no clip mark. Letting an end go never shortens the clip as it
// plays, so it never makes one too short; a start near the end stays where it is.
export function tidyClip(start: number | null, end: number | null, length: number | null): Clip {
  const atEnd = end !== null && length !== null && length - end <= END_SNAP_S + END_SNAP_SLACK_S;
  return {
    start: start !== null && start > 0 ? start : null,
    end: end !== null && !atEnd ? end : null,
  };
}

function accepted(clip: Clip): Clip | null {
  return clipProblem(clip.start, clip.end) === null ? clip : null;
}

// The clip with its start dragged or nudged to t: held at least MIN_CLIP_S before the end, as a
// handle cannot pass the other. null when the end leaves no room for any clip.
export function clipWithStart(t: number, clip: Clip, length: number | null): Clip | null {
  const end = clip.end ?? length;
  let start = Math.max(0, t);
  if (end !== null) {
    if (end < MIN_CLIP_S) return null;
    start = Math.min(start, latestClipStart(end));
  }
  return accepted(tidyClip(start, clip.end, length));
}

// The clip with its end dragged or nudged to t: held at least MIN_CLIP_S after the start and within
// the video. null when the start leaves no room.
export function clipWithEnd(t: number, clip: Clip, length: number | null): Clip | null {
  const start = clip.start ?? 0;
  let end = length !== null ? Math.min(t, length) : t;
  end = Math.max(end, earliestClipEnd(start));
  if (length !== null && end > length) return null;
  return accepted(tidyClip(clip.start, end, length));
}

// Set start (the I key) at the playhead: a start at or after the end lets the end go, so the clip
// runs to the end of the video, rather than moving the start somewhere the author did not ask for.
export function setStartAt(t: number, clip: Clip, length: number | null): Clip | null {
  const end = clip.end !== null && clip.end - t < MIN_CLIP_S ? null : clip.end;
  return clipWithStart(t, { start: clip.start, end }, length);
}

// Set end (the O key) at the playhead: an end at or before the start lets the start go.
export function setEndAt(t: number, clip: Clip, length: number | null): Clip | null {
  const start = clip.start !== null && t - clip.start < MIN_CLIP_S ? null : clip.start;
  return clipWithEnd(t, { start, end: clip.end }, length);
}

// A clip time with tenths, as the clip editor shows it: "0:00.0", "1:05.3", "1:02:03.4".
export function clipTime(seconds: number): string {
  const tenths = Math.round((Number.isFinite(seconds) && seconds > 0 ? seconds : 0) * 10);
  const whole = Math.floor(tenths / 10);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = String(whole % 60).padStart(2, "0");
  const clock = h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  return `${clock}.${tenths % 10}`;
}

// What the Start and End fields hold: seconds with one decimal at most ("12.3", "65"), "" for an
// open end.
export function clipFieldText(value: number | null): string {
  return value === null ? "" : String(Math.round(value * 10) / 10);
}

// A time to one decimal: where a handle dragged with a pointer lands.
export function roundTenth(seconds: number): number {
  return Math.round(seconds * 10) / 10;
}

// What the Start or End field's text makes of the clip, or why it is refused (the field says so and
// keeps the text). Empty: an open end.
export function clipFromField(
  which: "start" | "end",
  text: string,
  clip: Clip,
  length: number | null,
): { clip: Clip } | { problem: string } {
  const value = parseSeconds(text);
  if (value === "invalid") return { problem: "Enter a time in seconds, such as 12.5 or 1:05." };
  let next: Clip;
  if (which === "start") {
    if (value === null) {
      next = tidyClip(null, clip.end, length);
    } else {
      const end = clip.end ?? length;
      if (length !== null && value >= length) return { problem: `The video is only ${clipTime(length)} long.` };
      if (end !== null && end - value < MIN_CLIP_S - TYPED_SLACK_S) {
        return { problem: `The start must be at least ${MIN_CLIP_S} s before the end (${clipTime(end)}).` };
      }
      next = tidyClip(end !== null ? Math.min(value, latestClipStart(end)) : value, clip.end, length);
    }
  } else if (value === null) {
    next = tidyClip(clip.start, null, length);
  } else {
    const start = clip.start ?? 0;
    if (length !== null && value > length) return { problem: `The video is only ${clipTime(length)} long.` };
    if (value - start < MIN_CLIP_S - TYPED_SLACK_S) {
      return { problem: `The end must be at least ${MIN_CLIP_S} s after the start (${clipTime(start)}).` };
    }
    next = tidyClip(clip.start, Math.max(value, earliestClipEnd(start)), length);
  }
  const problem = clipProblem(next.start, next.end);
  return problem === null ? { clip: next } : { problem };
}
