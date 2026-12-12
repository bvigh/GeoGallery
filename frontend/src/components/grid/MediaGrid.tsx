import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { Film, ImageIcon, Play, Users } from "lucide-react";
import type { MediaItem } from "@/types";
import { api } from "@/api/client";
import { useCurrentUser } from "@/components/auth/AuthContext";
import {
  GRID_GAP,
  GRID_PAGE_SIZE,
  MIN_CELL_PHONE,
  MIN_CELL_WIDE,
  WIDE_QUERY,
  cellLabel,
  durationLabel,
  gridLayout,
  gridMove,
  is360,
  isVideo,
  rowCount,
} from "@/lib/grid";
import { browserTimeZone } from "@/lib/time";
import { cn } from "@/lib/utils";

// Query params for GET /api/media: a trip, an album, or the filters (filterParams).
export type MediaParams = Record<string, string | string[]>;

export interface MediaGridHandle {
  // Scrolls the item's cell into view and focuses it, loading pages until it is there; an item the
  // last page does not hold is let go. For a gallery that closed over the grid on that item.
  focusItem(id: string): void;
  // Loads the list again from its first page, after an item was deleted or moved. The items stay on
  // screen until the first page is in.
  reload(): void;
}

interface Props {
  params: MediaParams;
  // The grid's accessible name: the trip's or album's name, "Library".
  label: string;
  // A click on a cell, or Enter or Space on it.
  onOpen: (item: MediaItem) => void;
  // A view over the grid (the gallery) has the keyboard: keys that reach the grid's focused cell
  // under it are the view's, not the grid's.
  covered?: boolean;
  emptyText?: string;
  className?: string;
}

// One page as it was loaded: the cursor that asked for it, where its items start, and when, for
// tile URLs that run out (TILE_URL_FRESH_MS).
interface PageInfo {
  cursor: string | null;
  start: number;
  at: number;
}

interface Pages {
  items: MediaItem[];
  loaded: PageInfo[];
  // The cursor of the next page; null before the first page is in and after the last.
  next: string | null;
  done: boolean;
  status: "loading" | "idle" | "failed";
  // The cursor of the request in flight or that failed (null for the first page), for Try again.
  asked: string | null;
}

const FIRST_LOAD: Pages = { items: [], loaded: [], next: null, done: false, status: "loading", asked: null };

// A tile's URL lasts 1 to 7 hours from when its page came (it is signed at the start of a 6-hour
// window, for 7 hours). A tile that fails to load on a page older than this is asked for again:
// its URL has most likely run out.
const TILE_URL_FRESH_MS = 50 * 60 * 1000;

// Rows rendered beyond the viewport on each side.
const OVERSCAN_ROWS = 3;

// Tailwind's sm, followed as the window changes size.
function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia?.(WIDE_QUERY).matches ?? false);
  useEffect(() => {
    const query = window.matchMedia?.(WIDE_QUERY);
    if (!query) return;
    const update = () => setWide(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);
  return wide;
}

// Square cells in as many columns as fit (at least 110 px a cell below sm, three columns on a 360–430
// px phone; 220 px from sm), each
// filled by the item's tile. It loads GET /api/media?include=tile in pages of 200 through the
// cursor, the next one before the last row comes into view, so it scrolls to the end; only the
// rows near the viewport are rendered, so ten thousand items cost what is on screen. The keyboard
// follows the WAI-ARIA grid pattern: one tab stop (the active cell), the arrows, Home and End
// (Ctrl for the first and the last cell loaded), PageUp and PageDown, Enter and Space to open. The active cell's row
// stays rendered when it scrolls out of view, so the tab stop and the focus are never lost.
export const MediaGrid = forwardRef<MediaGridHandle, Props>(function MediaGrid(
  { params, label, onOpen, covered = false, emptyText = "Nothing here.", className },
  ref
) {
  const me = useCurrentUser();
  const [timeZone] = useState(browserTimeZone);
  const [pages, setPages] = useState<Pages>(FIRST_LOAD);
  const [reloads, setReloads] = useState(0);
  // The active cell: the grid's one tab stop.
  const [active, setActive] = useState(0);
  // Tile URLs that failed to load: their cells show the placeholder.
  const [failedTiles, setFailedTiles] = useState<ReadonlySet<string>>(new Set());
  const [width, setWidth] = useState(0);
  // Bumped by focusItem, so the effect below looks for the item again.
  const [seek, setSeek] = useState(0);
  const wide = useWide();
  const scrollRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const controller = useRef<AbortController | null>(null);
  // The cell to focus once it is rendered, and the item focusItem waits for.
  const focusCell = useRef<number | null>(null);
  const wantedItem = useRef<string | null>(null);
  // The params whose items are on screen: a reload under the same ones keeps them meanwhile.
  const shownKey = useRef<string | null>(null);
  // Callers pass params inline; load again only when their content changes.
  const paramsKey = JSON.stringify(params);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const items = pages.items;
  const { columns, cell } = gridLayout(width, wide ? MIN_CELL_WIDE : MIN_CELL_PHONE);
  const rows = rowCount(items.length, columns);
  const activeIndex = Math.min(active, Math.max(0, items.length - 1));
  const activeRow = Math.floor(activeIndex / columns);
  const activeId = items[activeIndex]?.id ?? null;
  // The active cell's item as last rendered, set after the effects that read it.
  const activeIdRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // The active row is rendered wherever the viewport is, so the active cell keeps the focus.
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      if (activeRow < range.count && !indexes.includes(activeRow)) {
        indexes.push(activeRow);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    },
    [activeRow]
  );

  const virtualizer = useVirtualizer({
    // No rows before the grid has a width: rows of no height would all be in view.
    count: cell > 0 ? rows : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => cell,
    gap: GRID_GAP,
    paddingStart: GRID_GAP,
    paddingEnd: GRID_GAP,
    overscan: OVERSCAN_ROWS,
    rangeExtractor,
    // React 18 refuses a flushSync from the effects in which the virtualizer reports changes.
    useFlushSync: false,
  });

  // The rows' size changes with the width; the virtualizer keeps sizes until told.
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [virtualizer, cell, columns]);

  const virtualRows = virtualizer.getVirtualItems();
  // How many whole rows the viewport shows: PageUp and PageDown move by as many.
  const pageRows = cell > 0 ? Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? 0) / (cell + GRID_GAP))) : 1;
  // The next page is asked for while about three screens of rows are still ahead.
  const visibleEnd = virtualizer.range?.endIndex ?? -1;
  const nearEnd = visibleEnd >= rows - 1 - Math.max(6, 3 * pageRows);

  const fetchPage = useCallback((cursor: string | null) => {
    controller.current?.abort();
    const own = new AbortController();
    controller.current = own;
    setPages((prev) => ({ ...prev, status: "loading", asked: cursor }));
    api
      .listMediaPage(paramsRef.current, { cursor, limit: GRID_PAGE_SIZE, include: "tile", signal: own.signal })
      .then((page) => {
        if (own.signal.aborted) return;
        setPages((prev) => {
          // The first page replaces what is on screen (a reload's old list).
          const base = cursor === null ? [] : prev.items;
          const info: PageInfo = { cursor, start: base.length, at: Date.now() };
          return {
            items: [...base, ...page.items],
            loaded: cursor === null ? [info] : [...prev.loaded, info],
            next: page.nextCursor,
            done: page.nextCursor === null,
            status: "idle",
            asked: null,
          };
        });
      })
      .catch((e) => {
        if (own.signal.aborted) return;
        console.error("Failed to load the grid's items:", e);
        setPages((prev) => ({ ...prev, status: "failed" }));
      });
  }, []);

  // New params start over from the top; a reload keeps the list on screen until its first page.
  useEffect(() => {
    if (shownKey.current !== paramsKey) {
      shownKey.current = paramsKey;
      setPages(FIRST_LOAD);
      setActive(0);
      wantedItem.current = null;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }
    fetchPage(null);
    return () => controller.current?.abort();
  }, [paramsKey, reloads, fetchPage]);

  useEffect(() => {
    activeIdRef.current = activeId;
  });
  // Whether the grid held the focus when this render began: the DOM is still the last commit's. A
  // cell whose item moves to another row is a new element, so a commit can drop the focus to <body>.
  const hadFocus = useRef(false);
  hadFocus.current = !!gridRef.current?.contains(document.activeElement);

  // Renders again, so the layout effect below focuses the cell asked for, also when the active cell
  // was that one already (setActive then changes nothing, and React would not render).
  const [, setFocusTick] = useState(0);
  const focusIndex = useCallback(
    (index: number) => {
      setActive(index);
      focusCell.current = index;
      setFocusTick((n) => n + 1);
      if (cell > 0) virtualizer.scrollToIndex(Math.floor(index / columns), { align: "auto" });
    },
    [virtualizer, cell, columns]
  );

  // After a reload the active cell follows its item to wherever it is now, with the focus when the
  // grid had it.
  useLayoutEffect(() => {
    const id = activeIdRef.current;
    if (id === null) return;
    const index = items.findIndex((m) => m.id === id);
    if (index < 0) return;
    if (hadFocus.current) focusIndex(index);
    else setActive(index);
  }, [items]); // eslint-disable-line react-hooks/exhaustive-deps -- only when the list changes; focusIndex follows the layout

  // A change of columns moves cells to other rows as well: the focus goes back to the active cell,
  // whose item it still is.
  useLayoutEffect(() => {
    if (focusCell.current !== null || !hadFocus.current) return;
    if (gridRef.current?.contains(document.activeElement)) return;
    if (items.length > 0) focusIndex(activeIndex);
  });

  // The cell asked for gets the focus once it is rendered; the browser must not scroll it into view
  // itself, as the virtualizer has.
  useLayoutEffect(() => {
    const index = focusCell.current;
    if (index === null) return;
    const el = gridRef.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (!el) return;
    focusCell.current = null;
    el.focus({ preventScroll: true });
  });

  // focusItem: the item's cell once its page is in.
  useEffect(() => {
    const id = wantedItem.current;
    if (id === null || cell === 0) return;
    // A reload's first page is on its way: the item may be elsewhere in it.
    if (pages.status === "loading" && pages.asked === null) return;
    const index = items.findIndex((m) => m.id === id);
    if (index >= 0) {
      wantedItem.current = null;
      focusIndex(index);
    } else if (pages.done || pages.status === "failed") {
      wantedItem.current = null;
    }
  }, [seek, items, pages.done, pages.status, pages.asked, cell, focusIndex]);

  // The next page, before the end comes into view or while focusItem waits for an item.
  useEffect(() => {
    if (pages.status !== "idle" || pages.done || cell === 0) return;
    if (nearEnd || wantedItem.current !== null) fetchPage(pages.next);
  }, [pages, nearEnd, cell, seek, fetchPage]);

  useImperativeHandle(
    ref,
    () => ({
      focusItem(id: string) {
        wantedItem.current = id;
        setSeek((n) => n + 1);
      },
      reload() {
        setReloads((n) => n + 1);
      },
    }),
    []
  );

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (covered || e.altKey) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const item = items[activeIndex];
      if (item) onOpen(item);
      return;
    }
    const next = gridMove(e.key, { ctrl: e.ctrlKey || e.metaKey }, activeIndex, items.length, columns, pageRows);
    if (next === null) return;
    e.preventDefault();
    focusIndex(next);
  }

  function tryAgain() {
    // The button goes with the failure: the focus stays in the grid rather than fall to <body>.
    const cellEl = gridRef.current?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    (cellEl ?? scrollRef.current)?.focus({ preventScroll: true });
    fetchPage(pages.asked);
  }

  // A tile that fails on a page loaded long ago most likely has a URL that ran out: that page is asked
  // for again, once at a time, and its rows take the new tiles. failedTiles is keyed by URL, so a
  // new URL shows at once; a tile that fails on a fresh page stays a placeholder.
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const refreshing = useRef(new Set<number>());
  const refreshes = useRef<AbortController | null>(null);
  useEffect(() => {
    const own = new AbortController();
    refreshes.current = own;
    refreshing.current.clear();
    return () => own.abort();
  }, [paramsKey, reloads]);

  const tileFailed = useCallback((url: string, index: number) => {
    setFailedTiles((prev) => new Set(prev).add(url));
    const { loaded } = pagesRef.current;
    let k = loaded.length - 1;
    while (k > 0 && loaded[k].start > index) k--;
    const info = loaded[k];
    const signal = refreshes.current?.signal;
    if (!info || !signal || Date.now() - info.at < TILE_URL_FRESH_MS || refreshing.current.has(info.start)) return;
    refreshing.current.add(info.start);
    api
      .listMediaPage(paramsRef.current, { cursor: info.cursor, limit: GRID_PAGE_SIZE, include: "tile", signal })
      .then((page) => {
        if (signal.aborted) return;
        const tiles = new Map(page.items.map((m) => [m.id, m.tile ?? null]));
        setPages((prev) => ({
          ...prev,
          items: prev.items.map((m) => (tiles.has(m.id) ? { ...m, tile: tiles.get(m.id) } : m)),
          loaded: prev.loaded.map((p) => (p.start === info.start ? { ...p, at: Date.now() } : p)),
        }));
      })
      .catch((e) => {
        if (!signal.aborted) console.error("Failed to load the grid's tiles again:", e);
      })
      .finally(() => refreshing.current.delete(info.start));
  }, []);

  const firstLoad = pages.status === "loading" && items.length === 0;

  return (
    <div ref={scrollRef} tabIndex={-1} className={cn("min-h-0 overflow-y-auto outline-none", className)}>
      <div
        ref={gridRef}
        role="grid"
        aria-label={label}
        // -1 while more pages may follow: the number of rows is not known yet.
        aria-rowcount={pages.done ? rows : -1}
        aria-colcount={columns}
        aria-busy={firstLoad || undefined}
        onKeyDown={onKeyDown}
        className="relative w-full"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {cell > 0 &&
          virtualRows.map((row) => {
            const start = row.index * columns;
            return (
              <div
                key={row.key}
                role="row"
                aria-rowindex={row.index + 1}
                className="absolute left-0 top-0 grid w-full"
                style={{
                  transform: `translateY(${row.start}px)`,
                  height: row.size,
                  gridTemplateColumns: `repeat(${columns}, ${cell}px)`,
                  gap: GRID_GAP,
                  paddingLeft: GRID_GAP,
                  paddingRight: GRID_GAP,
                }}
              >
                {items.slice(start, start + columns).map((item, i) => (
                  <GridCell
                    key={item.id}
                    item={item}
                    index={start + i}
                    active={start + i === activeIndex}
                    label={cellLabel(item, { timeZone, shared: item.owner_id !== me.id })}
                    shared={item.owner_id !== me.id}
                    tileFailed={item.tile ? failedTiles.has(item.tile.url) : false}
                    onTileFailed={tileFailed}
                    onOpen={onOpen}
                    onFocus={setActive}
                  />
                ))}
              </div>
            );
          })}
      </div>
      {pages.status === "failed" && (
        <div role="alert" className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 p-4 text-sm">
          <span>Could not load the items.</span>
          <button
            type="button"
            onClick={tryAgain}
            className="rounded-lg border px-3 py-1.5 font-medium hover:bg-muted touch:min-h-11"
          >
            Try again
          </button>
        </div>
      )}
      {pages.status === "loading" && <p className="p-4 text-center text-sm text-muted-foreground">Loading…</p>}
      {pages.status === "idle" && pages.done && items.length === 0 && (
        <p className="p-6 text-center text-muted-foreground">{emptyText}</p>
      )}
    </div>
  );
});

function GridCell({
  item,
  index,
  active,
  label,
  shared,
  tileFailed,
  onTileFailed,
  onOpen,
  onFocus,
}: {
  item: MediaItem;
  index: number;
  active: boolean;
  label: string;
  shared: boolean;
  tileFailed: boolean;
  onTileFailed: (url: string, index: number) => void;
  onOpen: (item: MediaItem) => void;
  onFocus: (index: number) => void;
}) {
  const tile = item.tile && !tileFailed ? item.tile : null;
  const duration = durationLabel(item);
  const video = isVideo(item);
  const KindIcon = video ? Film : ImageIcon;
  return (
    <div
      role="gridcell"
      tabIndex={active ? 0 : -1}
      data-index={index}
      aria-label={label}
      title={shared ? `Shared by ${item.owner_name ?? "another user"}` : undefined}
      onClick={() => onOpen(item)}
      onFocus={() => onFocus(index)}
      className="relative cursor-pointer overflow-hidden rounded-sm bg-muted outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background"
    >
      {tile ? (
        <img
          src={tile.url}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => onTileFailed(tile.url, index)}
          className="h-full w-full object-cover"
        />
      ) : (
        <div data-placeholder="" className="flex h-full w-full items-center justify-center text-muted-foreground">
          <KindIcon className="h-8 w-8 opacity-60" aria-hidden="true" />
        </div>
      )}
      {/* The cell's name says all of this; the badges are for the eye. */}
      <div aria-hidden="true">
        {is360(item) && (
          <span className="absolute left-1 top-1 rounded bg-black/60 px-1 text-[11px] font-medium leading-4 text-white">
            360°
          </span>
        )}
        {/* One row, so a long name is cut before it reaches a video's length. */}
        {(video || shared) && (
          <div className="absolute inset-x-1 bottom-1 flex items-end justify-between gap-1">
            {shared && (
              <span className="flex min-w-0 items-center gap-1 rounded bg-black/60 px-1 text-[11px] leading-4 text-white">
                <Users className="h-3 w-3 shrink-0" />
                {/* Below sm a cell is 110–140 px: the icon alone, and the name in the tooltip. */}
                <span className="hidden truncate sm:inline">Shared by {item.owner_name ?? "another user"}</span>
              </span>
            )}
            {video && (
              <span className="ml-auto flex shrink-0 items-center gap-0.5 rounded bg-black/60 px-1 text-[11px] font-medium leading-4 text-white tabular-nums">
                <Play className="h-3 w-3 fill-current" />
                {duration}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
