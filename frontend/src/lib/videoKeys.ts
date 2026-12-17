import { useEffect, useRef, type RefObject, type SyntheticEvent } from "react";
import { keyBelongsToDialog } from "@/lib/dialogKeys";

// Space, M and C in the full-size video players: the gallery, the Map page's view, the Game round, a
// challenge round's item full size and Video360. The slideshow takes them the same way, for the
// show's own pause and mute.

// A key without an action stays with the page: C is the subtitles' alone (components/viewer/Subtitles),
// and only while the video has some.
export interface VideoKeyActions {
  togglePlayback?: () => void;
  toggleMute?: () => void;
  cycleSubtitles?: () => void;
}

// Keys go to a field being filled in. A range slider takes no text, so a seek bar that was just
// dragged keeps the shortcuts.
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) return target.type !== "range";
  return target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || target.isContentEditable;
}

// The action of a key, null for a key the player does not take.
function actionFor(e: KeyboardEvent, actions: VideoKeyActions): (() => void) | null {
  if (e.code === "Space") return actions.togglePlayback ?? null;
  if (e.key === "m" || e.key === "M") return actions.toggleMute ?? null;
  if (e.key === "c" || e.key === "C") return actions.cycleSubtitles ?? null;
  return null;
}

// Space plays or pauses, M mutes and C changes the subtitles, through whatever getActions returns.
// With null (no video on screen) the keys stay with the page. Returns the cleanup.
//
// A capture listener that also stops the event: with focus on a <video controls>, Chromium's own
// controls toggle on Space even after a bubble listener on window called preventDefault, so the
// two toggles cancelled out.
//
// The keyup of a Space taken here is cancelled too: Firefox clicks a focused button on the Space
// keyup even though the keydown was cancelled, which would toggle a second time (the player's own
// play button) or press whatever button has the focus.
export function listenVideoKeys(getActions: () => VideoKeyActions | null): () => void {
  // A Space keydown was taken, and its keyup is still to come.
  let spaceTaken = false;

  // What a key does that is the player's, null for one that stays with the page.
  function taken(e: KeyboardEvent): (() => void) | null {
    if (e.ctrlKey || e.metaKey || e.altKey) return null;
    if (isTyping(e.target) || keyBelongsToDialog(e)) return null;
    const actions = getActions();
    return actions && actionFor(e, actions);
  }

  function onKey(e: KeyboardEvent) {
    const space = e.code === "Space";
    const action = taken(e);
    if (!action) {
      // A new press that stays with the page: its keyup is the page's as well. Without this, a
      // keyup that never came (the window lost the focus with the key down) would cost a later
      // press, on a checkbox or a dialog's button, its keyup.
      if (space && !e.repeat) spaceTaken = false;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (space) spaceTaken = true;
    // A held key repeats, and each repeat would toggle again.
    if (!e.repeat) action();
  }

  // Only cancelled, never stopped: nothing acts on a keyup but the browser's own click.
  function onKeyUp(e: KeyboardEvent) {
    if (e.code !== "Space" || !spaceTaken) return;
    spaceTaken = false;
    e.preventDefault();
  }

  window.addEventListener("keydown", onKey, true);
  window.addEventListener("keyup", onKeyUp, true);
  return () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("keyup", onKeyUp, true);
  };
}

// The keys for a <video controls>, while one is mounted and `enabled` holds. Spread the returned
// handlers on the element.
//
// Chromium keeps key events inside its native controls: with focus on the play button, mute button
// or timeline, not even a capture listener on window hears them. So once a mouse has used a
// control, focus leaves it. The handlers run on the media's own events because a click inside the
// controls never reaches the page either, and because a control that changes nothing must keep
// focus: blurring the ⋮ button or its menu would close the menu.
export function useVideoKeys(videoRef: RefObject<HTMLVideoElement>, enabled = true) {
  // From a Tab until the mouse moves: focus reached by keyboard stays, or arrow keys on the
  // timeline would seek once and then go to the page.
  const tabbing = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    return listenVideoKeys(() => {
      const video = videoRef.current;
      if (!video) return null;
      return {
        togglePlayback: () => {
          if (video.paused) video.play().catch(() => {});
          else video.pause();
        },
        toggleMute: () => {
          video.muted = !video.muted;
        },
      };
    });
  }, [videoRef, enabled]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Tab") tabbing.current = true;
    };
    const onPointerMove = () => {
      tabbing.current = false;
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointermove", onPointerMove, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointermove", onPointerMove, true);
    };
  }, []);

  const releaseFocus = (e: SyntheticEvent<HTMLVideoElement>) => {
    const video = e.currentTarget;
    if (!tabbing.current && document.activeElement === video) video.blur();
  };

  return { onPlay: releaseFocus, onPause: releaseFocus, onSeeked: releaseFocus, onVolumeChange: releaseFocus };
}
