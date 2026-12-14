import { useEffect, useState, type MutableRefObject, type RefObject } from "react";
import type { Prepared } from "@/components/slideshow/contracts";
import { createSlide } from "@/components/slideshow/slides";
import type { SphereFailure } from "@/components/viewer/WebGLNotice";
import { LOOK_BLEND_MS, LOOK_HOLD_MS } from "@/lib/cameraPath";
import { frameDelta, GALLERY_SETTINGS } from "@/lib/slideshow";
import type { SlideshowEntry } from "@/types";

// What the stage's sphere is put at on each frame. time: the path's time, the video's currentTime
// for a 360° video and 0 for a 360° photo, whose stage shows where its slide starts. playing:
// whether that time runs, which is the only time that counts down the hold after a drag, as the
// show's playing time does. A time that moves while it does not run is a seek.
export interface SphereClock {
  time(): number;
  playing(): boolean;
}

// A 360° photo on the stage: at the start of its slide, and never running.
export const STILL_CLOCK: SphereClock = { time: () => 0, playing: () => false };

// Draws a 360° entry on the editor's stage with the player's own slide (slides.ts), so the stage
// shows it as the show will: on a sphere, in the item's default view, along the entry's own path
// or a 360° video's own keyframes, and turned by a drag. Nothing turns it by itself: the slide is
// made as for reduced motion, which leaves out only the automatic turn (slideMotion).
//
// A view the author dragged to holds while the clock stands still, as in a paused show, and goes
// back to the path once it runs (endLook, as the show resumes). A seek while it stands still (the
// timeline, a clip handle) puts the view back on the path at the new time at once, so a paused
// stage shows what the show plays there, also after a tap paused the video (the sphere counts
// every pointer down as a look). While the clock runs a seek leaves a hold as it is, to run out
// as in the show.
//
// The slide is made once `prepared` is there, on `stage`: an empty, positioned element the hook
// owns the children of. It is drawn on every animation frame while it lives, paused or not, so it
// follows a drag and a resized stage at once. It is disposed, with its WebGL context, when
// `prepared` or `entry` changes and when the caller unmounts, which is also how a hidden stage
// gives its context up. The media stays the caller's: the slide never plays, pauses or frees it.
//
// Returns why there is no sphere: "unavailable" when the browser gives no WebGL context,
// "lost" once it took the context away (the slide is then disposed); else null.
export function useSphereSlide(
  stageRef: RefObject<HTMLElement | null>,
  prepared: Prepared | null,
  // Read when the slide is made: the caller keeps one object while what the slide reads of it
  // (the item's type and default view, the entry's path) stays as it is.
  entry: SlideshowEntry,
  clockRef: MutableRefObject<SphereClock>,
): SphereFailure | null {
  const [failure, setFailure] = useState<SphereFailure | null>(null);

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
      setFailure("unavailable");
      return;
    }
    setFailure(null);

    let raf = 0;
    let last: number | null = null;
    let wasPlaying = clockRef.current.playing();
    let lastTime = clockRef.current.time();
    // Drawn before the browser paints, so the stage never shows an empty sphere.
    slide.frame(lastTime, 0);

    const tick = (now: number) => {
      if (slide.failure() !== null) {
        setFailure("lost");
        slide.dispose();
        return;
      }
      raf = requestAnimationFrame(tick);
      const dt = frameDelta(now, last);
      last = now;
      const clock = clockRef.current;
      const playing = clock.playing();
      const time = clock.time();
      // As the show resumes: a view the author turned while the video stood still goes back to
      // its path from here.
      if (playing && !wasPlaying) slide.endLook();
      // Stood still on this frame and the last, and the time moved: a seek. A whole hold and
      // blend of look time runs a held look out in this one frame, onto the path at `time`.
      const seeked = !playing && !wasPlaying && time !== lastTime;
      wasPlaying = playing;
      lastTime = time;
      slide.frame(time, seeked ? LOOK_HOLD_MS + LOOK_BLEND_MS : playing ? dt : 0);
    };
    raf = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(raf);
      slide.dispose();
    };
  }, [stageRef, prepared, entry, clockRef]);

  return failure;
}
