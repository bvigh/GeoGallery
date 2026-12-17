import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { MiniMapSize } from "@/components/map/MiniMapOverlay";
import { createTapDetector } from "@/components/viewer/gestures";
import { Subtitles } from "@/components/viewer/Subtitles";
import { usePlaybackFlash } from "@/components/viewer/usePlaybackFlash";
import { keyBelongsToDialog } from "@/lib/dialogKeys";
import { isTextField, keepTabInside } from "@/lib/focusTrap";
import { useCloseOnBack } from "@/lib/history";
import {
  BAR_HIDE_MS,
  initialShow,
  isPlaying,
  PAUSED_PREFIX,
  PLAYING,
  PRESS_PLAY,
  SHOW_ENDED,
  slideInfo,
  slideLabel,
  WAKE_LOADING_MS,
  type ShowState,
  type UserShowEvent,
} from "@/lib/slideshow";
import { buttonLabel, cycleSubtitles, useSubtitles } from "@/lib/subtitles";
import { browserTimeZone } from "@/lib/time";
import { cn } from "@/lib/utils";
import { listenVideoKeys } from "@/lib/videoKeys";
import { useVideosStartMuted } from "@/lib/videoSound";
import { useWakeLock } from "@/lib/wakeLock";
import { swipeDirection } from "@/lib/zoom";
import type { SlideshowEntry, SlideshowSettings } from "@/types";
import type { ShowEngine } from "./contracts";
import { createShow } from "./show";
import { SlideshowBar } from "./SlideshowBar";
import { SlideshowMap } from "./SlideshowMap";
import { SlideshowOverlays } from "./SlideshowOverlays";

export interface SlideshowPlayerProps {
  // The trip's or album's: the dialog is named "Slideshow: <title>", "Slideshow" when empty.
  title: string;
  // entries, settings and startIndex are read when the player mounts. Another show is another
  // player (a new key): nothing a host re-renders with can restart a show.
  entries: readonly SlideshowEntry[];
  settings: SlideshowSettings;
  startIndex?: number;
  // An entry of anyone else's item names its owner.
  currentUserId: string;
  // Closed by its button, Escape or the back gesture. index: the entry the show was on.
  onClose: (index: number) => void;
  // The show's own URL, shown by its history entry: a saved slideshow's (routes.ts'
  // slideshowRoute). Left out, the entry keeps the URL of what is under the show (a gallery's).
  url?: string | null;
}

// Where a video's subtitles are drawn: above the bar's band (two rows high on a phone), and clear of
// the map in the corner: above it while there is no room beside it, then beside it. The numbers are
// the map's place (SlideshowMap) and sizes (MiniMapOverlay's BOX_SIZE). Nothing moves when the bar
// hides or the pointer enlarges the map for a moment.
const SUBTITLE_PLACE: Record<MiniMapSize | "none", string> = {
  none: "bottom-[6.5rem] sm:bottom-16 short:bottom-16",
  // The "Map" pill.
  hidden: "bottom-[9.75rem] sm:bottom-16 sm:px-24 short:bottom-16",
  small:
    "bottom-[calc(7rem+max(30vw,8.5rem))] sm:bottom-[16.5rem] lg:bottom-16 lg:pr-[19.5rem] xl:pl-[19.5rem] " +
    "short:bottom-16 short:pl-2 short:pr-[calc(52vh+1.5rem)]",
  large:
    "bottom-[calc(7rem+55vh)] sm:bottom-[28.5rem] lg:bottom-16 lg:pr-[37.5rem] " +
    "short:bottom-16 short:pr-[calc(min(36rem,60vw)+1.5rem)]",
};

// Whether the viewer asked their system for less motion.
function prefersReducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

// A refused change of full screen (a browser setting, no click behind it) leaves the show as it is.
function swallow(change: Promise<void> | undefined) {
  Promise.resolve(change).catch(() => {});
}

// One gesture on the stage, from its first pointer down to its release. swipes: it may still
// step the show.
interface Gesture {
  id: number;
  x: number;
  y: number;
  swipes: boolean;
}

// A trip's or album's gallery played as a slideshow, over the whole screen: the stage the engine
// (show.ts) draws on, the bar, the info line, the notices and the corner map. The engine owns the
// show; this component shows its state, hands it the viewer's keys, taps and clicks, and looks
// after what belongs to the page: the focus, the history entry, full screen and the screen's
// wake lock.
export function SlideshowPlayer({
  title,
  entries,
  settings,
  startIndex = 0,
  currentUserId,
  onClose,
  url = null,
}: SlideshowPlayerProps) {
  const startMuted = useVideosStartMuted();
  // The show as the player was opened with it. Read once: a host that renders again with another
  // list or setting (keyframes arriving, the sound setting loading) never restarts a show.
  const [show] = useState(() => ({
    entries,
    settings,
    startIndex,
    startMuted,
    reducedMotion: prefersReducedMotion(),
  }));
  const [zone] = useState(browserTimeZone);

  // The engine's state, as it last reported it.
  const [state, setState] = useState(() => initialShow(show.entries.length, show.startIndex, show.startMuted));
  // What the live region says. Set by the viewer's own actions and by the two changes that alter
  // what they can do (the end, a start the browser refused), never by an advance of the clock.
  const [announcement, setAnnouncement] = useState("");
  const [infoShown, setInfoShown] = useState(true);
  // False once the pointer has rested for BAR_HIDE_MS of the show's frames.
  const [barAwake, setBarAwake] = useState(true);
  // null: this browser has no full screen here, so the bar has no button and F does nothing.
  const [fullscreen, setFullscreen] = useState<boolean | null>(null);
  // One slide has been loading for WAKE_LOADING_MS.
  const [loadingLong, setLoadingLong] = useState(false);
  const [flash, showFlash] = usePlaybackFlash();
  // The video of the entry on show, while it is on the stage.
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const [mapSize, setMapSize] = useState<MiniMapSize>("small");

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<ShowEngine | null>(null);
  // The bar's hiding, kept beside the state so the engine's frames read it without a render: when
  // the pointer last moved (performance.now()), whether a mouse rests on the bar, and barAwake.
  const lastActivity = useRef(0);
  const overBar = useRef(false);
  const awake = useRef(true);
  const [touch] = useState(() => ({ tap: createTapDetector(), down: new Set<number>(), gesture: null as Gesture | null }));

  const entry: SlideshowEntry | undefined = show.entries[state.index];
  const subtitles = useSubtitles(entry?.item.media_type.startsWith("video") ? entry.item.id : null);
  const subtitlesOffered = useRef(false);
  if (subtitles.tracks.length > 0) subtitlesOffered.current = true;
  const label = (index: number) => slideLabel(show.entries, index, currentUserId, zone);

  // ── The viewer's actions ───────────────────────────────────────────────────

  // Every action goes through here, inside its click, tap or key: a video the engine starts for
  // it is played inside that gesture, where a browser allows sound.
  function send(event: UserShowEvent): { before: ShowState; after: ShowState } | null {
    const engine = engineRef.current;
    if (!engine) return null;
    // What the viewer just did shows in the bar (where a step led, whether the sound is on), so
    // it comes back for its three seconds, for a key as for a click.
    wake();
    const before = engine.getState();
    engine.dispatch(event);
    return { before, after: engine.getState() };
  }

  // withFlash: a tap and Space show what they did in the middle of the picture; the bar's button
  // shows it itself.
  function togglePause(withFlash: boolean) {
    const sent = send({ type: "togglePause" });
    if (!sent || sent.after === sent.before) return;
    const { after } = sent;
    if (withFlash) showFlash(after.paused === null ? "play" : "pause");
    // A resume that found the last video at its end: the end was announced as it came.
    if (after.phase === "ended") return;
    setAnnouncement(after.paused === null ? PLAYING : PAUSED_PREFIX + label(after.index));
  }

  function go(event: { type: "step"; delta: 1 | -1 } | { type: "jump"; index: number }) {
    const sent = send(event);
    if (sent && sent.after.index !== sent.before.index) setAnnouncement(label(sent.after.index));
  }

  function wake() {
    lastActivity.current = performance.now();
    if (awake.current) return;
    awake.current = true;
    setBarAwake(true);
  }

  function toggleFullscreen() {
    const root = rootRef.current;
    if (!root || fullscreen === null) return;
    swallow(document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen());
  }

  // By its ID the host finds the item again, so this is the entry on show now, not at mount.
  const close = () => onClose(engineRef.current?.getState().index ?? state.index);

  // The listeners below are registered once and call the handlers of the latest render.
  const handlers = {
    togglePlayback: () => togglePause(true),
    toggleMute: () => void send({ type: "toggleMute" }),
    // Undefined on an entry without: C then stays with the page.
    cycleSubtitles:
      subtitles.tracks.length > 0
        ? () => {
            wake();
            cycleSubtitles(subtitles);
          }
        : undefined,
    step: (delta: 1 | -1) => go({ type: "step", delta }),
    wake,
    toggleFullscreen,
    close,
  };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  // ── Focus, engine, history ─────────────────────────────────────────────────

  // Before the engine's effect, and never again while the show runs: the focus comes into the
  // show as it opens and goes back to what opened it when it closes.
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rootRef.current?.focus();
    return () => {
      if (opener && opener !== document.body && opener.isConnected) opener.focus();
    };
  }, []);

  // A layout effect, so the engine and its video elements are made inside the click that opened
  // the show: only there may a browser let them play with sound later.
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const count = show.entries.length;
    lastActivity.current = performance.now();
    let shown: ShowState | null = null;
    const engine = createShow({
      stage,
      entries: show.entries,
      settings: show.settings,
      startIndex: show.startIndex,
      startMuted: show.startMuted,
      reducedMotion: show.reducedMotion,
      onState(next, onStage) {
        const before = shown;
        shown = next;
        setState(next);
        setVideo(onStage);
        if (next.phase === "ended" && before?.phase !== "ended") setAnnouncement(SHOW_ENDED);
        else if (next.paused === "blocked" && before?.paused !== "blocked") setAnnouncement(PRESS_PLAY);
      },
      onProgress(index, fraction, nowMs) {
        // Written here and not through a render: it moves on every frame.
        const fill = fillRef.current;
        if (fill && count > 0) fill.style.transform = `scaleX(${(index + fraction) / count})`;
        // The bar's rest is counted on the show's own frames, so it passes only while a slide runs.
        if (awake.current && !overBar.current && nowMs - lastActivity.current >= BAR_HIDE_MS) {
          awake.current = false;
          setBarAwake(false);
        }
      },
    });
    engineRef.current = engine;
    return () => {
      engineRef.current = null;
      engine.dispose();
    };
    // The show is fixed for the player's life: `show` never changes.
  }, [show]);

  // An entry of its own, so back closes only the show. A gallery's show has no URL, and the
  // gallery's stays; a saved slideshow shows its own.
  useCloseOnBack(close, true, url);

  // ── Keys ───────────────────────────────────────────────────────────────────

  // The one place the show takes Space, M and C, as every full-size player takes them.
  useEffect(
    () =>
      listenVideoKeys(() => ({
        togglePlayback: () => handlersRef.current.togglePlayback(),
        toggleMute: () => handlersRef.current.toggleMute(),
        cycleSubtitles: handlersRef.current.cycleSubtitles,
      })),
    [],
  );

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (keyBelongsToDialog(e)) return;
      const on = handlersRef.current;
      if (e.key === "Tab") {
        // The bar may be hidden: a keyboard user sees where the focus goes.
        on.wake();
        keepTabInside(e, rootRef.current);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey || isTextField(e.target)) return;
      if (e.key === "Escape") {
        // First out of full screen, as a browser's own Escape does; the next one closes the show.
        if (document.fullscreenElement) swallow(document.exitFullscreen());
        else on.close();
        return;
      }
      // A held arrow would ask for thirty slides a second.
      if (e.repeat) return;
      if (e.key === "ArrowLeft") on.step(-1);
      else if (e.key === "ArrowRight") on.step(1);
      else if (e.key === "f" || e.key === "F") on.toggleFullscreen();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ── Full screen, wake lock ─────────────────────────────────────────────────

  // The player's own box goes full screen, so the bar, the map and the notices come along.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || document.fullscreenEnabled !== true || typeof root.requestFullscreen !== "function") return;
    const sync = () => setFullscreen(document.fullscreenElement === root);
    sync();
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);

  // A slide that does not load for a minute stops holding the screen on: with the network gone,
  // the show would keep a phone lit over a spinner.
  useEffect(() => {
    if (state.phase !== "loading") return;
    const timer = setTimeout(() => setLoadingLong(true), WAKE_LOADING_MS);
    return () => {
      clearTimeout(timer);
      setLoadingLong(false);
    };
  }, [state.phase, state.seq]);

  useWakeLock(isPlaying(state) && !loadingLong);

  // ── Pointers on the stage ──────────────────────────────────────────────────

  // The bar and the map are the stage's siblings, so only pointers on the picture come here. A
  // tap or click pauses and resumes. A swipe steps: one finger or pen from down to up, never a
  // mouse, and never from a 360° picture, where a drag turns the view.
  function onStageDown(e: ReactPointerEvent<HTMLDivElement>) {
    touch.tap.down(e.pointerId, e.clientX, e.clientY, e.timeStamp, e.button === 0, e.pointerType);
    if (touch.down.size === 0) {
      touch.gesture = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        swipes: e.pointerType !== "mouse" && !(e.target instanceof HTMLCanvasElement),
      };
    } else if (touch.gesture) {
      touch.gesture.swipes = false;
    }
    touch.down.add(e.pointerId);
  }

  function onStageMove(e: ReactPointerEvent<HTMLDivElement>) {
    touch.tap.move(e.pointerId, e.clientX, e.clientY);
  }

  function onStageUp(e: ReactPointerEvent<HTMLDivElement>) {
    const tapped = touch.tap.up(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    touch.down.delete(e.pointerId);
    const gesture = touch.gesture;
    if (touch.down.size === 0) touch.gesture = null;
    if (tapped) {
      togglePause(true);
      return;
    }
    if (!gesture || !gesture.swipes || gesture.id !== e.pointerId) return;
    const direction = swipeDirection(e.clientX - gesture.x, e.clientY - gesture.y);
    if (direction) go({ type: "step", delta: direction === "next" ? 1 : -1 });
  }

  // Also when a pressed mouse leaves the stage: its release then goes to the bar or the map.
  function onStageCancel(e: ReactPointerEvent<HTMLDivElement>) {
    touch.tap.cancel(e.pointerId);
    touch.down.delete(e.pointerId);
    if (touch.down.size === 0) touch.gesture = null;
    else if (touch.gesture) touch.gesture.swipes = false;
  }

  // A mouse resting on the bar keeps it; the rest starts when it leaves.
  function onBarHover(inside: boolean) {
    overBar.current = inside;
    wake();
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  // Paused, loading, failed and ended keep the bar: only a running slide is watched without it.
  const barHidden = isPlaying(state) && state.phase === "running" && !state.buffering && !barAwake;

  const index = state.index;
  // SlideshowMap shows none without a located entry.
  const hasMap = useMemo(() => show.entries.some(({ item }) => item.lat !== null && item.lng !== null), [show]);
  const info = useMemo(
    () => (entry ? slideInfo(entry.item, currentUserId, zone) : null),
    [entry, currentUserId, zone],
  );
  // "12 of 85: photo, …": the slider is already named "Slide".
  const valueText = useMemo(
    () => slideLabel(show.entries, index, currentUserId, zone).replace(/^Slide /, ""),
    [show, index, currentUserId, zone],
  );

  return (
    // A view like the gallery under it, not a dialog of the app's (no data-app-dialog): its own
    // window listeners take the keys.
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={title ? `Slideshow: ${title}` : "Slideshow"}
      tabIndex={-1}
      data-phase={state.phase}
      data-paused={state.paused ?? ""}
      className={cn(
        "fixed inset-0 z-[1000] overflow-clip-safe bg-black text-white outline-none",
        barHidden && "cursor-none",
      )}
      onPointerDown={wake}
      onPointerMove={wake}
    >
      {/* First in the DOM, so Tab reaches Pause first; drawn along the bottom. */}
      <SlideshowBar
        state={state}
        hidden={barHidden}
        infoShown={infoShown}
        fullscreen={fullscreen}
        subtitles={
          subtitlesOffered.current
            ? {
                label: buttonLabel(subtitles),
                on: subtitles.language !== null,
                available: subtitles.tracks.length > 0,
              }
            : null
        }
        valueText={valueText}
        fillRef={fillRef}
        onTogglePause={() => togglePause(false)}
        onStep={handlers.step}
        onJump={(to) => go({ type: "jump", index: to })}
        onToggleMute={handlers.toggleMute}
        onCycleSubtitles={() => handlers.cycleSubtitles?.()}
        onToggleInfo={() => setInfoShown((shown) => !shown)}
        onToggleFullscreen={toggleFullscreen}
        onClose={close}
        onHover={onBarHover}
      />

      {/* The engine's: React gives it no children. Not announced as it changes: a show that read
          every slide out would never stop talking. */}
      <div
        ref={stageRef}
        aria-live="off"
        className="absolute inset-0 touch-none select-none"
        onPointerDown={onStageDown}
        onPointerMove={onStageMove}
        onPointerUp={onStageUp}
        onPointerCancel={onStageCancel}
        onPointerLeave={onStageCancel}
      />

      {/* Apart from the bar, so it stays when the bar hides. */}
      {infoShown && info && (info.date || info.sharedBy) && (
        <div className="pointer-events-none absolute left-2 top-2 z-10 max-w-[calc(100%-1rem)] rounded-lg bg-black/50 px-3 py-1.5 text-sm">
          {info.date && <p>{info.date}</p>}
          {info.sharedBy && <p className="text-xs text-white/75">{info.sharedBy}</p>}
        </div>
      )}

      {/* In the layer of the bar and the map, and between them in the DOM: over the bar's fading dark,
          and under the map a mouse has enlarged. */}
      <Subtitles
        video={video}
        subtitles={subtitles}
        keys={false}
        className={cn("z-[900]", SUBTITLE_PLACE[hasMap ? mapSize : "none"])}
      />

      {entry && (
        <SlideshowOverlays
          state={state}
          item={entry.item}
          flash={flash}
          onPlay={() => togglePause(false)}
          onClose={close}
        />
      )}

      <SlideshowMap
        entries={show.entries}
        index={index}
        trailFrom={state.trailFrom}
        trail={show.settings.trail}
        animate={!show.reducedMotion}
        onSizeChange={setMapSize}
      />

      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
