import { describe, expect, it } from "vitest";
import {
  GRID_GAP,
  MIN_CELL_PHONE,
  MIN_CELL_WIDE,
  cellLabel,
  durationLabel,
  formatClock,
  formatDay,
  gridLayout,
  gridMove,
  is360,
  isVideo,
  rowCount,
} from "@/lib/grid";

describe("gridLayout", () => {
  it.each([
    // Phones: three columns from 360 to 430 px.
    [360, MIN_CELL_PHONE, 3],
    [390, MIN_CELL_PHONE, 3],
    [430, MIN_CELL_PHONE, 3],
    [320, MIN_CELL_PHONE, 2],
    [600, MIN_CELL_PHONE, 5],
    // From sm: four or five on a laptop.
    [1024, MIN_CELL_WIDE, 4],
    [1280, MIN_CELL_WIDE, 5],
    [1366, MIN_CELL_WIDE, 6],
    [640, MIN_CELL_WIDE, 2],
  ])("fits %i px into cells of at least %i px: %i columns", (width, min, columns) => {
    const layout = gridLayout(width, min);
    expect(layout.columns).toBe(columns);
    expect(layout.cell).toBeGreaterThanOrEqual(min);
    // The cells, the gaps between them and around them fill the width, give or take rounding.
    const used = layout.columns * layout.cell + (layout.columns + 1) * GRID_GAP;
    expect(used).toBeLessThanOrEqual(width);
    expect(width - used).toBeLessThan(layout.columns);
  });

  it("gives one column, as wide as there is room for, below the least cell", () => {
    expect(gridLayout(60, MIN_CELL_PHONE)).toEqual({ columns: 1, cell: 60 - 2 * GRID_GAP });
  });

  it("has no cell before there is a width", () => {
    expect(gridLayout(0, MIN_CELL_PHONE)).toEqual({ columns: 1, cell: 0 });
    expect(gridLayout(5, MIN_CELL_PHONE)).toEqual({ columns: 1, cell: 0 });
  });
});

describe("rowCount", () => {
  it.each([
    [0, 3, 0],
    [1, 3, 1],
    [3, 3, 1],
    [4, 3, 2],
    [200, 5, 40],
  ])("puts %i items in rows of %i: %i rows", (items, columns, rows) => {
    expect(rowCount(items, columns)).toBe(rows);
  });
});

describe("gridMove", () => {
  // Ten cells in rows of three:   0 1 2 / 3 4 5 / 6 7 8 / 9
  const move = (key: string, index: number, { ctrl = false, pageRows = 2 } = {}) =>
    gridMove(key, { ctrl }, index, 10, 3, pageRows);

  it.each([
    ["ArrowRight", 4, 5],
    ["ArrowRight", 5, 6],
    ["ArrowRight", 9, 9],
    ["ArrowLeft", 3, 2],
    ["ArrowLeft", 0, 0],
    ["ArrowDown", 1, 4],
    ["ArrowDown", 6, 9],
    // The last row has no cell in this column: the last cell.
    ["ArrowDown", 7, 9],
    ["ArrowDown", 9, 9],
    ["ArrowUp", 7, 4],
    ["ArrowUp", 1, 1],
    ["ArrowUp", 9, 6],
    ["Home", 5, 3],
    ["End", 3, 5],
    ["End", 9, 9],
    ["PageDown", 1, 7],
    ["PageDown", 4, 9],
    ["PageDown", 8, 9],
    ["PageUp", 7, 1],
    ["PageUp", 5, 2],
  ])("moves %s from %i to %i", (key, from, to) => {
    expect(move(key, from)).toBe(to);
  });

  it("goes to the first and the last cell with Ctrl+Home and Ctrl+End", () => {
    expect(move("Home", 7, { ctrl: true })).toBe(0);
    expect(move("End", 1, { ctrl: true })).toBe(9);
  });

  it("moves at least one row a page", () => {
    expect(move("PageDown", 1, { pageRows: 0 })).toBe(4);
  });

  it("takes no other key, and nothing in an empty grid", () => {
    expect(move("Enter", 1)).toBeNull();
    expect(move("a", 1)).toBeNull();
    expect(gridMove("ArrowRight", {}, 0, 0, 3, 2)).toBeNull();
  });
});

describe("formatClock", () => {
  it.each([
    [0, "0:00"],
    [5, "0:05"],
    [59.6, "1:00"],
    [83, "1:23"],
    [3723, "1:02:03"],
    [-4, "0:00"],
  ])("writes %s s as %s", (seconds, text) => {
    expect(formatClock(seconds)).toBe(text);
  });
});

describe("kinds", () => {
  it("tells 360° items and videos", () => {
    expect(["photo", "video", "photo_360", "video_360"].map((t) => is360({ media_type: t as never }))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(["photo", "video", "photo_360", "video_360"].map((t) => isVideo({ media_type: t as never }))).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });

  it("gives a measured video its length, and nothing else one", () => {
    expect(durationLabel({ media_type: "video", duration_sec: 83 })).toBe("1:23");
    expect(durationLabel({ media_type: "video_360", duration_sec: 12.4 })).toBe("0:12");
    expect(durationLabel({ media_type: "video", duration_sec: null })).toBeNull();
    expect(durationLabel({ media_type: "video" })).toBeNull();
    expect(durationLabel({ media_type: "video", duration_sec: 0 })).toBeNull();
    expect(durationLabel({ media_type: "photo", duration_sec: 83 })).toBeNull();
  });
});

describe("cellLabel", () => {
  const zone = "Europe/Warsaw";
  const day = (iso: string) => formatDay(iso, zone)!;

  it("names the kind and the day in the zone given", () => {
    const item = { media_type: "photo" as const, taken_at: "2024-05-12T10:00:00Z", owner_name: "Me" };
    expect(cellLabel(item, { timeZone: zone, shared: false })).toBe(`Photo, ${day("2024-05-12T10:00:00Z")}`);
    // 23:30 UTC is the next day in Warsaw.
    expect(day("2024-05-12T23:30:00Z")).toBe(day("2024-05-13T10:00:00Z"));
  });

  it("gives a video's length, and whose a shared item is", () => {
    const item = {
      media_type: "video_360" as const,
      duration_sec: 83,
      taken_at: "2024-05-12T10:00:00Z",
      owner_name: "Bob",
    };
    expect(cellLabel(item, { timeZone: zone, shared: true })).toBe(
      `360° video, 1:23, ${day("2024-05-12T10:00:00Z")}, shared by Bob`
    );
    expect(cellLabel({ ...item, owner_name: null }, { timeZone: zone, shared: true })).toMatch(
      /, shared by another user$/
    );
  });

  it("says so for an item without a date", () => {
    expect(cellLabel({ media_type: "photo_360", taken_at: null, owner_name: null }, { timeZone: zone, shared: false })).toBe(
      "360° photo, no date"
    );
    expect(cellLabel({ media_type: "video", taken_at: "garbage", owner_name: null }, { timeZone: zone, shared: false })).toBe(
      "Video, no date"
    );
  });
});
