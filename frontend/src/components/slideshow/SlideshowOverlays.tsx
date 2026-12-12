import { useId } from "react";
import { Loader2, Play, RotateCcw } from "lucide-react";
import { PlaybackFlash } from "@/components/viewer/PlaybackFlash";
import type { Flash } from "@/components/viewer/usePlaybackFlash";
import VideoDecodeNotice from "@/components/viewer/VideoDecodeNotice";
import WebGLNotice from "@/components/viewer/WebGLNotice";
import { failureText, LOADING, PRESS_PLAY, type ShowState, type SlideFailure } from "@/lib/slideshow";
import type { SlideshowItem } from "@/types";

export interface SlideshowOverlaysProps {
  state: ShowState;
  // The item of the entry at state.index: a failure's words depend on what it is.
  item: SlideshowItem;
  // From usePlaybackFlash.
  flash: Flash | null;
  // The Play button of a show the browser would not start, and "Play again".
  onPlay(): void;
  onClose(): void;
}

const CARD_BUTTON =
  "flex min-h-9 items-center justify-center gap-2 rounded-md px-4 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-offset-2 focus-visible:ring-offset-black touch:min-h-11 touch:min-w-11";

// Why the slide cannot be shown. The viewers' own notices say it for a video the browser cannot
// decode and for a device without WebGL. They are made to lie over a whole viewer, so their outer
// box is put back into the flow here: what follows (the end card after a failed last entry) then
// sits under the notice and not on it.
function FailureNotice({ failure, item }: { failure: SlideFailure; item: SlideshowItem }) {
  if (failure === "decode" || failure === "webgl") {
    return (
      <div className="[&>div]:static [&>div]:p-0">
        {failure === "decode" ? <VideoDecodeNotice /> : <WebGLNotice failure="unavailable" />}
      </div>
    );
  }
  return (
    <p role="alert" className="max-w-sm rounded-lg bg-black/80 px-4 py-3 text-center text-sm">
      {failureText(failure, item)}
    </p>
  );
}

// What the player says over the slides: that it is loading, why a slide cannot be shown, that the
// browser wants a click before it plays, and that the show is over. Pointers pass through to the
// stage; only the buttons and the notices' own boxes take them.
export function SlideshowOverlays({ state, item, flash, onPlay, onClose }: SlideshowOverlaysProps) {
  const sentenceId = useId();
  const ended = state.phase === "ended";
  // A failed last entry keeps its notice once the show has ended on it.
  const failure = state.phase === "failed" || ended ? state.failure : null;
  const waiting = state.phase === "loading" || state.buffering;
  const blocked = state.paused === "blocked" && !ended;

  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 p-4 text-white">
      {failure && <FailureNotice failure={failure} item={item} />}

      {waiting && (
        // In the DOM at once, for assistive technology; on screen only after a moment, so a slide
        // that is ready within it never flashes a spinner.
        <div
          role="status"
          className="flex animate-[slideshow-appear_0.2s_0.4s_both] items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-sm"
        >
          <Loader2 className="h-5 w-5 motion-safe:animate-spin" aria-hidden="true" />
          {LOADING}
        </div>
      )}

      {blocked && (
        <div className="flex max-w-xs flex-col items-center gap-3 text-center">
          <button
            type="button"
            aria-label="Play"
            aria-describedby={sentenceId}
            onClick={onPlay}
            className="pointer-events-auto flex h-20 w-20 items-center justify-center rounded-full bg-black/60 ring-1 ring-white/40 hover:bg-black/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {/* A triangle looks centred a little right of its box's centre. */}
            <Play className="h-10 w-10 translate-x-0.5" fill="currentColor" aria-hidden="true" />
          </button>
          <p id={sentenceId} className="rounded-lg bg-black/70 px-3 py-2 text-sm">
            {PRESS_PLAY}
          </p>
        </div>
      )}

      {ended && (
        <div className="pointer-events-auto flex flex-wrap items-center justify-center gap-2 rounded-xl bg-black/75 p-3 shadow-2xl ring-1 ring-white/20 backdrop-blur-sm">
          <button type="button" onClick={onPlay} className={`${CARD_BUTTON} bg-white text-black hover:bg-white/90`}>
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            Play again
          </button>
          <button type="button" onClick={onClose} className={`${CARD_BUTTON} bg-white/15 hover:bg-white/25`}>
            Close
          </button>
        </div>
      )}

      <PlaybackFlash flash={flash} />
    </div>
  );
}
