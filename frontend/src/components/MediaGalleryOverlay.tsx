import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  CalendarClock,
  Captions,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  FolderMinus,
  Info,
  MapPin,
  Play,
  Rotate3d,
  Trash2,
} from "lucide-react";
import L from "leaflet";
import { CircleMarker, Marker } from "react-leaflet";
import type { MediaItem, SetTakenAtResult, ShiftTimesResult, SlideshowEntry } from "@/types";
import { api, ApiError } from "@/api/client";
import { keyBelongsToDialog } from "@/lib/dialogKeys";
import { useVideoKeys } from "@/lib/videoKeys";
import { describeError } from "@/lib/errors";
import { useCloseOnBack } from "@/lib/history";
import { galleryRoute, routeUrl, type GalleryTab } from "@/lib/routes";
import { cn } from "@/lib/utils";
import { useCurrentUser } from "@/components/auth/AuthContext";
import { AlbumMenu } from "@/components/albums/AlbumMenu";
import { EditLocationModal } from "@/components/EditLocationModal";
import { EditTimeModal } from "@/components/EditTimeModal";
import { GoToDate, PositionField } from "@/components/GalleryJump";
import { EvidenceView } from "@/components/evidence/EvidenceView";
import { ShiftTimesDialog } from "@/components/ShiftTimesDialog";
import { SlideshowPlayer } from "@/components/slideshow/SlideshowPlayer";
import { SubtitlesDialog } from "@/components/SubtitlesDialog";
import { EditViewModal } from "@/components/viewer/EditViewModal";
import { GalleryMapController } from "@/components/map/GalleryMapController";
import { CURRENT_MARKER_ICON, markerColor } from "@/components/map/galleryMarkers";
import { MiniMapOverlay, type MiniMapSize } from "@/components/map/MiniMapOverlay";
import { TOP_MARKER_Z_INDEX_OFFSET } from "@/components/map/markers";
import Panorama360 from "@/components/viewer/Panorama360";
import Video360 from "@/components/viewer/Video360";
import { FullSizeVideo } from "@/components/viewer/FullSizeVideo";
import VideoDecodeNotice from "@/components/viewer/VideoDecodeNotice";
import { ZoomableImage } from "@/components/viewer/ZoomableImage";
import { GALLERY_SETTINGS, galleryEntries, isHeic } from "@/lib/slideshow";
import { browserTimeZone, formatInstant } from "@/lib/time";
import { SHIFT_OUTCOME_UNKNOWN, shiftedMessage, shiftInstant, timeSavedMessage } from "@/lib/timeEdit";
import { useVideoDecodeCheck } from "@/lib/video";

// ── Controls ─────────────────────────────────────────────────────────────────

// Room kept beside the position label for the map in the corner (its chosen width, from sm; the
// large map from lg) plus the gap, so the label never moves while the map hover-enlarges. Both
// sides where it still leaves the label enough room, so it sits in the middle of the screen. On a
// short screen the map is back in the row and needs none.
const LABEL_CLEARANCE: Record<MiniMapSize, string> = {
  // The "Map" pill.
  hidden: "sm:px-[5.5rem] short:px-0",
  small: "sm:pr-[18.5rem] xl:pl-[18.5rem] short:px-0",
  large: "lg:pr-[36.5rem] short:px-0",
};

// The visible icon stays small; on touch the target grows to 44px.
const toolButton =
  "flex items-center justify-center text-white/60 hover:text-white disabled:opacity-40 touch:min-h-11 touch:min-w-11";

// A gallery-wide action under the title: a small pill, 44px high on touch.
const pillButton =
  "pointer-events-auto flex items-center gap-1.5 rounded-full bg-black/50 px-3 py-1 text-xs text-white/80 hover:bg-black/70 hover:text-white touch:min-h-11";

function NavButton({
  direction,
  placement,
  disabled = false,
  onClick,
}: {
  direction: "prev" | "next";
  // side: at the screen edge, vertically centred; row: beside the position label, used while
  // the map is large and would cover the right edge.
  placement: "side" | "row";
  disabled?: boolean;
  onClick: () => void;
}) {
  const label = direction === "prev" ? "Previous" : "Next";
  const Icon = direction === "prev" ? ChevronLeft : ChevronRight;
  if (placement === "row") {
    return (
      <button
        type="button"
        className="pointer-events-auto flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/70 disabled:opacity-30 touch:h-11 touch:w-11"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
      >
        <Icon className="h-6 w-6" aria-hidden="true" />
      </button>
    );
  }
  return (
    <button
      type="button"
      className={cn(
        // A dark disc keeps the arrow visible on a light photo; at least 44px everywhere.
        "pointer-events-auto absolute top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-black/40 text-white hover:bg-black/60 sm:h-12 sm:w-12",
        direction === "prev" ? "left-0 sm:left-4 short:left-0" : "right-0 sm:right-4 short:right-0",
      )}
      onClick={onClick}
      aria-label={label}
    >
      <Icon className="h-8 w-8" aria-hidden="true" />
    </button>
  );
}

// ── Data helpers ─────────────────────────────────────────────────────────────

type MediaParams = Record<string, string | string[]>;

// What the gallery calls the set it shows, in its notices.
// What the gallery lists. The Library's lists what its filters select, which may leave out an item
// that is in the library.
const SET_NAMES: Record<GalleryTab, string> = { library: "the list", trips: "this trip", albums: "this album" };

// A photo most browsers cannot decode (HEIC, HEIF) is shown from its JPEG preview, once the server
// has made one.
async function viewableUrl(item: MediaItem): Promise<string> {
  if (item.media_type !== "photo" || !isHeic(item.filename)) return api.getMediaUrl(item.id);
  const { url, preview_url } = await api.getMediaUrls(item.id);
  return preview_url ?? url;
}

function sortByTakenAt(items: MediaItem[]): MediaItem[] {
  return [...items].sort((a, b) => {
    if (!a.taken_at && !b.taken_at) return 0;
    if (!a.taken_at) return 1;
    if (!b.taken_at) return -1;
    return a.taken_at.localeCompare(b.taken_at);
  });
}

// The gallery's located items as dots on one canvas, the gallery's colours: a gallery can hold a
// whole library, and an element per item would cost seconds to mount and a render of every marker
// on each step. Memoised on the list and a click handler that never changes, so a step renders
// none of them again. A click on a dot shows its item.
const GalleryDots = memo(function GalleryDots({
  items,
  onPick,
}: {
  items: readonly MediaItem[];
  onPick: (item: MediaItem) => void;
}) {
  const canvas = useMemo(() => L.canvas({ padding: 0.5 }), []);
  return (
    <>
      {items.map((m) => (
        <CircleMarker
          key={m.id}
          center={[m.lat!, m.lng!]}
          radius={5}
          renderer={canvas}
          pathOptions={{ color: "#fff", weight: 2, fillColor: markerColor(m), fillOpacity: 1 }}
          eventHandlers={{ click: () => onPick(m) }}
        />
      ))}
    </>
  );
});

// ── Main component ────────────────────────────────────────────────────────────

interface Props {
  title: string;
  subtitle?: string;
  // Query params for GET /api/media, e.g. { trip_id } or { album_id }.
  params: MediaParams;
  // Called with the item the gallery was on (null when it closed because its last item was
  // dropped), so a grid under it can show that item.
  onClose: (lastItemId: string | null) => void;
  onMediaDeleted?: () => void;
  // Album galleries: whether the caller may take this item out of the album,
  // and how. The overlay drops the item from its list once the promise resolves.
  canRemoveFromAlbum?: (item: MediaItem) => boolean;
  onRemoveFromAlbum?: (item: MediaItem) => Promise<void>;
  // The gallery's place in the URL: its tab, and its trip or album (null on the Library). The URL
  // then names the current item too, so a reload or a copied link opens the gallery on it again.
  route?: { tab: GalleryTab; collectionId: string | null };
  // The item to open on, from the URL. When it is not in the list, the gallery opens on the first
  // item and says so.
  initialItemId?: string | null;
  // False keeps the gallery out of the URL, though route still names its trip or album. For a
  // gallery opened over a view without a URL (the Checks view): its history entry is taken over by
  // the evidence view it replaced, which would keep showing a URL left there.
  inUrl?: boolean;
  // Called when an own item's location may have changed: a location saved, a re-match from the
  // evidence view, or a capture time changed. The list itself is fetched again either way.
  onItemsChanged?: () => void;
  // Called when an item left the gallery's list: deleted, removed from the album, or unticked from
  // the album the gallery shows. A grid under the gallery loads its list again.
  onItemDropped?: () => void;
  // Called after a capture time changed, here or in the evidence view. Trip detection then ran
  // again, and gives every trip nobody edited a new ID: the trip this gallery shows may be gone.
  // The hint says where the change put the items, for the page to move the gallery there.
  onTimesChanged?: (hint: TimesChangedHint) => void;
}

// tripId: the edited item's trip, or the trip most of the shifted items are in, after trip
// detection (null in none); itemId: the gallery's current item; notice: what the gallery says about
// the change (null when nothing), for a page that closes the gallery to say on.
export interface TimesChangedHint {
  tripId: string | null;
  itemId: string | null;
  notice?: string | null;
}

export function MediaGalleryOverlay({
  title,
  subtitle,
  params,
  onClose,
  onMediaDeleted,
  canRemoveFromAlbum,
  onRemoveFromAlbum,
  route,
  initialItemId = null,
  inUrl = true,
  onItemsChanged,
  onItemDropped,
  onTimesChanged,
}: Props) {
  const user = useCurrentUser();
  const [items, setItems] = useState<MediaItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentIndex, setCurrentIndex] = useState(0);
  // Consumed by the first list that arrives; a later one starts from the first item as before.
  const initialItemRef = useRef(initialItemId);
  // The item from the URL is not in the gallery; said until the user moves on.
  const [itemMissing, setItemMissing] = useState(false);
  // The item that was current is not in the list new params brought (the page moved the gallery
  // to the trip a time change put most items in); said until the user moves on.
  const [itemLeft, setItemLeft] = useState(false);
  // The URL (or why it failed) together with the item it belongs to. A separate URL state would
  // still hold the previous item's URL for the commit after a step, and a 360° viewer would
  // build a renderer and load that old texture again before the effect below replaced it.
  const [urlState, setUrlState] = useState<{ id: string; url: string | null; error: string | null } | null>(null);
  // Why the last delete or remove failed. The page behind the overlay cannot show it.
  const [actionError, setActionError] = useState<string | null>(null);
  // Items with a delete or remove request in flight.
  const [busyIds, setBusyIds] = useState<string[]>([]);
  // Set once an item was dropped, so only emptying the list by hand closes the gallery.
  const dropped = useRef(false);
  // The open editor (location, capture time, subtitles, or the 360° default view and keyframes) and its item.
  // Tied to the item, so a change of item under the editor (a removal finishing) closes it instead
  // of showing the next one with the old values, and coming back to the item does not reopen it.
  const [editing, setEditing] = useState<{ id: string; kind: "location" | "time" | "subtitles" | "view" } | null>(null);
  // The shift dialog: the gallery's items, by camera.
  const [shiftOpen, setShiftOpen] = useState(false);
  // What a time change said: the shift's result, or that its follow-up failed. Until the user
  // moves on, like the notices beside it.
  const [timeNotice, setTimeNotice] = useState<string | null>(null);
  // Not an editor kind: the view steps between items by itself, so it is not tied to one.
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  // The slideshow over the gallery: its entries as the list was when it opened, and where it starts.
  // A later setItems (keyframes arriving, a refresh) leaves it alone, so it cannot restart the show.
  const [slideshow, setSlideshow] = useState<{ entries: SlideshowEntry[]; startIndex: number } | null>(null);
  const showOpen = slideshow !== null;
  // Where the player on screen draws its subtitles: above the label and the map.
  const [subtitleSlot, setSubtitleSlot] = useState<HTMLDivElement | null>(null);
  // The size chosen with the map's buttons; it outlives the map, which unmounts while loading.
  const [mapSize, setMapSize] = useState<MiniMapSize>("small");
  const urlCache = useRef<Map<string, string>>(new Map());
  const videoRef = useRef<HTMLVideoElement>(null);
  // Clamped like the layout effect below does, so the commit before it runs keeps the
  // item's menu and modals mounted.
  const currentItem = items[Math.min(currentIndex, items.length - 1)] ?? null;
  // The last current item, kept while the list is empty or reloading: a list that arrives later
  // (a refresh, or new params when the page moves the gallery to another trip) opens on it again.
  const currentIdRef = useRef<string | null>(null);
  if (currentItem) currentIdRef.current = currentItem.id;
  // Only a URL of the current item: its state, else the cache (a prefetched neighbour shows at
  // once, without a placeholder for the commit before the effect below runs).
  const urlEntry = currentItem && urlState?.id === currentItem.id ? urlState : null;
  const currentUrl = currentItem ? (urlEntry?.url ?? urlCache.current.get(currentItem.id) ?? null) : null;
  const urlError = urlEntry?.error ?? null;
  const urlLoading = !currentUrl && (urlEntry === null || (urlEntry.url === null && urlEntry.error === null));
  const videoCheck = useVideoDecodeCheck(currentUrl ?? "");
  // Callers pass params inline; refetch only when their content changes.
  const paramsKey = JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const paramsKeyRef = useRef(paramsKey);
  paramsKeyRef.current = paramsKey;
  // Counts refreshes, so a slower answer to an earlier one cannot replace a later list.
  const refreshSeq = useRef(0);
  // The phone's back gesture closes the gallery instead of leaving the app. Until the first list is
  // in, the URL keeps the item it was opened on; while new params load, the current one.
  const urlItemId = currentItem?.id ?? (loading ? initialItemId : null);
  // Every way of closing tells the host which item the gallery was on.
  const close = () => onClose(currentIdRef.current);
  useCloseOnBack(
    close,
    true,
    route && inUrl ? routeUrl(galleryRoute(route.tab, route.collectionId, urlItemId)) : null
  );

  // Fetch all matching media, sorted chronologically
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    dropped.current = false;
    api
      .listMedia(paramsRef.current)
      .then((data) => {
        if (cancelled) return;
        const sorted = sortByTakenAt(data);
        // The first list opens on the URL's item. A later one, for new params (the page moved the
        // gallery to the trip a time change put the items in), stays on the current item if it
        // holds it, and else starts at the first.
        const fromUrl = initialItemRef.current;
        initialItemRef.current = null;
        const wanted = fromUrl ?? currentIdRef.current;
        const start = wanted === null ? 0 : sorted.findIndex((m) => m.id === wanted);
        setItems(sorted);
        setCurrentIndex(Math.max(start, 0));
        // Deleted, or taken out of the trip or album since the link was made.
        if (fromUrl !== null && start < 0) setItemMissing(true);
        // Not silently on another item: the one on screen went elsewhere.
        if (fromUrl === null && wanted !== null && start < 0) setItemLeft(true);
      })
      .catch(console.error)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [paramsKey]);

  // Lazy-load URL for current item, prefetch neighbors; fetch keyframes for video_360
  useEffect(() => {
    const item = items[currentIndex];
    // Out of range for one commit after an item is dropped, until the index is clamped. Under the
    // slideshow the gallery shows no item; this runs again when the show closes, and fetches the
    // current item's URL afresh.
    if (!item || showOpen) return;
    // A late answer for an item the user moved away from must not replace the current one.
    let cancelled = false;

    async function loadUrl(i: MediaItem): Promise<string> {
      if (urlCache.current.has(i.id)) return urlCache.current.get(i.id)!;
      const url = await viewableUrl(i);
      urlCache.current.set(i.id, url);
      return url;
    }

    setUrlState({ id: item.id, url: urlCache.current.get(item.id) ?? null, error: null });

    loadUrl(item)
      .then((url) => {
        if (cancelled) return;
        setUrlState((prev) =>
          prev?.id === item.id && prev.url === url && prev.error === null ? prev : { id: item.id, url, error: null }
        );
      })
      .catch((e) => {
        if (cancelled) return;
        console.error("Failed to load media URL:", e);
        // A shared item stops being readable when its album or membership goes.
        setUrlState({
          id: item.id,
          url: null,
          error:
            e instanceof ApiError && e.status === 404 ? "You no longer have access to this item" : "Could not load media",
        });
      });

    // Fetch keyframes for video_360 if not already loaded
    if (item.media_type === "video_360" && !item.keyframes) {
      api.getKeyframes(item.id)
        .then((keyframes) => {
          setItems((prev) =>
            prev.map((m) => (m.id === item.id ? { ...m, keyframes } : m))
          );
        })
        .catch(() => {});
    }

    // Prefetch neighbors; a failure shows once the user gets there.
    if (currentIndex > 0) loadUrl(items[currentIndex - 1]).catch(() => {});
    if (currentIndex < items.length - 1) loadUrl(items[currentIndex + 1]).catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [currentIndex, items, showOpen]);

  // Dropping items can leave the index past the end; close once the last one is gone.
  useLayoutEffect(() => {
    if (items.length === 0) {
      if (dropped.current && !loading) {
        dropped.current = false;
        onClose(null);
      }
      return;
    }
    if (currentIndex > items.length - 1) setCurrentIndex(items.length - 1);
  }, [items.length, currentIndex, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  function goTo(index: number) {
    setActionError(null);
    setItemMissing(false);
    setItemLeft(false);
    setTimeNotice(null);
    setCurrentIndex(Math.max(0, Math.min(index, items.length - 1)));
  }
  function goPrev() { goTo(currentIndex - 1); }
  function goNext() { goTo(currentIndex + 1); }

  function handleMarkerClick(item: MediaItem) {
    const index = items.findIndex((m) => m.id === item.id);
    if (index !== -1) goTo(index);
  }
  // The same handler on every render, for the memoised dots.
  const markerClickRef = useRef(handleMarkerClick);
  markerClickRef.current = handleMarkerClick;
  const pickDot = useCallback((item: MediaItem) => markerClickRef.current(item), []);

  // Plays the gallery's items as a slideshow, from the item on screen.
  function openSlideshow() {
    if (!currentItem) return;
    const startIndex = Math.min(currentIndex, items.length - 1);
    // flushSync: the player mounts inside this click, where its video elements may be given sound.
    flushSync(() => setSlideshow({ entries: galleryEntries(items), startIndex }));
  }

  // Back on the item the show was on, by ID: a refresh may have reordered the list meanwhile. An
  // item that left the list (a removal that finished under the show) leaves the gallery where it was.
  function closeSlideshow(index: number) {
    if (!slideshow) return;
    const id = slideshow.entries[index]?.item.id;
    // The gallery's URLs have no age, and a long show outlives their 15 minutes. Without the state
    // cleared too, the viewer would mount on the old URL for the commit before the fetch starts.
    urlCache.current.clear();
    setUrlState(null);
    setSlideshow(null);
    const at = id === undefined ? -1 : items.findIndex((m) => m.id === id);
    if (at >= 0 && at !== currentIndex) goTo(at);
  }

  function applyManualLocation(id: string, lat: number, lng: number) {
    // Optimistically update the saved item immediately
    setItems((prev) =>
      prev.map((m) =>
        m.id === id
          ? { ...m, lat, lng, gps_source: "manual" as const, gps_confidence: 1.0 }
          : m
      )
    );
  }

  function handleLocationSaved(lat: number, lng: number) {
    if (!currentItem) return;
    applyManualLocation(currentItem.id, lat, lng);
    setEditing(null);
    refreshItems();
  }

  // Re-fetch all media so GPS-matched neighbours get their updated coordinates, and a changed
  // capture time its place in the order. The current item stays current wherever it moved.
  function refreshItems(afterTimeChange = false) {
    onItemsChanged?.();
    const seq = ++refreshSeq.current;
    const key = paramsKeyRef.current;
    api
      .listMedia(paramsRef.current)
      .then((data) => {
        // A later refresh, or new params, has the list now.
        if (seq !== refreshSeq.current || key !== paramsKeyRef.current) return;
        const sorted = sortByTakenAt(data);
        const keep = currentIdRef.current;
        const index = keep === null ? -1 : sorted.findIndex((m) => m.id === keep);
        // After a time change, trip detection gives every trip nobody edited a new ID, so this
        // trip's list comes back without the current item (empty, in fact). The page moves the
        // gallery to the item's new trip or closes it; until then the list on screen stays, and
        // with it the evidence view open on the item.
        if (afterTimeChange && keep !== null && index < 0) return;
        setItems((prev) =>
          sorted.map((fresh) => {
            const existing = prev.find((m) => m.id === fresh.id);
            return existing ? { ...fresh, keyframes: existing.keyframes } : fresh;
          })
        );
        if (index >= 0) setCurrentIndex(index);
      })
      .catch(console.error);
  }

  // Shown at once; the refresh then puts the item in its new place.
  function applyTakenAt(id: string, takenAt: string) {
    setItems((prev) => prev.map((m) => (m.id === id ? { ...m, taken_at: takenAt } : m)));
  }

  // A capture time changed, here or in the evidence view: the matcher placed the estimates near
  // the old and new times again, and trip detection ran.
  function timesChanged(tripId: string | null, notice: string | null) {
    setTimeNotice(notice);
    refreshItems(true);
    onTimesChanged?.({ tripId, itemId: currentIdRef.current, notice });
  }

  // The evidence view may have changed the item behind a track point: its trip says nothing of
  // where the current item is now.
  function handleTimeSaved(id: string, result: SetTakenAtResult) {
    applyTakenAt(id, result.taken_at);
    timesChanged(id === currentIdRef.current ? result.trip_id : null, timeSavedMessage(result));
  }

  // The trip most shifted items are in is most likely this trip, regrouped, even when the current
  // item was not among them; if it turns out not to hold the current item, the gallery says so.
  function handleShifted(result: ShiftTimesResult, deltaSeconds: number, ids: string[]) {
    const moved = new Set(ids);
    setItems((prev) =>
      prev.map((m) => {
        const at = moved.has(m.id) && m.taken_at !== null ? shiftInstant(m.taken_at, deltaSeconds) : null;
        return at === null ? m : { ...m, taken_at: at };
      })
    );
    timesChanged(result.trips[0]?.id ?? null, shiftedMessage(result, deltaSeconds));
  }

  // A shift without an answer may have been saved: refresh as after one, with no trip to follow.
  function handleShiftOutcomeUnknown() {
    timesChanged(null, SHIFT_OUTCOME_UNKNOWN);
  }

  // The viewer remounts with these once the editor closes.
  function handleViewSaved(id: string, updated: Partial<MediaItem>) {
    setItems((prev) => prev.map((m) => (m.id === id ? { ...m, ...updated } : m)));
    setEditing(null);
  }

  // Runs after an await, so it filters the latest list: overlapping removals must
  // not bring back an item another one already dropped.
  function dropItem(id: string) {
    dropped.current = true;
    setItems((prev) => prev.filter((i) => i.id !== id));
    onItemDropped?.();
  }

  async function runItemAction(item: MediaItem, action: () => Promise<void>) {
    setActionError(null);
    setBusyIds((prev) => [...prev, item.id]);
    try {
      await action();
    } finally {
      setBusyIds((prev) => prev.filter((id) => id !== item.id));
    }
  }

  async function handleDeleteMedia() {
    const item = items[currentIndex];
    if (!item) return;
    if (!confirm(`Delete "${item.filename}"? This cannot be undone.`)) return;
    await runItemAction(item, async () => {
      try {
        await api.delete(`/media/${item.id}`);
      } catch (e) {
        console.error("Failed to delete media:", e);
        // Already deleted elsewhere: it is gone either way.
        if (!(e instanceof ApiError && e.status === 404)) {
          setActionError(`Could not delete "${item.filename}"`);
          return;
        }
      }
      dropItem(item.id);
      onMediaDeleted?.();
    });
  }

  async function handleRemoveFromAlbum() {
    const item = items[currentIndex];
    if (!item || !onRemoveFromAlbum) return;
    await runItemAction(item, async () => {
      try {
        await onRemoveFromAlbum(item);
        dropItem(item.id);
      } catch (e) {
        console.error("Failed to remove media from album:", e);
        setActionError(describeError(`Could not remove "${item.filename}" from the album`, e));
      }
    });
  }

  // Unticking the album this gallery shows, in the item's album menu, takes the item out of it.
  function handleAlbumChange(item: MediaItem, albumId: string, added: boolean) {
    if (!added && paramsRef.current.album_id === albumId) dropItem(item.id);
  }

  // One array per list, so the map's dots render again only when the list changes.
  const itemsWithGps = useMemo(() => items.filter((m) => m.lat !== null && m.lng !== null), [items]);
  // Shared items are read-only: the backend 404s their writes, so hide the controls.
  const isOwn = currentItem?.owner_id === user.id;
  const canRemove = !!currentItem && !!onRemoveFromAlbum && !!canRemoveFromAlbum?.(currentItem);
  const busy = !!currentItem && busyIds.includes(currentItem.id);
  const showItems = !loading && !!currentItem;
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < items.length - 1;
  // The evidence view steps through own items only: provenance is a 404 for anyone else's.
  const ownItems = items.filter((m) => m.owner_id === user.id);
  const ownIndex = ownItems.findIndex((m) => m.id === currentItem?.id);
  function stepOwn(delta: number) {
    const next = ownItems[(ownIndex + delta + ownItems.length) % ownItems.length];
    goTo(items.findIndex((m) => m.id === next.id));
  }
  const hasMap = showItems && itemsWithGps.length > 0;
  // A large map covers the right edge (all of the bottom on a phone), so the arrows move into
  // the bottom row beside the position label.
  const mapLarge = hasMap && mapSize === "large";
  const isVideo = currentItem?.media_type === "video" || currentItem?.media_type === "video_360";
  // The zone of the times shown, and of the days "Go to date" takes.
  const timeZone = browserTimeZone();
  const takenAt = currentItem?.taken_at
    ? formatInstant(currentItem.taken_at, timeZone, { seconds: false })
    : null;
  // Only while its item is current; the effect below forgets an editor whose item went away.
  const editorOpen = editing !== null && editing.id === currentItem?.id;
  const editingLocation = editorOpen && editing.kind === "location";
  const editingTime = editorOpen && editing.kind === "time";
  const editingSubtitles = editorOpen && editing.kind === "subtitles";
  const editingView = editorOpen && editing.kind === "view";
  // Shifting needs a capture time to move, and only the owner's items can be moved.
  const canShift = !loading && items.some((m) => m.owner_id === user.id && m.taken_at !== null);
  const is360 = currentItem?.media_type === "photo_360" || currentItem?.media_type === "video_360";
  // The view editor starts from the item's keyframes, so it waits for them: saving from an empty
  // list would delete the stored ones.
  const viewEditorReady =
    !!currentUrl && (currentItem?.media_type !== "video_360" || currentItem.keyframes !== undefined);

  useEffect(() => {
    if (editing !== null && editing.id !== currentItem?.id) setEditing(null);
  }, [editing, currentItem?.id]);

  // Keyboard navigation
  useEffect(() => {
    // The evidence view and the slideshow cover the gallery and handle the keys themselves.
    if (evidenceOpen || showOpen) return;
    function onKey(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement)?.tagName;
      const editable = (e.target as HTMLElement)?.isContentEditable;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || editable) return;
      // A dialog over the gallery (the album menu) has the keys, wherever focus is; its Escape
      // closes only the dialog.
      if (keyBelongsToDialog(e)) return;
      // An editor covers the gallery: Escape closes only the editor, as back does, and the other
      // keys must not change or play the item under it.
      if (editorOpen) {
        if (e.key === "Escape") setEditing(null);
        return;
      }
      if (e.key === "Escape") close();
      if (e.key === "ArrowLeft") goPrev();
      if (e.key === "ArrowRight") goNext();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, currentIndex, items.length, editorOpen, evidenceOpen, showOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Not under an editor, the evidence view or the slideshow: their keys must not play the item they
  // cover, and the show takes Space and M itself. Under a dialog (the shift dialog, the time editor)
  // keyBelongsToDialog keeps them off as well.
  const hasVideoKeys = !editorOpen && !evidenceOpen && !showOpen;
  const videoKeys = useVideoKeys(videoRef, hasVideoKeys);

  function renderMedia() {
    // Under the evidence view or the slideshow a video would keep its sound and a 360° viewer its
    // WebGL context: the show plays its own video and builds its own sphere.
    if (!currentItem || evidenceOpen || showOpen) return null;
    if (!currentUrl) {
      return (
        <div className="flex h-full items-center justify-center text-white/40 text-sm">
          {urlError ?? (urlLoading ? "Loading…" : "No media")}
        </div>
      );
    }
    // The view editor brings its own viewer. One underneath would hold a second WebGL context,
    // play a video's sound and toggle it on Space; it remounts with the saved view afterwards.
    if (editingView) return null;
    // currentUrl always belongs to currentItem; the key also gives each item a fresh viewer state.
    if (currentItem.media_type === "photo_360") {
      return (
        <Panorama360
          key={currentItem.id}
          url={currentUrl}
          onClose={close}
          contained
          initialYaw={currentItem.initial_yaw}
          initialPitch={currentItem.initial_pitch}
          initialFov={currentItem.initial_fov}
        />
      );
    }
    if (currentItem.media_type === "video_360") {
      return (
        <Video360
          key={currentItem.id}
          url={currentUrl}
          onClose={close}
          contained
          initialYaw={currentItem.initial_yaw}
          initialPitch={currentItem.initial_pitch}
          initialFov={currentItem.initial_fov}
          keyframes={currentItem.keyframes}
          subtitlesOf={currentItem.id}
          subtitleSlot={subtitleSlot}
          subtitleKeys={hasVideoKeys}
        />
      );
    }
    if (currentItem.media_type === "video") {
      return (
        <>
          <FullSizeVideo
            key={currentItem.id}
            ref={videoRef}
            src={currentUrl}
            controls
            autoPlay
            className="absolute inset-0 h-full w-full object-contain"
            subtitlesOf={currentItem.id}
            subtitleSlot={subtitleSlot}
            subtitleKeys={hasVideoKeys}
            {...videoCheck.handlers}
            {...videoKeys}
          />
          {videoCheck.unsupported && <VideoDecodeNotice />}
        </>
      );
    }
    return (
      <ZoomableImage
        key={currentItem.id}
        src={currentUrl}
        alt={currentItem.filename}
        onSwipe={(direction) => (direction === "next" ? goNext() : goPrev())}
      />
    );
  }

  // The item's date and file name. Spans: an own item's are a button.
  const itemBody = currentItem && (
    <>
      {takenAt && (
        <span className="block break-words text-white/60 sm:order-last sm:shrink-0 sm:truncate">
          <span className="hidden sm:inline">· </span>
          {takenAt}
        </span>
      )}
      <span className="flex min-w-0 items-baseline gap-2 sm:contents">
        {currentItem.filename && (
          <span className="min-w-0 truncate text-white/80">
            <span className="hidden sm:inline">· </span>
            {currentItem.filename}
          </span>
        )}
        {isOwn && <Info className="h-3.5 w-3.5 shrink-0 self-center" aria-hidden="true" />}
      </span>
    </>
  );
  const itemBodyClass = "min-w-0 sm:flex sm:items-baseline sm:gap-2";

  return (
    <div className="fixed inset-0 z-[1000] overflow-hidden bg-black">
      {/* The media fills the screen; the controls float above it. */}
      <div className="absolute inset-0">
        {loading && (
          <div className="flex h-full items-center justify-center text-white/40">
            Loading…
          </div>
        )}
        {!loading && items.length === 0 && (
          <div className="flex h-full items-center justify-center text-white/40">
            No media here
          </div>
        )}
        {showItems && renderMedia()}
      </div>

      {/* One column: the header, a free middle for the side arrows, and the bottom row, so on a
          phone none of them can cover another. Only the controls take pointer events; the rest
          passes through to the media (pan, zoom, swipe, 360 drag). */}
      <div className="pointer-events-none absolute inset-0 z-10 flex flex-col p-2 sm:p-4 short:p-2">
        {/* Title on the left, truncated; the toolbar keeps its size on the right. */}
        <div className="relative z-20 flex shrink-0 items-start gap-2 touch:items-center">
          {/* Empty while a gallery from the URL waits for its trip or album's name. */}
          {/* Never squeezed to nothing: the toolbar's cap leaves it this much. */}
          {title && (
            <div className="min-w-[5.5rem] truncate rounded-full bg-black/50 px-3 py-1 text-sm font-medium text-white">
              {title}
              {subtitle && <span className="ml-2 font-normal text-white/60">{subtitle}</span>}
            </div>
          )}

          {/* At most the row less the title's least width and the gap (less a little room without a
              title): on the narrowest phones a full toolbar (an own located 360° video in a trip or
              an album, eight buttons) wraps onto a second line instead of running off the screen
              or squeezing the title to nothing. */}
          <div
            className={cn(
              "pointer-events-auto ml-auto flex shrink-0 flex-wrap items-center justify-end gap-2 rounded-xl bg-black/40 px-2 py-1.5 backdrop-blur-sm touch:gap-0 touch:px-0.5 touch:py-0",
              title ? "max-w-[calc(100%-6rem)]" : "max-w-[calc(100%-2rem)]"
            )}
          >
            {currentItem?.lat !== null && currentItem?.lng !== null && currentItem && (
              <a
                href={`https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${currentItem.lat},${currentItem.lng}`}
                target="_blank"
                rel="noopener noreferrer"
                className={toolButton}
                aria-label="Open in Street View"
                title="Open in Street View"
              >
                <ExternalLink className="h-5 w-5" />
              </a>
            )}
            {currentItem && (
              <AlbumMenu
                item={currentItem}
                isOwn={isOwn}
                variant="overlay"
                onChange={(albumId, added) => handleAlbumChange(currentItem, albumId, added)}
              />
            )}
            {currentItem && isOwn && (
              <button
                className={toolButton}
                onClick={() => setEditing({ id: currentItem.id, kind: "location" })}
                aria-label="Edit GPS location"
                title="Edit GPS location"
              >
                <MapPin className="h-5 w-5" />
              </button>
            )}
            {currentItem && isOwn && (
              <button
                className={toolButton}
                onClick={() => setEditing({ id: currentItem.id, kind: "time" })}
                aria-label="Edit capture time"
                title="Edit capture time"
              >
                <Clock className="h-5 w-5" />
              </button>
            )}
            {currentItem && isOwn && isVideo && (
              <button
                className={toolButton}
                onClick={() => setEditing({ id: currentItem.id, kind: "subtitles" })}
                aria-label="Subtitles"
                title="Subtitles"
              >
                <Captions className="h-5 w-5" />
              </button>
            )}
            {currentItem && isOwn && is360 && (
              <button
                className={toolButton}
                onClick={() => setEditing({ id: currentItem.id, kind: "view" })}
                disabled={!viewEditorReady}
                aria-label="Edit default view"
                title="Edit default view"
              >
                <Rotate3d className="h-5 w-5" />
              </button>
            )}
            {canRemove && (
              <button
                className={toolButton}
                onClick={handleRemoveFromAlbum}
                disabled={busy}
                aria-label="Remove from album"
                title="Remove from album"
              >
                <FolderMinus className="h-5 w-5" />
              </button>
            )}
            {currentItem && isOwn && (
              <button
                className={cn(toolButton, "hover:text-red-400")}
                onClick={handleDeleteMedia}
                disabled={busy}
                aria-label="Delete media"
                title="Delete media"
              >
                <Trash2 className="h-5 w-5" />
              </button>
            )}
            <button
              className="flex items-center justify-center text-2xl leading-none text-white hover:opacity-70 touch:min-h-11 touch:min-w-11"
              onClick={close}
              aria-label="Close gallery"
            >
              ✕
            </button>
          </div>

          {/* Below the header row, so on a phone they get the full width, not the strip left
              of the toolbar. */}
          {(showItems || (currentItem && !isOwn) || actionError || itemMissing || itemLeft || timeNotice) && (
            <div className="absolute left-0 top-full mt-1 flex max-w-full flex-col items-start gap-1">
              {/* The gallery-wide actions, so under the title rather than in the item's toolbar,
                  which has no room for them on a phone. One row, wrapping where it is too narrow.
                  Any item can be played; only a list with times to shift (so with an item) offers
                  the shift. */}
              {showItems && (
                <div className="flex max-w-full flex-wrap gap-1">
                  <button type="button" className={pillButton} onClick={openSlideshow}>
                    <Play className="h-4 w-4" aria-hidden="true" />
                    Play slideshow
                  </button>
                  {canShift && (
                    <button type="button" className={pillButton} onClick={() => setShiftOpen(true)}>
                      <CalendarClock className="h-4 w-4" aria-hidden="true" />
                      Shift times…
                    </button>
                  )}
                </div>
              )}
              {currentItem && !isOwn && (
                <div className="max-w-full truncate rounded-full bg-black/50 px-3 py-1 text-xs text-white/80">
                  Shared by {currentItem.owner_name ?? "another user"}
                </div>
              )}
              {itemMissing && (
                <div role="status" className="max-w-full rounded-lg bg-black/70 px-3 py-1 text-xs text-white sm:max-w-sm">
                  That item is not in {SET_NAMES[route?.tab ?? "albums"]}.
                </div>
              )}
              {itemLeft && (
                <div role="status" className="max-w-full rounded-lg bg-black/70 px-3 py-1 text-xs text-white sm:max-w-sm">
                  The item you were on is no longer in {SET_NAMES[route?.tab ?? "albums"]}.
                </div>
              )}
              {timeNotice && (
                <div role="status" className="max-w-full rounded-lg bg-black/70 px-3 py-1 text-xs text-white sm:max-w-sm">
                  {timeNotice}
                </div>
              )}
              {actionError && (
                <div role="alert" className="max-w-full rounded-lg bg-red-600/80 px-3 py-1 text-xs text-white sm:max-w-sm">
                  {actionError}
                </div>
              )}
            </div>
          )}
        </div>

        {/* The side arrows centre in the space between the header and the bottom row on a phone,
            and on the whole screen (static: positioned by the column) on a larger one. */}
        <div className="relative min-h-0 flex-1 sm:static short:relative">
          {showItems && !mapLarge && hasPrev && <NavButton direction="prev" placement="side" onClick={goPrev} />}
          {showItems && !mapLarge && hasNext && <NavButton direction="next" placement="side" onClick={goNext} />}
        </div>

        {showItems && currentItem && (
          <div
            className={cn(
              // min-h-0, not shrink-0: on a short column the row gives up height, so the mini
              // map's max-h-full caps it at the space below the header instead of letting it run
              // off the bottom. The middle spacer has no basis, so this only happens when space
              // runs out.
              "flex min-h-0 gap-2",
              // Below lg the large map leaves no room beside it (it spans a phone's width), so the
              // label goes under it. A short screen has no height for that: it stays beside.
              mapLarge
                ? "flex-col-reverse lg:flex-row lg:items-end short:flex-row short:items-end"
                : "flex-row items-end",
              // Clear of the video's controls bar. A large map on a phone held sideways would
              // then reach the toolbar; it covers most of the video anyway.
              isVideo && (mapLarge ? "mb-11 sm:mb-10 short:mb-0" : "mb-11 sm:mb-10 short:mb-11"),
              // What the subtitles stand on: this row while the map is in it, as wide as the screen,
              // and the label where the map is beside it.
              mapLarge ? "relative lg:static short:static" : "relative sm:static short:static",
            )}
          >
            <div
              className={cn(
                "flex min-w-0 items-center gap-2",
                mapLarge ? "lg:relative lg:flex-1 short:relative short:flex-1" : "flex-1 sm:relative short:relative",
                hasMap ? "justify-start sm:justify-center" : "justify-center",
                hasMap && LABEL_CLEARANCE[mapSize],
              )}
            >
              {/* Where the player draws its subtitles. They stay clear of the label and the map,
                  which cover the bottom of the video, where a browser would draw them. */}
              {isVideo && (
                <div
                  ref={setSubtitleSlot}
                  className={cn("absolute inset-x-0 bottom-full pb-2", hasMap && LABEL_CLEARANCE[mapSize])}
                />
              )}
              {mapLarge && <NavButton direction="prev" placement="row" disabled={!hasPrev} onClick={goPrev} />}

              {/* Position label: the position field and the date jump, then the item's date and
                  file name. On a portrait phone, beside the map, they stack: the jump controls, the
                  date, which wraps so that its zone name at the end is never cut off, then the
                  truncated file name. From sm one line: n / N, the file name, the date. */}
              <div className="pointer-events-auto flex min-w-0 flex-col gap-0.5 rounded-xl bg-black/50 px-2 py-1 text-sm text-white sm:flex-row sm:items-center sm:gap-2 sm:rounded-full sm:px-3">
                {/* Wraps the calendar onto a line of its own on the narrowest phones. */}
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  <PositionField index={currentIndex} count={items.length} onJump={goTo} />
                  <GoToDate items={items} index={currentIndex} timeZone={timeZone} onJump={goTo} />
                </div>
                {isOwn ? (
                  // The toolbar has no room for another button on a phone, and the gallery is the
                  // only way to an item without a location.
                  <button
                    type="button"
                    className={cn(
                      itemBodyClass,
                      "-mx-1 rounded-lg px-1 text-left hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 touch:min-h-11",
                    )}
                    onClick={() => setEvidenceOpen(true)}
                    aria-label={`Why here? ${currentItem.filename}`}
                  >
                    {itemBody}
                  </button>
                ) : (
                  <div className={itemBodyClass}>{itemBody}</div>
                )}
              </div>

              {mapLarge && <NavButton direction="next" placement="row" disabled={!hasNext} onClick={goNext} />}
            </div>

            {hasMap && (
              <MiniMapOverlay
                // In the row on a phone, so the label stays beside it. From sm (lg for the large
                // map) out of the flow, in the column's corner as in the game, so a hover
                // enlargement covers the label for a moment rather than sliding it. top-16 keeps
                // it under the toolbar; bottom-14 matches the row's margin over a video's controls.
                className={cn(
                  "static ml-auto short:static",
                  mapLarge ? "lg:absolute lg:top-16" : "sm:absolute sm:top-16",
                  isVideo && (mapLarge ? "lg:bottom-14" : "sm:bottom-14"),
                )}
                defaultSize={mapSize}
                onSizeChange={setMapSize}
              >
                <GalleryMapController items={itemsWithGps} currentItem={currentItem} />
                <GalleryDots items={itemsWithGps} onPick={pickDot} />
                {/* The item on screen: the green marker over its dot. */}
                {currentItem.lat !== null && currentItem.lng !== null && (
                  <Marker
                    position={[currentItem.lat, currentItem.lng]}
                    icon={CURRENT_MARKER_ICON}
                    zIndexOffset={TOP_MARKER_Z_INDEX_OFFSET}
                    interactive={false}
                    keyboard={false}
                  />
                )}
              </MiniMapOverlay>
            )}
          </div>
        )}
      </div>

      {editingLocation && currentItem && isOwn && (
        <EditLocationModal
          item={currentItem}
          onClose={() => setEditing(null)}
          onSaved={handleLocationSaved}
        />
      )}

      {evidenceOpen && currentItem && (
        <EvidenceView
          mediaId={currentItem.id}
          isOwn={isOwn}
          onClose={() => setEvidenceOpen(false)}
          onPrev={ownItems.length > 1 ? () => stepOwn(-1) : undefined}
          onNext={ownItems.length > 1 ? () => stepOwn(1) : undefined}
          position={ownItems.length > 1 ? `${ownIndex + 1} / ${ownItems.length}` : undefined}
          onLocationSaved={(id, lat, lng) => {
            applyManualLocation(id, lat, lng);
            refreshItems();
          }}
          onRematched={() => refreshItems()}
          onTimeChanged={handleTimeSaved}
        />
      )}

      {/* Dialogs: keyBelongsToDialog keeps the gallery's keys and the video keys off them, and
          each owns a history entry above the gallery's, so back closes only the dialog. */}
      <EditTimeModal
        open={editingTime && isOwn}
        item={editingTime ? currentItem : null}
        onClose={() => setEditing(null)}
        onSaved={(result) => editing && handleTimeSaved(editing.id, result)}
      />
      <SubtitlesDialog
        open={editingSubtitles && isOwn}
        item={editingSubtitles ? currentItem : null}
        onClose={() => setEditing(null)}
      />
      <ShiftTimesDialog
        open={shiftOpen}
        onOpenChange={setShiftOpen}
        title={title ? `Shift times in "${title}"` : "Shift times"}
        items={items}
        currentUserId={user.id}
        onShifted={handleShifted}
        onOutcomeUnknown={handleShiftOutcomeUnknown}
      />

      {editingView && currentItem && currentUrl && isOwn && (
        <EditViewModal
          item={currentItem}
          url={currentUrl}
          onClose={() => setEditing(null)}
          onSaved={(updated) => handleViewSaved(currentItem.id, updated)}
        />
      )}

      {/* Last, so it covers the gallery's controls and map. The gallery's own place (its item, its
          URL, its map) does not follow the show; it goes to the show's item when the show closes. */}
      {slideshow && (
        <SlideshowPlayer
          title={title}
          entries={slideshow.entries}
          settings={GALLERY_SETTINGS}
          startIndex={slideshow.startIndex}
          currentUserId={user.id}
          onClose={closeSlideshow}
        />
      )}
    </div>
  );
}
