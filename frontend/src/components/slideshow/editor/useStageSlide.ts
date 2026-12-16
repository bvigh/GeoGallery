import { useEffect, useState, type MutableRefObject, type RefObject } from "react";
import type { Prepared } from "@/components/slideshow/contracts";
import { createSlide } from "@/components/slideshow/slides";
import type { SphereFailure } from "@/components/viewer/WebGLNotice";
import { frameDelta, GALLERY_SETTINGS } from "@/lib/slideshow";
import type { SlideshowEntry } from "@/types";
import type { StageClock, StagePath, StageSlide } from "./pathStage";

// What useStageSlide tells the stage on each render.
export interface StageSlideState {
  // Why there is no picture to frame: "unavailable" when the browser gives no WebGL context for a
  // 360° entry, "lost" once it took the context away, either kept until a slide is made again;
  // else null.
  failure: SphereFailure | null;
  // A slide is on the stage, and handleRef holds it. The slide is made in an effect after the
  // render, and a ref that changes renders nothing: this is what renders the stage again once the
  // slide is there.
  made: boolean;
}

// Draws the active entry on the editor's stage with the player's own slide (slides.ts), so the
// stage shows it as the show will, by the same code: a flat photo or video moved by a CSS
// transform, a 360° one on a sphere the author can drag. The slide follows what pathRef holds,
// read on every frame: the entry's own path, else a 360° video's own keyframes, else the default
// view (the whole picture, or the item's default view). Nothing moves it by itself: the slide is
// made as for reduced motion, which leaves out only the automatic zoom and turn (slideMotion). A
// new path is given to the same slide, so a 360° entry keeps its WebGL context and its texture.
//
// A view the author moved to (a look: a drag on the sphere, or the frame's gestures and keys
// through handleRef) holds while the clock stands still, as in a paused show, and goes back to the
// path once the clock runs (endLook, as the show resumes: a 360° view blends back over a second, a
// flat one goes back at once). A seek while it stands still (the timeline, a clip handle, a
// photo's playhead) puts the view on the path at the new time at once, so a paused stage shows
// what the show plays there. While the clock runs a seek leaves a 360° look's hold as it is, to
// run out as in the show. A new path ends a look too, and so does snap(), which the stage's goTo
// calls after a store and on a jump to a keyframe.
//
// The slide is made once `prepared` is there, on stageRef's element: an empty, positioned element
// the hook owns the children of. It is drawn on every animation frame while it lives, paused or
// not, so it follows a look, a new path and a resized stage at once. It is disposed, with a 360°
// entry's WebGL context, when `prepared` or `entry` changes and when the caller unmounts, which is
// also how a hidden stage gives its context up. The media stays the caller's: the slide never
// plays, pauses or frees it.
export function useStageSlide(
  stageRef: RefObject<HTMLElement | null>,
  prepared: Prepared | null,
  // Read when the slide is made: the caller keeps one object while what the slide reads of it
  // (the item's type and default view) stays as it is. Its motion is never drawn: the slide takes
  // pathRef's path before its first frame.
  entry: SlideshowEntry,
  // What the slide follows, compared by identity on every frame (StagePath).
  pathRef: MutableRefObject<StagePath>,
  clockRef: MutableRefObject<StageClock>,
  // The slide's handle while it lives, null otherwise. Only the hook writes it.
  handleRef: MutableRefObject<StageSlide | null>,
): StageSlideState {
  const [failure, setFailure] = useState<SphereFailure | null>(null);
  const [made, setMade] = useState(false);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || prepared === null) return;
    const slide = createSlide(stage, prepared, {
      index: 0,
      count: 1,
      entry,
      settings: GALLERY_SETTINGS,
      reducedMotion: true,
      durationMs: null,
    });
    if (slide === "webgl") {
      handleRef.current = null;
      setMade(false);
      setFailure("unavailable");
      return;
    }
    setFailure(null);
    // The frame names the picture: the layer's own name, "1 of 1", would only be noise in it.
    slide.layer.setAttribute("aria-hidden", "true");

    // The path the slide follows, as the ref held it when the slide took it. Compared by identity:
    // the stage writes a new object of the same two into the ref on every render, which changes
    // nothing here and ends no look.
    let lastPath: StagePath["path"] = null;
    let lastOwn: StagePath["own"] = null;
    const follow = (next: StagePath) => {
      slide.edit?.setPath(next.path, next.own);
      lastPath = next.path;
      lastOwn = next.own;
    };
    // Another path in the ref: undo, redo, a store, the slideshow loaded again after another tab's
    // save, or a 360° video's own keyframes once they are in.
    const catchUp = () => {
      const next = pathRef.current;
      if (next.path !== lastPath || next.own !== lastOwn) follow(next);
    };
    follow(pathRef.current);

    let alive = true;
    let raf = 0;
    let last: number | null = null;
    let wasPlaying = clockRef.current.playing();
    let lastTime = clockRef.current.time();

    const handle: StageSlide = {
      // A handle kept past its slide gives no view and moves nothing.
      view: () => (alive ? (slide.edit?.view() ?? null) : null),
      look(view) {
        if (alive) slide.edit?.look(view);
      },
      snap(t, path) {
        // Where the frames read it, so the next one does not take it back.
        if (path) pathRef.current = path;
        if (!alive) return;
        // The path given, or one a render wrote that no frame has taken yet, is drawn at once.
        catchUp();
        slide.edit?.release();
        // As goTo leaves the clock: at t, standing still. The next frame measures a seek or a start
        // from here.
        lastTime = t;
        wasPlaying = false;
        slide.frame(t, 0);
      },
    };

    // No frame, no handle and no slide from here on.
    const end = () => {
      alive = false;
      cancelAnimationFrame(raf);
      if (handleRef.current === handle) handleRef.current = null;
      slide.dispose();
    };

    const tick = (now: number) => {
      if (slide.failure() !== null) {
        end();
        setMade(false);
        setFailure("lost");
        return;
      }
      raf = requestAnimationFrame(tick);
      const dt = frameDelta(now, last);
      last = now;
      catchUp();
      const clock = clockRef.current;
      const playing = clock.playing();
      const time = clock.time();
      // As the show resumes: a view the author moved to while the clock stood still goes back to
      // its path from here.
      if (playing && !wasPlaying) slide.endLook();
      // Stood still on this frame and the last, and the time moved: a seek. The view goes onto the
      // path at the new time at once, with no blend. The frame that finds the clock just stopped or
      // just started finds its time moved by the playing too, which is no seek: a look holds
      // through a pause, and blends back from a start.
      if (!playing && !wasPlaying && time !== lastTime) slide.edit?.release();
      wasPlaying = playing;
      lastTime = time;
      // Only playing time runs out a hold, as the show's does.
      slide.frame(time, playing ? dt : 0);
    };

    // Drawn now rather than on the next animation frame, so the stage never shows an empty frame.
    slide.frame(lastTime, 0);
    handleRef.current = handle;
    setMade(true);
    raf = requestAnimationFrame(tick);

    return () => {
      end();
      setMade(false);
    };
  }, [stageRef, prepared, entry, pathRef, clockRef, handleRef]);

  return { failure, made };
}
