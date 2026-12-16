import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { Check, Film, ImageIcon, Play, Scissors, Spline } from "lucide-react";
import {
  activeIndex,
  editorReducer,
  is360Entry,
  isVideoEntry,
  type EditorAction,
  type EditorEntry,
  type EditorState,
} from "@/lib/slideshowEdit";
import { entryPathOf } from "@/lib/pathEdit";
import { cn } from "@/lib/utils";
import type { SlideshowSettings } from "@/types";
import { entryLabel, entryLength, hasClip } from "./editorText";
import {
  AUTO_SCROLL_MS,
  autoScrollStep,
  DRAG_START_PX,
  dropIndexAt,
  dropMarkerLeft,
  GAP_PX,
  LONG_PRESS_MS,
  LONG_PRESS_SLOP_PX,
  PAD_PX,
  TILE_PX,
} from "./strip";

export interface EntryStripProps {
  state: EditorState;
  settings: SlideshowSettings;
  viewerId: string;
  timeZone: string;
  dispatch: Dispatch<EditorAction>;
  // Tile URLs that failed to load: their tiles show the kind's icon.
  failedTiles: ReadonlySet<string>;
  onTileFailed: (url: string, mediaId: string) => void;
  emptyText: string;
}

// Tiles rendered beyond each end of the strip's viewport.
const OVERSCAN = 6;

// One press on a tile, from pointer down to up. dragging: it became a drag (a mouse moved past
// DRAG_START_PX, or a finger was held for LONG_PRESS_MS).
interface Press {
  pointerId: number;
  touch: boolean;
  x: number;
  y: number;
  key: string;
  timer: ReturnType<typeof setTimeout> | null;
  dragging: boolean;
}

// A drag under way: the entries it moves and where they would land (an index of the strip as it is).
interface Drag {
  keys: readonly string[];
  index: number;
}

// The editor's strip of entries (docs/slideshow.md, Step 2, "Strip"): a tile per entry, in show
// order, as a horizontal listbox that allows several selected. Only the tiles near the viewport are
// rendered (TanStack Virtual), so a show of a thousand entries costs what is on screen; the active
// entry's tile stays rendered wherever the strip is scrolled, as it holds the focus and the tab
// stop. A click selects an entry, Shift-click a range and Ctrl or Cmd-click one more. A mouse drag,
// or a finger's long press, moves the entry pressed, or the selection when it is selected.
export function EntryStrip({ state, settings, viewerId, timeZone, dispatch, failedTiles, onTileFailed, emptyText }: EntryStripProps) {
  const entries = state.doc.entries;
  const count = entries.length;
  const active = activeIndex(state);
  const selected = useMemo(() => new Set(state.selected), [state.selected]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const press = useRef<Press | null>(null);
  // The click that ends a drag selects nothing.
  const swallowClick = useRef(false);
  // The strip's pointer during a drag, for the auto-scroll's steps.
  const pointerX = useRef(0);
  const scrollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  // Set by a key or a drop in the strip: the active tile takes the focus in the commit that follows.
  const focusWanted = useRef(false);

  // The latest render's state, for the timers and the native listener.
  const latest = useRef({ state, count });
  latest.current = { state, count };

  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      if (active >= 0 && active < range.count && !indexes.includes(active)) {
        indexes.push(active);
        indexes.sort((a, b) => a - b);
      }
      return indexes;
    },
    [active],
  );

  const getItemKey = useCallback((index: number) => entries[index]?.key ?? index, [entries]);

  const virtualizer = useVirtualizer({
    horizontal: true,
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => TILE_PX,
    gap: GAP_PX,
    paddingStart: PAD_PX,
    paddingEnd: PAD_PX,
    overscan: OVERSCAN,
    rangeExtractor,
    getItemKey,
    // React 18 refuses a flushSync from the effects in which the virtualizer reports changes.
    useFlushSync: false,
  });

  // The active entry comes into view whenever it changes: a key, an undo, an added item, the show
  // that just closed on another entry.
  const activeKey = state.active;
  useEffect(() => {
    const index = latest.current.state.doc.entries.findIndex((e) => e.key === activeKey);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: "auto" });
  }, [activeKey, virtualizer]);

  // Whether the strip held the focus when this render began: the DOM is still the last commit's.
  // A tile that goes (a removal, an undo) would otherwise leave the focus on <body>.
  const hadFocus = useRef(false);
  hadFocus.current = !!listRef.current?.contains(document.activeElement);

  // The active tile gets the focus once it is rendered, after a key in the strip or when the strip
  // had the focus; the browser must not scroll it into view itself, as the virtualizer has. A key's
  // wish counts for the commit its action causes only, in which rangeExtractor renders the active
  // tile: kept longer, it would pull the focus into the strip at a later, unrelated render.
  useLayoutEffect(() => {
    const wanted = focusWanted.current;
    focusWanted.current = false;
    if (!wanted && !hadFocus.current) return;
    if (activeKey === null) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-key="${activeKey}"]`);
    if (el && document.activeElement !== el) el.focus({ preventScroll: true });
  });

  // ── Keys ───────────────────────────────────────────────────────────────────

  // A key's action, after which the active tile takes the focus. Only an action that changes
  // something asks for it: one that changes nothing (an arrow at an end, Delete with nothing
  // selected) commits nothing, so its wish would wait for a later, unrelated render (a letter typed
  // in the name) and take the focus from wherever the author is then. The reducer is pure, so
  // asking it first changes nothing.
  function dispatchWithFocus(action: EditorAction) {
    const before = latest.current.state;
    if (editorReducer(before, action) !== before) focusWanted.current = true;
    dispatch(action);
  }

  function go(index: number, how: "only" | "range" | "focus") {
    const entry = entries[Math.min(Math.max(index, 0), count - 1)];
    if (!entry) return;
    if (how === "focus") dispatchWithFocus({ type: "setActive", key: entry.key });
    else dispatchWithFocus({ type: "select", key: entry.key, mode: how });
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (dragRef.current) {
      if (e.key === "Escape") {
        // The drag ends where it began, and the editor stays open.
        e.preventDefault();
        endDrag(false);
      }
      return;
    }
    if (count === 0) return;
    const ctrl = e.ctrlKey || e.metaKey;
    const from = active >= 0 ? active : 0;
    const how = ctrl ? "focus" : e.shiftKey ? "range" : "only";
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowRight": {
        const delta = e.key === "ArrowLeft" ? -1 : 1;
        e.preventDefault();
        if (e.altKey) {
          dispatchWithFocus({ type: "move", delta });
        } else {
          go(from + delta, how);
        }
        return;
      }
      case "Home":
      case "End":
        if (e.altKey) return;
        e.preventDefault();
        go(e.key === "Home" ? 0 : count - 1, how);
        return;
      case " ":
        if (ctrl || e.altKey || e.shiftKey) return;
        e.preventDefault();
        if (state.active !== null) dispatch({ type: "select", key: state.active, mode: "toggle" });
        return;
      case "a":
      case "A":
        if (!ctrl || e.altKey || e.shiftKey) return;
        e.preventDefault();
        dispatch({ type: "selectAll" });
        return;
      case "Delete":
      case "Backspace":
        if (ctrl || e.altKey) return;
        e.preventDefault();
        dispatchWithFocus({ type: "remove" });
        return;
    }
  }

  // ── Pointers: a click selects, a drag moves ─────────────────────────────────

  // Stable, so the memoised tiles do not render again for it.
  const onTileClick = useCallback(
    (key: string, e: ReactMouseEvent<HTMLDivElement>) => {
      if (swallowClick.current) {
        swallowClick.current = false;
        return;
      }
      const mode = e.shiftKey ? "range" : e.ctrlKey || e.metaKey ? "toggle" : "only";
      dispatch({ type: "select", key, mode });
    },
    [dispatch],
  );

  function dropIndexFor(clientX: number): number {
    const scroller = scrollRef.current;
    if (!scroller) return 0;
    const rect = scroller.getBoundingClientRect();
    return dropIndexAt(clientX - rect.left + scroller.scrollLeft, latest.current.count);
  }

  function stopAutoScroll() {
    if (scrollTimer.current !== null) clearInterval(scrollTimer.current);
    scrollTimer.current = null;
  }

  // Near either end of the strip, the strip scrolls under the drag, and the drop follows.
  function autoScroll() {
    const scroller = scrollRef.current;
    if (!scroller || !dragRef.current) {
      stopAutoScroll();
      return;
    }
    const rect = scroller.getBoundingClientRect();
    const step = autoScrollStep(pointerX.current, rect.left, rect.width);
    if (step === 0) {
      stopAutoScroll();
      return;
    }
    const max = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
    scroller.scrollLeft = Math.min(Math.max(scroller.scrollLeft + step, 0), max);
    showDrop(dropIndexFor(pointerX.current));
  }

  function showDrop(index: number) {
    const current = dragRef.current;
    if (!current || current.index === index) return;
    dragRef.current = { ...current, index };
    setDrag(dragRef.current);
  }

  function startDrag(p: Press) {
    p.dragging = true;
    p.timer = null;
    const { state: s } = latest.current;
    const keys = s.selected.includes(p.key) ? s.selected : [p.key];
    dragRef.current = { keys, index: dropIndexFor(p.x) };
    setDrag(dragRef.current);
    pointerX.current = p.x;
    swallowClick.current = true;
    // The rest of the drag comes here, wherever the pointer goes.
    try {
      scrollRef.current?.setPointerCapture?.(p.pointerId);
    } catch {
      // A pointer that is gone already: its up or cancel ends the drag.
    }
  }

  function endDrag(drop: boolean) {
    const current = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    stopAutoScroll();
    const p = press.current;
    if (p?.timer) clearTimeout(p.timer);
    press.current = null;
    if (drop && current) {
      const action: EditorAction = { type: "moveTo", keys: current.keys, index: current.index };
      if (hadFocus.current) dispatchWithFocus(action);
      else dispatch(action);
    }
  }

  // A press the strip will hear no more of: it ends, and a drag it began ends where it began.
  function dropPress() {
    const p = press.current;
    if (!p) return;
    if (p.dragging) endDrag(false);
    else {
      if (p.timer) clearTimeout(p.timer);
      press.current = null;
    }
  }
  const dropPressRef = useRef(dropPress);
  dropPressRef.current = dropPress;

  // A press can be let go of where the strip does not hear it: over another part of the page
  // before it moved far enough to drag (only a drag captures the pointer), or outside the browser's
  // window. The next press, started off the strip and dragged over it, would then be taken for the
  // old press's drag, and its release would move the entry pressed before. So the window listens
  // too, in the capture phase, where nothing on the way can stop the event: a release off the strip
  // ends the press, and so does a mouse's next press off the strip, as a mouse cannot press twice
  // without letting go (another button gives no second pointerdown). A press on the strip, a
  // release on it and a drag's release, which its capture brings to the strip, are left to the
  // strip's own handlers. The window losing the focus ends a press too: its release may never come.
  useEffect(() => {
    const offStrip = (e: PointerEvent) => !(e.target instanceof Node && scrollRef.current?.contains(e.target));
    const onDown = (e: PointerEvent) => {
      const p = press.current;
      if (p && !p.touch && e.pointerType === "mouse" && offStrip(e)) dropPressRef.current();
    };
    const onUp = (e: PointerEvent) => {
      const p = press.current;
      if (p && p.pointerId === e.pointerId && offStrip(e)) dropPressRef.current();
    };
    // The window's own blur; an element's does not bubble, and is never the window's.
    const onBlur = (e: FocusEvent) => {
      if (!(e.target instanceof Node)) dropPressRef.current();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    // A mouse pressed again on the strip has let go of its last press unheard (outside the
    // browser's window, or while it had lost the focus): that press ends, and this one is taken.
    if (press.current && !press.current.touch && e.pointerType === "mouse") dropPress();
    if (press.current || dragRef.current) return;
    // A drag that ended off the tiles left no click to swallow.
    swallowClick.current = false;
    const tile = (e.target as HTMLElement).closest<HTMLElement>("[data-key]");
    if (!tile || !scrollRef.current?.contains(tile)) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const p: Press = {
      pointerId: e.pointerId,
      touch: e.pointerType !== "mouse",
      x: e.clientX,
      y: e.clientY,
      key: tile.dataset.key!,
      timer: null,
      dragging: false,
    };
    press.current = p;
    // A finger first scrolls: only one held still for LONG_PRESS_MS drags.
    if (p.touch) p.timer = setTimeout(() => press.current === p && startDrag(p), LONG_PRESS_MS);
  }

  // The drop follows the pointer, and near an end of the strip the strip starts scrolling.
  function followPointer(clientX: number) {
    pointerX.current = clientX;
    showDrop(dropIndexFor(clientX));
    if (scrollTimer.current === null) {
      const rect = scrollRef.current?.getBoundingClientRect();
      if (rect && autoScrollStep(clientX, rect.left, rect.width) !== 0) {
        scrollTimer.current = setInterval(autoScroll, AUTO_SCROLL_MS);
      }
    }
  }

  function onPointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const p = press.current;
    if (!p || p.pointerId !== e.pointerId) return;
    // A mouse that moves with no button held let go where the strip did not hear it: the press
    // ends, and a drag ends where it began, rather than following the pointer and dropping its
    // entries at the next click.
    if (!p.touch && e.buttons === 0) {
      dropPress();
      return;
    }
    if (p.dragging) {
      followPointer(e.clientX);
      return;
    }
    const moved = Math.hypot(e.clientX - p.x, e.clientY - p.y);
    if (!p.touch) {
      if (moved > DRAG_START_PX) {
        startDrag(p);
        followPointer(e.clientX);
      }
    } else if (moved > LONG_PRESS_SLOP_PX) {
      // The finger scrolls the strip: no drag.
      if (p.timer) clearTimeout(p.timer);
      press.current = null;
    }
  }

  function onPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const p = press.current;
    if (!p || p.pointerId !== e.pointerId) return;
    if (p.dragging) {
      pointerX.current = e.clientX;
      showDrop(dropIndexFor(e.clientX));
      endDrag(true);
      return;
    }
    if (p.timer) clearTimeout(p.timer);
    press.current = null;
  }

  function onPointerCancel(e: ReactPointerEvent<HTMLDivElement>) {
    const p = press.current;
    if (!p || p.pointerId !== e.pointerId) return;
    dropPress();
  }

  // A finger that drags must not scroll the strip too: once a long press has started a drag, its
  // touch moves are the drag's. A native listener, as React's touch listeners are passive.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const hold = (e: TouchEvent) => {
      if (dragRef.current) e.preventDefault();
    };
    scroller.addEventListener("touchmove", hold, { passive: false });
    return () => scroller.removeEventListener("touchmove", hold);
  }, []);

  // A press or a drag that the editor's closing interrupts leaves no timer behind.
  useEffect(
    () => () => {
      if (press.current?.timer) clearTimeout(press.current.timer);
      if (scrollTimer.current !== null) clearInterval(scrollTimer.current);
    },
    [],
  );

  const dragged = useMemo(() => new Set(drag?.keys ?? []), [drag]);
  const items = virtualizer.getVirtualItems();

  return (
    <div
      ref={scrollRef}
      data-entry-strip=""
      className={cn(
        "relative shrink-0 overflow-x-auto overflow-y-hidden overscroll-x-contain border-t bg-muted/40 select-none",
        drag ? "cursor-grabbing" : "touch-pan-x",
      )}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      <div
        ref={listRef}
        role="listbox"
        aria-label="Entries"
        aria-multiselectable="true"
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
        className="relative"
        style={{ width: Math.max(virtualizer.getTotalSize(), 1), height: TILE_PX + 2 * PAD_PX }}
      >
        {items.map((v) => {
          const entry = entries[v.index];
          if (!entry) return null;
          const tileUrl = entry.item.tile?.url ?? null;
          return (
            <StripTile
              key={entry.key}
              entry={entry}
              index={v.index}
              count={count}
              left={v.start}
              label={entryLabel(entry, v.index + 1, settings, { viewerId, timeZone })}
              length={entryLength(entry, settings)}
              selected={selected.has(entry.key)}
              active={v.index === active}
              dragged={dragged.has(entry.key)}
              tileFailed={tileUrl !== null && failedTiles.has(tileUrl)}
              onTileFailed={onTileFailed}
              onClick={onTileClick}
            />
          );
        })}
        {drag && (
          <div
            aria-hidden="true"
            data-drop-marker={drag.index}
            className="pointer-events-none absolute w-1 -translate-x-1/2 rounded-full bg-primary"
            style={{ left: dropMarkerLeft(drag.index), top: PAD_PX / 2, height: TILE_PX + PAD_PX }}
          />
        )}
      </div>
      {count === 0 && (
        <p className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-sm text-muted-foreground">
          {emptyText}
        </p>
      )}
    </div>
  );
}

interface StripTileProps {
  entry: EditorEntry;
  index: number;
  count: number;
  left: number;
  label: string;
  length: string | null;
  selected: boolean;
  active: boolean;
  dragged: boolean;
  tileFailed: boolean;
  onTileFailed: (url: string, mediaId: string) => void;
  onClick: (key: string, e: ReactMouseEvent<HTMLDivElement>) => void;
}

// Memoised: a step or a selection renders again only the tiles it changes, not the twenty in view.
const StripTile = memo(function StripTile({
  entry,
  index,
  count,
  left,
  label,
  length,
  selected,
  active,
  dragged,
  tileFailed,
  onTileFailed,
  onClick,
}: StripTileProps) {
  const tile = entry.item.tile && !tileFailed ? entry.item.tile : null;
  const video = isVideoEntry(entry);
  const KindIcon = video ? Film : ImageIcon;
  return (
    <div
      role="option"
      aria-selected={selected}
      aria-label={label}
      aria-posinset={index + 1}
      aria-setsize={count}
      tabIndex={active ? 0 : -1}
      data-key={entry.key}
      data-index={index}
      onClick={(e) => onClick(entry.key, e)}
      // A long press is a drag here, not the browser's menu for the picture.
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        "absolute cursor-pointer overflow-hidden rounded-md bg-muted outline-none [-webkit-touch-callout:none]",
        "focus-visible:ring-2 focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        selected && "ring-[3px] ring-primary",
        dragged && "opacity-40",
      )}
      style={{ left, top: PAD_PX, width: TILE_PX, height: TILE_PX }}
    >
      {tile ? (
        <img
          src={tile.url}
          alt=""
          loading="lazy"
          decoding="async"
          draggable={false}
          onError={() => onTileFailed(tile.url, entry.media_id)}
          className="pointer-events-none h-full w-full object-cover"
        />
      ) : (
        <div data-placeholder="" className="flex h-full w-full items-center justify-center text-muted-foreground">
          <KindIcon className="h-7 w-7 opacity-60" aria-hidden="true" />
        </div>
      )}
      {/* The tile's name says all of this; the marks are for the eye. */}
      <div aria-hidden="true" className="pointer-events-none">
        <span className="absolute left-1 top-1 rounded bg-black/65 px-1 text-[11px] font-medium leading-4 text-white tabular-nums">
          {index + 1}
        </span>
        {selected && (
          <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-primary-foreground">
            <Check className="h-3 w-3" />
          </span>
        )}
        {/* The length never breaks ("19.7 s" on one line): the marks beside it give way, and move
            up a row when a narrow tile has no room for all of them. */}
        <div className="absolute inset-x-1 bottom-1 flex items-end gap-0.5">
          <div className="flex min-w-0 flex-1 flex-wrap-reverse items-end gap-0.5">
            {is360Entry(entry) && (
              <span className="whitespace-nowrap rounded bg-black/65 px-1 text-[11px] font-medium leading-4 text-white">360°</span>
            )}
            {hasClip(entry) && (
              <span title="Clip" className="rounded bg-black/65 p-0.5 text-white">
                <Scissors className="h-3 w-3" />
              </span>
            )}
            {/* A path the entry's kind does not take is none: the player ignores it, and a save
                sends it as null. */}
            {entryPathOf(entry.item.media_type, entry.motion) !== null && (
              <span title="Own camera path" className="rounded bg-black/65 p-0.5 text-white">
                <Spline className="h-3 w-3" />
              </span>
            )}
          </div>
          {(length !== null || video) && (
            <span
              data-length=""
              className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded bg-black/65 px-1 text-[11px] font-medium leading-4 text-white tabular-nums"
            >
              {video && <Play className="h-3 w-3 fill-current" />}
              {length}
            </span>
          )}
        </div>
      </div>
    </div>
  );
});
