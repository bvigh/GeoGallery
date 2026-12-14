import { describe, expect, it } from "vitest";
import {
  autoScrollStep,
  dropIndexAt,
  dropMarkerLeft,
  EDGE_PX,
  GAP_PX,
  MAX_SCROLL_STEP_PX,
  PAD_PX,
  TILE_PX,
  tileLeft,
} from "./strip";

const STEP = TILE_PX + GAP_PX;

describe("tileLeft", () => {
  it("puts tiles a tile and a gap apart after the padding", () => {
    expect(tileLeft(0)).toBe(PAD_PX);
    expect(tileLeft(3)).toBe(PAD_PX + 3 * STEP);
  });
});

describe("dropIndexAt", () => {
  it("lands at the gap nearest the pointer", () => {
    // The first tile's left half drops before it, its right half after it.
    expect(dropIndexAt(PAD_PX + 10, 5)).toBe(0);
    expect(dropIndexAt(PAD_PX + TILE_PX - 10, 5)).toBe(1);
    expect(dropIndexAt(tileLeft(2) + TILE_PX / 2 - 1, 5)).toBe(2);
    expect(dropIndexAt(tileLeft(2) + TILE_PX / 2 + 1, 5)).toBe(3);
  });

  it("stays within the strip", () => {
    expect(dropIndexAt(-500, 5)).toBe(0);
    expect(dropIndexAt(tileLeft(40), 5)).toBe(5);
    expect(dropIndexAt(Number.NaN, 5)).toBe(0);
    expect(dropIndexAt(100, 0)).toBe(0);
  });
});

describe("dropMarkerLeft", () => {
  it("is in the middle of the gap", () => {
    expect(dropMarkerLeft(0)).toBe(PAD_PX - GAP_PX / 2);
    expect(dropMarkerLeft(2)).toBe(tileLeft(1) + TILE_PX + GAP_PX / 2);
  });
});

describe("autoScrollStep", () => {
  it("does nothing away from both ends", () => {
    expect(autoScrollStep(500, 0, 1000)).toBe(0);
    expect(autoScrollStep(EDGE_PX, 0, 1000)).toBe(0);
  });

  it("scrolls towards the end the pointer is near, faster the nearer", () => {
    expect(autoScrollStep(0, 0, 1000)).toBe(-MAX_SCROLL_STEP_PX);
    expect(autoScrollStep(1000, 0, 1000)).toBe(MAX_SCROLL_STEP_PX);
    const near = autoScrollStep(990, 0, 1000);
    const nearer = autoScrollStep(998, 0, 1000);
    expect(near).toBeGreaterThan(0);
    expect(nearer).toBeGreaterThanOrEqual(near);
    expect(autoScrollStep(-50, 0, 1000)).toBe(-MAX_SCROLL_STEP_PX);
  });

  it("measures from where the strip is on screen", () => {
    expect(autoScrollStep(105, 100, 300)).toBeLessThan(0);
    expect(autoScrollStep(395, 100, 300)).toBeGreaterThan(0);
  });

  it("keeps a middle on a narrow strip", () => {
    expect(autoScrollStep(45, 0, 90)).toBe(0);
    expect(autoScrollStep(0, 0, 0)).toBe(0);
  });
});
