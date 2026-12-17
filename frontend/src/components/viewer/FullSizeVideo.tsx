import { forwardRef, useCallback, useState, type ComponentPropsWithoutRef } from "react";
import { useSubtitles } from "@/lib/subtitles";
import { useVideosStartMuted } from "@/lib/videoSound";
import { Subtitles } from "./Subtitles";

interface Props extends ComponentPropsWithoutRef<"video"> {
  // The item whose subtitles it shows; left out, it shows none, as in a Game round, where what is
  // said could give the place away.
  subtitlesOf?: string;
  // See Subtitles: where they are drawn (over the bottom of the positioned parent when left out), and
  // whether C changes them.
  subtitleSlot?: HTMLElement | null;
  subtitleKeys?: boolean;
  subtitleClassName?: string;
}

// The <video> of a full-size player without a sphere: a gallery's, the Map page's view, a Game
// round's and a challenge round's item full size. It starts muted or with sound as the user's
// setting says, read once as it mounts: were the setting to load or change while the video is
// open, React would set `muted` over what M or the player's own button chose. Hosts key it per
// item, so each one starts as the setting says.
//
// With sound, a browser that allows none yet (no click or key on the page since it loaded, as from
// a link) leaves an autoPlay video paused until its play button.
export const FullSizeVideo = forwardRef<HTMLVideoElement, Props>(function FullSizeVideo(
  { subtitlesOf, subtitleSlot, subtitleKeys, subtitleClassName, ...props },
  ref
) {
  const startMuted = useVideosStartMuted();
  const [muted] = useState(startMuted);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const subtitles = useSubtitles(subtitlesOf ?? null);
  const videoRef = useCallback(
    (el: HTMLVideoElement | null) => {
      setVideo(el);
      if (typeof ref === "function") ref(el);
      else if (ref) ref.current = el;
    },
    [ref]
  );
  return (
    <>
      <video ref={videoRef} {...props} muted={muted} />
      <Subtitles
        video={video}
        subtitles={subtitles}
        browserControls={props.controls}
        slot={subtitleSlot}
        keys={subtitleKeys}
        className={subtitleClassName}
      />
    </>
  );
});
