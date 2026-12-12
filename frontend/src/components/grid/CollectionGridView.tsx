import { forwardRef, useEffect, useRef } from "react";
import { ArrowLeft } from "lucide-react";
import type { MediaItem } from "@/types";
import { MediaGrid, type MediaGridHandle, type MediaParams } from "@/components/grid/MediaGrid";
import { keyBelongsToDialog } from "@/lib/dialogKeys";
import { isTextField, keepTabInside } from "@/lib/focusTrap";
import { useCloseOnBack } from "@/lib/history";
import { galleryRoute, routeUrl, type CollectionTab } from "@/lib/routes";

interface Props {
  tab: CollectionTab;
  collectionId: string;
  // The trip's or album's name; empty while a grid from the URL waits for the list.
  title: string;
  // Whose album it is, when it is not the caller's.
  subtitle?: string;
  // The trip's or album's item count, when the list has said.
  count: number | null;
  params: MediaParams;
  // The gallery is open over the grid and has the keyboard.
  covered: boolean;
  onOpen: (item: MediaItem) => void;
  onClose: () => void;
}

function itemCount(n: number): string {
  return `${n} item${n === 1 ? "" : "s"}`;
}

// A trip's or an album's items as a grid, oldest first like its gallery, full screen over its
// page, at /trips/<id> or /albums/<id>. The gallery opens over it on a cell (its host renders the gallery after it, so a
// link to the gallery restores both views), and back, Escape or the back button return to the page.
// Its keys and focus are a fullscreen view's: the focus moves in and back, Tab stays inside, and
// while the gallery covers it every key is the gallery's.
export const CollectionGridView = forwardRef<MediaGridHandle, Props>(function CollectionGridView(
  { tab, collectionId, title, subtitle, count, params, covered, onOpen, onClose },
  gridRef
) {
  const rootRef = useRef<HTMLDivElement>(null);
  const noun = tab === "trips" ? "trip" : "album";

  useCloseOnBack(onClose, true, routeUrl(galleryRoute(tab, collectionId)));

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rootRef.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (keyBelongsToDialog(e)) return;
      if (covered) return;
      if (e.key === "Tab") {
        keepTabInside(e, rootRef.current);
        return;
      }
      if (isTextField(e.target)) return;
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [covered, onClose]);

  const details = [subtitle, count === null ? null : itemCount(count)].filter((part) => part).join(" · ");

  return (
    <div
      ref={rootRef}
      role="dialog"
      // Not while the gallery is over it: the gallery is outside this element.
      aria-modal={covered ? undefined : true}
      aria-label={title || (tab === "trips" ? "Trip" : "Album")}
      tabIndex={-1}
      className="fixed inset-0 z-[1000] flex flex-col bg-background text-foreground outline-none"
    >
      <header className="flex shrink-0 items-center gap-2 border-b px-2 py-1.5 sm:px-3">
        <button
          type="button"
          onClick={onClose}
          aria-label={`Back to ${tab}`}
          title={`Back to ${tab}`}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground touch:h-11 touch:w-11"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold sm:text-base">{title}</h2>
          {details && <p className="truncate text-xs text-muted-foreground">{details}</p>}
        </div>
      </header>
      <MediaGrid
        ref={gridRef}
        // Oldest first, in the order the gallery over it shows a trip or an album.
        params={{ ...params, order: "asc" }}
        label={title || (tab === "trips" ? "Trip" : "Album")}
        onOpen={onOpen}
        covered={covered}
        emptyText={`No items in this ${noun}.`}
        className="flex-1"
      />
    </div>
  );
});
