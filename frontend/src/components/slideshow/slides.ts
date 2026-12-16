// A slide's picture: what the show's engine puts on the stage for one entry. A flat photo or video
// is the prepared element itself, moved by a CSS transform; a 360° one is that element as the
// texture of a sphere. A slide is put at a time and draws. It has no clock and never plays, pauses,
// mutes or frees its media, so the engine alone decides what time it is, and an editor can scrub a
// slide the way the show plays it. The saved slideshow's editor also reads and holds a slide's view
// and gives it another path (SlideEdit); the show never does.
import * as THREE from "three";
import { createSphereView } from "@/components/viewer/sphereControls";
import { DEFAULT_FOV } from "@/components/viewer/sphereMath";
import {
  autoSphereTurn,
  flatPathOf,
  flatTransform,
  flatViewAt,
  interpolateKeyframes,
  LOOK_HOLD_MS,
  pathWeight,
  spherePathOf,
  sphereViewAt,
  STILL_FLAT,
  type FlatView,
  type SphereAngles,
} from "@/lib/cameraPath";
import { slideMotion, slideValueText, type SlideMotion } from "@/lib/slideshow";
import { layoutFactor, placement, type Placement, type Size } from "@/lib/zoom";
import type { Prepared, Slide, SlideContext, SlideEdit } from "./contracts";

type FlatMotion = Extract<SlideMotion, { kind: "flat" }>;
type SphereMotion = Extract<SlideMotion, { kind: "sphere" }>;

// Laid out as ZoomableImage lays its picture out, which is what flatTransform's arithmetic
// assumes: the element fills the stage and object-fit centres the picture in it. A zoomed photo is
// laid out larger still (layoutFactor), which Tailwind's max-width for images would undo. Pointers
// pass through to the stage, which takes the show's taps and swipes.
const FLAT_MEDIA_CLASS = "pointer-events-none absolute inset-0 h-full w-full max-w-none select-none object-contain";

// Appends the slide's layer to the stage at full opacity, with nothing drawn yet: the caller puts
// it at a time with frame() before the browser paints. "webgl": the device gave no WebGL context
// for a 360° item; the layer is removed again and the media is as it was.
export function createSlide(stage: HTMLElement, prepared: Prepared, context: SlideContext): Slide | "webgl" {
  const layer = document.createElement("div");
  // Its own black background, so two layers crossfade as whole pictures whatever their shapes.
  layer.className = "absolute inset-0 bg-black";
  layer.dataset.slide = String(context.index);
  layer.setAttribute("role", "group");
  layer.setAttribute("aria-roledescription", "slide");
  layer.setAttribute("aria-label", slideValueText(context.index, context.count));
  stage.appendChild(layer);

  const motion = slideMotion(context.entry, context.index, context.settings, context.reducedMotion);
  return motion.kind === "flat"
    ? flatSlide(stage, layer, prepared, motion)
    : sphereSlide(layer, prepared, context, motion);
}

// The picture's own size, null until the element knows it: the whole stage then counts as the
// picture.
function naturalSize(prepared: Prepared, out: Size): Size | null {
  if (prepared.kind === "image") {
    out.width = prepared.el.naturalWidth;
    out.height = prepared.el.naturalHeight;
  } else {
    out.width = prepared.el.videoWidth;
    out.height = prepared.el.videoHeight;
  }
  return out.width > 0 && out.height > 0 ? out : null;
}

function flatSlide(stage: HTMLElement, layer: HTMLDivElement, prepared: Prepared, motion: FlatMotion): Slide {
  const el = prepared.el;
  // The path the slide follows: its motion's, until the editor gives it another (edit.setPath).
  let path = motion.path;
  // A video element is used by one slide after another, so every style a slide depends on is set
  // here, the ones an earlier slide may have left included.
  el.className = FLAT_MEDIA_CLASS;
  el.style.transformOrigin = "0 0";
  // A moving video gets a compositor layer of its own; a photo never does. Without one the photo is
  // rastered again at every frame's scale, as sharp as a still <img>; measured headless, that cost
  // raster time and dropped no frame on a GPU (docs/slideshow.md, Step 1). On a layer of its own it
  // could not be laid out larger than the stage (layoutFactor), and a photo with an HDR gain map
  // would show lines.
  const setWillChange = () => {
    el.style.willChange = prepared.kind === "video" && path !== null && path.length >= 2 ? "transform" : "";
  };
  setWillChange();
  layer.appendChild(el);

  const view: FlatView = { ...STILL_FLAT };
  const viewport: Size = { width: 0, height: 0 };
  const natural: Size = { width: 0, height: 0 };
  // What this slide wrote last. A still writes once, however many frames it is drawn for.
  let written: Placement | null = null;
  // A view the editor holds, drawn in place of the path until playing time (a frame with
  // lookDtMs > 0), endLook(), release() or a new path ends it. Unlike a 360° look it never blends
  // back. The show never sets one.
  let look: FlatView | null = null;
  // The path time last drawn, where the editor reads the path's view.
  let lastT = 0;
  let disposed = false;

  const edit: SlideEdit = {
    view() {
      // Copies, so a caller that keeps or changes what it is given moves nothing here.
      if (look) return { kind: "flat", view: { ...look } };
      // The path's own view, not what flatTransform clamps it to on this stage: a keyframe stored
      // from it keeps what the show interpolates there on any screen.
      return { kind: "flat", view: (path && flatViewAt(path, lastT)) ?? { ...STILL_FLAT } };
    },
    look(next) {
      if (next.kind === "flat") look = { ...next.view };
    },
    setPath(next) {
      path = flatPathOf(next);
      look = null;
      // Not on an element a later slide may show by now.
      if (!disposed) setWillChange();
    },
    release() {
      look = null;
    },
  };

  return {
    kind: "flat",
    layer,
    frame(t, lookDtMs) {
      if (disposed) return;
      lastT = t;
      if (lookDtMs > 0) look = null;
      const at = look ?? (path && flatViewAt(path, t, view)) ?? STILL_FLAT;
      // Read on every frame, so the picture follows a resized window or a turned phone at once,
      // paused or not.
      viewport.width = stage.clientWidth;
      viewport.height = stage.clientHeight;
      const state = flatTransform(at, naturalSize(prepared, natural), viewport);
      // A video is drawn as one picture, so it stays as large as the stage.
      const next = placement(state, prepared.kind === "image" ? layoutFactor(state.scale) : 1);
      if (next.size === written?.size && next.transform === written.transform) return;
      el.style.width = next.size;
      el.style.height = next.size;
      el.style.transform = next.transform;
      written = next;
    },
    endLook() {
      look = null;
    },
    failure: () => null,
    dispose() {
      if (disposed) return;
      disposed = true;
      // Out of the document, and otherwise as it is: whoever prepared the element frees it. Not
      // when a later slide already shows it.
      if (el.parentNode === layer) el.remove();
      layer.remove();
    },
    edit,
  };
}

function sphereSlide(
  layer: HTMLDivElement,
  prepared: Prepared,
  context: SlideContext,
  motion: SphereMotion,
): Slide | "webgl" {
  // The layer is in the document by now, so the sphere is made at the stage's real size. The media
  // element itself never enters the document: it is only the texture's source.
  const mount = document.createElement("div");
  mount.className = "absolute inset-0";
  layer.appendChild(mount);

  const video = prepared.kind === "video" ? prepared.el : null;
  const texture = prepared.kind === "video" ? new THREE.VideoTexture(prepared.el) : new THREE.Texture(prepared.el);
  texture.colorSpace = THREE.SRGBColorSpace;
  // A photo is loaded already: the first draw uploads it.
  if (prepared.kind === "image") texture.needsUpdate = true;
  // A video's texture uploads each frame the video presents from now on. A video that was sought
  // ahead and waits paused presented its frame before the texture existed, and presents no other
  // until it plays: without one upload of that frame the sphere would stay black.
  let firstFrameDue = video !== null;

  const item = context.entry.item;
  const initial: SphereAngles = {
    yaw: item.initial_yaw ?? 0,
    pitch: item.initial_pitch ?? 0,
    fov: item.initial_fov ?? DEFAULT_FOV,
  };

  // The viewer turned or zoomed the view and the path has not taken it back yet.
  let looked = false;
  // Show time since they last did. It stands still while the show is paused, so a paused viewer
  // looks around for as long as they like.
  let lookMs = 0;
  // The hold is over and the path is taking the view back, from blendFrom.
  let blending = false;
  let lost = false;

  const view = createSphereView(mount, texture, initial, {
    onInteract: () => {
      looked = true;
      lookMs = 0;
      blending = false;
    },
    // No way back within a slide: the show says so and moves on, and the next 360° slide makes a
    // context of its own.
    onContextLost: () => {
      lost = true;
    },
  });
  if (!view) {
    // The texture is disposed already, which also took its frame callback off a video.
    layer.remove();
    return "webgl";
  }

  // What moves the view, as slideMotion chose it, until the editor gives the slide another path
  // (edit.setPath): the entry's own path; else, on a 360° video, the item's own keyframes; else the
  // automatic turn.
  let motionPath = motion.path;
  let ownKeyframes = prepared.kind === "video" ? prepared.keyframes : null;
  let useOwn = motion.own;
  let turn = motion.turn;
  // slideMotion's rule for the turn, for when the editor clears a path.
  const turnAllowed = item.media_type === "photo_360" && context.settings.auto_motion && !context.reducedMotion;
  // The editor holds this slide: it looked, gave a path or released. Where nothing else moves the
  // view, the item's default view then does, so a cleared path takes the view back there. In the
  // show a view the viewer turned on such a slide stays where they left it.
  let editing = false;
  // A photo's time is a fraction of its slide; the turn is so many degrees a second.
  const slideSeconds = (context.durationMs ?? 0) / 1000;
  // Where the turn started and when, in the slide's seconds: the default view at 0, and after the
  // viewer looked around, the view they left, from the moment the hold ran out.
  const base: SphereAngles = { ...initial };
  let baseAt = 0;
  // The path time last drawn, where the editor reads the view.
  let lastT = 0;

  // One of each for the slide's life: a frame allocates nothing here.
  const angles: SphereAngles = { yaw: 0, pitch: 0, fov: 0 };
  const euler = new THREE.Euler();
  const orientation = new THREE.Quaternion();
  const blendFrom = new THREE.Quaternion();
  let blendFromFov = initial.fov;
  let disposed = false;

  // Where the view belongs at t, written into `out`: on the entry's own path, else on the item's
  // own keyframes, else on the automatic turn, else, while the editor holds the slide, the item's
  // default view. null: nothing moves this slide (in the show, a 360° video whose item has no
  // keyframes, say), and the view is the viewer's alone.
  function targetAt(t: number, out: SphereAngles): SphereAngles | null {
    if (motionPath) return sphereViewAt(motionPath, t, out);
    if (useOwn && ownKeyframes && ownKeyframes.length > 0) return interpolateKeyframes(ownKeyframes, t, out);
    if (turn) return autoSphereTurn(base, t * slideSeconds - baseAt, out);
    if (!editing) return null;
    out.yaw = initial.yaw;
    out.pitch = initial.pitch;
    out.fov = initial.fov;
    return out;
  }

  const edit: SlideEdit = {
    view() {
      if (!looked) {
        // Where the view belongs at the time last drawn, as the path holds it. The camera shows
        // that view too, but with its yaw brought within -π..π, its field of view narrowed to what
        // a tall stage shows and float error from the round trip, which a keyframe stored from it
        // without a drag would keep.
        const at = targetAt(lastT, { yaw: 0, pitch: 0, fov: 0 });
        if (at) return { kind: "sphere", view: at };
      }
      // A look, held or blending back, or a view that nothing moves: what is on screen.
      return { kind: "sphere", view: view.getView() };
    },
    look(next) {
      if (next.kind !== "sphere" || disposed) return;
      const { yaw, pitch, fov } = next.view;
      // A view with a number that is not finite names no view, and is ignored as one of the other
      // kind is: a yaw or pitch would turn the camera to a NaN orientation, which shows nothing for
      // as long as the look holds, and a field of view would jump to the default.
      if (!Number.isFinite(yaw) || !Number.isFinite(pitch) || !Number.isFinite(fov)) return;
      // As a drag turns the view: at once, then held for as long as a drag's look.
      orientation.setFromEuler(euler.set(pitch, yaw, 0, "YXZ"));
      view.setOrientation(orientation);
      view.setFov(fov);
      looked = true;
      lookMs = 0;
      blending = false;
      editing = true;
    },
    setPath(next, own) {
      motionPath = spherePathOf(next);
      ownKeyframes = own ?? null;
      // As slideMotion would choose for an entry with this path.
      useOwn = item.media_type === "video_360" && motionPath === null;
      turn = turnAllowed && motionPath === null;
      // A turn starts again as on a new slide: from the item's default view at the slide's start,
      // not from where a look before the change left it.
      base.yaw = initial.yaw;
      base.pitch = initial.pitch;
      base.fov = initial.fov;
      baseAt = 0;
      edit.release();
    },
    release() {
      // The next frame finds no look and puts the view on its target at once.
      looked = false;
      blending = false;
      lookMs = 0;
      editing = true;
    },
  };

  return {
    kind: "sphere",
    layer,
    frame(t, lookDtMs) {
      if (disposed) return;
      lastT = t;
      if (video && firstFrameDue && video.readyState >= 2) {
        texture.needsUpdate = true;
        firstFrameDue = false;
      }

      // How much of the path applies: none while a look is held, all of it otherwise.
      let weight = 1;
      if (looked) {
        if (lookDtMs > 0) lookMs += lookDtMs;
        weight = pathWeight(lookMs);
      }
      if (weight > 0) {
        if (looked && !blending) {
          // The hold just ran out: the path takes over from the view on screen.
          blending = true;
          blendFrom.copy(view.camera.quaternion);
          blendFromFov = view.getFov();
          if (turn) {
            // A turn has nowhere it must be, so it does not swing back to where it would have got
            // to meanwhile: it goes on from where the viewer left the view.
            const now = view.getView();
            base.yaw = now.yaw;
            base.pitch = now.pitch;
            base.fov = now.fov;
            baseAt = t * slideSeconds;
          }
        }
        const target = targetAt(t, angles);
        if (target) {
          orientation.setFromEuler(euler.set(target.pitch, target.yaw, 0, "YXZ"));
          let fov = target.fov;
          if (weight < 1) {
            // From the path towards where the blend started, by what is left of it: the same
            // point as from the start towards the path by the weight, with no third quaternion.
            orientation.slerp(blendFrom, 1 - weight);
            fov = blendFromFov + (fov - blendFromFov) * weight;
          }
          view.setOrientation(orientation);
          view.setFov(fov);
        }
        if (weight === 1) {
          looked = false;
          blending = false;
        }
      }
      // Every frame, paused or not: a drag turns the sphere while the show stands still.
      view.render();
    },
    endLook() {
      // The hold ends now, and the next frame starts the blend from the view on screen. A blend
      // already on its way goes on: starting it over would jump back to where it began.
      if (looked && lookMs < LOOK_HOLD_MS) lookMs = LOOK_HOLD_MS;
    },
    failure: () => (lost ? "context-lost" : null),
    dispose() {
      if (disposed) return;
      disposed = true;
      // Gives up the context and the texture. The media element was never in the layer and stays
      // as it is: whoever prepared it frees it.
      view.dispose();
      layer.remove();
    },
    edit,
  };
}
