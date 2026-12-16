import { useId, useLayoutEffect, useRef } from "react";
import { entryPathOf } from "@/lib/pathEdit";
import { isVideo, slideKind } from "@/lib/slideshow";
import type { EditorEntry } from "@/lib/slideshowEdit";
import type { CameraPath, SlideshowSettings } from "@/types";
import { CONTROL_BUTTON } from "./controls";
import {
  activeEntryNote,
  CLEAR_PATH,
  deleteLabel,
  goToLabel,
  KEYFRAMES_HEADING,
  keyframeTimes,
  NO_OWN_PATH,
  OUTSIDE_CLIP,
  OWN_PATH,
  OWN_PATH_HINT,
  ownGoToLabel,
  PATH_HOWTO,
  pathSummary,
  updateLabel,
} from "./editorText";
import {
  clearPath,
  copyOwnKeyframes,
  deleteKeyframe,
  goToKeyframe,
  itemKeyframesOf,
  ownCopy,
  photoSecondsOf,
  spanOf,
  stageRefusal,
  updateKeyframe,
  videoKeyframesOf,
  type PathActionContext,
} from "./pathActions";
import type { ItemKeyframes, PathStage } from "./pathStage";

// The section's own words, beside editorText's: the rows' buttons (each named in full by its
// aria-label, which begins with these), Try again, and the read-only list's name.
const GO_TO = "Go to";
const UPDATE = "Update";
const DELETE = "Delete";
const TRY_AGAIN = "Try again";
const VIDEO_KEYFRAMES = "The video's keyframes";

// A reason or a hint under the button it describes.
const NOTE = "text-xs text-muted-foreground";

// Where the focus goes after an action, in the commit that brings the path it sent.
type FocusTarget = { to: "heading" } | { to: "delete"; index: number } | { to: "goto"; index: number };
const HEADING: FocusTarget = { to: "heading" };

// After the Delete of the keyframe at `index`: the next row's Delete, which takes this one's place;
// after the last row the row before; after the only one, the heading.
function afterDelete(index: number): (next: CameraPath | null) => FocusTarget {
  return (next) => (next === null ? HEADING : { to: "delete", index: Math.min(index, next.length - 1) });
}

export interface CameraPathSectionProps {
  // The active entry: the one on the stage.
  entry: EditorEntry;
  // Its place in the show, from 1.
  position: number;
  // The selection is not exactly this entry: the section says which entry it is about.
  showsNote: boolean;
  settings: SlideshowSettings;
  // This entry's stage only: the editor passes null for another's.
  stage: PathStage | null;
  itemKeyframes: ItemKeyframes;
  onMotion: (key: string, motion: CameraPath | null) => void;
  announce: (text: string) => void;
}

// The panel's Keyframes section (#104; docs/slideshow.md, Step 3): the camera path of the entry on
// the stage, whatever else is selected. What the entry plays, then its own path's keyframes, each
// with its time, Go to, Update to the view on the stage and Delete, and Clear path. A 360° video
// without a path of its own lists the video's keyframes it follows, read-only, and offers Own path
// for this entry, which copies those within the clip into the entry. The stores are under the
// stage (PathControls); both act through pathActions. A control that cannot act stays focusable
// (aria-disabled), with why under it. The focus never falls to <body>: an action that takes away
// the focused control sends the focus where the author goes on from, and any other change that
// does (an undo, a redo, another entry) sends it to the heading.
export function CameraPathSection({
  entry,
  position,
  showsNote,
  settings,
  stage,
  itemKeyframes,
  onMotion,
  announce,
}: CameraPathSectionProps) {
  const headingId = useId();
  const baseId = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Whether the focus is in the section, as its focus and blur events tell. React delivers no blur
  // for an element it removes, so after a commit that took the focused control away this still says
  // so, while the document's focus has fallen to <body>.
  const focusInside = useRef(false);
  // Where the focus goes after an action, for the commit that follows it only.
  const focusWish = useRef<{ key: string; motion: CameraPath | null; target: FocusTarget } | null>(null);

  const state = { entry, settings, stage, itemKeyframes };
  const type = entry.item.media_type;
  const video = isVideo(type);
  const path = entryPathOf(type, entry.motion);
  const item = itemKeyframesOf(state);
  const videoKeyframes = videoKeyframesOf(state);
  const copy = ownCopy(state);
  const copyRefusal = copy !== null && "refusal" in copy ? copy.refusal : null;
  // Go to and Update need the stage's view and playhead; Delete and Clear path do not.
  const blocked = stageRefusal(state);
  const span = spanOf(state);
  const photoSeconds = photoSecondsOf(entry, settings);
  // A video's keyframe at a time the clip never plays. A photo's path spans its whole slide.
  const outside = (t: number) => video && (t < span.start || t > span.end);
  const followsVideo = slideKind(type) === "sphere" && video && path === null;
  const failed = followsVideo && item.status === "failed" ? item : null;
  // How a path is made, while a store would start one from nothing: a 360° video whose keyframes
  // are loading, failed or there says so in its own sentence, list and Own path for this entry.
  const saysVideo = followsVideo && (item.status === "loading" || item.status === "failed" || videoKeyframes !== null);
  const howTo = path === null && !saysVideo;
  const times = path ? keyframeTimes(path.map((k) => k.t), video, photoSeconds) : [];
  const videoTimes = videoKeyframes ? keyframeTimes(videoKeyframes.map((k) => k.time), true, photoSeconds) : [];
  const ownHintId = `${baseId}-own-hint`;
  const ownReasonId = `${baseId}-own-reason`;
  const clearReasonId = `${baseId}-clear-reason`;

  useLayoutEffect(() => {
    const wish = focusWish.current;
    focusWish.current = null;
    const section = sectionRef.current;
    // Only where the focus is in the section, or was on a control this commit took away.
    if (!section || !focusInside.current) return;
    // The action's target once the entry has the path the action sent: setMotion stores the very
    // array, so a change the reducer refused moves nothing.
    let el: HTMLElement | null = null;
    if (wish && wish.key === entry.key && wish.motion === entry.motion) {
      el =
        wish.target.to === "heading"
          ? headingRef.current
          : section.querySelector<HTMLElement>(`[data-keyframe-${wish.target.to}="${wish.target.index}"]`);
    }
    if (!el && !section.contains(document.activeElement)) el = headingRef.current;
    if (el && el !== document.activeElement) el.focus();
  });

  // An action's context, with where the focus goes once its path is in.
  function withFocus(target: (motion: CameraPath | null) => FocusTarget): PathActionContext {
    return {
      ...state,
      announce,
      onMotion: (key, motion) => {
        focusWish.current = { key, motion, target: target(motion) };
        onMotion(key, motion);
      },
    };
  }

  return (
    <section
      ref={sectionRef}
      aria-labelledby={headingId}
      className="space-y-2 border-t pt-3"
      onFocusCapture={() => {
        focusInside.current = true;
      }}
      onBlurCapture={(e) => {
        focusInside.current = e.currentTarget.contains(e.relatedTarget as Node | null);
      }}
    >
      <h4 ref={headingRef} id={headingId} tabIndex={-1} className="text-sm font-semibold">
        {KEYFRAMES_HEADING}
      </h4>
      {showsNote && <p className={NOTE}>{activeEntryNote(position)}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm">{pathSummary(entry, path?.length ?? null, settings, item)}</p>
        {failed && (
          <button type="button" className={CONTROL_BUTTON} onClick={() => failed.retry()}>
            {TRY_AGAIN}
          </button>
        )}
      </div>
      {howTo && <p className={NOTE}>{PATH_HOWTO}</p>}

      {path && (
        <ol aria-label={KEYFRAMES_HEADING} className="space-y-2">
          {times.map((time, i) => {
            const t = path[i].t;
            const reasonId = `${baseId}-k${i}`;
            const refused = blocked !== null;
            return (
              <li key={i} className="space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-16 tabular-nums">{time}</span>
                  {outside(t) && <span className={NOTE}>{OUTSIDE_CLIP}</span>}
                  <button
                    type="button"
                    className={CONTROL_BUTTON}
                    data-keyframe-goto={i}
                    aria-label={goToLabel(i + 1, times.length, time, outside(t))}
                    aria-disabled={refused || undefined}
                    aria-describedby={refused ? reasonId : undefined}
                    onClick={() => goToKeyframe(t, state)}
                  >
                    {GO_TO}
                  </button>
                  <button
                    type="button"
                    className={CONTROL_BUTTON}
                    aria-label={updateLabel(i + 1, times.length, outside(t))}
                    aria-disabled={refused || undefined}
                    aria-describedby={refused ? reasonId : undefined}
                    onClick={() => updateKeyframe(i, { ...state, onMotion, announce })}
                  >
                    {UPDATE}
                  </button>
                  <button
                    type="button"
                    className={CONTROL_BUTTON}
                    data-keyframe-delete={i}
                    aria-label={deleteLabel(i + 1, times.length, time, outside(t))}
                    onClick={() => deleteKeyframe(i, withFocus(afterDelete(i)))}
                  >
                    {DELETE}
                  </button>
                </div>
                {refused && (
                  <p id={reasonId} className={NOTE}>
                    {blocked}
                  </p>
                )}
              </li>
            );
          })}
        </ol>
      )}

      {videoKeyframes && (
        <>
          <ol aria-label={VIDEO_KEYFRAMES} className="space-y-2">
            {videoTimes.map((time, i) => {
              const t = videoKeyframes[i].time;
              const reasonId = `${baseId}-v${i}`;
              const refused = blocked !== null;
              return (
                <li key={i} className="space-y-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="min-w-16 tabular-nums">{time}</span>
                    {outside(t) && <span className={NOTE}>{OUTSIDE_CLIP}</span>}
                    <button
                      type="button"
                      className={CONTROL_BUTTON}
                      aria-label={ownGoToLabel(i + 1, videoTimes.length, time, outside(t))}
                      aria-disabled={refused || undefined}
                      aria-describedby={refused ? reasonId : undefined}
                      onClick={() => goToKeyframe(t, state)}
                    >
                      {GO_TO}
                    </button>
                  </div>
                  {refused && (
                    <p id={reasonId} className={NOTE}>
                      {blocked}
                    </p>
                  )}
                </li>
              );
            })}
          </ol>
          <div className="space-y-1">
            <button
              type="button"
              className={CONTROL_BUTTON}
              aria-disabled={copyRefusal !== null || undefined}
              aria-describedby={copyRefusal !== null ? `${ownHintId} ${ownReasonId}` : ownHintId}
              // The copy's first keyframe, where the author goes on to change it.
              onClick={() => copyOwnKeyframes(withFocus(() => ({ to: "goto", index: 0 })))}
            >
              {OWN_PATH}
            </button>
            <p id={ownHintId} className={NOTE}>
              {OWN_PATH_HINT}
            </p>
            {copyRefusal !== null && (
              <p id={ownReasonId} className={NOTE}>
                {copyRefusal}
              </p>
            )}
          </div>
        </>
      )}

      <div className="space-y-1">
        <button
          type="button"
          className={CONTROL_BUTTON}
          aria-disabled={path === null || undefined}
          aria-describedby={path === null ? clearReasonId : undefined}
          onClick={() => clearPath(withFocus(() => HEADING))}
        >
          {CLEAR_PATH}
        </button>
        {path === null && (
          <p id={clearReasonId} className={NOTE}>
            {NO_OWN_PATH}
          </p>
        )}
      </div>
    </section>
  );
}
