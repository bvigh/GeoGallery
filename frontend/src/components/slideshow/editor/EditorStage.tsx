import { useEffect, useMemo, useRef, useState, type HTMLAttributes, type MutableRefObject, type ReactNode } from "react";
import { api } from "@/api/client";
import type { Prepared } from "@/components/slideshow/contracts";
import { FullSizeVideo } from "@/components/viewer/FullSizeVideo";
import { createTapDetector } from "@/components/viewer/gestures";
import VideoDecodeNotice from "@/components/viewer/VideoDecodeNotice";
import WebGLNotice from "@/components/viewer/WebGLNotice";
import { spherePathOf } from "@/lib/cameraPath";
import { itemKind } from "@/lib/challenge";
import { formatDay } from "@/lib/grid";
import { isVideoEntry, type EditorEntry } from "@/lib/slideshowEdit";
import { requestMode, urlFresh } from "@/lib/slideshow";
import { cn } from "@/lib/utils";
import { useVideoDecodeCheck } from "@/lib/video";
import { useVideosStartMuted } from "@/lib/videoSound";
import type { MediaUrls, OrientationKeyframe, SlideshowEntry } from "@/types";
import { playedClip, setEndAt, setStartAt, videoLength, type Clip } from "./clip";
import { ClipEditor } from "./ClipEditor";
import { MEDIA_BOX, SPHERE_STAGE } from "./stage";
import { STILL_CLOCK, useSphereSlide, type SphereClock } from "./useSphereSlide";

// URLs by media ID, with when they were asked for: an entry shown again within urlFresh's ten
// minutes is not asked for again. The editor keeps it, so it outlives the stage's entries.
export type UrlCache = Map<string, { urls: MediaUrls; at: number }>;

// A 360° video's own keyframes by media ID, as GET /api/media/{id}/keyframes gave them: fetched
// once while the editor is open.
type KeyframeCache = Map<string, readonly OrientationKeyframe[]>;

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
}

// Words over the black box while there is no picture yet, above the sphere's layer.
const BOX_TEXT = "relative flex flex-col items-center gap-2 p-4 text-center text-sm text-white/70";

function freshUrls(cache: UrlCache, mediaId: string | null): MediaUrls | null {
  if (mediaId === null) return null;
  const cached = cache.get(mediaId);
  return cached && urlFresh(cached.at, Date.now()) ? cached.urls : null;
}

// The top of the editor: the active entry as it will look. A photo shows its preview (the original
// until the server has made one), a video plays without the browser's controls, with its clip
// editor under it. A 360° entry is drawn as the show draws it, through the player's own slide
// (useSphereSlide): on a sphere the author can drag, in the item's default view or at the start of
// the entry's own path, and a 360° video along that path, else along the item's own keyframes, as
// it plays. The show's automatic motion is the show's: no photo, flat or 360°, zooms or turns on
// the stage. Each load asks the server for the item's URLs unless the cache has them from the last
// ten minutes; either way the entry keeps the URLs it was shown with until another entry is shown.
export function EditorStage({ entry, hidden, urlCache, controlsRef, onClip, timeZone, emptyText }: EditorStageProps) {
  const mediaId = entry?.media_id ?? null;
  const [loaded, setLoaded] = useState<{ id: string; urls: MediaUrls } | { id: string; failed: true } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const keyframeCache = useRef<KeyframeCache>(new Map()).current;

  // Read on every render, for the first one of an entry the cache holds: its picture shows at once,
  // before the effect below has made the URLs the entry's own.
  const cached = freshUrls(urlCache, mediaId);
  useEffect(() => {
    if (mediaId === null || hidden) return;
    // URLs from the cache become the entry's own, as fetched ones do: the entry stays on them
    // however long it is shown, and the cache's age decides only whether to ask the server.
    const hit = freshUrls(urlCache, mediaId);
    if (hit) {
      setLoaded({ id: mediaId, urls: hit });
      return;
    }
    let live = true;
    api
      .getMediaUrls(mediaId)
      .then((urls) => {
        urlCache.set(mediaId, { urls, at: Date.now() });
        if (live) setLoaded({ id: mediaId, urls });
      })
      .catch((e) => {
        if (!live) return;
        console.error("Failed to load the entry's URL:", e);
        setLoaded({ id: mediaId, failed: true });
      });
    return () => {
      live = false;
    };
  }, [mediaId, hidden, attempt, urlCache]);

  // Hidden, nothing of the entry is mounted: its video and its sphere are given up, and none is
  // made until the stage shows again.
  if (hidden) return <div className={MEDIA_BOX} />;
  if (!entry) {
    return (
      <div className={cn(MEDIA_BOX, "p-4 text-center text-sm text-white/70")}>
        {emptyText}
      </div>
    );
  }

  const mine = loaded?.id === mediaId ? loaded : null;
  const urls = cached ?? (mine && "urls" in mine ? mine.urls : null);
  const failed = !urls && mine !== null && "failed" in mine;
  const name = [itemKind(entry.item.media_type), (entry.item.taken_at && formatDay(entry.item.taken_at, timeZone)) || "no date"].join(", ");

  if (!urls) {
    return (
      <div className={cn(MEDIA_BOX, "flex-col gap-2 p-4 text-sm text-white/70")}>
        {failed ? (
          <>
            <p>Could not load this item.</p>
            <TryAgain onClick={() => setAttempt((n) => n + 1)} />
          </>
        ) : (
          <p>Loading…</p>
        )}
      </div>
    );
  }

  if (isVideoEntry(entry)) {
    // A key per entry: each starts on a fresh element, at its clip's start, and two entries of one
    // video keep their own place.
    return (
      <VideoStage
        key={entry.key}
        entry={entry}
        url={urls.url}
        name={name}
        controlsRef={controlsRef}
        keyframeCache={keyframeCache}
        onClip={(clip, coalesce) => onClip(entry.key, clip, coalesce)}
      />
    );
  }
  if (entry.item.media_type === "photo_360") {
    // A key per entry too: two entries of one photo may start on two paths.
    return <SpherePhotoStage key={entry.key} entry={entry} url={urls.preview_url ?? urls.url} name={name} />;
  }
  return (
    <div className={MEDIA_BOX}>
      <img
        key={entry.media_id}
        src={urls.preview_url ?? urls.url}
        alt={name}
        // As the player asks for a flat photo, without CORS, so the browser's cache serves either a
        // copy it can use.
        crossOrigin={requestMode(entry.item.media_type) ?? undefined}
        decoding="async"
        draggable={false}
        className="max-h-full max-w-full object-contain"
      />
    </div>
  );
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

// What the slide reads of an entry: the item's type and default view, and the entry's path. One
// object while those stay as they are, compared by value: a change of the clip, the sound or the
// time leaves the sphere, and a view the author dragged to, as they are, and so does a copy of the
// item with nothing new for the slide (a renewed tile, in the entry on show and in the undo steps,
// which undo and redo then bring back).
function useSlideEntry(entry: EditorEntry): SlideshowEntry {
  const { item, motion } = entry;
  const key = JSON.stringify([
    item.id,
    item.media_type,
    item.initial_yaw ?? null,
    item.initial_pitch ?? null,
    item.initial_fov ?? null,
    motion ?? null,
  ]);
  const kept = useRef<{ key: string; entry: SlideshowEntry } | null>(null);
  if (kept.current?.key !== key) kept.current = { key, entry: { item, motion } };
  return kept.current.entry;
}

// The box of a 360° entry: the sphere's element, and over it what stands in for the picture while
// there is none.
function SphereBox({
  stageRef,
  name,
  failure,
  cover,
  onPointer,
}: {
  stageRef: MutableRefObject<HTMLDivElement | null>;
  name: string;
  failure: "unavailable" | "lost" | null;
  // Over the sphere's element: the words while there is no picture yet, or a video's decode
  // notice. Not shown with a WebGL notice, which takes the sphere's place.
  cover: ReactNode;
  onPointer?: Pick<HTMLAttributes<HTMLDivElement>, "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel">;
}) {
  return (
    <>
      <div ref={stageRef} role="img" aria-label={name} className={SPHERE_STAGE} {...onPointer} />
      {failure ? <WebGLNotice failure={failure} /> : cover}
    </>
  );
}

// A 360° photo on the sphere, as the show starts its slide: the preview (2048 px, still
// equirectangular) or the original, loaded with CORS as every 360° picture is (a texture needs it,
// and the browser's cache must hold a copy the show can use). Only loaded, not decoded: the
// texture's upload decodes it.
function SpherePhotoStage({ entry, url, name }: { entry: EditorEntry; url: string; name: string }) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const clockRef = useRef<SphereClock>(STILL_CLOCK);
  const [image, setImage] = useState<{ url: string; prepared: Prepared } | { url: string; failed: true } | null>(null);
  const [attempt, setAttempt] = useState(0);

  const mine = image?.url === url ? image : null;
  const prepared = mine && "prepared" in mine ? mine.prepared : null;
  const slideEntry = useSlideEntry(entry);
  // Before the picture's effect below, so that the slide is disposed before its media is freed.
  const failure = useSphereSlide(stageRef, prepared, slideEntry, clockRef);

  useEffect(() => {
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    const mode = requestMode(entry.item.media_type);
    if (mode) img.crossOrigin = mode;
    let live = true;
    const onLoad = () => {
      if (live) setImage({ url, prepared: { kind: "image", el: img } });
    };
    const onError = () => {
      if (live) setImage({ url, failed: true });
    };
    img.addEventListener("load", onLoad);
    img.addEventListener("error", onError);
    img.src = url;
    return () => {
      live = false;
      img.removeEventListener("load", onLoad);
      img.removeEventListener("error", onError);
      // The sphere's texture has the picture already; the element loads nothing more.
      img.removeAttribute("src");
    };
  }, [url, attempt, entry.item.media_type]);

  return (
    <div className={MEDIA_BOX}>
      <SphereBox
        stageRef={stageRef}
        name={name}
        failure={failure}
        cover={
          prepared === null && (
            <div className={BOX_TEXT}>
              {mine && "failed" in mine ? (
                <>
                  <p>Could not load this picture.</p>
                  <TryAgain
                    onClick={() => {
                      setImage(null);
                      setAttempt((n) => n + 1);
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
    </div>
  );
}

function VideoStage({
  entry,
  url,
  name,
  controlsRef,
  keyframeCache,
  onClip,
}: {
  entry: EditorEntry;
  url: string;
  name: string;
  controlsRef: MutableRefObject<VideoControls | null>;
  keyframeCache: KeyframeCache;
  onClip: (clip: Clip, coalesce?: string) => void;
}) {
  // A flat video is the <video> React renders here. A 360° video's element stays out of the
  // document, as the player's and the gallery's do, and is the sphere's texture; the stage still
  // owns it: it plays, pauses, seeks and mutes it, and the slide only draws it.
  const sphere = entry.item.media_type === "video_360";
  const videoRef = useRef<HTMLVideoElement | null>(null);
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
    const video = videoRef.current;
    if (!video) return;
    Promise.resolve(video.play()).catch(() => {
      // A browser that refuses (no click yet, a file it cannot play) leaves it paused.
    });
  }

  function togglePlayback() {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) play();
    else video.pause();
  }

  function seek(seconds: number) {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = seconds;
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
        const video = videoRef.current;
        if (video) video.muted = !video.muted;
      },
      setStartHere: () => handlersRef.current.setStartHere(),
      setEndHere: () => handlersRef.current.setEndHere(),
    };
    controlsRef.current = controls;
    return () => {
      if (controlsRef.current === controls) controlsRef.current = null;
    };
  }, [controlsRef]);

  // What the element's events do, the same for both kinds of video.
  function onLoadedMetadata(video: HTMLVideoElement) {
    setFileLength(Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null);
    // The entry starts where its clip does, as the show will.
    const start = latest.current.clip.start;
    if (start !== null && video.currentTime === 0) seek(start);
  }

  function onDurationChange(video: HTMLVideoElement) {
    const d = video.duration;
    if (Number.isFinite(d) && d > 0) setFileLength(d);
  }

  function onTimeUpdate(video: HTMLVideoElement) {
    setTime(video.currentTime);
    decode.check(video);
    const stop = clipStop.current;
    if (stop !== null && video.currentTime >= stop) {
      clipStop.current = null;
      video.pause();
    }
  }

  function onPause() {
    clipStop.current = null;
    setPlaying(false);
  }

  // ── A 360° video ───────────────────────────────────────────────────────────

  // Muted or with sound as the Video sound setting says, read once as the entry is shown, as
  // FullSizeVideo reads it for a flat video.
  const startMuted = useVideosStartMuted();
  const [initialMuted] = useState(startMuted);
  const events = { onLoadedMetadata, onDurationChange, onTimeUpdate, onPause, check: decode.check };
  const eventsRef = useRef(events);
  eventsRef.current = events;
  const [sphereVideo, setSphereVideo] = useState<HTMLVideoElement | null>(null);

  // The item's own keyframes, which the video follows unless the entry has a path of its own: the
  // item's when the host gave them, else from the cache or the server, as the player gets them.
  // undefined while they are on their way; null when the sphere needs none.
  const itemId = entry.item.id;
  const inlineKeyframes = entry.item.keyframes;
  const needsKeyframes = sphere && spherePathOf(entry.motion) === null;
  const [fetched, setFetched] = useState<readonly OrientationKeyframe[] | null>(() => keyframeCache.get(itemId) ?? null);
  const keyframes = needsKeyframes ? (inlineKeyframes ?? fetched ?? undefined) : null;
  const waitingForKeyframes = keyframes === undefined;
  useEffect(() => {
    if (!waitingForKeyframes) return;
    let live = true;
    api.getKeyframes(itemId).then(
      (list) => {
        const own = Array.isArray(list) ? list : [];
        keyframeCache.set(itemId, own);
        if (live) setFetched(own);
      },
      // As in the show: a failed request counts as no keyframes, and the video plays in its
      // default view. Not kept, so the next showing asks again.
      () => {
        if (live) setFetched([]);
      },
    );
    return () => {
      live = false;
    };
  }, [waitingForKeyframes, itemId, keyframeCache]);

  const prepared = useMemo<Prepared | null>(
    () => (sphereVideo && keyframes !== undefined ? { kind: "video", el: sphereVideo, keyframes } : null),
    [sphereVideo, keyframes],
  );
  // The path's time is the video's own; only while it plays does a drag's hold count down.
  const clockRef = useRef<SphereClock>({
    time: () => videoRef.current?.currentTime ?? 0,
    playing: () => {
      const video = videoRef.current;
      return video !== null && !video.paused && !video.ended;
    },
  });
  const sphereRef = useRef<HTMLDivElement | null>(null);
  const slideEntry = useSlideEntry(entry);
  // Before the element's effect below, so that the slide is disposed before its media is freed.
  const glFailure = useSphereSlide(sphereRef, prepared, slideEntry, clockRef);

  useEffect(() => {
    if (!sphere) return;
    const video = document.createElement("video");
    // With CORS, as every 360° item is loaded, and before the source: the mode is read when the
    // load starts.
    const mode = requestMode(entry.item.media_type);
    if (mode) video.crossOrigin = mode;
    // As the player loads it: enough to have a first frame for the sphere before it plays.
    video.preload = "auto";
    // Without it an iPhone plays a video in its own full-screen player.
    video.playsInline = true;
    video.setAttribute("playsinline", "");
    video.muted = initialMuted;
    const listeners: Record<string, () => void> = {
      loadedmetadata: () => eventsRef.current.onLoadedMetadata(video),
      durationchange: () => eventsRef.current.onDurationChange(video),
      timeupdate: () => eventsRef.current.onTimeUpdate(video),
      play: () => setPlaying(true),
      pause: () => eventsRef.current.onPause(),
      loadeddata: () => eventsRef.current.check(video),
      error: () => eventsRef.current.check(video),
    };
    for (const [type, listener] of Object.entries(listeners)) video.addEventListener(type, listener);
    videoRef.current = video;
    video.src = url;
    setSphereVideo(video);
    return () => {
      for (const [type, listener] of Object.entries(listeners)) video.removeEventListener(type, listener);
      if (videoRef.current === video) videoRef.current = null;
      // Freed as the player frees its own: paused, without a source, and emptied.
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [sphere, url, initialMuted, entry.item.media_type]);

  // A tap on the sphere plays or pauses, as a click on a flat video does; a drag only looks around.
  const [tap] = useState(createTapDetector);

  return (
    <div className="flex flex-col sm:min-h-0 sm:flex-1 short:flex-none">
      <div className={MEDIA_BOX}>
        {sphere ? (
          <SphereBox
            stageRef={sphereRef}
            name={name}
            failure={glFailure}
            cover={
              prepared === null ? (
                <p className={BOX_TEXT}>Loading…</p>
              ) : (
                decode.unsupported && <VideoDecodeNotice />
              )
            }
            onPointer={{
              onPointerDown: (e) => tap.down(e.pointerId, e.clientX, e.clientY, e.timeStamp, e.button === 0, e.pointerType),
              onPointerMove: (e) => tap.move(e.pointerId, e.clientX, e.clientY),
              onPointerUp: (e) => {
                if (tap.up(e.pointerId, e.clientX, e.clientY, e.timeStamp)) togglePlayback();
              },
              onPointerCancel: (e) => tap.cancel(e.pointerId),
            }}
          />
        ) : (
          <>
            <FullSizeVideo
              ref={videoRef}
              src={url}
              aria-label={name}
              preload="metadata"
              playsInline
              crossOrigin={requestMode(entry.item.media_type) ?? undefined}
              onClick={togglePlayback}
              onLoadedMetadata={(e) => onLoadedMetadata(e.currentTarget)}
              onDurationChange={(e) => onDurationChange(e.currentTarget)}
              onTimeUpdate={(e) => onTimeUpdate(e.currentTarget)}
              onPlay={() => setPlaying(true)}
              onPause={onPause}
              onLoadedData={decode.handlers.onLoadedData}
              onError={decode.handlers.onError}
              className="max-h-full max-w-full"
            />
            {decode.unsupported && <VideoDecodeNotice />}
          </>
        )}
      </div>
      <div className="shrink-0 bg-background">
        <ClipEditor
          clip={clip}
          length={length}
          time={time}
          playing={playing}
          onSeek={seek}
          onTogglePlay={togglePlayback}
          onPlayClip={playClip}
          onSetStart={setStartHere}
          onSetEnd={setEndHere}
          onChange={(next, coalesce) => onClip(next, coalesce)}
        />
      </div>
    </div>
  );
}
