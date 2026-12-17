import { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import type { OrientationKeyframe } from "@/types";
import { easeInOutCubic, interpolateKeyframes, LOOK_BLEND_MS, LOOK_HOLD_MS } from "@/lib/cameraPath";
import { useSubtitles } from "@/lib/subtitles";
import { videoDecodeFailed } from "@/lib/video";
import { listenVideoKeys } from "@/lib/videoKeys";
import { startVideo, useVideosStartMuted } from "@/lib/videoSound";
import { PlaybackFlash } from "./PlaybackFlash";
import { Subtitles, SubtitlesButton } from "./Subtitles";
import VideoDecodeNotice from "./VideoDecodeNotice";
import ViewerHeader from "./ViewerHeader";
import { createTapDetector } from "./gestures";
import { usePlaybackFlash } from "./usePlaybackFlash";
import { createSphereView } from "./sphereControls";
import { DEFAULT_FOV } from "./sphereMath";
import WebGLNotice, { type SphereFailure } from "./WebGLNotice";

// Stable reference — avoids re-running useEffect when no keyframes are passed
const EMPTY_KEYFRAMES: OrientationKeyframe[] = [];

interface Props {
  url: string;
  onClose: () => void;
  /** Keyframe fov is in the same short-side convention as initialFov. */
  keyframes?: OrientationKeyframe[];
  initialYaw?: number | null;
  initialPitch?: number | null;
  /** Degrees across the shorter side of the viewport (see sphereMath.ts). */
  initialFov?: number | null;
  /** When true: fills parent container (no fixed overlay). Used in GamePage. */
  contained?: boolean;
  /** Returns the view on screen; fov in the same short-side convention as initialFov. */
  captureRef?: React.MutableRefObject<(() => { yaw: number; pitch: number; fov: number }) | null>;
  captureTimeRef?: React.MutableRefObject<(() => number) | null>;
  controlRef?: React.MutableRefObject<{ pause: () => void; seek: (t: number) => void; seekAndApply: (t: number) => void } | null>;
  /**
   * A tap or click on the picture plays or pauses (default true). The view editor turns it off:
   * there a click or a small nudge of the view would restart playback and change the time the
   * next keyframe stores. The play button and Space still work.
   */
  tapToPlay?: boolean;
  /**
   * Plays each video as it opens (default true). The view editor turns it off: the video then
   * waits paused on its first frame, in the view the keyframes give at 0:00, where a keyframe
   * usually goes. Read as each url starts.
   */
  autoPlay?: boolean;
  /**
   * The item whose subtitles it shows, over the picture and not in the sphere, so they stay in
   * sight however the view turns. Left out, it shows none, as in a Game round, where what is said
   * could give the place away.
   */
  subtitlesOf?: string;
  /** See Subtitles: where they are drawn (over the bottom of the picture when left out), and whether C changes them. */
  subtitleSlot?: HTMLElement | null;
  subtitleKeys?: boolean;
}

function fmt(s: number) {
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

function orientation(yaw: number, pitch: number): THREE.Quaternion {
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, 0, "YXZ"));
}

const iconButton =
  "flex h-7 w-7 shrink-0 items-center justify-center rounded hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 touch:h-11 touch:w-11";

export default function Video360({
  url,
  onClose,
  keyframes = EMPTY_KEYFRAMES,
  initialYaw,
  initialPitch,
  initialFov,
  contained = false,
  captureRef,
  captureTimeRef,
  controlRef,
  tapToPlay = true,
  autoPlay = true,
  subtitlesOf,
  subtitleSlot,
  subtitleKeys,
}: Props) {
  const yaw = initialYaw ?? 0;
  const pitch = initialPitch ?? 0;
  const fov = initialFov ?? DEFAULT_FOV;
  const keyframesRef = useRef(keyframes);
  useEffect(() => { keyframesRef.current = keyframes; }, [keyframes]);
  const tapToPlayRef = useRef(tapToPlay);
  useEffect(() => { tapToPlayRef.current = tapToPlay; }, [tapToPlay]);
  const autoPlayRef = useRef(autoPlay);
  useEffect(() => { autoPlayRef.current = autoPlay; }, [autoPlay]);
  // Read as each video starts: a setting that loads or changes later leaves the one playing alone.
  const startMuted = useVideosStartMuted();
  const startMutedRef = useRef(startMuted);
  useEffect(() => { startMutedRef.current = startMuted; }, [startMuted]);
  const mountRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The same element, for what is drawn over it.
  const [element, setElement] = useState<HTMLVideoElement | null>(null);
  const subtitles = useSubtitles(subtitlesOf ?? null);
  const [playing, setPlaying] = useState(autoPlay);
  const [muted, setMuted] = useState(startMuted);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  // The url whose picture the browser cannot decode; a new url starts unflagged.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [glFailure, setGlFailure] = useState<SphereFailure | null>(null);
  const [flash, showFlash] = usePlaybackFlash();

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  }, []);

  useEffect(() => {
    const mount = mountRef.current!;

    // Off-DOM video element — required for Three.js VideoTexture
    const video = document.createElement("video");
    const texture = new THREE.VideoTexture(video);
    texture.colorSpace = THREE.SRGBColorSpace;

    // --- Keyframe automation ---
    let userOverride = false;
    let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
    let blendStartTime: number | null = null;
    const blendFromQuat = new THREE.Quaternion();
    let blendFromFov = fov;

    // Back on the keyframe path, blending over LOOK_BLEND_MS from wherever the view is now.
    function resumeAutomation() {
      if (cooldownTimer) clearTimeout(cooldownTimer);
      cooldownTimer = null;
      blendFromQuat.copy(view.camera.quaternion);
      blendFromFov = view.getFov();
      blendStartTime = performance.now();
      userOverride = false;
    }

    // --- User override: disable automation on interaction, resume with blend after 5s inactivity ---
    function onUserInteract() {
      userOverride = true;
      blendStartTime = null;
      if (cooldownTimer) clearTimeout(cooldownTimer);
      cooldownTimer = setTimeout(resumeAutomation, LOOK_HOLD_MS);
    }

    const created = createSphereView(
      mount,
      texture,
      { yaw, pitch, fov },
      {
        onInteract: onUserInteract,
        onContextLost: () => {
          // No picture: stop the sound too rather than play on behind the notice.
          video.pause();
          setGlFailure("lost");
        },
        onContextRestored: () => setGlFailure(null),
      }
    );
    if (!created) {
      // Nothing loaded yet (no src), so nothing to undo; the texture is already disposed.
      setGlFailure("unavailable");
      return;
    }
    setGlFailure(null);
    const view = created;

    videoRef.current = video;
    setElement(video);
    video.crossOrigin = "anonymous";
    video.src = url;
    video.loop = true;
    video.playsInline = true;
    // Muted or with sound as the user's setting says. A browser that allows no sound yet gets it
    // muted, and one that refuses even that leaves it paused: the bar then says so.
    let live = true;
    if (autoPlayRef.current) {
      startVideo(video, startMutedRef.current).then((nowMuted) => {
        if (!live) return;
        setMuted(nowMuted);
        setPlaying(!video.paused);
      });
    } else {
      // Paused on the first frame, which the browser still loads and VideoTexture still uploads.
      // The render loop follows the keyframes only while playing, so put the view where they
      // have it at 0:00, as a seek from the editor's list does. Play is a click or a key, which
      // lets the browser give it sound.
      video.muted = startMutedRef.current;
      setPlaying(false);
      const o = interpolateKeyframes(keyframesRef.current, 0);
      if (o) {
        view.setOrientation(orientation(o.yaw, o.pitch));
        view.setFov(o.fov);
      }
    }
    setMuted(video.muted);

    const onLoadedMetadata = () => setDuration(video.duration);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onDecodeCheck = () => {
      if (videoDecodeFailed(video)) setFailedUrl(url);
    };
    video.addEventListener("loadedmetadata", onLoadedMetadata);
    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("loadeddata", onDecodeCheck);
    video.addEventListener("error", onDecodeCheck);

    if (captureRef) {
      captureRef.current = view.getView;
    }
    if (captureTimeRef) {
      captureTimeRef.current = () => video.currentTime;
    }
    if (controlRef) {
      controlRef.current = {
        pause: () => video.pause(),
        seek: (t: number) => { video.currentTime = t; },
        seekAndApply: (t: number) => {
          video.currentTime = t;
          video.pause();
          const o = interpolateKeyframes(keyframesRef.current, t);
          if (o) {
            view.setOrientation(orientation(o.yaw, o.pitch));
            view.setFov(o.fov);
          }
        },
      };
    }

    function onTimeUpdate() {
      setCurrentTime(video.currentTime);
      onDecodeCheck();
    }
    video.addEventListener("timeupdate", onTimeUpdate);

    const togglePlayback = () => {
      if (video.paused) {
        video.play().catch(() => {});
        showFlash("play");
      } else {
        video.pause();
        showFlash("pause");
      }
    };

    const stopVideoKeys = listenVideoKeys(() => ({ togglePlayback, toggleMute }));
    mount.focus();

    // A tap or click on the picture plays or pauses; drags and pinches only move the view.
    const canvas = view.canvas;
    const tap = createTapDetector();
    const onTapDown = (e: PointerEvent) =>
      tap.down(e.pointerId, e.clientX, e.clientY, e.timeStamp, e.button === 0, e.pointerType);
    const onTapMove = (e: PointerEvent) => tap.move(e.pointerId, e.clientX, e.clientY);
    const onTapUp = (e: PointerEvent) => {
      if (!tap.up(e.pointerId, e.clientX, e.clientY, e.timeStamp) || !tapToPlayRef.current) return;
      // A tap does not look around. Its pointerdown paused the keyframe path like a drag does,
      // which would leave the camera frozen for the cooldown once the video plays.
      resumeAutomation();
      togglePlayback();
    };
    const onTapCancel = (e: PointerEvent) => tap.cancel(e.pointerId);
    canvas.addEventListener("pointerdown", onTapDown);
    canvas.addEventListener("pointermove", onTapMove);
    canvas.addEventListener("pointerup", onTapUp);
    canvas.addEventListener("pointercancel", onTapCancel);

    let rafId: number;
    const animate = () => {
      rafId = requestAnimationFrame(animate);
      if (!userOverride && !video.paused) {
        const o = interpolateKeyframes(keyframesRef.current, video.currentTime);
        if (o) {
          let alpha = 1;
          if (blendStartTime !== null) {
            const elapsed = performance.now() - blendStartTime;
            alpha = easeInOutCubic(Math.min(elapsed / LOOK_BLEND_MS, 1));
            if (elapsed >= LOOK_BLEND_MS) blendStartTime = null;
          }

          view.setOrientation(
            new THREE.Quaternion().slerpQuaternions(blendFromQuat, orientation(o.yaw, o.pitch), alpha)
          );
          view.setFov(blendFromFov + (o.fov - blendFromFov) * alpha);
        }
      }
      // No texture.needsUpdate here: VideoTexture flags each newly presented frame itself
      // (requestVideoFrameCallback), so a paused or undecodable video uploads nothing. Flagging it
      // every tick re-sent the whole 5760×2880 frame to the GPU 60 times a second.
      view.render();
    };
    animate();

    return () => {
      live = false;
      if (captureRef) captureRef.current = null;
      if (captureTimeRef) captureTimeRef.current = null;
      if (controlRef) controlRef.current = null;
      cancelAnimationFrame(rafId);
      if (cooldownTimer) clearTimeout(cooldownTimer);
      video.removeEventListener("loadedmetadata", onLoadedMetadata);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("loadeddata", onDecodeCheck);
      video.removeEventListener("error", onDecodeCheck);
      video.removeEventListener("timeupdate", onTimeUpdate);
      stopVideoKeys();
      canvas.removeEventListener("pointerdown", onTapDown);
      canvas.removeEventListener("pointermove", onTapMove);
      canvas.removeEventListener("pointerup", onTapUp);
      canvas.removeEventListener("pointercancel", onTapCancel);
      video.pause();
      video.src = "";
      videoRef.current = null;
      setElement(null);
      view.dispose();
    };
  }, [url, yaw, pitch, fov, captureRef, captureTimeRef, controlRef, showFlash, toggleMute]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  };

  const seek = (t: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = t;
  };

  const controls = (
    <div className="flex shrink-0 items-center gap-1 bg-black/70 px-2 py-1 text-sm text-white backdrop-blur-sm touch:py-0">
      <button type="button" onClick={togglePlay} className={iconButton} aria-label={playing ? "Pause" : "Play"}>
        {playing ? (
          <Pause className="h-4 w-4" fill="currentColor" aria-hidden="true" />
        ) : (
          <Play className="h-4 w-4" fill="currentColor" aria-hidden="true" />
        )}
      </button>
      <button type="button" onClick={toggleMute} className={iconButton} aria-label={muted ? "Unmute" : "Mute"}>
        {muted ? <VolumeX className="h-4 w-4" aria-hidden="true" /> : <Volume2 className="h-4 w-4" aria-hidden="true" />}
      </button>
      <span className="w-9 shrink-0 text-xs tabular-nums">{fmt(currentTime)}</span>
      {/* A tall box: tapping anywhere near the track seeks or grabs it. */}
      <input
        type="range"
        aria-label="Seek"
        aria-valuetext={`${fmt(currentTime)} of ${fmt(duration)}`}
        min={0}
        max={duration || 1}
        step={0.1}
        value={currentTime}
        onChange={(e) => seek(Number(e.target.value))}
        className="h-4 min-w-0 flex-1 cursor-pointer accent-white touch:h-11"
      />
      <span className="w-9 shrink-0 text-right text-xs tabular-nums">{fmt(duration)}</span>
      {subtitles.tracks.length > 0 && <SubtitlesButton subtitles={subtitles} className={iconButton} />}
    </div>
  );

  const notice = glFailure ? <WebGLNotice failure={glFailure} /> : failedUrl === url && <VideoDecodeNotice />;
  // Without WebGL the video is never loaded, so there is nothing to control.
  const controlBar = glFailure !== "unavailable" && controls;

  const stage = (
    <div className="relative min-h-0 flex-1">
      <div ref={mountRef} className="absolute inset-0 overflow-hidden outline-none" tabIndex={-1} />
      <PlaybackFlash flash={flash} />
      <Subtitles video={element} subtitles={subtitles} slot={subtitleSlot} keys={subtitleKeys} />
      {notice}
    </div>
  );

  if (contained) {
    return (
      <div className="absolute inset-0 flex flex-col bg-black">
        {stage}
        {controlBar}
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-[1000] flex flex-col bg-black">
      <ViewerHeader title="360° video" onClose={onClose} />
      {stage}
      {controlBar}
    </div>
  );
}
