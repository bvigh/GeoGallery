import type { MediaItem } from "@/types";

// The media grid's pure parts (components/grid/MediaGrid.tsx): its layout, its keys, its badges
// and the names its cells are read by.

// Items per GET /api/media?include=tile request (the server takes at most 500 with tiles).
export const GRID_PAGE_SIZE = 200;

// The space between cells, and around them, in px.
export const GRID_GAP = 4;

// The least side of a cell: three columns on any phone from 360 to 430 px wide (100 px would give a
// 430 px phone four), four or five on a laptop. From Tailwind's sm (640 px wide), as the rest of the
// layout changes there.
export const MIN_CELL_PHONE = 110;
export const MIN_CELL_WIDE = 220;
export const WIDE_QUERY = "(min-width: 640px)";

export interface GridLayout {
  columns: number;
  // A cell's side in px; 0 before the grid has a width.
  cell: number;
}

// As many columns as fit cells of at least minCell px in width px, with `gap` between them and
// around them; at least one. The cells share what is left over.
export function gridLayout(width: number, minCell: number, gap = GRID_GAP): GridLayout {
  const usable = width - 2 * gap;
  if (usable <= 0) return { columns: 1, cell: 0 };
  const columns = Math.max(1, Math.floor((usable + gap) / (minCell + gap)));
  return { columns, cell: Math.floor((usable - gap * (columns - 1)) / columns) };
}

export function rowCount(items: number, columns: number): number {
  return Math.ceil(items / Math.max(1, columns));
}

// The keys of the WAI-ARIA grid pattern, on a grid of `count` cells in rows of `columns`: the
// index the focus moves to from `index`, or null for a key the grid does not take. pageRows is how
// many rows PageUp and PageDown move. The arrows run on across rows, as the cells are one list in
// reading order; Up and Down stay put where no row is above or below, and Down lands on the last
// cell from a column the last row does not have.
export function gridMove(
  key: string,
  { ctrl = false }: { ctrl?: boolean },
  index: number,
  count: number,
  columns: number,
  pageRows: number
): number | null {
  if (count === 0) return null;
  const last = count - 1;
  const rowStart = index - (index % columns);
  const down = (rows: number) => {
    const lastRowStart = last - (last % columns);
    const target = Math.min(index + rows * columns, lastRowStart + (index % columns));
    return Math.min(target, last);
  };
  const up = (rows: number) => Math.max(index - rows * columns, index % columns);
  switch (key) {
    case "ArrowRight":
      return Math.min(index + 1, last);
    case "ArrowLeft":
      return Math.max(index - 1, 0);
    case "ArrowDown":
      return index + columns <= last || rowStart + columns <= last ? down(1) : index;
    case "ArrowUp":
      return up(1);
    case "Home":
      return ctrl ? 0 : rowStart;
    case "End":
      return ctrl ? last : Math.min(rowStart + columns - 1, last);
    case "PageDown":
      return down(Math.max(1, pageRows));
    case "PageUp":
      return up(Math.max(1, pageRows));
    default:
      return null;
  }
}

// A video's length on its badge: "0:05", "1:23", "1:02:03".
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export function is360(item: Pick<MediaItem, "media_type">): boolean {
  return item.media_type === "photo_360" || item.media_type === "video_360";
}

export function isVideo(item: Pick<MediaItem, "media_type">): boolean {
  return item.media_type === "video" || item.media_type === "video_360";
}

const KINDS: Record<MediaItem["media_type"], string> = {
  photo: "Photo",
  video: "Video",
  photo_360: "360° photo",
  video_360: "360° video",
};

// What a cell shows when it has a duration: a measured video's length.
export function durationLabel(item: Pick<MediaItem, "media_type" | "duration_sec">): string | null {
  return isVideo(item) && typeof item.duration_sec === "number" && item.duration_sec > 0
    ? formatClock(item.duration_sec)
    : null;
}

// One formatter per zone: Intl.DateTimeFormat is slow to make, and a grid names thousands of days.
const dayFormats = new Map<string, Intl.DateTimeFormat>();

// The capture day in the given zone (the browser's, as the gallery shows times), in the browser's
// language: "12 May 2024", "May 12, 2024".
export function formatDay(iso: string, timeZone: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  let format = dayFormats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric", timeZone });
    dayFormats.set(timeZone, format);
  }
  return format.format(date);
}

// A cell's accessible name: the kind, a video's length, the day, and whose it is when it is not
// the caller's. "Photo, May 12, 2024"; "360° video, 1:23, May 12, 2024, shared by Bob".
export function cellLabel(
  item: Pick<MediaItem, "media_type" | "duration_sec" | "taken_at" | "owner_name">,
  { timeZone, shared }: { timeZone: string; shared: boolean }
): string {
  const parts = [KINDS[item.media_type] ?? "Item"];
  const duration = durationLabel(item);
  if (duration) parts.push(duration);
  parts.push((item.taken_at && formatDay(item.taken_at, timeZone)) || "no date");
  if (shared) parts.push(`shared by ${item.owner_name ?? "another user"}`);
  return parts.join(", ");
}
