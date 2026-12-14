import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { api, ApiError } from "@/api/client";
import { SlideshowEditor } from "@/components/slideshow/editor/SlideshowEditor";
import { SlideshowPlayer } from "@/components/slideshow/SlideshowPlayer";
import { keyBelongsToDialog } from "@/lib/dialogKeys";
import { isTextField, keepTabInside } from "@/lib/focusTrap";
import { useCloseOnBack } from "@/lib/history";
import { routeUrl, slideshowRoute } from "@/lib/routes";
import { playerEntries, playerSettings, SLIDESHOW_UNAVAILABLE } from "@/lib/slideshows";
import { cn } from "@/lib/utils";
import type { SavedSlideshow } from "@/types";

export interface SlideshowViewProps {
  // The album the slideshow is opened from: a slideshow of another album is not opened here, so a
  // link cannot name an album the slideshow is not in.
  albumId: string;
  slideshowId: string;
  // The editor (for its author; anyone else gets the player) or the player.
  edit: boolean;
  // The URL of the view as opened (routes.ts' slideshowRoute), or null to keep the URL of what is
  // under it (the Trips page, whose tab a slideshow's URL would not name).
  url: string | null;
  currentUserId: string;
  onClose: () => void;
  // The slideshow cannot be opened here: the host closes the view and says message.
  onUnavailable: (message: string) => void;
  // After each save in the editor, with the slideshow as stored.
  onChanged?: (show: SavedSlideshow) => void;
}

type Load = { status: "loading" } | { status: "failed" } | { status: "loaded"; show: SavedSlideshow };

// A saved slideshow over its page (#103), opened from the album's list, from a link or after it was
// made: it loads the slideshow, then plays it or opens it in the editor. While it loads, a shell of
// its own holds the view's history entry, its keys and the focus; the player or the editor takes
// the entry over in the commit that closes the shell (history.ts gives a view opened as another
// closes the entry left behind), so back still closes the whole view at once.
export function SlideshowView({
  albumId,
  slideshowId,
  edit,
  url,
  currentUserId,
  onClose,
  onUnavailable,
  onChanged,
}: SlideshowViewProps) {
  // The editor is asked for: from the start, or from an empty slideshow's Edit button.
  const [editing, setEditing] = useState(edit);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const onUnavailableRef = useRef(onUnavailable);
  onUnavailableRef.current = onUnavailable;

  // Read as the view renders for the first time, before anything inside it takes the focus: the
  // player and the editor mount once the slideshow is in, when the shell has had it, so only the
  // view as a whole knows what opened it.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useLayoutEffect(
    () => () => {
      if (opener && opener !== document.body && opener.isConnected) opener.focus();
    },
    [opener],
  );

  // The slideshow, with its tiles for the editor's strip. A closed view takes no answer.
  useEffect(() => {
    const controller = new AbortController();
    setLoad({ status: "loading" });
    api
      .getSlideshow(slideshowId, { includeTiles: editing, signal: controller.signal })
      .then((show) => {
        if (controller.signal.aborted) return;
        if (show.album_id !== albumId) {
          onUnavailableRef.current(SLIDESHOW_UNAVAILABLE);
          return;
        }
        setLoad({ status: "loaded", show });
      })
      .catch((e) => {
        if (controller.signal.aborted) return;
        if (e instanceof ApiError && e.status === 404) {
          onUnavailableRef.current(SLIDESHOW_UNAVAILABLE);
          return;
        }
        console.error("Failed to load the slideshow:", e);
        setLoad({ status: "failed" });
      });
    return () => controller.abort();
  }, [albumId, slideshowId, editing, attempt]);

  // The URL of the view as it is now: the host's while it shows what the host asked for, and the
  // other one of the slideshow's two when the view turned into the player (someone else's
  // slideshow from an edit link) or into the editor (Edit on an empty one).
  const urlFor = (asEditor: boolean): string | null => {
    if (url === null) return null;
    return asEditor === edit ? url : routeUrl(slideshowRoute(albumId, slideshowId, asEditor));
  };

  const show = load.status === "loaded" ? load.show : null;
  if (show && editing && show.is_author) {
    return (
      <SlideshowEditor
        key={show.id}
        initial={show}
        url={urlFor(true)}
        currentUserId={currentUserId}
        onClose={onClose}
        onSaved={onChanged}
      />
    );
  }
  if (show && show.entries.length > 0) {
    return (
      <SlideshowPlayer
        key={show.id}
        title={show.name}
        entries={playerEntries(show)}
        settings={playerSettings(show)}
        currentUserId={currentUserId}
        onClose={() => onClose()}
        url={urlFor(false)}
      />
    );
  }

  const asEditor = editing && (show === null || show.is_author);
  return (
    <Shell
      title={show ? `Slideshow: ${show.name}` : "Slideshow"}
      dark={!asEditor}
      url={urlFor(asEditor)}
      onClose={onClose}
    >
      {(focusView) =>
        load.status === "failed" ? (
          <div className="space-y-2 text-center">
            <p className="text-sm">Could not load the slideshow.</p>
            <button
              type="button"
              onClick={() => {
                // The button goes as the load starts: the focus stays in the view.
                focusView();
                setAttempt((n) => n + 1);
              }}
              className="rounded border px-3 py-1.5 text-sm hover:bg-white/10 touch:min-h-11"
            >
              Try again
            </button>
          </div>
        ) : show ? (
          <div className="max-w-md space-y-3 text-center">
            <p className="text-sm">
              {show.is_author
                ? "This slideshow has no entries. Add some of the album's items in the editor."
                : "This slideshow has no entries yet."}
            </p>
            {show.is_author && (
              <button
                type="button"
                onClick={() => {
                  focusView();
                  // Straight to the loading shell: the editor mounts once, on the slideshow fetched
                  // again with its tiles, and not first on the one fetched to play.
                  setLoad({ status: "loading" });
                  setEditing(true);
                }}
                className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground touch:min-h-11"
              >
                Edit
              </button>
            )}
          </div>
        ) : (
          <p role="status" className="text-sm">
            Loading slideshow…
          </p>
        )
      }
    </Shell>
  );
}

// The view before there is anything to play or edit: the slideshow loading, why it could not be
// loaded, or that it has no entries. A fullscreen view like the player and the editor, with their
// keys: Escape closes, Tab stays inside.
function Shell({
  title,
  dark,
  url,
  onClose,
  children,
}: {
  title: string;
  // Black like the player it turns into, else the editor's background.
  dark: boolean;
  url: string | null;
  onClose: () => void;
  children: (focusView: () => void) => ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useCloseOnBack(onClose, true, url);

  // A passive effect, not a layout one: opened from a dialog that closes in the same commit, the
  // dialog's focus trap is still listening during the layout phase and would take the focus back.
  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (keyBelongsToDialog(e)) return;
      if (e.key === "Tab") {
        keepTabInside(e, rootRef.current);
        return;
      }
      if (isTextField(e.target)) return;
      if (e.key === "Escape") onCloseRef.current();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      tabIndex={-1}
      className={cn(
        "fixed inset-0 z-[1000] flex flex-col outline-none",
        dark ? "bg-black text-white" : "bg-background text-foreground",
      )}
    >
      <header className="flex shrink-0 items-center gap-2 px-3 py-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</h2>
        <button
          type="button"
          onClick={() => onClose()}
          aria-label="Close"
          className="flex items-center justify-center opacity-80 hover:opacity-100 touch:min-h-11 touch:min-w-11"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 items-center justify-center p-4">
        {children(() => rootRef.current?.focus())}
      </div>
    </div>
  );
}
