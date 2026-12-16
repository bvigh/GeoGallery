import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type SetStateAction,
} from "react";
import { api } from "@/api/client";
import type { Prepared } from "@/components/slideshow/contracts";
import VideoDecodeNotice from "@/components/viewer/VideoDecodeNotice";
import type { SphereFailure } from "@/components/viewer/WebGLNotice";
import { spherePathOf } from "@/lib/cameraPath";
import { itemKind } from "@/lib/challenge";
import { formatDay } from "@/lib/grid";
import { isVideoEntry, type EditorEntry } from "@/lib/slideshowEdit";
import { requestMode, slideKind, urlFresh } from "@/lib/slideshow";
import { cn } from "@/lib/utils";
import { useVideoDecodeCheck } from "@/lib/video";
import { useVideosStartMuted } from "@/lib/videoSound";
import type { CameraPath, MediaUrls, SlideshowEntry, SlideshowSettings } from "@/types";
import { playedClip, setEndAt, setStartAt, videoLength, type Clip } from "./clip";
import { ClipEditor } from "./ClipEditor";
import { photoPlayheadText, PICTURE_FAILED } from "./editorText";
import { photoSecondsOf } from "./pathActions";
import { PathControls } from "./PathControls";
import type {
  ItemKeyframes,
  PathStage,
  PathStageBlock,
  PreviewShape,
  StageClock,
  StagePath,
  StageSlide,
} from "./pathStage";
import { StageFrame } from "./StageFrame";
import { MEDIA_BOX, STAGE_COLUMN } from "./stage";
import { useStageSlide } from "./useStageSlide";

// URLs by media ID, with when they were asked for: an entry shown again within urlFresh's ten
// minutes is not asked for again. The editor keeps it, so it outlives the stage's entries.
export type UrlCache = Map<string, { urls: MediaUrls; at: number }>;

// What the editor's keys do to the video on the stage: Space and M through listenVideoKeys, I and O
// for the clip. Null while the stage shows no video.
export interface VideoControls {
  togglePlayback: () => void;
  toggleMute: () => void;
  setStartHere: () => void;
  setEndHere: () => void;
}

interface EditorStageProps {
  // The active entry, null when the show has none.
  entry: EditorEntry | null;
  // The player is open over the editor: the stage shows nothing, so no second video plays and no
  // second WebGL context is made.
  hidden: boolean;
  urlCache: UrlCache;
  controlsRef: MutableRefObject<VideoControls | null>;
  onClip: (key: string, clip: Clip, coalesce?: string) => void;
  timeZone: string;
  emptyText: string;
  // The slideshow's settings: how long a photo stays, which its playhead and its path's times are
  // measured in.
  settings: SlideshowSettings;
  // The active entry's item's own keyframes (useItemKeyframes): a 360° video entry without a path
  // of its own is drawn along them, once they are in or have failed.
  itemKeyframes: ItemKeyframes;
  // The stage of the entry on show, for the panel's Keyframes section: a new one whenever what it
  // says changes, null once it unmounts.
  onPathStage: Dispatch<SetStateAction<PathStage | null>>;
  // One setMotion of an entry, from the camera path's store buttons.
  onMotion: (key: string, motion: CameraPath | null) => void;
  // A sentence for the editor's polite status line.
  announce: (text: string) => void;
}

// What the inner stages share: the entry with its URLs, and what the camera path's row needs.
interface InnerStageProps {
  entry: EditorEntry;
  urls: MediaUrls;
  // The frame's name: the item ("photo, May 12, 2024").
  name: string;
  settings: SlideshowSettings;
  itemKeyframes: ItemKeyframes;
  shape: PreviewShape;
  onShape: (shape: PreviewShape) => void;
  onPathStage: Dispatch<SetStateAction<PathStage | null>>;
  onMotion: (key: string, motion: CameraPath | null) => void;
  announce: (text: string) => void;
}

// Over the box while there is no picture yet: the words, laid over the frame as the notices are,
// since the frame keeps its place in the box.
const COVER = "absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 p-4 text-center text-sm text-white/70";

// The stage's frame (StageFrame), where the focus goes when the control that had it is gone.
const FRAME = '[aria-roledescription="camera view"]';

const NO_PATH: StagePath = { path: null, own: null };

function freshUrls(cache: UrlCache, mediaId: string | null): MediaUrls | null {
  if (mediaId === null) return null;
  const cached = cache.get(mediaId);
  return cached && urlFresh(cached.at, Date.now()) ? cached.urls : null;
}

// The top of the editor: the active entry as the show will draw it, on the shape of screen it is
// previewed on (StageFrame), with its playhead under it (a photo's slider, a video's clip editor)
// and the camera path's row (PathControls). Every entry is drawn by the player's own slide
// (useStageSlide), from a picture or a video made here outside React as the player makes them: a
// flat one moved by a CSS transform, a 360° one on a sphere. The slide follows the entry's own path
// at the playhead, else a 360° video's own keyframes, else the default view (the whole picture, or
// the item's default view). The show's automatic zoom and turn are the show's: nothing moves on the
// stage by itself. A gesture or a key on the frame only moves the view; the camera path's buttons
// are what store it.
//
// Each entry shown asks the server for its item's URLs unless the cache has them from the last ten
// minutes; either way the entry keeps the URLs it was shown with until another entry is shown or
// the player covers the stage. Another entry of the same item (a duplicate) is shown anew, and so
// is the entry on show once the player closes.
export function EditorStage({
  entry,
  hidden,
  urlCache,
  controlsRef,
  onClip,
  timeZone,
  emptyText,
  settings,
  itemKeyframes,
  onPathStage,
  onMotion,
  announce,
}: EditorStageProps) {
  const mediaId = entry?.media_id ?? null;
  const entryKey = entry?.key ?? null;
  // One showing of an entry: from when it is shown until another entry is shown, the player covers
  // the stage or the editor gives the stage another cache. Numbered, so that URLs had for an earlier
  // showing are never taken for this one: an entry shown again starts anew, however old its URLs.
  const [showing, setShowing] = useState({ key: entryKey, hidden, urlCache, n: 0 });
  let n = showing.n;
  if (showing.key !== entryKey || showing.hidden !== hidden || showing.urlCache !== urlCache) {
    n = showing.n + 1;
    setShowing({ key: entryKey, hidden, urlCache, n });
  }
  // The URLs the showing's entry is drawn with, or that they could not be had.
  const [loaded, setLoaded] = useState<{ showing: number; urls: MediaUrls } | { showing: number; failed: true } | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The showing whose URLs the picture's Try again asked to have replaced (renew).
  const replacing = useRef<number | null>(null);
  // The screen the entry is previewed on: kept for the editing session, across entries and while
  // the player is open over the editor, and never stored.
  const [shape, setShape] = useState<PreviewShape>("screen");
  const keeperRef = useRef<HTMLDivElement>(null);
  // Whether the focus is on the stage, as its focus and blur events tell. React delivers no blur
  // for an element it removes, so after a commit that took the focused control away this still says
  // so, while the document's focus has fallen to <body>.
  const focusInside = useRef(false);

  const mine = loaded?.showing === n ? loaded : null;
  const own = mine && "urls" in mine ? mine.urls : null;
  // Read on every render: an entry whose item the cache holds URLs for shows at once, on those.
  const cached = freshUrls(urlCache, mediaId);
  const urls = own ?? cached;
  const failed = !urls && mine !== null && "failed" in mine;

  // URLs drawn from the cache become the showing's own as they are drawn, as fetched ones do: the
  // entry stays on them however long it is shown, and neither the cache running out nor the answer
  // to a request made meanwhile takes them away, which would make its picture or video anew.
  const adopt = !hidden && entry !== null && own === null ? cached : null;
  useLayoutEffect(() => {
    if (adopt) setLoaded({ showing: n, urls: adopt });
  }, [adopt, n]);

  useEffect(() => {
    if (hidden || entryKey === null || mediaId === null) return;
    const replace = replacing.current === n;
    // The cache's URLs: drawn, and made the showing's own above.
    if (!replace && freshUrls(urlCache, mediaId)) return;
    let live = true;
    // A URL's age counts from when it was asked for, and an earlier request answering after a later
    // one leaves the cache with the later one's URLs.
    const asked = Date.now();
    api
      .getMediaUrls(mediaId)
      .then((answer) => {
        const had = urlCache.get(mediaId);
        if (!had || had.at <= asked) urlCache.set(mediaId, { urls: answer, at: asked });
        if (!live) return;
        if (replace) replacing.current = null;
        // Never in place of URLs the showing has, unless asked to replace them.
        setLoaded((was) => (!replace && was?.showing === n && "urls" in was ? was : { showing: n, urls: answer }));
      })
      .catch((e) => {
        if (!live) return;
        console.error("Failed to load the entry's URL:", e);
        if (replace) replacing.current = null;
        setLoaded((was) => (!replace && was?.showing === n && "urls" in was ? was : { showing: n, failed: true }));
      });
    return () => {
      live = false;
    };
  }, [n, entryKey, mediaId, hidden, attempt, urlCache]);

  // The focus never falls to <body> from the stage: a commit that took the focused control away
  // (an undo, a redo or a save that showed another entry, a box that gave way to the entry's stage)
  // sends it to the stage's frame, else to the box's Try again, else to the box.
  useLayoutEffect(() => {
    const keeper = keeperRef.current;
    if (hidden || !keeper || !focusInside.current || keeper.contains(document.activeElement)) return;
    const next =
      keeper.querySelector<HTMLElement>(FRAME) ?? keeper.querySelector<HTMLElement>("button") ?? keeper.querySelector<HTMLElement>("[data-stage-box]");
    next?.focus({ preventScroll: true });
  });

  // New URLs for the entry on show, from the server: the picture's Try again, since the URLs it
  // could not be loaded from may have run out.
  function renew() {
    if (mediaId !== null) urlCache.delete(mediaId);
    replacing.current = n;
    setAttempt((a) => a + 1);
  }

  let content: ReactNode;
  if (hidden) {
    // Hidden, nothing of the entry is mounted: its video and its sphere are given up, and none is
    // made until the stage shows again.
    content = <div className={MEDIA_BOX} />;
  } else if (!entry) {
    content = (
      <div data-stage-box="" tabIndex={-1} className={cn(MEDIA_BOX, "p-4 text-center text-sm text-white/70")}>
        {emptyText}
      </div>
    );
  } else if (!urls) {
    content = (
      <div data-stage-box="" tabIndex={-1} className={cn(MEDIA_BOX, "flex-col gap-2 p-4 text-sm text-white/70")}>
        {failed ? (
          <>
            <p>Could not load this item.</p>
            <TryAgain onClick={() => setAttempt((a) => a + 1)} />
            <FailedStage entryKey={entry.key} onPathStage={onPathStage} />
          </>
        ) : (
          <p>Loading…</p>
        )}
      </div>
    );
  } else {
    const name = [itemKind(entry.item.media_type), (entry.item.taken_at && formatDay(entry.item.taken_at, timeZone)) || "no date"].join(", ");
    const inner: InnerStageProps = {
      entry,
      urls,
      name,
      settings,
      itemKeyframes,
      shape,
      onShape: setShape,
      onPathStage,
      onMotion,
      announce,
    };
    // A key per entry: each starts on a fresh element, its playhead at its start (a video's clip's),
    // and two entries of one item keep their own playhead and may start on two paths.
    content = isVideoEntry(entry) ? (
      <VideoStage
        key={entry.key}
        {...inner}
        controlsRef={controlsRef}
        onClip={(clip, coalesce) => onClip(entry.key, clip, coalesce)}
      />
    ) : (
      <PhotoStage key={entry.key} {...inner} onRenew={renew} />
    );
  }

  // Laid out as if it were not there (display: contents): it only hears where the focus goes.
  return (
    <div
      ref={keeperRef}
      className="contents"
      onFocusCapture={() => {
        focusInside.current = true;
      }}
      onBlurCapture={(e) => {
        focusInside.current = e.currentTarget.contains(e.relatedTarget as Node | null);
      }}
    >
      {content}
    </div>
  );
}

// The stage of an entry whose URLs could not be had, for the panel's Keyframes section: no view to
// read and no playhead to move, because the picture could not be loaded (not that it is loading).
function FailedStage({ entryKey, onPathStage }: { entryKey: string; onPathStage: Dispatch<SetStateAction<PathStage | null>> }) {
  const stage = useMemo<PathStage>(
    () => ({
      entryKey,
      ready: false,
      blocked: "failed",
      videoLength: null,
      view: () => null,
      time: () => 0,
      goTo: () => {},
      reveal: () => {},
    }),
    [entryKey],
  );
  useReportStage(stage, onPathStage);
  return null;
}

function TryAgain({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="rounded border border-white/40 px-3 py-1.5 text-white hover:bg-white/10 touch:min-h-11"
    >
      Try again
    </button>
  );
}

// What an entry's slide reads of it when it is made: the item's type and default view. One object
// while those stay as they are, compared by value, so that a new slide (for a 360° entry, a new
// WebGL context) is made only for a new picture or a new default view: a change of the clip, the
// sound, the time or the path leaves the slide, and a view the author moved to, as they are, and so
// does a copy of the item with nothing new for the slide (a renewed tile, in the entry on show and
// in the undo steps, which undo and redo then bring back). The path reaches the slide through
// pathRef.
function useSlideEntry(entry: EditorEntry): SlideshowEntry {
  const { item } = entry;
  const key = JSON.stringify([item.id, item.media_type, item.initial_yaw ?? null, item.initial_pitch ?? null, item.initial_fov ?? null]);
  const kept = useRef<{ key: string; entry: SlideshowEntry } | null>(null);
  if (kept.current?.key !== key) kept.current = { key, entry: { item } };
  return kept.current.entry;
}

// What the slide follows (StagePath): the entry's own path, and a 360° video's own keyframes once
// they are in for its item. A new object on every render, of the same two arrays: useStageSlide
// compares the two by identity, so only a new path or new keyframes reach the slide.
function stagePathOf(entry: EditorEntry, itemKeyframes: ItemKeyframes): StagePath {
  const own =
    entry.item.media_type === "video_360" && itemKeyframes.status === "ready" && itemKeyframes.mediaId === entry.media_id
      ? itemKeyframes.keyframes
      : null;
  return { path: entry.motion, own };
}

// Why the stage cannot give a view: no 360° view at all, a picture that could not be loaded, or
// the picture or its slide not in yet.
function blockOf(failure: SphereFailure | null, pictureFailed: boolean, ready: boolean): PathStageBlock | null {
  if (failure !== null) return "no-view";
  if (pictureFailed) return "failed";
  return ready ? null : "loading";
}

// Tells the editor about the stage on screen, and that it is gone once it unmounts: a later
// stage's report is left alone, whichever commit comes first.
function useReportStage(stage: PathStage, onPathStage: Dispatch<SetStateAction<PathStage | null>>) {
  useEffect(() => {
    onPathStage(stage);
    return () => onPathStage((prev) => (prev === stage ? null : prev));
  }, [stage, onPathStage]);
}

// A fraction of a photo's slide, within it: a photo's path time.
function slideFraction(t: number): number {
  return Number.isFinite(t) ? Math.min(Math.max(t, 0), 1) : 0;
}

// A photo, flat or 360°: its preview (2048 px; a 360° one still equirectangular) or its original,
// loaded outside the document as the player loads it, with CORS only for a 360° one (a texture
// needs it, and the browser's cache must hold a copy each kind of request can use). Only loaded,
// not decoded: the browser decodes it as it first draws it. A flat photo's element goes into the
// frame, moved by the slide; a 360° one stays outside, the sphere's texture. A picture that could
// not be loaded says so with Try again, which asks for new URLs (`onRenew`): those it has may have
// run out.
function PhotoStage({
  entry,
  urls,
  name,
  settings,
  itemKeyframes,
  shape,
  onShape,
  onPathStage,
  onMotion,
  announce,
  onRenew,
}: InnerStageProps & { onRenew: () => void }) {
  const type = entry.item.media_type;
  const hintId = useId();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const slideRef = useRef<StageSlide | null>(null);
  const pathRef = useRef<StagePath>(NO_PATH);
  pathRef.current = stagePathOf(entry, itemKeyframes);
  // The playhead, as a fraction of the photo's slide, which a photo's path time is. The slide reads
  // the ref on every frame; the state renders the slider and the store buttons' names.
  const [fraction, setFraction] = useState(0);
  const fractionRef = useRef(0);
  const clockRef = useRef<StageClock>({ time: () => fractionRef.current, playing: () => false });
  // The picture loaded from these URLs, or that it could not be: new URLs (Try again's) load it anew.
  const [image, setImage] = useState<{ urls: MediaUrls; prepared: Prepared } | { urls: MediaUrls; failed: true } | null>(null);

  const mine = image?.urls === urls ? image : null;
  const prepared = mine && "prepared" in mine ? mine.prepared : null;
  const pictureFailed = mine !== null && "failed" in mine;
  const slideEntry = useSlideEntry(entry);
  // Before the picture's effect below, so that the slide is disposed before its picture is freed.
  const { failure, made } = useStageSlide(stageRef, prepared, slideEntry, pathRef, clockRef, slideRef);

  useEffect(() => {
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.decoding = "async";
    // Before the source: the mode is read when the load starts.
    const mode = requestMode(type);
    if (mode) img.crossOrigin = mode;
    let live = true;
    const onLoad = () => {
      if (live) setImage({ urls, prepared: { kind: "image", el: img } });
    };
    const onError = () => {
      if (live) setImage({ urls, failed: true });
    };
    img.addEventListener("load", onLoad);
    img.addEventListener("error", onError);
    img.src = urls.preview_url ?? urls.url;
    return () => {
      live = false;
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", onError);
      // The slide has let it go by now; the element loads nothing more.
      img.removeAttribute("src");
    };
  }, [urls, type]);

  function seek(t: number) {
    const at = slideFraction(t);
    fractionRef.current = at;
    setFraction(at);
  }

  const ready = made && failure === null && prepared !== null;
  const blocked = blockOf(failure, pictureFailed, ready);
  const stage = useMemo<PathStage>(
    () => ({
      entryKey: entry.key,
      ready,
      blocked,
      videoLength: null,
      view: () => (ready ? (slideRef.current?.view() ?? null) : null),
      time: () => fractionRef.current,
      goTo(t, motion) {
        const at = slideFraction(t);
        fractionRef.current = at;
        setFraction(at);
        slideRef.current?.snap(at, motion === undefined ? undefined : { path: motion, own: pathRef.current.own });
      },
      reveal: () => stageRef.current?.scrollIntoView?.({ block: "nearest" }),
    }),
    [entry.key, ready, blocked],
  );
  useReportStage(stage, onPathStage);

  return (
    <div className={STAGE_COLUMN}>
      <StageFrame
        kind={slideKind(type)}
        name={name}
        shape={shape}
        hintId={hintId}
        stageRef={stageRef}
        slideRef={slideRef}
        prepared={prepared}
        canFrame={made}
        failure={failure}
        cover={
          prepared === null && (
            <div className={COVER}>
              {pictureFailed ? (
                <>
                  <p>{PICTURE_FAILED}</p>
                  <TryAgain
                    onClick={() => {
                      // The button goes as the picture loads again: the focus stays on the stage.
                      stageRef.current?.focus({ preventScroll: true });
                      setImage(null);
                      onRenew();
                    }}
                  />
                </>
              ) : (
                <p>Loading…</p>
              )}
            </div>
          )
        }
      />
      <div className="shrink-0 bg-background">
        <PhotoPlayhead fraction={fraction} seconds={photoSecondsOf(entry, settings)} onSeek={seek} />
        <PathControls
          entry={entry}
          settings={settings}
          stage={stage}
          playing={false}
          playhead={fraction}
          itemKeyframes={itemKeyframes}
          shape={shape}
          onShape={onShape}
          hintId={hintId}
          onMotion={onMotion}
          announce={announce}
        />
      </div>
    </div>
  );
}

// The photo playhead's steps over a photo's time: about a tenth of a second each, a whole number
// of them, at least one.
function photoPlayheadSteps(seconds: number): number {
  return Number.isFinite(seconds) ? Math.max(1, Math.round(seconds * 10)) : 1;
}

// A photo's playhead, where a keyframe is stored and the path is drawn: a slider over the photo's
// time on screen (`seconds`), said as that time. A photo's path time is a fraction of that time.
// The slider counts steps of about a tenth (photoPlayheadSteps) rather than seconds: a browser keeps
// a range's value on its steps from the minimum, so with a step of a tenth a time that is not a
// whole number of tenths (2.37 s) would stop the slider short of the photo's end, and the end's
// keyframe could never be replaced from it.
function PhotoPlayhead({
  fraction,
  seconds,
  onSeek,
}: {
  fraction: number;
  seconds: number;
  onSeek: (fraction: number) => void;
}) {
  const id = useId();
  const text = photoPlayheadText(fraction, seconds);
  const steps = photoPlayheadSteps(seconds);
  return (
    <div className="space-y-1 p-2 text-sm">
      <label htmlFor={id} className="flex items-baseline justify-between gap-2">
        <span className="font-medium">Playhead</span>
        <span className="tabular-nums text-muted-foreground" data-photo-playhead="">
          {text}
        </span>
      </label>
      <input
        id={id}
        type="range"
        aria-label="Playhead"
        min={0}
        max={steps}
        step={1}
        value={fraction * steps}
        aria-valuetext={text}
        onChange={(e) => {
          const value = Number(e.currentTarget.value);
          onSeek(Number.isFinite(value) ? value / steps : 0);
        }}
        className="block w-full accent-primary touch:h-11"
      />
    </div>
  );
}

// A video, flat or 360°, on one element of the stage's own, kept out of React as the player's are:
// the stage plays, pauses, seeks and mutes it, and the slide only draws it (a flat one moved in the
// frame, a 360° one as the sphere's texture, outside the document). It plays only by Space, the
// clip editor's buttons and its timeline: a tap on the stage frames the picture, as on a photo.
function VideoStage({
  entry,
  urls,
  name,
  settings,
  itemKeyframes,
  shape,
  onShape,
  onPathStage,
  onMotion,
  announce,
  controlsRef,
  onClip,
}: InnerStageProps & {
  controlsRef: MutableRefObject<VideoControls | null>;
  onClip: (clip: Clip, coalesce?: string) => void;
}) {
  const url = urls.url;
  const type = entry.item.media_type;
  const sphere = slideKind(type) === "sphere";
  const hintId = useId();
  const stageRef = useRef<HTMLDivElement | null>(null);
  const slideRef = useRef<StageSlide | null>(null);
  const pathRef = useRef<StagePath>(NO_PATH);
  pathRef.current = stagePathOf(entry, itemKeyframes);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The element made for a URL, with it.
  const [element, setElement] = useState<{ url: string; el: HTMLVideoElement } | null>(null);
  // The element for the URL on show: none in the render that brings a new URL, so that the slide
  // drawing the old element is disposed (its effect's cleanup runs first) before the element's
  // effect frees it.
  const video = element?.url === url ? element.el : null;
  // The element whose first frame is in (loadeddata): only then is there a view to store.
  const [loadedVideo, setLoadedVideo] = useState<HTMLVideoElement | null>(null);
  const [time, setTime] = useState(0);
  const [fileLength, setFileLength] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  // Play clip's end: the video pauses there, unless the author paused it first.
  const clipStop = useRef<number | null>(null);
  const decode = useVideoDecodeCheck(url);

  const clip: Clip = { start: entry.clip_start_s, end: entry.clip_end_s };
  const length = videoLength(fileLength, entry.item.duration_sec);

  // The controls read the latest render's clip and length.
  const latest = useRef({ clip, length, onClip });
  latest.current = { clip, length, onClip };

  function play() {
    const el = videoRef.current;
    if (!el) return;
    Promise.resolve(el.play()).catch(() => {
      // A browser that refuses (no click yet, a file it cannot play) leaves it paused.
    });
  }

  function togglePlayback() {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) play();
    else el.pause();
  }

  function seek(seconds: number) {
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = seconds;
    setTime(seconds);
  }

  function currentTime(): number {
    return videoRef.current?.currentTime ?? 0;
  }

  function setStartHere() {
    const { clip, length, onClip } = latest.current;
    const next = setStartAt(currentTime(), clip, length);
    if (next) onClip(next);
  }

  function setEndHere() {
    const { clip, length, onClip } = latest.current;
    const next = setEndAt(currentTime(), clip, length);
    if (next) onClip(next);
  }

  function playClip() {
    const { clip, length } = latest.current;
    const { start, end } = playedClip(clip, length);
    clipStop.current = end;
    seek(start);
    play();
  }

  const handlers = { togglePlayback, setStartHere, setEndHere };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  useEffect(() => {
    const controls: VideoControls = {
      togglePlayback: () => handlersRef.current.togglePlayback(),
      toggleMute: () => {
        const el = videoRef.current;
        if (el) el.muted = !el.muted;
      },
      setStartHere: () => handlersRef.current.setStartHere(),
      setEndHere: () => handlersRef.current.setEndHere(),
    };
    controlsRef.current = controls;
    return () => {
      if (controlsRef.current === controls) controlsRef.current = null;
    };
  }, [controlsRef]);

  // What the element's events do.
  function onLoadedMetadata(el: HTMLVideoElement) {
    setFileLength(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
    // The entry starts where its clip does, as the show will.
    const start = latest.current.clip.start;
    if (start !== null && el.currentTime === 0) seek(start);
  }

  function onDurationChange(el: HTMLVideoElement) {
    const d = el.duration;
    if (Number.isFinite(d) && d > 0) setFileLength(d);
  }

  function onTimeUpdate(el: HTMLVideoElement) {
    setTime(el.currentTime);
    decode.check(el);
    const stop = clipStop.current;
    if (stop !== null && el.currentTime >= stop) {
      clipStop.current = null;
      el.pause();
    }
  }

  function onPause() {
    clipStop.current = null;
    setPlaying(false);
  }

  function onLoadedData(el: HTMLVideoElement) {
    setLoadedVideo(el);
    decode.check(el);
  }

  // Muted or with sound as the Video sound setting says, read once as the entry is shown, as every
  // full-size player reads it.
  const startMuted = useVideosStartMuted();
  const [initialMuted] = useState(startMuted);
  const events = { onLoadedMetadata, onDurationChange, onTimeUpdate, onPause, onLoadedData, check: decode.check };
  const eventsRef = useRef(events);
  eventsRef.current = events;

  // A 360° video without a path of its own follows its own keyframes: it is drawn once they are in
  // or have failed (then in its default view), so that it never shows the default view first and
  // jumps. One with a path of its own, or a flat one, is drawn at once. Once drawn it stays drawn:
  // keyframes that come later (a Clear path while they load, a retry) reach the slide through
  // pathRef, on the same slide.
  const keyframesSettled =
    (itemKeyframes.status === "ready" || itemKeyframes.status === "failed") && itemKeyframes.mediaId === entry.media_id;
  const drawableNow = !sphere || spherePathOf(entry.motion) !== null || keyframesSettled;
  const [drawable, setDrawable] = useState(drawableNow);
  if (drawableNow && !drawable) setDrawable(true);

  // The 360° video's own keyframes go through pathRef, never here: the slide follows them from there.
  const prepared = useMemo<Prepared | null>(
    () => (video && drawable ? { kind: "video", el: video, keyframes: null } : null),
    [video, drawable],
  );
  // The path's time is the video's own; only while it plays does a look's hold count down.
  const clockRef = useRef<StageClock>({
    time: () => videoRef.current?.currentTime ?? 0,
    playing: () => {
      const el = videoRef.current;
      return el !== null && !el.paused && !el.ended;
    },
  });
  const slideEntry = useSlideEntry(entry);
  // Before the element's effect below, so that the slide is disposed before its video is freed.
  const { failure, made } = useStageSlide(stageRef, prepared, slideEntry, pathRef, clockRef, slideRef);

  useEffect(() => {
    const el = document.createElement("video");
    // CORS by the media type, as the player asks for it, and before the source: the mode is read
    // when the load starts.
    const mode = requestMode(type);
    if (mode) el.crossOrigin = mode;
    // As the player loads it: enough to have a first frame before it plays.
    el.preload = "auto";
    // Without it an iPhone plays a video in its own full-screen player.
    el.playsInline = true;
    el.setAttribute("playsinline", "");
    el.muted = initialMuted;
    const listeners: Record<string, () => void> = {
      loadedmetadata: () => eventsRef.current.onLoadedMetadata(el),
      durationchange: () => eventsRef.current.onDurationChange(el),
      timeupdate: () => eventsRef.current.onTimeUpdate(el),
      play: () => setPlaying(true),
      pause: () => eventsRef.current.onPause(),
      loadeddata: () => eventsRef.current.onLoadedData(el),
      error: () => eventsRef.current.check(el),
    };
    for (const [event, listener] of Object.entries(listeners)) el.addEventListener(event, listener);
    videoRef.current = el;
    el.src = url;
    setElement({ url, el });
    return () => {
      for (const [event, listener] of Object.entries(listeners)) el.removeEventListener(event, listener);
      if (videoRef.current === el) videoRef.current = null;
      // Freed as the player frees its own: paused, without a source, and emptied.
      el.pause();
      el.removeAttribute("src");
      el.load();
    };
  }, [url, initialMuted, type]);

  const ready = made && failure === null && video !== null && loadedVideo === video;
  // A video that never loaded a frame and that the browser refused: it says so (VideoDecodeNotice),
  // and so do the stores, rather than that it is still loading.
  const pictureFailed = video !== null && loadedVideo !== video && decode.unsupported;
  const blocked = blockOf(failure, pictureFailed, ready);
  const stage = useMemo<PathStage>(
    () => ({
      entryKey: entry.key,
      ready,
      blocked,
      videoLength: length,
      view: () => (ready ? (slideRef.current?.view() ?? null) : null),
      time: () => videoRef.current?.currentTime ?? 0,
      goTo(t, motion) {
        const at = Number.isFinite(t) && t > 0 ? t : 0;
        const el = videoRef.current;
        if (el) {
          // Paused at the keyframe's time, as the show's paused frame there: the view goes onto the
          // path at once and stays.
          el.pause();
          clipStop.current = null;
          el.currentTime = at;
        }
        setTime(at);
        slideRef.current?.snap(at, motion === undefined ? undefined : { path: motion, own: pathRef.current.own });
      },
      reveal: () => stageRef.current?.scrollIntoView?.({ block: "nearest" }),
    }),
    [entry.key, ready, blocked, length],
  );
  useReportStage(stage, onPathStage);

  return (
    <div className={STAGE_COLUMN}>
      <StageFrame
        kind={sphere ? "sphere" : "flat"}
        name={name}
        shape={shape}
        hintId={hintId}
        stageRef={stageRef}
        slideRef={slideRef}
        prepared={prepared}
        // A flat video playing goes back to its path on every frame: a view moved to would not hold.
        canFrame={made && (sphere || !playing)}
        failure={failure}
        // A picture the browser cannot decode never comes in: that says more than Loading… would.
        cover={decode.unsupported ? <VideoDecodeNotice /> : prepared === null && <p className={COVER}>Loading…</p>}
      />
      <div className="shrink-0 bg-background">
        <ClipEditor
          clip={clip}
          length={length}
          time={time}
          playing={playing}
          currentTime={() => videoRef.current?.currentTime ?? Number.NaN}
          onSeek={seek}
          onTogglePlay={togglePlayback}
          onPlayClip={playClip}
          onSetStart={setStartHere}
          onSetEnd={setEndHere}
          onChange={(next, coalesce) => onClip(next, coalesce)}
        />
        <PathControls
          entry={entry}
          settings={settings}
          stage={stage}
          playing={playing}
          playhead={time}
          itemKeyframes={itemKeyframes}
          shape={shape}
          onShape={onShape}
          hintId={hintId}
          onMotion={onMotion}
          announce={announce}
        />
      </div>
    </div>
  );
}
