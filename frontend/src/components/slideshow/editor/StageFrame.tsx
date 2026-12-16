import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { Prepared } from "@/components/slideshow/contracts";
import { tapSlop } from "@/components/viewer/gestures";
import WebGLNotice, { type SphereFailure } from "@/components/viewer/WebGLNotice";
import type { FlatView, SphereAngles, StageView } from "@/lib/cameraPath";
import { flatPanned, flatPinched, flatZoomed, turnedSphere } from "@/lib/pathEdit";
import { cn } from "@/lib/utils";
import { distance, midpoint, wheelZoomFactor, type PinchFrame, type Point, type Size } from "@/lib/zoom";
import { browserScreen, frameSize, previewAspect, type PreviewShape, type StageSlide } from "./pathStage";
import { FOCUS_RING, FRAME_AROUND, FRAME_EDGE, MEDIA_BOX, SPHERE_STAGE } from "./stage";

export interface StageFrameProps {
  // How the slide draws the entry: a flat picture moved by a transform, or a sphere.
  kind: "flat" | "sphere";
  // The frame's name: the item ("photo, May 12, 2024").
  name: string;
  // The screen the entry is previewed on.
  shape: PreviewShape;
  // The line that says how to frame the picture (PathControls renders it): the frame's description.
  hintId: string;
  // The frame element: the slide's stage (useStageSlide).
  stageRef: MutableRefObject<HTMLDivElement | null>;
  // The stage's slide, which the gestures and keys move.
  slideRef: MutableRefObject<StageSlide | null>;
  // The picture: its own size is what a flat gesture moves it by.
  prepared: Prepared | null;
  // Gestures and keys move the view: a slide is drawn, and it is not a flat video playing.
  canFrame: boolean;
  // Why a 360° entry has no picture: WebGLNotice over the box, in place of the cover.
  failure: SphereFailure | null;
  // Over the box: Loading…, a failure with Try again, VideoDecodeNotice. It is the box's last
  // child, after the frame, so it lays itself over the box (absolute), as the notices do.
  cover?: ReactNode;
}

// What a key does to a flat picture: an arrow moves it by a tenth of the frame (with Shift, by
// half), + and − zoom it by a quarter.
const PAN_STEP = 0.1;
const PAN_STEP_SHIFT = 0.5;
const ZOOM_STEP = 1.25;
// What a key does to a sphere: an arrow turns it by 5° (with Shift, 20°), + and − narrow and widen
// its field of view by a tenth.
const TURN_STEP = (5 * Math.PI) / 180;
const TURN_STEP_SHIFT = (20 * Math.PI) / 180;
const FOV_STEP = 0.9;

// A flat picture's drag or pinch, from its first pointer down to its last one up.
interface Gesture {
  // The slide it moves. A new slide (another entry, or the picture prepared again) ends it: its
  // views and sizes are the old picture's. canFrame need not say so, since useStageSlide can
  // dispose a slide and make the next in one flush.
  slide: StageSlide;
  // The pointers down, at most two, each where it is now in frame pixels.
  pointers: Map<number, Point>;
  pointerType: string;
  // Where the frame was in the window, its size and the picture's, as the gesture began.
  left: number;
  top: number;
  frame: Size;
  natural: Size | null;
  // The view on screen as the first pointer went down, which Escape puts back.
  before: StageView;
  // A drag moves the picture from `start` (where its pointer went down, or where it was as a
  // pinch ended) and `startView`, the view then, so it never drifts. A pinch moves it from
  // `startView` and `pinch`: the two pointers as the second went down.
  start: Point;
  startView: FlatView;
  pinch: PinchFrame | null;
  // Past the tap slop, or pinched: the gesture has moved the view, and Escape is the frame's.
  moved: boolean;
}

// The picture's own size, null until the element knows it (the whole frame then counts as the
// picture, as fitRect takes it).
function naturalSize(prepared: Prepared | null): Size | null {
  if (!prepared) return null;
  const size =
    prepared.kind === "image"
      ? { width: prepared.el.naturalWidth, height: prepared.el.naturalHeight }
      : { width: prepared.el.videoWidth, height: prepared.el.videoHeight };
  return size.width > 0 && size.height > 0 ? size : null;
}

// Where a key moves a flat picture, or null when the key does nothing to it. → looks right, so
// the picture moves left; ↓ looks down.
function flatKeyView(key: string, shift: boolean, view: FlatView, natural: Size | null, frame: Size): FlatView | null {
  const step = shift ? PAN_STEP_SHIFT : PAN_STEP;
  switch (key) {
    case "ArrowLeft":
      return flatPanned(view, step * frame.width, 0, natural, frame);
    case "ArrowRight":
      return flatPanned(view, -step * frame.width, 0, natural, frame);
    case "ArrowUp":
      return flatPanned(view, 0, step * frame.height, natural, frame);
    case "ArrowDown":
      return flatPanned(view, 0, -step * frame.height, natural, frame);
    case "+":
    case "=":
      return flatZoomed(view, ZOOM_STEP, null, natural, frame);
    case "-":
    case "_":
      return flatZoomed(view, 1 / ZOOM_STEP, null, natural, frame);
    default:
      return null;
  }
}

// Where a key turns a sphere, or null when the key does nothing to it. → turns right (the yaw
// falls), ↑ looks up (the pitch rises).
function sphereKeyView(key: string, shift: boolean, view: SphereAngles): SphereAngles | null {
  const step = shift ? TURN_STEP_SHIFT : TURN_STEP;
  switch (key) {
    case "ArrowLeft":
      return turnedSphere(view, step, 0, 1);
    case "ArrowRight":
      return turnedSphere(view, -step, 0, 1);
    case "ArrowUp":
      return turnedSphere(view, 0, step, 1);
    case "ArrowDown":
      return turnedSphere(view, 0, -step, 1);
    case "+":
    case "=":
      return turnedSphere(view, 0, 0, FOV_STEP);
    case "-":
    case "_":
      return turnedSphere(view, 0, 0, 1 / FOV_STEP);
    default:
      return null;
  }
}

function capture(el: HTMLElement, pointerId: number) {
  try {
    el.setPointerCapture?.(pointerId);
  } catch {
    // The pointer may be gone already; the gesture still works without capture.
  }
}

// The stage of the saved slideshow's editor (#104; docs/slideshow.md, Step 3): the entry on the
// shape of screen it is previewed on, and the gestures and keys that frame it.
//
// The frame is the slide's stage: the slide (useStageSlide) draws in it and owns its children, so
// React renders it empty. Its size is the largest rectangle of the preview's shape that fits the
// box, set before the slide's first frame reads it and again whenever the box or the window
// changes size. The box around it is grey and the frame has a light edge, so the shape shows also
// where the picture's own black bars meet it.
//
// A flat picture is framed here: a drag pans it, the wheel and a pinch zoom it, and the arrow keys,
// + and − do both. A sphere takes its own drag, wheel and pinch on its canvas (createSphereView),
// and the frame adds the keys. Each of them is a look on the slide, held as the slide holds a
// drag's, and none changes the entry: only the camera path controls' buttons store a view.
export function StageFrame({
  kind,
  name,
  shape,
  hintId,
  stageRef,
  slideRef,
  prepared,
  canFrame,
  failure,
  cover,
}: StageFrameProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);

  // A layout effect, so that the frame has its size before the slide, made in a passive effect of
  // the stage around it, reads it for its first frame. Written to the element itself rather than
  // through a render, which would come only after those passive effects.
  useLayoutEffect(() => {
    const box = boxRef.current;
    const frame = stageRef.current;
    if (!box || !frame) return;
    const fit = () => {
      // The box is measured with the frame collapsed. From sm on, the column the box sits in is
      // never narrower than what it holds (a flex item's min-width: auto), so with the frame
      // still at its old size a narrower window would never narrow the box, nor the frame with
      // it. Nothing is drawn between the two writes.
      frame.style.width = "0px";
      frame.style.height = "0px";
      const size = frameSize({ width: box.clientWidth, height: box.clientHeight }, previewAspect(shape, browserScreen()));
      frame.style.width = `${size.width}px`;
      frame.style.height = `${size.height}px`;
    };
    fit();
    // The window's resize also follows a turned phone, whose screen is the preview's shape on
    // "screen"; the observer follows the box when the layout around it changes on its own.
    window.addEventListener("resize", fit);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(box);
    return () => {
      window.removeEventListener("resize", fit);
      observer?.disconnect();
    };
  }, [shape, stageRef]);

  // A gesture under way ends when the picture can no longer be framed: a flat video that starts
  // playing goes back to its path.
  useEffect(() => {
    if (!canFrame) gestureRef.current = null;
  }, [canFrame]);

  // React's wheel listeners are passive, and only one that is not may keep the page from
  // scrolling. While the picture cannot be framed, the wheel is the page's.
  useEffect(() => {
    const el = stageRef.current;
    if (kind !== "flat" || !canFrame || !el) return;
    const frame = el;
    function onWheel(e: WheelEvent) {
      e.preventDefault();
      const slide = slideRef.current;
      const view = slide?.view();
      if (!slide || view?.kind !== "flat") return;
      const rect = frame.getBoundingClientRect();
      const size = { width: frame.clientWidth, height: frame.clientHeight };
      const factor = wheelZoomFactor(e.deltaY, e.deltaMode, e.ctrlKey, size.height);
      const at = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      slide.look({ kind: "flat", view: flatZoomed(view.view, factor, at, naturalSize(prepared), size) });
    }
    frame.addEventListener("wheel", onWheel, { passive: false });
    return () => frame.removeEventListener("wheel", onWheel);
  }, [kind, canFrame, prepared, stageRef, slideRef]);

  // The view on screen, when it is a flat picture's.
  function flatView(): FlatView | null {
    const view = slideRef.current?.view();
    return view?.kind === "flat" ? view.view : null;
  }

  function look(view: FlatView) {
    slideRef.current?.look({ kind: "flat", view });
  }

  function local(e: { clientX: number; clientY: number }, g: Gesture): Point {
    return { x: e.clientX - g.left, y: e.clientY - g.top };
  }

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (kind !== "flat" || !canFrame) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const frame = e.currentTarget;
    let g = gestureRef.current;
    // A pointer that is down already went up where the frame never heard it (let go outside the
    // window, say), and a gesture whose slide has gone was on another picture: this press starts
    // afresh.
    if (g && (g.pointers.has(e.pointerId) || g.slide !== slideRef.current)) g = gestureRef.current = null;
    if (!g) {
      const slide = slideRef.current;
      const before = slide?.view();
      if (!slide || before?.kind !== "flat") return;
      frame.focus({ preventScroll: true });
      capture(frame, e.pointerId);
      const rect = frame.getBoundingClientRect();
      const p = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      gestureRef.current = {
        slide,
        pointers: new Map([[e.pointerId, p]]),
        pointerType: e.pointerType,
        left: rect.left,
        top: rect.top,
        frame: { width: frame.clientWidth, height: frame.clientHeight },
        natural: naturalSize(prepared),
        before,
        start: p,
        startView: before.view,
        pinch: null,
        moved: false,
      };
      return;
    }
    // A third pointer is not the gesture's.
    if (g.pointers.size >= 2) return;
    // A second one: a pinch, from the view on screen now.
    const view = flatView();
    if (!view) return;
    capture(frame, e.pointerId);
    g.pointers.set(e.pointerId, local(e, g));
    const [a, b] = [...g.pointers.values()];
    g.startView = view;
    g.pinch = { mid: midpoint(a, b), dist: distance(a, b) };
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const g = gestureRef.current;
    if (!g?.pointers.has(e.pointerId)) return;
    // Over once the picture can no longer be framed (for a move before the effect above has run),
    // once its slide has gone, and for a mouse that moves with no button held: it was let go where
    // the frame never heard it.
    if (!canFrame || g.slide !== slideRef.current || (e.pointerType === "mouse" && e.buttons === 0)) {
      gestureRef.current = null;
      return;
    }
    const p = local(e, g);
    g.pointers.set(e.pointerId, p);
    if (g.pinch && g.pointers.size === 2) {
      const [a, b] = [...g.pointers.values()];
      g.moved = true;
      look(flatPinched(g.startView, g.pinch, { mid: midpoint(a, b), dist: distance(a, b) }, g.natural, g.frame));
      return;
    }
    const dx = p.x - g.start.x;
    const dy = p.y - g.start.y;
    if (!g.moved && Math.hypot(dx, dy) <= tapSlop(g.pointerType)) return;
    g.moved = true;
    look(flatPanned(g.startView, dx, dy, g.natural, g.frame));
  }

  // A pointer up or cancelled leaves the view where the gesture took it.
  function onPointerEnd(e: ReactPointerEvent<HTMLDivElement>) {
    const g = gestureRef.current;
    if (!g?.pointers.delete(e.pointerId)) return;
    if (g.pointers.size === 0) {
      gestureRef.current = null;
      return;
    }
    // One finger of a pinch lifted: the other goes on as a drag, from where it is and the view now.
    const [rest] = [...g.pointers.values()];
    g.start = rest;
    g.startView = flatView() ?? g.startView;
    g.pinch = null;
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Space on the frame is a video's alone, and listenVideoKeys takes it in the capture phase,
    // before this. On a photo it would scroll the column the stage is in (a phone's, or the
    // Preview column from sm on), moving the picture away under the author's eyes.
    if (e.key === " ") {
      e.preventDefault();
      return;
    }
    if (!canFrame) return;
    const slide = slideRef.current;
    if (e.key === "Escape") {
      const g = gestureRef.current;
      // A drag or a pinch under way goes back to the view before it, and the editor stays open:
      // its listener leaves a key whose default was prevented (keyBelongsToDialog). Otherwise,
      // and for a gesture whose slide has gone (its view was another picture's), Escape is the
      // editor's.
      if (g?.moved && g.slide === slide) {
        e.preventDefault();
        gestureRef.current = null;
        g.slide.look(g.before);
      }
      return;
    }
    const view = slide?.view();
    if (!slide || view?.kind !== kind) return;
    const frame = { width: e.currentTarget.clientWidth, height: e.currentTarget.clientHeight };
    let next: StageView | null = null;
    if (view.kind === "flat") {
      // A frame of no size (a window too short to leave the box any height) shows no picture, and
      // pathEdit takes a flat picture on a screen of no size for the still view: a key would drop
      // the framing without a sign of it, so the key is the page's. A sphere's turn needs no size.
      if (!(frame.width > 0 && frame.height > 0)) return;
      const moved = flatKeyView(e.key, e.shiftKey, view.view, naturalSize(prepared), frame);
      if (moved) next = { kind: "flat", view: moved };
    } else {
      const turned = sphereKeyView(e.key, e.shiftKey, view.view);
      if (turned) next = { kind: "sphere", view: turned };
    }
    // I, O and the rest are the editor's.
    if (!next) return;
    e.preventDefault();
    slide.look(next);
  }

  return (
    <div ref={boxRef} className={cn(MEDIA_BOX, FRAME_AROUND)}>
      <div className={cn("relative shrink-0", FRAME_EDGE)}>
        <div
          ref={stageRef}
          tabIndex={0}
          role="group"
          aria-roledescription="camera view"
          aria-label={name}
          aria-describedby={hintId}
          className={cn(
            "peer relative block overflow-clip-safe bg-black outline-none",
            kind === "flat" ? "touch-none select-none" : SPHERE_STAGE,
          )}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onKeyDown={onKeyDown}
        />
        <div aria-hidden="true" className={FOCUS_RING} />
      </div>
      {failure ? <WebGLNotice failure={failure} /> : cover}
    </div>
  );
}
