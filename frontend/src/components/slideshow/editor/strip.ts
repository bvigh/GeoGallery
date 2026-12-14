// The editor's strip of entries, measured (#103): every tile is the same square, so where a tile
// is, where a drop lands and how fast the strip scrolls under a drag are arithmetic, without a
// layout. Pure.

// A tile's side, the gap between tiles and the strip's padding at each end, in CSS pixels.
export const TILE_PX = 88;
export const GAP_PX = 6;
export const PAD_PX = 8;

// A mouse drag starts once the pointer has moved this far from where it was pressed, so a click
// that wobbles is still a click.
export const DRAG_START_PX = 6;
// A finger drags only after a long press: held this long without moving LONG_PRESS_SLOP_PX. A
// finger that moves sooner scrolls the strip.
export const LONG_PRESS_MS = 500;
export const LONG_PRESS_SLOP_PX = 10;

// While a drag is within EDGE_PX of either end of the strip, the strip scrolls that way, every
// AUTO_SCROLL_MS, by up to MAX_SCROLL_STEP_PX: faster the nearer the end.
export const EDGE_PX = 48;
export const MAX_SCROLL_STEP_PX = 24;
export const AUTO_SCROLL_MS = 16;

// A tile's URL lasts 1 to 7 hours from when the slideshow was loaded (signed at the start of a
// 6-hour window, for 7 hours): a tile that fails to load on data older than this asks for the
// slideshow again, for new URLs. As MediaGrid does.
export const TILE_URL_FRESH_MS = 50 * 60 * 1000;

const STEP_PX = TILE_PX + GAP_PX;

// Where tile `index` starts, from the strip's left edge.
export function tileLeft(index: number): number {
  return PAD_PX + index * STEP_PX;
}

// Where a drop at x (from the strip's left edge, scrolled content included) puts the dragged
// entries: before the entry of the returned index, `count` for after the last. A drop lands at the
// gap nearest the pointer.
export function dropIndexAt(x: number, count: number): number {
  if (!Number.isFinite(x) || count <= 0) return 0;
  const index = Math.round((x - PAD_PX + GAP_PX / 2) / STEP_PX);
  return Math.min(Math.max(index, 0), count);
}

// The middle of the gap a drop at `index` lands in, where the drop marker is drawn.
export function dropMarkerLeft(index: number): number {
  return tileLeft(index) - GAP_PX / 2;
}

// How far the strip scrolls in one step of a drag whose pointer is at clientX, for a strip at
// `left` that is `width` wide on screen: negative towards the start, 0 away from both ends.
export function autoScrollStep(clientX: number, left: number, width: number): number {
  if (!(width > 0)) return 0;
  const edge = Math.min(EDGE_PX, width / 3);
  const fromStart = clientX - left;
  const fromEnd = left + width - clientX;
  if (fromStart < edge) return -Math.ceil(MAX_SCROLL_STEP_PX * Math.min(1, (edge - fromStart) / edge));
  if (fromEnd < edge) return Math.ceil(MAX_SCROLL_STEP_PX * Math.min(1, (edge - fromEnd) / edge));
  return 0;
}
