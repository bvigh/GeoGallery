import { useReducer, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Pause, Play, Scissors, X } from "lucide-react";
import {
  clipFieldText,
  clipFromField,
  clipTime,
  clipWithEnd,
  clipWithStart,
  playedClip,
  roundTenth,
  type Clip,
} from "./clip";
import { CommitField } from "./CommitField";
import { CONTROL_BUTTON } from "./controls";

export interface ClipEditorProps {
  // The entry's clip as stored (null: an open end), and the video's length (null while not known).
  clip: Clip;
  length: number | null;
  // Where the video is, and whether it plays.
  time: number;
  playing: boolean;
  // Where the video is at this moment, when the stage can say: the playhead's arrows step from it.
  // `time` is the last timeupdate's, which a playing video sends about four times a second, so a
  // step from it could land a quarter of a second behind the picture.
  currentTime?: () => number;
  onSeek: (seconds: number) => void;
  onTogglePlay: () => void;
  // Plays from the clip's start and pauses at its end.
  onPlayClip: () => void;
  // Set start and Set end at the playhead (the I and O keys do the same).
  onSetStart: () => void;
  onSetEnd: () => void;
  // A new clip. coalesce: a run of changes with the same string is one undo step (a drag).
  onChange: (clip: Clip, coalesce?: string) => void;
}

// Numbers each drag of a handle for its coalesce string, so each drag is one undo step of its own:
// two drags of a handle are two. Kept outside the component because the clip editor is mounted
// again whenever the editor's stage is (the player opening hides it), while the editor's state
// keeps the last edit's coalesce string: a count that started again would give the first drag
// after it the string of a drag before it, and undo would take both back at once.
let dragSerial = 0;

// The clip of a video entry (docs/slideshow.md, Step 2, "Video clip"): the whole video's timeline
// with the clip as a range between two handles, the playhead, the video's own buttons, and the
// start and end as fields. Without a clip the entry plays the whole video. A pointer scrubs the
// timeline, and the playhead is a slider of its own, so a keyboard user too can put the video at
// the time a camera path's keyframe is stored at (#104). Space and M are the editor's: it hands
// them to listenVideoKeys, the one place every player takes them. It leaves Space on a slider to
// the slider, though, so the playhead takes Space itself and plays or pauses.
export function ClipEditor({
  clip,
  length,
  time,
  playing,
  currentTime,
  onSeek,
  onTogglePlay,
  onPlayClip,
  onSetStart,
  onSetEnd,
  onChange,
}: ClipEditorProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<{ which: "start" | "end"; pointerId: number; coalesce: string } | null>(null);
  // The pointer scrubbing the timeline: the video follows it while it is down.
  const scrubbing = useRef<number | null>(null);
  const played = playedClip(clip, length);
  const hasClip = clip.start !== null || clip.end !== null;
  // The playhead within the timeline, as the line is drawn. A time that is not finite reads as 0,
  // as clipTime shows it beside the buttons: the slider never says NaN, and no key seeks to it.
  const now = length !== null && Number.isFinite(time) ? Math.min(Math.max(time, 0), length) : 0;
  // What the playhead's slider says: the video's time, but while the video plays the time it said
  // last, at a seek of the clip editor's own (the slider's keys, the timeline, a handle) or as the
  // slider took the focus. A playing video's time changes about four times a second, and a screen
  // reader reads out every change of the focused slider's value, over the video's sound. The line
  // follows the video all the same.
  const spoken = useRef(now);
  if (!playing) spoken.current = now;
  const [, sayNow] = useReducer((n: number) => n + 1, 0);

  // A seek of the clip editor's own: the slider says where it went, playing or not.
  function seek(t: number) {
    spoken.current = length !== null ? Math.min(Math.max(t, 0), length) : t;
    onSeek(t);
  }

  // The time under clientX on the timeline.
  function timeAt(clientX: number): number | null {
    const track = trackRef.current;
    if (!track || length === null) return null;
    const rect = track.getBoundingClientRect();
    if (!(rect.width > 0)) return null;
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return fraction * length;
  }

  function moveHandle(which: "start" | "end", t: number, coalesce: string) {
    const next = which === "start" ? clipWithStart(t, clip, length) : clipWithEnd(t, clip, length);
    if (!next) return;
    onChange(next, coalesce);
    // The picture follows the handle, so the author sees where the clip starts or ends.
    seek(playedClip(next, length)[which] ?? t);
  }

  // A press on the timeline seeks there, and the video follows the pointer until it lets go.
  function onTrackDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const t = timeAt(e.clientX);
    if (t === null) return;
    seek(t);
    scrubbing.current = e.pointerId;
    // The rest of the scrub comes here, wherever the pointer goes.
    e.currentTarget.setPointerCapture?.(e.pointerId);
  }

  function onTrackMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbing.current !== e.pointerId) return;
    // A mouse that moves with no button held let go where the timeline did not hear it: the scrub
    // ends, rather than the video following the mouse over the timeline.
    if (e.pointerType === "mouse" && e.buttons === 0) {
      scrubbing.current = null;
      return;
    }
    const t = timeAt(e.clientX);
    if (t !== null) seek(t);
  }

  function onTrackUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbing.current !== e.pointerId) return;
    scrubbing.current = null;
    const t = timeAt(e.clientX);
    if (t !== null) seek(t);
  }

  // The browser took the pointer (a gesture of its own, a touch it cancelled): the video stays
  // where the scrub had put it.
  function onTrackCancel(e: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbing.current === e.pointerId) scrubbing.current = null;
  }

  function onHandleDown(which: "start" | "end", e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    // Not a seek of the track under it.
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    // A scrub whose release the timeline never heard ends here: this drag's moves bubble up to the
    // track, which would otherwise seek the video past where the handle stops.
    scrubbing.current = null;
    dragSerial += 1;
    dragging.current = { which, pointerId: e.pointerId, coalesce: `clip-${which}-drag-${dragSerial}` };
  }

  function onHandleMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragging.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const t = timeAt(e.clientX);
    if (t !== null) moveHandle(drag.which, roundTenth(t), drag.coalesce);
  }

  function onHandleUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (dragging.current?.pointerId === e.pointerId) dragging.current = null;
  }

  // Arrows nudge a handle by 0.1 s, with Shift by 1 s; Home and End take it to the ends. The nudges
  // of a handle are one undo step until something else is done.
  function onHandleKey(which: "start" | "end", e: KeyboardEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const current = which === "start" ? played.start : played.end;
    if (current === null || length === null) return;
    const step = e.shiftKey ? 1 : 0.1;
    let t: number;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") t = current - step;
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") t = current + step;
    else if (e.key === "Home") t = 0;
    else if (e.key === "End") t = length;
    else return;
    e.preventDefault();
    moveHandle(which, roundTenth(t), `clip-${which}-keys`);
  }

  // The playhead's keys, as a handle's: the arrows move it by a tenth within the video, onto a
  // tenth as a handle lands (so the time on screen is the one I, O and a keyframe store), with
  // Shift by a second; Home and End take it to the ends of the clip as it plays, the video's own
  // without a clip. Space plays and pauses: the editor's listener leaves Space on a slider alone.
  function onPlayheadKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey || e.altKey || length === null) return;
    if (e.key === " ") {
      e.preventDefault();
      // A held key repeats, and each repeat would toggle again.
      if (!e.repeat) onTogglePlay();
      return;
    }
    const step = e.shiftKey ? 1 : 0.1;
    // From where the video is now, read at the press: while it plays the render's time is behind.
    const live = currentTime?.();
    const from = live !== undefined && Number.isFinite(live) ? Math.min(Math.max(live, 0), length) : now;
    let t: number;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") t = roundTenth(from - step);
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") t = roundTenth(from + step);
    else if (e.key === "Home") t = played.start;
    else if (e.key === "End") t = played.end ?? length;
    else return;
    e.preventDefault();
    seek(Math.min(Math.max(t, 0), length));
  }

  const percent = (t: number) => (length ? `${(Math.min(Math.max(t, 0), length) / length) * 100}%` : "0%");

  // A group named Clip, so that its Set start and Set end are told from the camera path's Set start
  // view and Set end view by the groups' names. No heading: the stage's column is short on a phone.
  return (
    <div role="group" aria-label="Clip" className="space-y-2 p-2 text-sm">
      {length !== null ? (
        <div
          ref={trackRef}
          data-clip-track=""
          className="relative h-8 touch-none select-none touch:h-11"
          onPointerDown={onTrackDown}
          onPointerMove={onTrackMove}
          onPointerUp={onTrackUp}
          onPointerCancel={onTrackCancel}
        >
          <div aria-hidden="true" className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted-foreground/30" />
          <div
            aria-hidden="true"
            data-clip-range=""
            className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary"
            style={{ left: percent(played.start), width: `calc(${percent(played.end ?? length)} - ${percent(played.start)})` }}
          />
          {/* The playhead: the line, in a box wider than its 2 px so that the focus ring shows round
              it, above the handles while it has the focus. The pointer goes through it to the
              track, which seeks; the keys are its own. Before the handles, so Tab reaches it
              first. */}
          <div
            role="slider"
            tabIndex={0}
            aria-label="Playhead"
            aria-orientation="horizontal"
            aria-valuemin={0}
            aria-valuemax={Math.round(length * 10) / 10}
            aria-valuenow={Math.round(spoken.current * 10) / 10}
            aria-valuetext={clipTime(spoken.current)}
            data-playhead=""
            onKeyDown={onPlayheadKey}
            onFocus={() => {
              // Tabbed to while the video plays: it says where the video is now, once.
              if (playing && spoken.current !== now) {
                spoken.current = now;
                sayNow();
              }
            }}
            className="pointer-events-none absolute inset-y-0 w-3 -translate-x-1/2 rounded-sm outline-none focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-primary"
            style={{ left: percent(now) }}
          >
            <span aria-hidden="true" className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-foreground" />
          </div>
          {(["start", "end"] as const).map((which) => {
            const value = which === "start" ? played.start : (played.end ?? length);
            return (
              <div
                key={which}
                role="slider"
                tabIndex={0}
                aria-label={which === "start" ? "Clip start" : "Clip end"}
                aria-orientation="horizontal"
                aria-valuemin={0}
                aria-valuemax={Math.round(length * 10) / 10}
                aria-valuenow={Math.round(value * 10) / 10}
                aria-valuetext={clipTime(value)}
                onPointerDown={(e) => onHandleDown(which, e)}
                onPointerMove={onHandleMove}
                onPointerUp={onHandleUp}
                onPointerCancel={onHandleUp}
                onKeyDown={(e) => onHandleKey(which, e)}
                className="absolute inset-y-0 flex w-5 -translate-x-1/2 cursor-ew-resize items-center justify-center rounded outline-none focus-visible:ring-2 focus-visible:ring-primary touch:w-11"
                style={{ left: percent(value) }}
              >
                <span aria-hidden="true" className="h-full w-2 rounded-sm border border-background bg-primary" />
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-muted-foreground">The video's length is not known yet: the timeline shows once it has loaded.</p>
      )}

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <button type="button" className={CONTROL_BUTTON} onClick={onTogglePlay} aria-label={playing ? "Pause video" : "Play video"}>
          {playing ? <Pause className="h-4 w-4" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
        </button>
        <span className="tabular-nums" data-clip-time="">
          {clipTime(time)}
          {length !== null && <span className="text-muted-foreground"> / {clipTime(length)}</span>}
        </span>
        <button type="button" className={CONTROL_BUTTON} onClick={onSetStart} title="Set start (I)" aria-keyshortcuts="I">
          Set start
        </button>
        <button type="button" className={CONTROL_BUTTON} onClick={onSetEnd} title="Set end (O)" aria-keyshortcuts="O">
          Set end
        </button>
        <button type="button" className={CONTROL_BUTTON} onClick={onPlayClip}>
          <Scissors className="h-4 w-4" aria-hidden="true" />
          Play clip
        </button>
        <button
          type="button"
          className={CONTROL_BUTTON}
          aria-disabled={!hasClip || undefined}
          onClick={() => {
            if (hasClip) onChange({ start: null, end: null });
          }}
        >
          <X className="h-4 w-4" aria-hidden="true" />
          Clear clip
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <CommitField
          label="Start (seconds)"
          value={clipFieldText(clip.start)}
          placeholder="0"
          onCommit={(text) => {
            const result = clipFromField("start", text, clip, length);
            if ("problem" in result) return result.problem;
            onChange(result.clip);
            return null;
          }}
        />
        <CommitField
          label="End (seconds)"
          value={clipFieldText(clip.end)}
          placeholder={length !== null ? clipFieldText(length) : "The end"}
          onCommit={(text) => {
            const result = clipFromField("end", text, clip, length);
            if ("problem" in result) return result.problem;
            onChange(result.clip);
            return null;
          }}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {hasClip
          ? `The slideshow plays ${clipTime(played.start)} to ${played.end !== null ? clipTime(played.end) : "the end"}.`
          : "The slideshow plays the whole video."}
      </p>
    </div>
  );
}
