import { Fragment, useId, useRef } from "react";
import { wouldReplace, type StoreAt } from "@/lib/pathEdit";
import { isVideo, slideKind } from "@/lib/slideshow";
import type { EditorEntry } from "@/lib/slideshowEdit";
import type { CameraPath, SlideshowSettings } from "@/types";
import { CONTROL_BUTTON } from "./controls";
import {
  ADD_KEYFRAME,
  FLAT_FRAME_HINT,
  PATH_HEADING,
  PAUSE_TO_FRAME,
  PREVIEW_ON,
  REPLACE_KEYFRAME,
  SET_END_VIEW,
  SET_START_VIEW,
  SPHERE_FRAME_HINT,
} from "./editorText";
import { storeContext, storeRefusalFor, storeView } from "./pathActions";
import { PREVIEW_SHAPES, type ItemKeyframes, type PathStage, type PreviewShape } from "./pathStage";

export interface PathControlsProps {
  entry: EditorEntry;
  settings: SlideshowSettings;
  // This entry's stage, null while there is none.
  stage: PathStage | null;
  // A video playing, flat or 360°: the middle button's name and the refusals hold meanwhile. The
  // hint's words for a flat video playing come from it too.
  playing: boolean;
  // The playhead in path time, for the middle button's name: renders follow it.
  playhead: number;
  itemKeyframes: ItemKeyframes;
  shape: PreviewShape;
  onShape: (shape: PreviewShape) => void;
  // The hint line's id: the stage's frame is described by it.
  hintId: string;
  onMotion: (key: string, motion: CameraPath | null) => void;
  announce: (text: string) => void;
}

// The three stores, in the order of their buttons.
const STORES: readonly StoreAt[] = ["start", "playhead", "end"];

// The camera path's row under the stage's timeline (#104; docs/slideshow.md, Step 3): how to frame
// the picture, the three stores of the view on the stage, and the shape of screen the stage
// previews the entry on. Set start view and Set end view store the first and last keyframe of the
// entry's span (a photo's slide, a video's clip), and the middle button one at the playhead, named
// Replace keyframe while the playhead is on one. Gestures and keys on the stage only move the view:
// these buttons are what change the entry. A refused store stays a focusable button
// (aria-disabled), and the line under the buttons says why.
export function PathControls({
  entry,
  settings,
  stage,
  playing,
  playhead,
  itemKeyframes,
  shape,
  onShape,
  hintId,
  onMotion,
  announce,
}: PathControlsProps) {
  const headingId = useId();
  const reasonId = useId();
  const shapeName = useId();
  const state = { entry, settings, stage, itemKeyframes };
  // The playhead the middle button's name and the refusals are read at: the render's while the
  // video stands still, and the one it had when it started while it plays. Renders follow every
  // timeupdate, and a name that turned from Add keyframe to Replace keyframe and back as the
  // playhead passed a keyframe would be read out again on the focused button, and could change
  // under a pointer about to press it. A press still decides at the stage's time then (storeView),
  // and says why when that refuses it.
  const named = useRef(playhead);
  if (!playing) named.current = playhead;
  const refusals = STORES.map((at) => storeRefusalFor(at, state, named.current));
  // The line under the buttons: each reason once, in the order of the buttons, and a refused button
  // described by its own. The stage's block and the video's keyframes refuse all three alike, so in
  // practice it says one thing; a full path and a video's end not known yet are two.
  const reasons = [...new Set(refusals.filter((r): r is string => r !== null))];
  const middle = wouldReplace("playhead", storeContext(state, named.current)) ? REPLACE_KEYFRAME : ADD_KEYFRAME;
  const names = [SET_START_VIEW, middle, SET_END_VIEW];
  const type = entry.item.media_type;
  // A 360° view the author moved to holds while the video plays, as a drag in the show does.
  const hint =
    slideKind(type) === "sphere" ? SPHERE_FRAME_HINT : playing && isVideo(type) ? PAUSE_TO_FRAME : FLAT_FRAME_HINT;

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-2 p-2 text-sm">
      <h3 id={headingId} className="text-sm font-semibold">
        {PATH_HEADING}
      </h3>
      <p id={hintId} className="text-xs text-muted-foreground">
        {hint}
      </p>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {STORES.map((at, i) => {
          const refusal = refusals[i];
          const refused = refusal !== null;
          return (
            <button
              key={at}
              type="button"
              className={CONTROL_BUTTON}
              aria-disabled={refused || undefined}
              aria-describedby={refused ? `${reasonId}-${reasons.indexOf(refusal)}` : undefined}
              onClick={() => {
                // As the button says: the render's refusal stands, though the stage's playhead may
                // have moved on since.
                if (!refused) storeView(at, { ...state, onMotion, announce });
              }}
            >
              {names[i]}
            </button>
          );
        })}
      </div>
      {reasons.length > 0 && (
        <p id={reasonId} className="text-xs text-muted-foreground">
          {reasons.map((reason, i) => (
            <Fragment key={reason}>
              {i > 0 && " "}
              <span id={`${reasonId}-${i}`}>{reason}</span>
            </Fragment>
          ))}
        </p>
      )}
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">{PREVIEW_ON}</legend>
        <div className="flex flex-wrap gap-x-4">
          {PREVIEW_SHAPES.map((option) => (
            <label key={option.shape} className="flex items-center gap-2 text-sm touch:min-h-11 touch:min-w-11">
              <input
                type="radio"
                name={shapeName}
                checked={shape === option.shape}
                onChange={() => onShape(option.shape)}
                className="h-4 w-4"
              />
              {option.label}
            </label>
          ))}
        </div>
      </fieldset>
    </div>
  );
}
