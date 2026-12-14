import { useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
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

export interface ClipEditorProps {
  // The entry's clip as stored (null: an open end), and the video's length (null while not known).
  clip: Clip;
  length: number | null;
  // Where the video is, and whether it plays.
  time: number;
  playing: boolean;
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

const button =
  "inline-flex items-center justify-center gap-1 rounded-md border px-2 py-1 text-sm hover:bg-muted aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent touch:min-h-11 touch:min-w-11";

// The clip of a video entry (docs/slideshow.md, Step 2, "Video clip"): the whole video's timeline
// with the clip as a range between two handles, the playhead, the video's own buttons, and the
// start and end as fields. Without a clip the entry plays the whole video. Space and M are not
// taken here: the editor hands them to listenVideoKeys, the one place every player takes them.
export function ClipEditor({
  clip,
  length,
  time,
  playing,
  onSeek,
  onTogglePlay,
  onPlayClip,
  onSetStart,
  onSetEnd,
  onChange,
}: ClipEditorProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<{ which: "start" | "end"; pointerId: number; coalesce: string } | null>(null);
  const played = playedClip(clip, length);
  const hasClip = clip.start !== null || clip.end !== null;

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
    onSeek(playedClip(next, length)[which] ?? t);
  }

  function onTrackDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const t = timeAt(e.clientX);
    if (t !== null) onSeek(t);
  }

  function onHandleDown(which: "start" | "end", e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    // Not a seek of the track under it.
    e.stopPropagation();
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture?.(e.pointerId);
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

  const percent = (t: number) => (length ? `${(Math.min(Math.max(t, 0), length) / length) * 100}%` : "0%");

  return (
    <div className="space-y-2 p-2 text-sm">
      {length !== null ? (
        <div
          ref={trackRef}
          data-clip-track=""
          className="relative h-8 touch-none select-none touch:h-11"
          onPointerDown={onTrackDown}
        >
          <div aria-hidden="true" className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted-foreground/30" />
          <div
            aria-hidden="true"
            data-clip-range=""
            className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-primary"
            style={{ left: percent(played.start), width: `calc(${percent(played.end ?? length)} - ${percent(played.start)})` }}
          />
          <div
            aria-hidden="true"
            data-playhead=""
            className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground"
            style={{ left: percent(time) }}
          />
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
        <button type="button" className={button} onClick={onTogglePlay} aria-label={playing ? "Pause video" : "Play video"}>
          {playing ? <Pause className="h-4 w-4" aria-hidden="true" /> : <Play className="h-4 w-4" aria-hidden="true" />}
        </button>
        <span className="tabular-nums" data-clip-time="">
          {clipTime(time)}
          {length !== null && <span className="text-muted-foreground"> / {clipTime(length)}</span>}
        </span>
        <button type="button" className={button} onClick={onSetStart} title="Set start (I)" aria-keyshortcuts="I">
          Set start
        </button>
        <button type="button" className={button} onClick={onSetEnd} title="Set end (O)" aria-keyshortcuts="O">
          Set end
        </button>
        <button type="button" className={button} onClick={onPlayClip}>
          <Scissors className="h-4 w-4" aria-hidden="true" />
          Play clip
        </button>
        <button
          type="button"
          className={button}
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
