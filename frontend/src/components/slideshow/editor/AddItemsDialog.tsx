import { useEffect, useId, useMemo, useState } from "react";
import { Check, Film, ImageIcon } from "lucide-react";
import { api } from "@/api/client";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cellLabel, is360, isVideo } from "@/lib/grid";
import { useCloseOnBack } from "@/lib/history";
import { formatCount } from "@/lib/numbers";
import { itemDetailsOf, type AddPlacement } from "@/lib/slideshowEdit";
import { cn } from "@/lib/utils";
import type { MediaItem, SlideshowItemDetails } from "@/types";
import { addLabel, addRefusal, inShowMark, inShowSpoken } from "./editorText";

type MediaType = MediaItem["media_type"];

// A page of the album's items, as the server serves pages with tiles (at most 500).
export const ADD_PAGE_SIZE = 500;
// Items shown at a time: an album of thousands loads whole, and Show more renders the next.
export const ADD_SHOWN_STEP = 200;

const TYPES: [MediaType, string][] = [
  ["photo", "Photos"],
  ["video", "Videos"],
  ["photo_360", "360° photos"],
  ["video_360", "360° videos"],
];

interface Filters {
  from: string; // YYYY-MM-DD or ""
  to: string;
  types: readonly MediaType[];
}

const NO_FILTERS: Filters = { from: "", to: "", types: [] };

export interface AddItemsDialogProps {
  open: boolean;
  albumId: string;
  // How many entries each item has in the show (mediaCounts): "In show", "×2".
  counts: ReadonlyMap<string, number>;
  // How many more entries the show takes (MAX_ENTRIES less its entries).
  room: number;
  // Whether entries are selected: where "After the selection" puts the items.
  hasSelection: boolean;
  // The show is in capture-time order: added items go where their time fits by default.
  inTimeOrder: boolean;
  viewerId: string;
  timeZone: string;
  onAdd: (items: SlideshowItemDetails[], placement: AddPlacement) => void;
  onClose: () => void;
}

// Earlier first, undated last, then by ID: the album's own order (GET /api/media?order=asc), so
// the picked items go into the show in the order they were taken, whatever order they were picked in.
function byTime(a: MediaItem, b: MediaItem): number {
  if (a.taken_at !== b.taken_at) {
    if (a.taken_at === null) return 1;
    if (b.taken_at === null) return -1;
    const diff = Date.parse(a.taken_at) - Date.parse(b.taken_at);
    if (diff !== 0) return diff;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// "Add items…" of the editor (docs/slideshow.md, Step 2, "Add items"): the album's items as tiles,
// filtered by date and media type, to pick from; items the show has already are marked. Added
// items go after the selection, or each where its capture time fits.
export function AddItemsDialog(props: AddItemsDialogProps) {
  const { open, onClose } = props;
  // Back closes the dialog alone, as Escape does.
  useCloseOnBack(onClose, open);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-3xl">
        {/* Mounted while open: each opening starts from the whole album, and closing cancels the
            list's requests. */}
        {open && <AddItemsBody {...props} />}
      </DialogContent>
    </Dialog>
  );
}

function AddItemsBody({ albumId, counts, room, hasSelection, inTimeOrder, viewerId, timeZone, onAdd, onClose }: AddItemsDialogProps) {
  const ids = useId();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [list, setList] = useState<{ items: MediaItem[]; status: "loading" | "done" | "failed" }>({ items: [], status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(ADD_SHOWN_STEP);
  // The items picked, by ID: they stay picked when a filter hides them.
  const [picked, setPicked] = useState<ReadonlyMap<string, MediaItem>>(new Map());
  const [placement, setPlacement] = useState<AddPlacement>(inTimeOrder ? "by-time" : "after-selection");

  // The album's items under the filters, page after page. A new filter or a closed dialog cancels
  // the request in flight.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setList({ items: [], status: "loading" });
    setShown(ADD_SHOWN_STEP);
    const params: Record<string, string | string[]> = { album_id: albumId, order: "asc" };
    if (filters.from) params.from_date = filters.from;
    if (filters.to) params.to_date = filters.to;
    if (filters.types.length) params.media_type = [...filters.types];
    (async () => {
      const all: MediaItem[] = [];
      let cursor: string | null = null;
      try {
        for (;;) {
          const page = await api.listMediaPage(params, { cursor, limit: ADD_PAGE_SIZE, include: "tile", signal });
          if (signal.aborted) return;
          all.push(...page.items);
          setList({ items: [...all], status: page.nextCursor ? "loading" : "done" });
          if (!page.nextCursor) return;
          cursor = page.nextCursor;
        }
      } catch (e) {
        if (signal.aborted) return;
        console.error("Failed to load the album's items:", e);
        setList({ items: all, status: "failed" });
      }
    })();
    return () => controller.abort();
  }, [albumId, filters, attempt]);

  const refusal = addRefusal(picked.size, room);
  const ready = picked.size > 0 && refusal === null;
  const visible = list.items.slice(0, shown);
  const unpicked = useMemo(() => list.items.filter((m) => !picked.has(m.id)), [list.items, picked]);

  function toggle(item: MediaItem) {
    setPicked((prev) => {
      const next = new Map(prev);
      if (next.has(item.id)) next.delete(item.id);
      else next.set(item.id, item);
      return next;
    });
  }

  function pickAll() {
    setPicked((prev) => {
      const next = new Map(prev);
      for (const m of list.items) next.set(m.id, m);
      return next;
    });
  }

  function add() {
    if (!ready) return;
    onAdd([...picked.values()].sort(byTime).map(itemDetailsOf), placement);
    onClose();
  }

  const setFilter = (patch: Partial<Filters>) => setFilters((prev) => ({ ...prev, ...patch }));

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add items</DialogTitle>
        <DialogDescription>Pick items of the album to add to the slideshow. An item may be in it more than once.</DialogDescription>
      </DialogHeader>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          From
          <input
            type="date"
            value={filters.from}
            onChange={(e) => setFilter({ from: e.target.value })}
            className="rounded-md border bg-background px-2 py-1 touch:min-h-11"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          To
          <input
            type="date"
            value={filters.to}
            onChange={(e) => setFilter({ to: e.target.value })}
            className="rounded-md border bg-background px-2 py-1 touch:min-h-11"
          />
        </label>
        <fieldset className="flex flex-wrap gap-x-3">
          <legend className="sr-only">Media types</legend>
          {TYPES.map(([type, label]) => (
            <label key={type} className="flex items-center gap-1.5 text-sm touch:min-h-11">
              <input
                type="checkbox"
                checked={filters.types.includes(type)}
                onChange={(e) =>
                  setFilter({ types: e.target.checked ? [...filters.types, type] : filters.types.filter((t) => t !== type) })
                }
                className="h-4 w-4"
              />
              {label}
            </label>
          ))}
        </fieldset>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span role="status" className="text-muted-foreground">
          {list.status === "loading"
            ? `Loading…${list.items.length > 0 ? ` (${formatCount(list.items.length)} so far)` : ""}`
            : `${formatCount(list.items.length)} ${list.items.length === 1 ? "item" : "items"} · ${formatCount(picked.size)} picked`}
        </span>
        <button
          type="button"
          aria-disabled={unpicked.length === 0 || undefined}
          onClick={() => unpicked.length > 0 && pickAll()}
          className="rounded px-2 py-1 font-medium text-primary hover:underline aria-disabled:opacity-50 aria-disabled:hover:no-underline touch:min-h-11"
        >
          Pick all {formatCount(list.items.length)}
        </button>
        <button
          type="button"
          aria-disabled={picked.size === 0 || undefined}
          onClick={() => picked.size > 0 && setPicked(new Map())}
          className="rounded px-2 py-1 font-medium text-primary hover:underline aria-disabled:opacity-50 aria-disabled:hover:no-underline touch:min-h-11"
        >
          Clear picks
        </button>
      </div>

      {list.status === "failed" && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <span>Could not load the album's items.</span>
          <button
            type="button"
            onClick={() => setAttempt((n) => n + 1)}
            className="rounded border px-3 py-1.5 hover:bg-muted touch:min-h-11"
          >
            Try again
          </button>
        </div>
      )}
      {list.status === "done" && list.items.length === 0 && (
        <p className="text-sm text-muted-foreground">No item of the album matches these filters.</p>
      )}

      <ul aria-label="The album's items" className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-1.5">
        {visible.map((item) => {
          const count = counts.get(item.id) ?? 0;
          const mark = inShowMark(count);
          const on = picked.has(item.id);
          const name = [cellLabel(item, { timeZone, shared: item.owner_id !== viewerId }), inShowSpoken(count)]
            .filter(Boolean)
            .join(", ");
          const KindIcon = isVideo(item) ? Film : ImageIcon;
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-pressed={on}
                aria-label={name}
                onClick={() => toggle(item)}
                className={cn(
                  "relative block aspect-square w-full overflow-hidden rounded-md bg-muted outline-none focus-visible:ring-2 focus-visible:ring-foreground",
                  on && "ring-[3px] ring-primary",
                )}
              >
                {item.tile ? (
                  <img src={item.tile.url} alt="" loading="lazy" decoding="async" draggable={false} className="h-full w-full object-cover" />
                ) : (
                  <span className="flex h-full w-full items-center justify-center text-muted-foreground">
                    <KindIcon className="h-7 w-7 opacity-60" aria-hidden="true" />
                  </span>
                )}
                <span aria-hidden="true">
                  {is360(item) && (
                    <span className="absolute left-1 top-1 rounded bg-black/65 px-1 text-[11px] font-medium leading-4 text-white">360°</span>
                  )}
                  {on && (
                    <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground">
                      <Check className="h-3.5 w-3.5" />
                    </span>
                  )}
                  {mark && (
                    <span className="absolute bottom-1 left-1 rounded bg-black/65 px-1 text-[11px] font-medium leading-4 text-white">{mark}</span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {list.items.length > shown && (
        <button
          type="button"
          onClick={() => setShown((n) => n + ADD_SHOWN_STEP)}
          className="justify-self-start rounded border px-3 py-1.5 text-sm hover:bg-muted touch:min-h-11"
        >
          Show more ({formatCount(list.items.length - shown)} left)
        </button>
      )}

      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">Where they go</legend>
        {(
          [
            ["after-selection", hasSelection ? "After the selection" : "At the end"],
            ["by-time", "Where their capture time fits"],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-sm touch:min-h-11">
            <input
              type="radio"
              name={`${ids}-placement`}
              checked={placement === value}
              onChange={() => setPlacement(value)}
              className="h-4 w-4"
            />
            {label}
          </label>
        ))}
      </fieldset>

      {refusal && (
        <p id={`${ids}-refusal`} className="text-sm text-destructive">
          {refusal}
        </p>
      )}
      <DialogFooter>
        <button type="button" onClick={onClose} className="rounded-md border px-4 py-2 text-sm hover:bg-muted touch:min-h-11">
          Cancel
        </button>
        <button
          type="button"
          aria-disabled={!ready || undefined}
          aria-describedby={refusal ? `${ids}-refusal` : undefined}
          onClick={add}
          className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-primary touch:min-h-11"
        >
          {addLabel(picked.size)}
        </button>
      </DialogFooter>
    </>
  );
}
