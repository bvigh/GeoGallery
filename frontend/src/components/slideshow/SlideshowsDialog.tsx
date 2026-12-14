import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/api/client";
import { describeError } from "@/lib/errors";
import { matchesSearch, SEARCH_MIN_ITEMS } from "@/lib/search";
import { deleteSlideshowConfirmMessage, deleteSlideshowError, slideshowFacts } from "@/lib/slideshows";
import type { Album, SavedSlideshow, SlideshowSummary } from "@/types";
import { SearchInput } from "@/components/SearchInput";
import { NewSlideshowDialog } from "@/components/slideshow/NewSlideshowDialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// Bordered row actions, finger-sized on touch.
const ROW_BUTTON_CLASS =
  "shrink-0 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted aria-disabled:opacity-50 touch:min-h-11 touch:min-w-11 touch:px-3 touch:text-sm";

type ListLoad = { status: "loading" } | { status: "failed"; message: string } | { status: "ready"; shows: SlideshowSummary[] };

interface Props {
  // The album whose slideshows are listed; the dialog is open while it is set.
  album: Album | null;
  onOpenChange: (open: boolean) => void;
  // Play, Edit, or a slideshow just made (edit): the host closes the dialog and opens the view.
  onOpen: (show: Pick<SlideshowSummary, "id" | "album_id">, edit: boolean) => void;
  // A slideshow was made or deleted: the album's count changed.
  onChanged: () => void;
  // A slideshow made after the list closed (NewSlideshowDialog hands it over even then): it is not
  // opened over whatever the user went on to, so the host may say where it is.
  onCreatedAfterClose?: (show: SavedSlideshow) => void;
  // Radix's, for where the focus goes once the dialog has closed.
  onCloseAutoFocus?: (e: Event) => void;
}

// The album card's "Slideshows (N)" (#103): the album's saved slideshows, each with Play, Edit for
// its author and Delete for its author and the album's owner, and "New slideshow…".
export function SlideshowsDialog({ album, onOpenChange, onOpen, onChanged, onCreatedAfterClose, onCloseAutoFocus }: Props) {
  const albumId = album?.id ?? null;
  const [list, setList] = useState<ListLoad>({ status: "loading" });
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  // The slideshow being deleted: its buttons wait, and so does a second press.
  const [deleting, setDeleting] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  // The album listed now: a delete that answers after the dialog closed or moved on reloads nothing,
  // and a slideshow made then opens nothing.
  const openAlbum = useRef(albumId);
  openAlbum.current = albumId;

  // The list, again after a delete; a new load aborts the one before, closing aborts it too.
  const load = useCallback((id: string) => {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    setList((prev) => (prev.status === "ready" ? prev : { status: "loading" }));
    api
      .listSlideshows(id, abort.signal)
      .then((shows) => {
        if (!abort.signal.aborted) setList({ status: "ready", shows });
      })
      .catch((e) => {
        if (abort.signal.aborted) return;
        console.error("Failed to load the slideshows:", e);
        setList({ status: "failed", message: describeError("Could not load the slideshows", e) });
      });
  }, []);

  useEffect(() => {
    if (albumId === null) return;
    setList({ status: "loading" });
    setQuery("");
    setCreating(false);
    setDeleting(null);
    setNotice(null);
    load(albumId);
    return () => controller.current?.abort();
  }, [albumId, load]);

  const remove = async (show: SlideshowSummary) => {
    if (albumId === null || deleting !== null) return;
    if (!confirm(deleteSlideshowConfirmMessage(show))) return;
    setDeleting(show.id);
    setNotice(null);
    try {
      await api.deleteSlideshow(show.id);
      onChanged();
    } catch (e) {
      // Gone already (another tab, the album owner): the list says so once it is loaded again.
      if (e instanceof ApiError && e.status === 404) {
        onChanged();
      } else {
        console.error("Failed to delete the slideshow:", e);
        setNotice(deleteSlideshowError(show.name, e));
      }
    } finally {
      setDeleting(null);
    }
    if (openAlbum.current === albumId) load(albumId);
  };

  // Opened in the editor only while the list is still open on its album: once it has closed, the
  // user may have opened something else (the album's grid, another dialog), and an editor over it
  // would fight it for the keys and the focus. Then it is only counted, and the host told.
  const created = (show: SavedSlideshow) => {
    onChanged();
    if (openAlbum.current === show.album_id) onOpen(show, true);
    else onCreatedAfterClose?.(show);
  };

  const shows = list.status === "ready" ? list.shows : [];
  const visible = shows.filter((s) => matchesSearch(query, s.name, s.owner_name));

  return (
    <Dialog open={album !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle className="break-words">Slideshows of "{album?.name}"</DialogTitle>
          <DialogDescription>
            Every member of the album can watch these. Only a slideshow's author changes it.
          </DialogDescription>
        </DialogHeader>

        {list.status === "loading" ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : list.status === "failed" ? (
          <div className="space-y-2 text-sm">
            <p className="text-red-500">{list.message}</p>
            <button
              type="button"
              onClick={() => albumId !== null && load(albumId)}
              className="rounded border px-3 py-1.5 hover:bg-muted touch:min-h-11"
            >
              Try again
            </button>
          </div>
        ) : shows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No slideshows yet. Make one of the album's items, to play them in the order you choose.
          </p>
        ) : (
          <div className="space-y-2 text-sm">
            {shows.length >= SEARCH_MIN_ITEMS && (
              <SearchInput value={query} onChange={setQuery} label="Search slideshows" placeholder="Search by name or author…" />
            )}
            {visible.length === 0 ? (
              <p className="text-muted-foreground">No matching slideshows.</p>
            ) : (
              // Phones held sideways scroll the whole dialog instead of a list nested inside it.
              <ul aria-label="Slideshows" className="max-h-80 space-y-2 overflow-y-auto short:max-h-none">
                {visible.map((show) => {
                  const busy = deleting === show.id;
                  return (
                    <li key={show.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <div className="min-w-0 flex-1">
                        <p className="font-medium [overflow-wrap:anywhere]">{show.name}</p>
                        <p className="text-xs text-muted-foreground">{slideshowFacts(show)}</p>
                      </div>
                      <div className="ml-auto flex shrink-0 gap-1">
                        <button
                          type="button"
                          aria-label={`Play ${show.name}`}
                          onClick={() => onOpen(show, false)}
                          className="shrink-0 rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground touch:min-h-11 touch:min-w-11 touch:px-3 touch:text-sm"
                        >
                          Play
                        </button>
                        {show.is_author && (
                          <button
                            type="button"
                            aria-label={`Edit ${show.name}`}
                            onClick={() => onOpen(show, true)}
                            className={ROW_BUTTON_CLASS}
                          >
                            Edit
                          </button>
                        )}
                        {show.can_delete && (
                          // Busy, never disabled: a disabled button would drop the focus to <body>.
                          <button
                            type="button"
                            aria-label={`Delete ${show.name}`}
                            aria-disabled={deleting !== null}
                            onClick={() => void remove(show)}
                            className={`${ROW_BUTTON_CLASS} text-red-600 hover:bg-red-50`}
                          >
                            {busy ? "Deleting…" : "Delete"}
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {notice && (
          <p role="alert" className="text-sm text-red-500">
            {notice}
          </p>
        )}

        <DialogFooter>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground touch:min-h-11"
          >
            New slideshow…
          </button>
        </DialogFooter>

        {/* Inside the list's dialog, so it closes with it; Escape closes it alone. */}
        <NewSlideshowDialog open={creating} onOpenChange={setCreating} album={album} onCreated={created} />
      </DialogContent>
    </Dialog>
  );
}
