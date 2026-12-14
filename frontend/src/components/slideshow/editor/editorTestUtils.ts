// Fixtures for the slideshow editor's tests (#103): items, stored entries and a stored slideshow as
// GET /api/slideshows/{id} gives them.

import type { MediaItem, SavedSlideshow, SavedSlideshowEntry, SlideshowItemDetails } from "@/types";

export const VIEWER = "u-alice";

type MediaType = SlideshowItemDetails["media_type"];

export interface ItemOptions {
  type?: MediaType;
  at?: string | null;
  length?: number | null;
  owner?: string;
  ownerName?: string | null;
  tile?: string | null;
}

export function makeItem(id: string, opts: ItemOptions = {}): SlideshowItemDetails {
  const type = opts.type ?? "photo";
  const video = type === "video" || type === "video_360";
  return {
    id,
    filename: `${id}.${video ? "mp4" : "jpg"}`,
    media_type: type,
    lat: 47.5,
    lng: 19.05,
    taken_at: opts.at === undefined ? "2024-05-12T10:00:00Z" : opts.at,
    owner_id: opts.owner ?? VIEWER,
    owner_name: opts.ownerName === undefined ? "Alice" : opts.ownerName,
    gps_confidence: 1,
    initial_yaw: null,
    initial_pitch: null,
    initial_fov: null,
    duration_sec: opts.length ?? null,
    width_px: 4000,
    height_px: 3000,
    tile: opts.tile === null ? null : { url: opts.tile ?? `https://s3.test/tile/${id}.webp`, width: 480, height: 360 },
  };
}

export function makeSavedEntry(item: SlideshowItemDetails, fields: Partial<SavedSlideshowEntry> = {}): SavedSlideshowEntry {
  return {
    media_id: item.id,
    duration_s: null,
    clip_start_s: null,
    clip_end_s: null,
    sound: null,
    motion: null,
    item,
    ...fields,
  };
}

export function makeShow(entries: SavedSlideshowEntry[], overrides: Partial<SavedSlideshow> = {}): SavedSlideshow {
  return {
    id: "s1",
    album_id: "a1",
    album_name: "Summer",
    name: "Lake trip",
    owner_id: VIEWER,
    owner_name: "Alice",
    is_author: true,
    can_delete: true,
    entry_count: entries.length,
    length_s: 0,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    photo_s: 5,
    transition: "fade",
    auto_motion: true,
    video_sound: true,
    trail: true,
    version: 1,
    entries,
    ...overrides,
  };
}

// A show of n photos p1…pn, a day apart from 1 May 2024.
export function photoShow(n: number, overrides: Partial<SavedSlideshow> = {}): SavedSlideshow {
  const entries = Array.from({ length: n }, (_, i) => {
    const day = new Date(Date.UTC(2024, 4, 1 + i, 10)).toISOString();
    return makeSavedEntry(makeItem(`p${i + 1}`, { at: day }));
  });
  return makeShow(entries, overrides);
}

// An item of the album as GET /api/media lists it, for the Add items dialog.
export function makeMedia(id: string, opts: ItemOptions = {}): MediaItem {
  const item = makeItem(id, opts);
  return {
    id,
    filename: item.filename,
    media_type: item.media_type,
    lat: item.lat,
    lng: item.lng,
    gps_confidence: 1,
    gps_source: "exif",
    taken_at: item.taken_at,
    storage_key: `media/${item.owner_id}/${id}`,
    trip_id: null,
    owner_id: item.owner_id,
    owner_name: item.owner_name,
    camera_model: null,
    duration_sec: item.duration_sec,
    tile: item.tile,
  };
}

// jsdom has no layout. The strip's virtualizer reads its scroller's clientWidth and scrolls it with
// scrollTo, which jsdom's elements lack: every element is `width` wide and as high as the strip,
// and scrolls as far as the listbox inside it is wide.
export function stubStripLayout(width: number): void {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 104 });
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get(this: HTMLElement) {
      const inner = this.querySelector<HTMLElement>(":scope > [role=listbox]");
      return inner ? parseFloat(inner.style.width) || 0 : 0;
    },
  });
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.left !== undefined) this.scrollLeft = options.left;
    this.dispatchEvent(new Event("scroll"));
  } as typeof HTMLElement.prototype.scrollTo;
}

// The prototype's own getters (always 0) again, and no scrollTo.
export function restoreLayout(): void {
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
}
