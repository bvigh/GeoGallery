// The saved slideshow editor's stage frame (#104; docs/slideshow.md, Step 3): the preview's shape,
// sized in its box, and the gestures and keys that frame the picture. A fake slide holds the view
// it is given and records each look; the views are checked against pathEdit's gesture functions.
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useEffect, useLayoutEffect, useRef, type MutableRefObject } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prepared } from "@/components/slideshow/contracts";
import { flatTransform, type FlatView, type SphereAngles, type StageView } from "@/lib/cameraPath";
import { flatPanned, flatPinched, flatZoomed, turnedSphere } from "@/lib/pathEdit";
import { distance, midpoint, wheelZoomFactor, type PinchFrame, type Point, type Size } from "@/lib/zoom";
import { dragAt, pinchAt, restoreSizedLayout, stubSizedLayout, wheelAt } from "./editorTestUtils";
import type { PreviewShape, StageSlide } from "./pathStage";
import { StageFrame, type StageFrameProps } from "./StageFrame";
import { FOCUS_RING, FRAME_AROUND, FRAME_EDGE, MEDIA_BOX, SPHERE_STAGE } from "./stage";

const NAME = "photo, May 12, 2024";
const SPHERE_NAME = "360° photo, May 12, 2024";
const HINT = "Zoom with the wheel, a pinch or + and −, then drag or use the arrow keys to frame the picture.";

// A 4:3 photo: in the 16:9 frame below it is 600 × 450, with black bars left and right.
const NATURAL: Size = { width: 4000, height: 3000 };
// The gestures' box, which a 16:9 frame fills, away from the window's corner.
const BOX = { w: 800, h: 450 };
const FRAME: Size = { width: 800, height: 450 };
const OFFSET = { left: 100, top: 50 };
// Zoomed in and off the middle, so that every move below has room on every side.
const START: FlatView = Object.freeze({ x: 0.45, y: 0.55, zoom: 4 });
const SPHERE: SphereAngles = Object.freeze({ yaw: 0.5, pitch: 0.2, fov: 70 });
const FLAT_START: StageView = Object.freeze({ kind: "flat", view: START });
const SPHERE_START: StageView = Object.freeze({ kind: "sphere", view: SPHERE });

const UPRIGHT_PHONE = { width: 390, height: 844, orientation: { type: "portrait-primary" } };
// Safari on an iPhone reports the screen upright, whichever way the phone is held.
const SIDEWAYS_PHONE = { width: 390, height: 844, orientation: { type: "landscape-primary" } };
const DESKTOP = { width: 1920, height: 1080, orientation: { type: "landscape-primary" } };

// Replaces the window's screen for one test; afterEach puts the original back. jsdom's has no size,
// and its window is 1024 × 768, 4:3: a test of "screen" needs a screen of another shape.
const restores: (() => void)[] = [];
function setScreen(value: unknown) {
  const original = Object.getOwnPropertyDescriptor(window, "screen");
  Object.defineProperty(window, "screen", { configurable: true, get: () => value });
  restores.push(() => {
    if (original) Object.defineProperty(window, "screen", original);
    else delete (window as unknown as Record<string, unknown>).screen;
  });
}

afterEach(() => {
  cleanup();
  restoreSizedLayout();
  while (restores.length > 0) restores.pop()!();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// A slide that holds the view it is given, as the stage's does, and records each look.
function fakeSlide(initial: StageView | null) {
  const looks: StageView[] = [];
  let current = initial;
  const slide: StageSlide = {
    view: () => current,
    look: (view) => {
      looks.push(view);
      current = view;
    },
    snap: vi.fn(),
  };
  return { slide, looks };
}

function photo(width = NATURAL.width, height = NATURAL.height): Prepared {
  const el = document.createElement("img");
  Object.defineProperty(el, "naturalWidth", { value: width });
  Object.defineProperty(el, "naturalHeight", { value: height });
  return { kind: "image", el };
}

function video(width: number, height: number): Prepared {
  const el = document.createElement("video");
  Object.defineProperty(el, "videoWidth", { value: width });
  Object.defineProperty(el, "videoHeight", { value: height });
  return { kind: "video", el, keyframes: null };
}

function renderFrame(props: Partial<StageFrameProps> = {}, view: StageView | null = FLAT_START) {
  const { slide, looks } = fakeSlide(view);
  const stageRef: MutableRefObject<HTMLDivElement | null> = { current: null };
  const slideRef: MutableRefObject<StageSlide | null> = { current: slide };
  let current: StageFrameProps = {
    kind: "flat",
    name: NAME,
    shape: "16:9",
    hintId: "frame-hint",
    stageRef,
    slideRef,
    prepared: photo(),
    canFrame: true,
    failure: null,
    ...props,
  };
  const ui = (p: StageFrameProps) => (
    <>
      <StageFrame {...p} />
      <p id="frame-hint">{HINT}</p>
    </>
  );
  const result = render(ui(current));
  const frame = screen.getByRole("group", { name: current.name });
  return {
    frame,
    box: frame.parentElement!.parentElement!,
    looks,
    slideRef,
    stageRef,
    rerender(next: Partial<StageFrameProps>) {
      current = { ...current, ...next };
      result.rerender(ui(current));
    },
    unmount: result.unmount,
  };
}

// A frame's size as its inline style gives it.
interface InlineSize {
  width: string;
  height: string;
}
const px = (width: number, height: number): InlineSize => ({ width: `${width}px`, height: `${height}px` });
const sizeOf = (el: HTMLElement): InlineSize => ({ width: el.style.width, height: el.style.height });

function resizeWindow() {
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
}

// A point of the frame (its own pixels) in the window's.
const at = (x: number, y: number): Point => ({ x: OFFSET.left + x, y: OFFSET.top + y });
const inWindow = (p: Point): Point => at(p.x, p.y);

// The wheel turned with the pointer over a point of the frame.
const wheelOver = (el: Element, p: Point, deltaY: number, ctrlKey = false) =>
  wheelAt(el, inWindow(p).x, inWindow(p).y, deltaY, ctrlKey);
// Where the wheel tests point, in the frame's pixels.
const CURSOR: Point = { x: 300, y: 200 };

type PointerKind = "mouse" | "touch" | "pen";
interface PointerInit {
  id?: number;
  pointerType?: PointerKind;
  button?: number;
  buttons?: number;
}

// One pointer event on the frame at a point of the window; a mouse's left button by default, held
// while it moves.
function pointer(
  el: Element,
  type: "pointerDown" | "pointerMove" | "pointerUp" | "pointerCancel",
  p: Point,
  init: PointerInit = {},
) {
  const up = type === "pointerUp" || type === "pointerCancel";
  fireEvent[type](el, {
    pointerId: init.id ?? 1,
    pointerType: init.pointerType ?? "mouse",
    button: init.button ?? 0,
    buttons: init.buttons ?? (up ? 0 : 1),
    clientX: p.x,
    clientY: p.y,
  });
}

// A key pressed on the frame; the event comes back for its defaultPrevented.
function press(el: Element, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = createEvent.keyDown(el, { key, ...init }) as KeyboardEvent;
  fireEvent(el, e);
  return e;
}

const flat = (view: FlatView): StageView => ({ kind: "flat", view });
const sphere = (view: SphereAngles): StageView => ({ kind: "sphere", view });

// The last look (Array.prototype.at is past the project's target).
function lastOf(looks: readonly StageView[]): StageView | undefined {
  return looks[looks.length - 1];
}

// The view a look holds, of the kind the test expects.
function flatOf(look: StageView | undefined): FlatView {
  if (look?.kind !== "flat") throw new Error(`not a flat look: ${JSON.stringify(look)}`);
  return look.view;
}
function sphereOf(look: StageView | undefined): SphereAngles {
  if (look?.kind !== "sphere") throw new Error(`not a 360° look: ${JSON.stringify(look)}`);
  return look.view;
}

// The pinch's two fingers in the frame's pixels, as pathEdit takes them.
const pinchOf = (a: Point, b: Point): PinchFrame => ({ mid: midpoint(a, b), dist: distance(a, b) });

describe("StageFrame's shape", () => {
  it("puts the frame on a grey box, with a light edge around it and its own black inside", () => {
    stubSizedLayout({ w: 1000, h: 400 });
    const { frame, box } = renderFrame();
    expect(box).toHaveClass(...MEDIA_BOX.split(" ").filter((c) => c !== "bg-black"), ...FRAME_AROUND.split(" "));
    expect(box).not.toHaveClass("bg-black");
    const edge = frame.parentElement!;
    expect(edge).toHaveClass("relative", "shrink-0", ...FRAME_EDGE.split(" "));
    expect(edge.firstElementChild).toBe(frame);
    expect(frame).toHaveClass("bg-black", "overflow-clip-safe");
  });

  // The fixed shapes are on a phone held upright, so that one which read the screen would show.
  it.each([
    { name: "16:9", shape: "16:9", screen: UPRIGHT_PHONE, wide: px(711, 400), tall: px(400, 225) },
    { name: "4:3", shape: "4:3", screen: UPRIGHT_PHONE, wide: px(533, 400), tall: px(400, 300) },
    { name: "9:16", shape: "9:16", screen: UPRIGHT_PHONE, wide: px(225, 400), tall: px(400, 711) },
    { name: "a desktop's screen", shape: "screen", screen: DESKTOP, wide: px(711, 400), tall: px(400, 225) },
    { name: "an iPhone held upright", shape: "screen", screen: UPRIGHT_PHONE, wide: px(184, 400), tall: px(400, 865) },
    { name: "an iPhone held sideways", shape: "screen", screen: SIDEWAYS_PHONE, wide: px(865, 400), tall: px(400, 184) },
  ] satisfies { name: string; shape: PreviewShape; screen: unknown; wide: InlineSize; tall: InlineSize }[])(
    "is the largest frame of $name that the box holds, wide or tall",
    ({ shape, screen: reported, wide, tall }) => {
      setScreen(reported);
      stubSizedLayout({ w: 1000, h: 400 });
      const first = renderFrame({ shape });
      expect(sizeOf(first.frame)).toEqual(wide);
      first.unmount();

      stubSizedLayout({ w: 400, h: 1000 });
      const second = renderFrame({ shape });
      expect(sizeOf(second.frame)).toEqual(tall);
    },
  );

  it("follows the window: a narrower box, and a phone turned on its side", () => {
    setScreen(UPRIGHT_PHONE);
    const box = { w: 1000, h: 400 };
    stubSizedLayout(box);
    const { frame } = renderFrame({ shape: "screen" });
    expect(sizeOf(frame)).toEqual(px(184, 400));

    box.w = 300;
    box.h = 1000;
    resizeWindow();
    expect(sizeOf(frame)).toEqual(px(300, 649));

    setScreen(SIDEWAYS_PHONE);
    resizeWindow();
    expect(sizeOf(frame)).toEqual(px(300, 138));
  });

  it("follows the box when the layout around it changes, through a ResizeObserver on the box", () => {
    class FakeResizeObserver {
      static made: FakeResizeObserver[] = [];
      readonly observed: Element[] = [];
      disconnected = false;
      constructor(readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.made.push(this);
      }
      observe(el: Element) {
        this.observed.push(el);
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    const box = { w: 1000, h: 400 };
    stubSizedLayout(box);
    const { frame, box: boxEl, unmount } = renderFrame();
    expect(sizeOf(frame)).toEqual(px(711, 400));
    expect(FakeResizeObserver.made).toHaveLength(1);
    const [observer] = FakeResizeObserver.made;
    expect(observer.observed).toEqual([boxEl]);

    box.w = 640;
    act(() => observer.callback([], observer as unknown as ResizeObserver));
    expect(sizeOf(frame)).toEqual(px(640, 360));

    unmount();
    expect(observer.disconnected).toBe(true);
  });

  it("measures the box with the frame collapsed, so that a frame which holds its box wide still narrows with the window", () => {
    const box = { w: 1000, h: 400 };
    stubSizedLayout(box);
    const { frame, box: boxEl } = renderFrame();
    expect(sizeOf(frame)).toEqual(px(711, 400));
    // From sm on, the column around the box is as wide as what it holds at least (min-width:
    // auto), so the box is never narrower than a frame of so many pixels inside it.
    Object.defineProperty(boxEl, "clientWidth", {
      configurable: true,
      get: () => Math.max(box.w, parseFloat(frame.style.width) || 0),
    });
    box.w = 500;
    resizeWindow();
    expect(sizeOf(frame)).toEqual(px(500, 281));
  });

  it("is sized again when the preview's shape changes", () => {
    stubSizedLayout({ w: 1000, h: 400 });
    const { frame, rerender } = renderFrame({ shape: "16:9" });
    rerender({ shape: "9:16" });
    expect(sizeOf(frame)).toEqual(px(225, 400));
    rerender({ shape: "4:3" });
    expect(sizeOf(frame)).toEqual(px(533, 400));
  });

  it("has its size in a layout effect, before the stage around it makes the slide and draws its first frame", () => {
    stubSizedLayout({ w: 800, h: 450 });
    const measured = vi.fn<(when: string, size: Size) => void>();
    function Stage({ onMeasure }: { onMeasure: (when: string, size: Size) => void }) {
      const stageRef = useRef<HTMLDivElement | null>(null);
      const slideRef = useRef<StageSlide | null>(null);
      const measure = (when: string) =>
        onMeasure(when, { width: stageRef.current!.clientWidth, height: stageRef.current!.clientHeight });
      // The stage's own layout effects run after the frame's.
      useLayoutEffect(() => measure("layout"));
      // Where useStageSlide makes the slide, which reads the frame's size for its first frame.
      useEffect(() => measure("passive"));
      return (
        <StageFrame
          kind="flat"
          name={NAME}
          shape="16:9"
          hintId="frame-hint"
          stageRef={stageRef}
          slideRef={slideRef}
          prepared={null}
          canFrame={false}
          failure={null}
        />
      );
    }
    render(<Stage onMeasure={measured} />);
    expect(measured.mock.calls).toEqual([
      ["layout", { width: 800, height: 450 }],
      ["passive", { width: 800, height: 450 }],
    ]);
  });

  it("stays 0 × 0 in a box of no size", () => {
    stubSizedLayout({ w: 0, h: 0 });
    const { frame } = renderFrame();
    expect(sizeOf(frame)).toEqual(px(0, 0));
  });

  it("stops following the window once it is gone", () => {
    const box = { w: 1000, h: 400 };
    stubSizedLayout(box);
    const { frame, unmount } = renderFrame();
    unmount();
    box.w = 300;
    resizeWindow();
    expect(sizeOf(frame)).toEqual(px(711, 400));
  });
});

describe("StageFrame's frame", () => {
  beforeEach(() => stubSizedLayout(BOX, OFFSET));

  it("is a focusable group named for the item and described by the hint, with a focus ring over it", () => {
    const { frame, stageRef } = renderFrame();
    // The slide's stage: the slide draws in it and owns what is inside.
    expect(stageRef.current).toBe(frame);
    expect(frame).toBeEmptyDOMElement();
    expect(frame).toHaveAttribute("aria-roledescription", "camera view");
    expect(frame).toHaveAccessibleDescription(HINT);
    expect(frame.tabIndex).toBe(0);
    act(() => frame.focus());
    expect(frame).toHaveFocus();
    const ring = frame.nextElementSibling!;
    expect(ring).toHaveAttribute("aria-hidden", "true");
    expect(ring).toHaveClass(...FOCUS_RING.split(" "));
    // The ring shows while the frame before it has the keyboard's focus.
    expect(frame).toHaveClass("peer");
  });

  it("takes every touch on a flat picture, and leaves them to the sphere's canvas on a 360° entry", () => {
    const flatFrame = renderFrame();
    expect(flatFrame.frame).toHaveClass("touch-none", "select-none");
    expect(flatFrame.frame).not.toHaveClass(...SPHERE_STAGE.split(" "));
    flatFrame.unmount();

    const sphereFrame = renderFrame({ kind: "sphere", name: SPHERE_NAME }, SPHERE_START);
    expect(sphereFrame.frame).toHaveClass(...SPHERE_STAGE.split(" "));
    expect(sphereFrame.frame).not.toHaveClass("touch-none");
    expect(sphereFrame.frame).not.toHaveClass("select-none");
  });

  it("shows the cover over the box, and WebGLNotice in its place when the sphere cannot draw", () => {
    const cover = <p className="absolute">Loading…</p>;
    const { box, rerender } = renderFrame({ kind: "sphere", cover }, SPHERE_START);
    expect(box.lastElementChild).toBe(screen.getByText("Loading…"));

    rerender({ failure: "unavailable" });
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(box).toContainElement(screen.getByRole("alert"));
    expect(screen.getByRole("alert")).toHaveTextContent("This device cannot show 360° views (WebGL unavailable).");

    rerender({ failure: "lost" });
    expect(screen.getByRole("alert")).toHaveTextContent("The 360° view stopped: the browser lost its graphics context.");

    rerender({ failure: null });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
  });
});

describe("a flat picture's gestures", () => {
  beforeEach(() => stubSizedLayout(BOX, OFFSET));

  it.each([
    { pointerType: "mouse", slop: 4 },
    { pointerType: "touch", slop: 10 },
    { pointerType: "pen", slop: 10 },
  ] satisfies { pointerType: PointerKind; slop: number }[])(
    "a $pointerType drag pans the picture once it is past $slop px, from where it began",
    ({ pointerType, slop }) => {
      const { frame, looks } = renderFrame();
      pointer(frame, "pointerDown", at(300, 200), { pointerType });
      pointer(frame, "pointerMove", at(300 + slop, 200), { pointerType });
      expect(looks).toEqual([]);

      pointer(frame, "pointerMove", at(301 + slop, 200), { pointerType });
      expect(looks).toEqual([flat(flatPanned(START, slop + 1, 0, NATURAL, FRAME))]);

      pointer(frame, "pointerMove", at(340, 175), { pointerType });
      pointer(frame, "pointerUp", at(340, 175), { pointerType });
      expect(looks).toEqual([
        flat(flatPanned(START, slop + 1, 0, NATURAL, FRAME)),
        flat(flatPanned(START, 40, -25, NATURAL, FRAME)),
      ]);
    },
  );

  it("pans from where the drag began, so a drag past the picture's edge and back leaves it where it was", () => {
    const { frame, looks } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(1200, 200));
    // Held at the picture's left edge: no black shows.
    expect(lastOf(looks)).toEqual(flat(flatPanned(START, 900, 0, NATURAL, FRAME)));
    expect(flatTransform(flatOf(lastOf(looks)), NATURAL, FRAME).x).toBeCloseTo(-400, 6);

    pointer(frame, "pointerMove", at(300, 200));
    const back = flatOf(lastOf(looks));
    expect(back).toEqual(flatPanned(START, 0, 0, NATURAL, FRAME));
    expect(back.x).toBeCloseTo(START.x, 9);
    expect(back.y).toBeCloseTo(START.y, 9);
    expect(back.zoom).toBeCloseTo(START.zoom, 9);
  });

  it("drags along a whole gesture as the pointer helpers send it", () => {
    const { frame, looks } = renderFrame();
    dragAt(frame, at(300, 200), at(260, 230));
    expect(lastOf(looks)).toEqual(flat(flatPanned(START, -40, 30, NATURAL, FRAME)));
  });

  it("pinches about the fingers' midpoint, measured in the frame, and pans by its travel", () => {
    const { frame, looks } = renderFrame();
    const from: [Point, Point] = [{ x: 200, y: 200 }, { x: 300, y: 200 }];
    const to: [Point, Point] = [{ x: 150, y: 220 }, { x: 370, y: 220 }];
    pinchAt(frame, [inWindow(from[0]), inWindow(from[1])], [inWindow(to[0]), inWindow(to[1])]);

    const want = flatPinched(START, pinchOf(...from), pinchOf(...to), NATURAL, FRAME);
    expect(lastOf(looks)).toEqual(flat(want));
    // The fingers spread from 100 px to 220 px apart.
    expect(want.zoom).toBeCloseTo(START.zoom * 2.2, 9);
    // Measured from the window's corner, the midpoint would move the picture elsewhere.
    const fromWindow = flatPinched(
      START,
      pinchOf(inWindow(from[0]), inWindow(from[1])),
      pinchOf(inWindow(to[0]), inWindow(to[1])),
      NATURAL,
      FRAME,
    );
    expect(fromWindow).not.toEqual(want);
    expect(looks.every((look) => look.kind === "flat")).toBe(true);
  });

  it.each([
    { name: "the second", lifted: 2, left: 1 },
    { name: "the first", lifted: 1, left: 2 },
  ])("goes on as a drag from the other finger and the view a pinch left, when $name finger lifts", ({ lifted, left }) => {
    const { frame, looks } = renderFrame();
    const touch = { pointerType: "touch" } as const;
    // Both fingers move during the pinch, so neither is where it went down.
    const fingers: Record<number, [Point, Point]> = {
      1: [{ x: 200, y: 200 }, { x: 180, y: 210 }],
      2: [{ x: 300, y: 200 }, { x: 400, y: 190 }],
    };
    pointer(frame, "pointerDown", inWindow(fingers[1][0]), { ...touch, id: 1 });
    pointer(frame, "pointerDown", inWindow(fingers[2][0]), { ...touch, id: 2 });
    pointer(frame, "pointerMove", inWindow(fingers[1][1]), { ...touch, id: 1 });
    pointer(frame, "pointerMove", inWindow(fingers[2][1]), { ...touch, id: 2 });
    expect(lastOf(looks)).toEqual(
      flat(flatPinched(START, pinchOf(fingers[1][0], fingers[2][0]), pinchOf(fingers[1][1], fingers[2][1]), NATURAL, FRAME)),
    );
    const pinched = flatOf(lastOf(looks));

    const rest = fingers[left][1];
    pointer(frame, "pointerUp", inWindow(fingers[lifted][1]), { ...touch, id: lifted });
    // No slop again: the gesture has moved the picture already.
    pointer(frame, "pointerMove", at(rest.x + 3, rest.y), { ...touch, id: left });
    expect(lastOf(looks)).toEqual(flat(flatPanned(pinched, 3, 0, NATURAL, FRAME)));
    pointer(frame, "pointerMove", at(rest.x + 30, rest.y - 20), { ...touch, id: left });
    expect(lastOf(looks)).toEqual(flat(flatPanned(pinched, 30, -20, NATURAL, FRAME)));
  });

  it("pinches from the view a drag left and from where the first finger is now, and Escape puts back the view before the drag", () => {
    const { frame, looks } = renderFrame();
    const touch = { pointerType: "touch" } as const;
    pointer(frame, "pointerDown", at(200, 200), { ...touch, id: 1 });
    pointer(frame, "pointerMove", at(240, 210), { ...touch, id: 1 });
    const dragged = flatPanned(START, 40, 10, NATURAL, FRAME);
    expect(looks).toEqual([flat(dragged)]);

    const first = { x: 240, y: 210 };
    pointer(frame, "pointerDown", at(340, 210), { ...touch, id: 2 });
    pointer(frame, "pointerMove", at(390, 210), { ...touch, id: 2 });
    const want = flatPinched(dragged, pinchOf(first, { x: 340, y: 210 }), pinchOf(first, { x: 390, y: 210 }), NATURAL, FRAME);
    expect(lastOf(looks)).toEqual(flat(want));
    // Not from the view the drag began with, nor from where the first finger went down.
    expect(want).not.toEqual(
      flatPinched(START, pinchOf(first, { x: 340, y: 210 }), pinchOf(first, { x: 390, y: 210 }), NATURAL, FRAME),
    );
    const down = { x: 200, y: 200 };
    expect(want).not.toEqual(
      flatPinched(dragged, pinchOf(down, { x: 340, y: 210 }), pinchOf(down, { x: 390, y: 210 }), NATURAL, FRAME),
    );

    // Back to the view as the first finger found it, not the one the pinch began from.
    expect(press(frame, "Escape").defaultPrevented).toBe(true);
    expect(lastOf(looks)).toEqual(FLAT_START);
  });

  it("ignores a third finger", () => {
    const { frame, looks } = renderFrame();
    const touch = { pointerType: "touch" } as const;
    pointer(frame, "pointerDown", at(200, 200), { ...touch, id: 1 });
    pointer(frame, "pointerDown", at(300, 200), { ...touch, id: 2 });
    pointer(frame, "pointerDown", at(600, 400), { ...touch, id: 3 });
    pointer(frame, "pointerMove", at(700, 100), { ...touch, id: 3 });
    expect(looks).toEqual([]);

    // The pinch of the first two, the second finger at x.
    const first = { x: 200, y: 200 };
    const pinchTo = (x: number) =>
      flat(flatPinched(START, pinchOf(first, { x: 300, y: 200 }), pinchOf(first, { x, y: 200 }), NATURAL, FRAME));
    pointer(frame, "pointerMove", at(350, 200), { ...touch, id: 2 });
    expect(looks).toEqual([pinchTo(350)]);

    // Its lifting leaves the pinch as it was.
    pointer(frame, "pointerUp", at(700, 100), { ...touch, id: 3 });
    pointer(frame, "pointerMove", at(400, 200), { ...touch, id: 2 });
    expect(looks).toEqual([pinchTo(350), pinchTo(400)]);
  });

  it("leaves the view where a cancelled gesture took it", () => {
    const { frame, looks } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200), { pointerType: "touch" });
    pointer(frame, "pointerMove", at(340, 200), { pointerType: "touch" });
    expect(looks).toHaveLength(1);
    pointer(frame, "pointerCancel", at(340, 200), { pointerType: "touch" });
    pointer(frame, "pointerMove", at(380, 200), { pointerType: "touch" });
    expect(looks).toEqual([flat(flatPanned(START, 40, 0, NATURAL, FRAME))]);
  });

  it.each([
    {
      name: "a drag",
      gesture(frame: Element) {
        pointer(frame, "pointerDown", at(300, 200));
        pointer(frame, "pointerMove", at(340, 220));
      },
    },
    {
      name: "a pinch",
      gesture(frame: Element) {
        pointer(frame, "pointerDown", at(200, 200), { id: 1, pointerType: "touch" });
        pointer(frame, "pointerDown", at(300, 200), { id: 2, pointerType: "touch" });
        pointer(frame, "pointerMove", at(350, 200), { id: 2, pointerType: "touch" });
      },
    },
  ])("puts the view back on Escape during $name, which keeps the editor open", ({ gesture }) => {
    const { frame, looks } = renderFrame();
    gesture(frame);
    expect(looks).toHaveLength(1);

    const escape = press(frame, "Escape");
    // The editor's listener leaves a key whose default was prevented (keyBelongsToDialog).
    expect(escape.defaultPrevented).toBe(true);
    expect(looks).toEqual([looks[0], FLAT_START]);

    // The gesture is over: its pointers move nothing more.
    pointer(frame, "pointerMove", at(380, 240));
    pointer(frame, "pointerMove", at(380, 240), { id: 2, pointerType: "touch" });
    pointer(frame, "pointerUp", at(380, 240));
    expect(looks).toHaveLength(2);
  });

  it("leaves Escape with Ctrl, Cmd or Alt to the editor during a drag, which goes on", () => {
    const { frame, looks } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(340, 200));
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(press(frame, "Escape", modifier).defaultPrevented, Object.keys(modifier)[0]).toBe(false);
    }
    expect(looks).toEqual([flat(flatPanned(START, 40, 0, NATURAL, FRAME))]);
    pointer(frame, "pointerMove", at(360, 200));
    expect(lastOf(looks)).toEqual(flat(flatPanned(START, 60, 0, NATURAL, FRAME)));
  });

  it.each([
    { name: "a mouse drag", gesture: (frame: Element) => dragAt(frame, at(300, 200), at(340, 220)) },
    {
      name: "a pinch",
      gesture: (frame: Element) => pinchAt(frame, [at(200, 200), at(300, 200)], [at(150, 210), at(370, 210)]),
    },
    {
      name: "a touch drag cancelled",
      gesture(frame: Element) {
        pointer(frame, "pointerDown", at(300, 200), { pointerType: "touch" });
        pointer(frame, "pointerMove", at(340, 220), { pointerType: "touch" });
        pointer(frame, "pointerCancel", at(340, 220), { pointerType: "touch" });
      },
    },
  ])("is over once the last pointer of $name leaves: Escape is the editor's again, and a new drag starts from the view on screen", ({ gesture }) => {
    const { frame, looks } = renderFrame();
    gesture(frame);
    const shown = flatOf(lastOf(looks));
    const count = looks.length;

    expect(press(frame, "Escape").defaultPrevented).toBe(false);
    expect(looks).toHaveLength(count);

    dragAt(frame, at(300, 200), at(260, 200));
    expect(lastOf(looks)).toEqual(flat(flatPanned(shown, -40, 0, NATURAL, FRAME)));
    expect(press(frame, "Escape").defaultPrevented).toBe(false);
  });

  it("leaves Escape to the editor when no gesture has moved the picture", () => {
    const { frame, looks } = renderFrame();
    expect(press(frame, "Escape").defaultPrevented).toBe(false);

    pointer(frame, "pointerDown", at(300, 200), { pointerType: "touch" });
    pointer(frame, "pointerMove", at(305, 200), { pointerType: "touch" });
    expect(press(frame, "Escape").defaultPrevented).toBe(false);
    expect(looks).toEqual([]);
  });

  it("zooms with the wheel about the picture point under the pointer, and keeps the page from scrolling", () => {
    const { frame, looks } = renderFrame();
    const e = wheelOver(frame, CURSOR, -100);
    expect(e.defaultPrevented).toBe(true);
    const zoomedIn = flatZoomed(START, wheelZoomFactor(-100, 0, false, FRAME.height), CURSOR, NATURAL, FRAME);
    expect(looks).toEqual([flat(zoomedIn)]);
    expect(zoomedIn.zoom).toBeGreaterThan(START.zoom);

    // The point of the picture under the pointer stays under it.
    const before = flatTransform(START, NATURAL, FRAME);
    const after = flatTransform(zoomedIn, NATURAL, FRAME);
    const under = { x: (CURSOR.x - before.x) / before.scale, y: (CURSOR.y - before.y) / before.scale };
    expect(Math.abs(after.x + under.x * after.scale - CURSOR.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(after.y + under.y * after.scale - CURSOR.y)).toBeLessThanOrEqual(0.5);

    // Down zooms out, from the view on screen.
    wheelOver(frame, CURSOR, 100);
    const zoomedOut = flatZoomed(zoomedIn, wheelZoomFactor(100, 0, false, FRAME.height), CURSOR, NATURAL, FRAME);
    expect(lastOf(looks)).toEqual(flat(zoomedOut));
    expect(zoomedOut.zoom).toBeLessThan(zoomedIn.zoom);
  });

  it("takes a trackpad's pinch, a wheel with Ctrl, on its own steeper curve", () => {
    const { frame, looks } = renderFrame();
    const pointed = { x: 500, y: 100 };
    expect(wheelOver(frame, pointed, -10, true).defaultPrevented).toBe(true);
    const factor = wheelZoomFactor(-10, 0, true, FRAME.height);
    expect(factor).toBeGreaterThan(wheelZoomFactor(-10, 0, false, FRAME.height));
    expect(looks).toEqual([flat(flatZoomed(START, factor, pointed, NATURAL, FRAME))]);
  });

  it("measures a video by its own picture", () => {
    const portrait = { width: 1080, height: 1920 };
    const { frame, looks } = renderFrame({ prepared: video(portrait.width, portrait.height) });
    wheelOver(frame, CURSOR, -100);
    const want = flatZoomed(START, wheelZoomFactor(-100, 0, false, FRAME.height), CURSOR, portrait, FRAME);
    expect(looks).toEqual([flat(want)]);
    expect(want).not.toEqual(flatZoomed(START, wheelZoomFactor(-100, 0, false, FRAME.height), CURSOR, null, FRAME));
  });

  it.each([
    { name: "a photo still loading", prepared: photo(0, 0) },
    { name: "no picture", prepared: null },
  ])("counts the whole frame as the picture with $name", ({ prepared }) => {
    const { frame, looks } = renderFrame({ prepared });
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(340, 220));
    expect(looks).toEqual([flat(flatPanned(START, 40, 20, null, FRAME))]);
  });

  it("frames nothing while the picture cannot be framed, and leaves the wheel and the keys to the page", () => {
    const { frame, looks } = renderFrame({ canFrame: false });
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(400, 250));
    expect(press(frame, "Escape").defaultPrevented).toBe(false);
    pointer(frame, "pointerUp", at(400, 250));
    expect(wheelOver(frame, CURSOR, -100).defaultPrevented).toBe(false);
    expect(press(frame, "ArrowLeft").defaultPrevented).toBe(false);
    expect(press(frame, "+").defaultPrevented).toBe(false);
    expect(looks).toEqual([]);
  });

  it("takes the wheel once the picture can be framed", () => {
    const { frame, looks, rerender } = renderFrame({ canFrame: false });
    expect(wheelOver(frame, CURSOR, -100).defaultPrevented).toBe(false);
    rerender({ canFrame: true });
    expect(wheelOver(frame, CURSOR, -100).defaultPrevented).toBe(true);
    expect(looks).toHaveLength(1);
    rerender({ canFrame: false });
    expect(wheelOver(frame, CURSOR, -100).defaultPrevented).toBe(false);
    expect(looks).toHaveLength(1);
  });

  it.each([
    { name: "at once", moveMeanwhile: false },
    { name: "with the pointer moving meanwhile", moveMeanwhile: true },
  ])("ends a drag under way when the picture can no longer be framed, $name", ({ moveMeanwhile }) => {
    const { frame, looks, rerender } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(340, 200));
    expect(looks).toHaveLength(1);
    // A flat video that starts playing, and pauses again: the drag is over.
    rerender({ canFrame: false });
    if (moveMeanwhile) pointer(frame, "pointerMove", at(380, 200));
    rerender({ canFrame: true });
    pointer(frame, "pointerMove", at(420, 200));
    expect(press(frame, "Escape").defaultPrevented).toBe(false);
    pointer(frame, "pointerUp", at(420, 200));
    expect(looks).toHaveLength(1);

    // A new press frames again, from the view on screen.
    const shown = flatOf(lastOf(looks));
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(300, 230));
    expect(lastOf(looks)).toEqual(flat(flatPanned(shown, 0, 30, NATURAL, FRAME)));
  });

  // useStageSlide makes a new slide for another entry, or for the same picture prepared again, and
  // when it does both in one flush the picture never stops being framable (canFrame stays true).
  it.each([
    {
      name: "its pointer moves on",
      secondFinger: false,
      meet(frame: Element) {
        pointer(frame, "pointerMove", at(380, 220), { pointerType: "touch", id: 1 });
      },
    },
    {
      name: "Escape is pressed",
      secondFinger: false,
      meet(frame: Element) {
        // There is nothing of the new slide's to put back.
        expect(press(frame, "Escape").defaultPrevented).toBe(false);
      },
    },
    {
      name: "a second finger goes down",
      secondFinger: true,
      meet(frame: Element) {
        pointer(frame, "pointerDown", at(500, 300), { pointerType: "touch", id: 2 });
      },
    },
  ])("ends a gesture whose slide has gone once $name, and gives the next slide nothing of it", ({ secondFinger, meet }) => {
    const { frame, looks, slideRef } = renderFrame();
    const touch = { pointerType: "touch" } as const;
    pointer(frame, "pointerDown", at(300, 200), { ...touch, id: 1 });
    pointer(frame, "pointerMove", at(340, 200), { ...touch, id: 1 });
    expect(looks).toHaveLength(1);

    const OTHER: FlatView = Object.freeze({ x: 0.6, y: 0.4, zoom: 3 });
    const next = fakeSlide(flat(OTHER));
    slideRef.current = next.slide;
    meet(frame);
    pointer(frame, "pointerMove", at(400, 100), { ...touch, id: 1 });
    expect(press(frame, "Escape").defaultPrevented).toBe(false);
    expect(next.looks).toEqual([]);
    expect(looks).toHaveLength(1);

    // A finger of the new slide's own drags it from its own view, the second finger's too: not a
    // pinch with the first.
    if (!secondFinger) pointer(frame, "pointerDown", at(500, 300), { ...touch, id: 2 });
    pointer(frame, "pointerMove", at(505, 300), { ...touch, id: 2 });
    expect(next.looks).toEqual([]);
    pointer(frame, "pointerMove", at(470, 320), { ...touch, id: 2 });
    expect(next.looks).toEqual([flat(flatPanned(OTHER, -30, 20, NATURAL, FRAME))]);
    expect(press(frame, "Escape").defaultPrevented).toBe(true);
    expect(lastOf(next.looks)).toEqual(flat(OTHER));
    expect(looks).toHaveLength(1);
  });

  it.each([
    { name: "right", button: 2, buttons: 2 },
    { name: "middle", button: 1, buttons: 4 },
  ])("ignores a mouse's $name button", ({ button, buttons }) => {
    const { frame, looks } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200), { button, buttons });
    pointer(frame, "pointerMove", at(400, 250), { button, buttons });
    pointer(frame, "pointerUp", at(400, 250), { button });
    expect(looks).toEqual([]);
    expect(frame).not.toHaveFocus();
  });

  it("ends a mouse drag that moves with no button held: it was let go where the frame never heard it", () => {
    const { frame, looks } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(340, 200));
    expect(looks).toHaveLength(1);
    pointer(frame, "pointerMove", at(360, 200), { buttons: 0 });
    pointer(frame, "pointerMove", at(380, 200));
    expect(looks).toHaveLength(1);
  });

  it("starts afresh on a press of a pointer it took to be down already, from the view on screen", () => {
    const { frame, looks } = renderFrame();
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(340, 200));
    const shown = flatOf(lastOf(looks));

    pointer(frame, "pointerDown", at(500, 300));
    pointer(frame, "pointerMove", at(503, 300));
    expect(looks).toHaveLength(1);
    pointer(frame, "pointerMove", at(480, 310));
    expect(lastOf(looks)).toEqual(flat(flatPanned(shown, -20, 10, NATURAL, FRAME)));
    // Escape goes back to the view as this press found it.
    expect(press(frame, "Escape").defaultPrevented).toBe(true);
    expect(lastOf(looks)).toEqual(flat(shown));
  });

  it("takes the focus and the pointers on a press, and a tap moves nothing", () => {
    const { frame, looks } = renderFrame();
    const capture = vi.fn();
    frame.setPointerCapture = capture;
    const focus = vi.spyOn(frame, "focus");
    pointer(frame, "pointerDown", at(300, 200), { id: 7, pointerType: "touch" });
    expect(frame).toHaveFocus();
    // Without scrolling: on a phone the column would jump to the frame under the finger.
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(capture).toHaveBeenCalledWith(7);
    pointer(frame, "pointerDown", at(400, 200), { id: 8, pointerType: "touch" });
    expect(capture).toHaveBeenCalledWith(8);
    pointer(frame, "pointerUp", at(400, 200), { id: 8, pointerType: "touch" });
    pointer(frame, "pointerUp", at(300, 200), { id: 7, pointerType: "touch" });
    expect(looks).toEqual([]);
  });

  it("drags without the pointer's capture when the browser refuses it", () => {
    const { frame, looks } = renderFrame();
    frame.setPointerCapture = () => {
      throw new DOMException("No active pointer", "NotFoundError");
    };
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(320, 200));
    expect(looks).toEqual([flat(flatPanned(START, 20, 0, NATURAL, FRAME))]);
  });

  it("leaves a 360° entry's pointers and wheel to its sphere", () => {
    const { frame, looks } = renderFrame({ kind: "sphere", name: SPHERE_NAME, prepared: null }, SPHERE_START);
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(400, 250));
    pointer(frame, "pointerUp", at(400, 250));
    pinchAt(frame, [at(200, 200), at(300, 200)], [at(100, 200), at(400, 200)]);
    expect(wheelOver(frame, CURSOR, -100).defaultPrevented).toBe(false);
    expect(looks).toEqual([]);
  });

  it.each([
    { name: "before there is a slide", noSlide: true },
    { name: "while the slide gives no view", noSlide: false },
  ])("frames nothing $name, and leaves the keys to the editor", ({ noSlide }) => {
    const { frame, looks, slideRef } = renderFrame({}, null);
    if (noSlide) slideRef.current = null;
    pointer(frame, "pointerDown", at(300, 200));
    pointer(frame, "pointerMove", at(400, 250));
    expect(press(frame, "ArrowLeft").defaultPrevented).toBe(false);
    expect(press(frame, "Escape").defaultPrevented).toBe(false);
    expect(looks).toEqual([]);
  });
});

describe("the frame's keys", () => {
  beforeEach(() => stubSizedLayout(BOX, OFFSET));

  const turn = (deg: number) => (deg * Math.PI) / 180;
  // What a key should do to the views the tests start from.
  const pan = (dx: number, dy: number) => flatPanned(START, dx, dy, NATURAL, FRAME);
  const zoom = (factor: number) => flatZoomed(START, factor, null, NATURAL, FRAME);
  const turned = (dYaw: number, dPitch: number, fovFactor: number) => turnedSphere(SPHERE, dYaw, dPitch, fovFactor);
  const { width: W, height: H } = FRAME;

  it.each([
    { label: "← pans a tenth of the width", key: "ArrowLeft", shiftKey: false, want: pan(0.1 * W, 0) },
    { label: "→ pans a tenth of the width", key: "ArrowRight", shiftKey: false, want: pan(-0.1 * W, 0) },
    { label: "↑ pans a tenth of the height", key: "ArrowUp", shiftKey: false, want: pan(0, 0.1 * H) },
    { label: "↓ pans a tenth of the height", key: "ArrowDown", shiftKey: false, want: pan(0, -0.1 * H) },
    { label: "Shift+← pans half the width", key: "ArrowLeft", shiftKey: true, want: pan(0.5 * W, 0) },
    { label: "Shift+→ pans half the width", key: "ArrowRight", shiftKey: true, want: pan(-0.5 * W, 0) },
    { label: "Shift+↑ pans half the height", key: "ArrowUp", shiftKey: true, want: pan(0, 0.5 * H) },
    { label: "Shift+↓ pans half the height", key: "ArrowDown", shiftKey: true, want: pan(0, -0.5 * H) },
    { label: "+ zooms in about the middle", key: "+", shiftKey: true, want: zoom(1.25) },
    { label: "= zooms in about the middle", key: "=", shiftKey: false, want: zoom(1.25) },
    { label: "- zooms out about the middle", key: "-", shiftKey: false, want: zoom(1 / 1.25) },
    { label: "_ zooms out about the middle", key: "_", shiftKey: true, want: zoom(1 / 1.25) },
  ])("on a flat picture, $label", ({ key, shiftKey, want }) => {
    const { frame, looks } = renderFrame();
    const e = press(frame, key, { shiftKey });
    expect(e.defaultPrevented).toBe(true);
    expect(looks).toEqual([flat(want)]);
  });

  it("looks right with →, down with ↓ and closer with +: the picture moves the other way", () => {
    const { frame, looks } = renderFrame();
    press(frame, "ArrowRight");
    expect(flatOf(looks[0]).x).toBeGreaterThan(START.x);
    press(frame, "ArrowDown");
    expect(flatOf(looks[1]).y).toBeGreaterThan(START.y);
    press(frame, "+");
    expect(flatOf(looks[2]).zoom).toBeCloseTo(START.zoom * 1.25, 9);
  });

  it("moves the view on screen, key after key", () => {
    const { frame, looks } = renderFrame();
    press(frame, "ArrowRight");
    press(frame, "ArrowRight");
    const once = pan(-0.1 * W, 0);
    expect(looks).toEqual([flat(once), flat(flatPanned(once, -0.1 * W, 0, NATURAL, FRAME))]);
  });

  it.each([
    { label: "← turns 5° left", key: "ArrowLeft", shiftKey: false, want: turned(turn(5), 0, 1) },
    { label: "→ turns 5° right", key: "ArrowRight", shiftKey: false, want: turned(-turn(5), 0, 1) },
    { label: "↑ tilts 5° up", key: "ArrowUp", shiftKey: false, want: turned(0, turn(5), 1) },
    { label: "↓ tilts 5° down", key: "ArrowDown", shiftKey: false, want: turned(0, -turn(5), 1) },
    { label: "Shift+← turns 20° left", key: "ArrowLeft", shiftKey: true, want: turned(turn(20), 0, 1) },
    { label: "Shift+→ turns 20° right", key: "ArrowRight", shiftKey: true, want: turned(-turn(20), 0, 1) },
    { label: "Shift+↑ tilts 20° up", key: "ArrowUp", shiftKey: true, want: turned(0, turn(20), 1) },
    { label: "Shift+↓ tilts 20° down", key: "ArrowDown", shiftKey: true, want: turned(0, -turn(20), 1) },
    { label: "+ narrows the field of view", key: "+", shiftKey: true, want: turned(0, 0, 0.9) },
    { label: "= narrows the field of view", key: "=", shiftKey: false, want: turned(0, 0, 0.9) },
    { label: "- widens the field of view", key: "-", shiftKey: false, want: turned(0, 0, 1 / 0.9) },
    { label: "_ widens the field of view", key: "_", shiftKey: true, want: turned(0, 0, 1 / 0.9) },
  ])("on a 360° entry, $label", ({ key, shiftKey, want }) => {
    const { frame, looks } = renderFrame({ kind: "sphere", name: SPHERE_NAME, prepared: null }, SPHERE_START);
    const e = press(frame, key, { shiftKey });
    expect(e.defaultPrevented).toBe(true);
    expect(looks).toEqual([sphere(want)]);
  });

  it("turns right with → (the yaw falls), looks up with ↑ and closer with +", () => {
    const { frame, looks } = renderFrame({ kind: "sphere", name: SPHERE_NAME, prepared: null }, SPHERE_START);
    press(frame, "ArrowRight");
    expect(sphereOf(looks[0]).yaw).toBeCloseTo(SPHERE.yaw - turn(5), 9);
    press(frame, "ArrowUp");
    expect(sphereOf(looks[1]).pitch).toBeCloseTo(SPHERE.pitch + turn(5), 9);
    press(frame, "+");
    expect(sphereOf(looks[2]).fov).toBeCloseTo(SPHERE.fov * 0.9, 9);
  });

  const KINDS = [
    { kind: "flat", view: FLAT_START },
    { kind: "sphere", view: SPHERE_START },
  ] satisfies { kind: StageFrameProps["kind"]; view: StageView }[];

  it.each(KINDS)("leaves a key with Ctrl, Cmd or Alt to the editor on a $kind entry", ({ kind, view }) => {
    const { frame, looks } = renderFrame({ kind }, view);
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      for (const key of ["ArrowLeft", "ArrowUp", "+", "-"]) {
        expect(press(frame, key, modifier).defaultPrevented, `${key} with ${Object.keys(modifier)[0]}`).toBe(false);
      }
    }
    expect(looks).toEqual([]);
  });

  it.each(KINDS)("keeps Space from scrolling the column on a $kind entry, framing or not, and moves nothing", ({ kind, view }) => {
    for (const canFrame of [true, false]) {
      const { frame, looks, unmount } = renderFrame({ kind, canFrame }, view);
      expect(press(frame, " ").defaultPrevented, `Space, canFrame ${canFrame}`).toBe(true);
      expect(press(frame, " ", { shiftKey: true }).defaultPrevented, `Shift+Space, canFrame ${canFrame}`).toBe(true);
      for (const modifier of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
        expect(press(frame, " ", modifier).defaultPrevented, `Space with ${Object.keys(modifier)[0]}`).toBe(false);
      }
      expect(looks).toEqual([]);
      unmount();
    }
  });

  it.each(KINDS)("leaves Escape, I, O and the other keys to the editor on a $kind entry", ({ kind, view }) => {
    const { frame, looks } = renderFrame({ kind }, view);
    for (const key of ["Escape", "i", "o", "I", "O", "Enter", "Tab", "Home", "End", "a", "Delete"]) {
      expect(press(frame, key).defaultPrevented, key).toBe(false);
    }
    expect(looks).toEqual([]);
  });

  it.each(KINDS)("leaves the keys to the editor while a $kind entry cannot be framed", ({ kind, view }) => {
    const { frame, looks } = renderFrame({ kind, canFrame: false }, view);
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-", "_"]) {
      expect(press(frame, key).defaultPrevented, key).toBe(false);
    }
    expect(looks).toEqual([]);
  });

  // Between the render of a new entry and the effect that replaces the slide, the stage is on the
  // new entry's kind while its slide is still the last one's.
  it.each([
    { kind: "flat", view: SPHERE_START },
    { kind: "sphere", view: FLAT_START },
  ] satisfies { kind: StageFrameProps["kind"]; view: StageView }[])(
    "leaves the keys to the editor on a $kind entry while the slide shows the other kind",
    ({ kind, view }) => {
      const { frame, looks } = renderFrame({ kind }, view);
      for (const key of ["ArrowLeft", "ArrowUp", "+", "-"]) {
        expect(press(frame, key).defaultPrevented, key).toBe(false);
      }
      expect(looks).toEqual([]);
    },
  );

  // A window too short to leave the box any height: the author sees no picture, and pathEdit takes
  // a flat picture on a screen of no size for the still view, so a key would drop the framing unseen.
  it("leaves the keys to the editor on a flat picture whose frame has no size", () => {
    stubSizedLayout({ w: 0, h: 0 }, OFFSET);
    const { frame, looks } = renderFrame();
    expect(sizeOf(frame)).toEqual(px(0, 0));
    for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "+", "=", "-", "_"]) {
      expect(press(frame, key).defaultPrevented, key).toBe(false);
    }
    expect(looks).toEqual([]);
  });

  it("turns a 360° entry whose frame has no size, since a turn needs none", () => {
    stubSizedLayout({ w: 0, h: 0 }, OFFSET);
    const { frame, looks } = renderFrame({ kind: "sphere", name: SPHERE_NAME, prepared: null }, SPHERE_START);
    expect(sizeOf(frame)).toEqual(px(0, 0));
    expect(press(frame, "ArrowRight").defaultPrevented).toBe(true);
    expect(press(frame, "+").defaultPrevented).toBe(true);
    expect(looks).toEqual([sphere(turned(-turn(5), 0, 1)), sphere(turnedSphere(turned(-turn(5), 0, 1), 0, 0, 0.9))]);
  });
});

// A box the frame does not fill, so that a size read from the box rather than the frame shows.
describe("a frame in a box of another shape", () => {
  // A panorama fills the frame's width, so the share of it a pixel moves depends on that width.
  const WIDE: Size = { width: 4000, height: 1000 };
  const WIDER = { w: 1000, h: 450 };
  const TALLER = { w: 800, h: 600 };

  // A wheel turned by pages (Firefox's, where the system scrolls a screen at a time): a page is the
  // frame's height.
  function pageWheelOver(el: Element, p: Point, deltaY: number) {
    const e = new WheelEvent("wheel", {
      clientX: inWindow(p).x,
      clientY: inWindow(p).y,
      deltaY,
      deltaMode: 2,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(el, e);
    return e;
  }

  it.each([
    {
      name: "a drag",
      box: WIDER,
      natural: WIDE,
      move: (frame: Element) => dragAt(frame, at(300, 200), at(340, 220)),
      want: (viewport: Size) => flatPanned(START, 40, 20, WIDE, viewport),
    },
    {
      name: "← (a tenth of the frame's width)",
      box: WIDER,
      natural: NATURAL,
      move: (frame: Element) => press(frame, "ArrowLeft"),
      want: (viewport: Size) => flatPanned(START, 0.1 * viewport.width, 0, NATURAL, viewport),
    },
    {
      name: "↑ (a tenth of the frame's height)",
      box: TALLER,
      natural: WIDE,
      move: (frame: Element) => press(frame, "ArrowUp"),
      want: (viewport: Size) => flatPanned(START, 0, 0.1 * viewport.height, WIDE, viewport),
    },
    {
      name: "the wheel",
      box: WIDER,
      natural: NATURAL,
      move: (frame: Element) => wheelOver(frame, CURSOR, -100),
      want: (viewport: Size) =>
        flatZoomed(START, wheelZoomFactor(-100, 0, false, viewport.height), CURSOR, NATURAL, viewport),
    },
    {
      name: "a wheel turned by pages",
      box: TALLER,
      natural: NATURAL,
      move: (frame: Element) => pageWheelOver(frame, CURSOR, 0.1),
      want: (viewport: Size) =>
        flatZoomed(START, wheelZoomFactor(0.1, 2, false, viewport.height), CURSOR, NATURAL, viewport),
    },
  ])("moves the picture by the frame's own size with $name", ({ box, natural, move, want }) => {
    stubSizedLayout(box, OFFSET);
    const { frame, looks } = renderFrame({ prepared: photo(natural.width, natural.height) });
    // The 16:9 frame is 800 × 450 in either box.
    expect(sizeOf(frame)).toEqual(px(FRAME.width, FRAME.height));
    move(frame);
    expect(lastOf(looks)).toEqual(flat(want(FRAME)));
    // Measured on the box, the picture would move elsewhere.
    expect(want(FRAME)).not.toEqual(want({ width: box.w, height: box.h }));
  });
});
