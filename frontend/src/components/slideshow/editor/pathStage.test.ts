// The preview's shape and the frame the stage draws it in (#104): pure arithmetic, tested without
// a layout.
import { afterEach, describe, expect, it } from "vitest";
import {
  PREVIEW_SHAPES,
  browserScreen,
  frameSize,
  previewAspect,
  screenAspect,
  type PreviewShape,
  type ScreenInfo,
} from "@/components/slideshow/editor/pathStage";
import type { Size } from "@/lib/zoom";

// An iPhone's screen as Safari reports it: upright, whichever way the phone is held.
const IPHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1920, height: 1080 };
const WINDOW: Size = { width: 1280, height: 800 };

const info = (screen: ScreenInfo["screen"], inner: Size = WINDOW): ScreenInfo => ({ screen, inner });
const turned = (size: { width: number; height: number }, type?: string) => ({ ...size, orientation: { type } });

// Replaces a property of the window for one test; afterEach puts the original back.
const restores: (() => void)[] = [];
function setWindow(name: "screen" | "innerWidth" | "innerHeight", value: unknown) {
  const original = Object.getOwnPropertyDescriptor(window, name);
  Object.defineProperty(window, name, { configurable: true, get: () => value });
  restores.push(() => {
    if (original) Object.defineProperty(window, name, original);
    else delete (window as unknown as Record<string, unknown>)[name];
  });
}

afterEach(() => {
  while (restores.length > 0) restores.pop()!();
});

describe("screenAspect", () => {
  it.each([
    { name: "an iPhone held upright", screen: turned(IPHONE, "portrait-primary"), want: 390 / 844 },
    { name: "an iPhone held upside down", screen: turned(IPHONE, "portrait-secondary"), want: 390 / 844 },
    { name: "an iPhone held sideways, still reported upright", screen: turned(IPHONE, "landscape-primary"), want: 844 / 390 },
    { name: "an iPhone held sideways the other way", screen: turned(IPHONE, "landscape-secondary"), want: 844 / 390 },
    { name: "a phone that reports its screen as turned", screen: turned({ width: 844, height: 390 }, "landscape-primary"), want: 844 / 390 },
    { name: "a turned report said to be upright", screen: turned({ width: 844, height: 390 }, "portrait-primary"), want: 390 / 844 },
    { name: "a desktop's screen", screen: turned(DESKTOP, "landscape-primary"), want: 1920 / 1080 },
    { name: "a desktop's screen turned upright", screen: turned({ width: 1080, height: 1920 }, "portrait-primary"), want: 1080 / 1920 },
    { name: "a square screen", screen: turned({ width: 1000, height: 1000 }, "landscape-primary"), want: 1 },
  ])("is $name as it is held: $want", ({ screen, want }) => {
    expect(screenAspect(info(screen))).toBeCloseTo(want, 12);
  });

  it.each([
    { name: "no orientation", screen: IPHONE, want: 390 / 844 },
    { name: "a null orientation", screen: { ...IPHONE, orientation: null }, want: 390 / 844 },
    { name: "an orientation without a type", screen: turned(IPHONE), want: 390 / 844 },
    { name: "an orientation it does not know", screen: turned(DESKTOP, "sideways"), want: 1920 / 1080 },
    { name: "an empty orientation", screen: turned({ width: 1080, height: 1920 }, ""), want: 1080 / 1920 },
  ])("takes the screen as reported with $name", ({ screen, want }) => {
    expect(screenAspect(info(screen))).toBeCloseTo(want, 12);
  });

  it.each([
    { name: "no screen", screen: null },
    { name: "a screen of no size", screen: turned({ width: 0, height: 0 }, "landscape-primary") },
    { name: "a screen of no width", screen: { width: 0, height: 844 } },
    { name: "a screen of no height", screen: { width: 390, height: 0 } },
    { name: "a screen of a negative size", screen: { width: -390, height: 844 } },
    { name: "a screen whose size is no number", screen: { width: NaN, height: 844 } },
  ])("gives way to the window's size for $name", ({ screen }) => {
    expect(screenAspect(info(screen))).toBeCloseTo(1280 / 800, 12);
    expect(screenAspect(info(screen, { width: 390, height: 664 }))).toBeCloseTo(390 / 664, 12);
  });

  it.each([
    { name: "a window of no size", inner: { width: 0, height: 0 } },
    { name: "a window of no height", inner: { width: 1280, height: 0 } },
    { name: "a window whose size is no number", inner: { width: NaN, height: 800 } },
  ])("is 16:9 without a screen and with $name", ({ inner }) => {
    expect(screenAspect(info(null, inner))).toBe(16 / 9);
    expect(screenAspect(info({ width: 0, height: 0 }, inner))).toBe(16 / 9);
  });
});

describe("previewAspect", () => {
  const SCREENS = [info(turned(IPHONE, "portrait-primary")), info(turned(DESKTOP, "landscape-primary")), info(null)];

  it.each([
    { shape: "16:9", want: 16 / 9 },
    { shape: "4:3", want: 4 / 3 },
    { shape: "9:16", want: 9 / 16 },
  ] as const)("is $want for $shape, whatever the screen", ({ shape, want }) => {
    for (const screen of SCREENS) expect(previewAspect(shape, screen)).toBe(want);
  });

  it("is the screen's shape as it is held for Your screen", () => {
    for (const screen of SCREENS) expect(previewAspect("screen", screen)).toBe(screenAspect(screen));
    expect(previewAspect("screen", info(turned(IPHONE, "landscape-primary")))).toBeCloseTo(844 / 390, 12);
  });
});

describe("PREVIEW_SHAPES", () => {
  it("offers the author's screen first, then the fixed shapes, each with a shape to draw", () => {
    expect(PREVIEW_SHAPES).toEqual([
      { shape: "screen", label: "Your screen" },
      { shape: "16:9", label: "16:9" },
      { shape: "4:3", label: "4:3" },
      { shape: "9:16", label: "9:16" },
    ]);
    for (const { shape } of PREVIEW_SHAPES) {
      const aspect = previewAspect(shape as PreviewShape, info(null));
      expect(aspect).toBeGreaterThan(0);
      expect(Number.isFinite(aspect)).toBe(true);
    }
  });
});

describe("browserScreen", () => {
  it("reads the window's screen and size; jsdom's screen has no size, so the window's shape counts", () => {
    const read = browserScreen();
    expect(read).toEqual({
      screen: { width: window.screen.width, height: window.screen.height, orientation: null },
      inner: { width: window.innerWidth, height: window.innerHeight },
    });
    expect(screenAspect(read)).toBeCloseTo(window.innerWidth / window.innerHeight, 12);
  });

  it("passes the orientation on, so an iPhone held sideways previews sideways", () => {
    const orientation = { type: "landscape-primary" };
    setWindow("screen", { width: 390, height: 844, orientation });
    setWindow("innerWidth", 844);
    setWindow("innerHeight", 340);
    const read = browserScreen();
    expect(read).toEqual({ screen: { width: 390, height: 844, orientation }, inner: { width: 844, height: 340 } });
    expect(read.screen?.orientation).toBe(orientation);
    expect(screenAspect(read)).toBeCloseTo(844 / 390, 12);
  });

  it("reads the screen again on every call", () => {
    setWindow("screen", { width: 1920, height: 1080 });
    expect(browserScreen().screen).toEqual({ width: 1920, height: 1080, orientation: null });
    setWindow("screen", { width: 1080, height: 1920 });
    expect(browserScreen().screen).toEqual({ width: 1080, height: 1920, orientation: null });
  });
});

describe("frameSize", () => {
  it.each([
    { name: "a 16:9 frame in a wide box, as tall as the box", box: { width: 1000, height: 400 }, aspect: 16 / 9, want: { width: 711, height: 400 } },
    { name: "a 16:9 frame in a tall box, as wide as the box", box: { width: 400, height: 1000 }, aspect: 16 / 9, want: { width: 400, height: 225 } },
    { name: "a 9:16 frame in a wide box", box: { width: 1000, height: 400 }, aspect: 9 / 16, want: { width: 225, height: 400 } },
    { name: "a 9:16 frame in a tall box", box: { width: 400, height: 1000 }, aspect: 9 / 16, want: { width: 400, height: 711 } },
    { name: "a 4:3 frame in a wide box", box: { width: 1000, height: 400 }, aspect: 4 / 3, want: { width: 533, height: 400 } },
    { name: "a square frame in a landscape box", box: { width: 640, height: 480 }, aspect: 1, want: { width: 480, height: 480 } },
    { name: "a square frame in a portrait box", box: { width: 480, height: 640 }, aspect: 1, want: { width: 480, height: 480 } },
    { name: "a frame in a box of fractional pixels", box: { width: 1000.7, height: 400.6 }, aspect: 16 / 9, want: { width: 712, height: 400 } },
    // 712.9 and 225.6 pixels of the shape: rounded down, never up past it.
    { name: "a wide frame whose width is rounded down", box: { width: 1000, height: 401 }, aspect: 16 / 9, want: { width: 712, height: 401 } },
    { name: "a wide frame whose height is rounded down", box: { width: 401, height: 1000 }, aspect: 16 / 9, want: { width: 401, height: 225 } },
  ])("is $name", ({ box, aspect, want }) => {
    expect(frameSize(box, aspect)).toEqual(want);
  });

  it.each([
    { box: { width: 1600, height: 900 }, aspect: 16 / 9 },
    { box: { width: 1920, height: 1080 }, aspect: 16 / 9 },
    { box: { width: 1280, height: 720 }, aspect: 16 / 9 },
    { box: { width: 800, height: 600 }, aspect: 4 / 3 },
    { box: { width: 1024, height: 768 }, aspect: 4 / 3 },
    { box: { width: 450, height: 800 }, aspect: 9 / 16 },
    { box: { width: 1080, height: 1920 }, aspect: 9 / 16 },
    { box: { width: 480, height: 480 }, aspect: 1 },
    { box: { width: 844, height: 390 }, aspect: 844 / 390 },
  ])("fills a box of exactly its shape: $box.width × $box.height", ({ box, aspect }) => {
    expect(frameSize(box, aspect)).toEqual(box);
  });

  it.each([
    { name: "a tall frame in a box one pixel high", box: { width: 1000, height: 1 }, aspect: 9 / 16, want: { width: 1, height: 1 } },
    { name: "a wide frame in a box one pixel wide", box: { width: 1, height: 1000 }, aspect: 16 / 9, want: { width: 1, height: 1 } },
    { name: "a tall frame in a low box", box: { width: 5000, height: 2 }, aspect: 9 / 16, want: { width: 1, height: 2 } },
    { name: "a wide frame in a narrow box", box: { width: 3, height: 900 }, aspect: 16 / 9, want: { width: 3, height: 1 } },
  ])("keeps at least a pixel on the short side: $name", ({ box, aspect, want }) => {
    expect(frameSize(box, aspect)).toEqual(want);
  });

  it("is the largest frame of the shape in whole pixels, never past the box", () => {
    const aspects = [16 / 9, 4 / 3, 9 / 16, 1, 844 / 390, 390 / 844, 2.39, 0.01, 100];
    for (let width = 1; width <= 1500; width += 37) {
      for (let height = 1; height <= 1500; height += 41) {
        for (const aspect of aspects) {
          const frame = frameSize({ width, height }, aspect);
          expect(Number.isInteger(frame.width) && Number.isInteger(frame.height)).toBe(true);
          expect(frame.width).toBeGreaterThanOrEqual(1);
          expect(frame.height).toBeGreaterThanOrEqual(1);
          expect(frame.width).toBeLessThanOrEqual(width);
          expect(frame.height).toBeLessThanOrEqual(height);
          // The box's side that limits the frame is the frame's own, and the other side is the
          // shape's, rounded down: never past the shape (but for the one pixel a frame keeps),
          // and a pixel more would be, unless the box ends there too.
          expect(frame.width === width || frame.height === height).toBe(true);
          if (frame.height === height) {
            const shape = height * aspect;
            if (frame.width > 1) expect(frame.width).toBeLessThanOrEqual(shape * (1 + 1e-9));
            if (frame.width < width) expect(frame.width + 1).toBeGreaterThan(shape * (1 - 1e-9));
          }
          if (frame.width === width) {
            const shape = width / aspect;
            if (frame.height > 1) expect(frame.height).toBeLessThanOrEqual(shape * (1 + 1e-9));
            if (frame.height < height) expect(frame.height + 1).toBeGreaterThan(shape * (1 - 1e-9));
          }
        }
      }
    }
  });

  it.each([
    { name: "a box of no width", box: { width: 0, height: 400 }, aspect: 16 / 9 },
    { name: "a box of no height", box: { width: 400, height: 0 }, aspect: 16 / 9 },
    { name: "a box of no size", box: { width: 0, height: 0 }, aspect: 1 },
    { name: "a box of a negative width", box: { width: -10, height: 400 }, aspect: 16 / 9 },
    { name: "a box of a negative height", box: { width: 400, height: -1 }, aspect: 9 / 16 },
    { name: "a box whose width is no number", box: { width: NaN, height: 400 }, aspect: 16 / 9 },
    { name: "a box whose height is no number", box: { width: 400, height: NaN }, aspect: 16 / 9 },
    { name: "a box of minus infinite width", box: { width: -Infinity, height: 400 }, aspect: 16 / 9 },
    { name: "a box of infinite width", box: { width: Infinity, height: 400 }, aspect: 16 / 9 },
    { name: "a box of infinite height", box: { width: 400, height: Infinity }, aspect: 16 / 9 },
    { name: "a box of infinite size", box: { width: Infinity, height: Infinity }, aspect: 1 },
    { name: "an aspect of 0", box: { width: 1000, height: 400 }, aspect: 0 },
    { name: "a negative aspect", box: { width: 1000, height: 400 }, aspect: -1 },
    { name: "an aspect that is no number", box: { width: 1000, height: 400 }, aspect: NaN },
    { name: "an infinite aspect", box: { width: 1000, height: 400 }, aspect: Infinity },
    { name: "a minus infinite aspect", box: { width: 1000, height: 400 }, aspect: -Infinity },
  ])("is 0 × 0 for $name", ({ box, aspect }) => {
    expect(frameSize(box, aspect)).toEqual({ width: 0, height: 0 });
  });
});
