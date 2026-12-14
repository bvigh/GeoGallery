import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Plus } from "lucide-react";
import { api } from "@/api/client";
import { describeError } from "@/lib/errors";
import { useHistoryChange } from "@/lib/history";
import { LAST_VIEWED_CLASS, useLastViewed, useRevealLastViewed } from "@/lib/lastViewed";
import { currentRoute, routeUrl, slideshowRoute, type SlideshowRoute } from "@/lib/routes";
import { matchesSearch, SEARCH_MIN_ITEMS } from "@/lib/search";
import { leaveConfirmMessage, madeSlideshowMessage, removeMemberConfirmMessage, slideshowsButtonLabel } from "@/lib/slideshows";
import type { Album, AlbumMember, DirectoryUser, MediaItem } from "@/types";
import { useCurrentUser } from "@/components/auth/AuthContext";
import { CollectionGridView } from "@/components/grid/CollectionGridView";
import type { MediaGridHandle } from "@/components/grid/MediaGrid";
import { MediaGalleryOverlay } from "@/components/MediaGalleryOverlay";
import { SearchInput } from "@/components/SearchInput";
import { SlideshowsDialog } from "@/components/slideshow/SlideshowsDialog";
import { SlideshowView } from "@/components/slideshow/SlideshowView";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// Small text buttons on a mouse; finger-sized, with readable text, on touch.
const TEXT_BUTTON_CLASS = "text-xs touch:min-h-11 touch:min-w-11 touch:px-2 touch:text-sm";
// Bordered row actions (Add, Remove) in the members dialog.
const ROW_BUTTON_CLASS =
  "shrink-0 rounded-md border px-2 py-1 text-xs font-medium disabled:opacity-50 touch:min-h-11 touch:px-3 touch:text-sm";
// 16px text on touch: iOS zooms the page into a smaller focused field and stays zoomed.
const TOUCH_INPUT_CLASS = "touch:py-2 touch:text-base";

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function formatDay(value: string): string {
  // A bare date would parse as UTC midnight and could show as the day before.
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00`) : new Date(value);
  return date.toLocaleDateString();
}

// start_date and end_date are the earliest and latest taken_at in the album.
function formatDateRange(start: string | null, end: string | null): string {
  const days = [start, end].filter((d): d is string => d !== null).map(formatDay);
  if (days.length === 0) return "No dates";
  return days[0] === days[days.length - 1] ? days[0] : `${days[0]} – ${days[1]}`;
}

function userLabel(u: { display_name: string | null; email: string | null }, fallback: string): string {
  return u.display_name ?? u.email ?? fallback;
}

// A member's items and slideshows in the album: exactly what leaving, or being removed, takes out
// of it. The counts only make the confirmation precise, so a count that fails is null (logged) and
// the confirmation names the things without a number.
function countOrNull(count: Promise<number>): Promise<number | null> {
  return count.catch((e) => {
    console.error(e);
    return null;
  });
}

async function countSlideshowsBy(albumId: string, userId: string): Promise<number> {
  return (await api.listSlideshows(albumId)).filter((s) => s.owner_id === userId).length;
}

// The caller's own: the media list filters them on the server.
function countOwn(albumId: string, meId: string): Promise<[number | null, number | null]> {
  return Promise.all([
    countOrNull(api.listMedia({ album_id: albumId, owner: "mine" }).then((items) => items.length)),
    countOrNull(countSlideshowsBy(albumId, meId)),
  ]);
}

// Another member's: the album's whole list, counted by owner.
function countMember(albumId: string, userId: string): Promise<[number | null, number | null]> {
  return Promise.all([
    countOrNull(api.listMedia({ album_id: albumId }).then((items) => items.filter((m) => m.owner_id === userId).length)),
    countOrNull(countSlideshowsBy(albumId, userId)),
  ]);
}

function NewAlbumDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setName("");
      setError(null);
    }
    onOpenChange(next);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.createAlbum(trimmed);
      onCreated();
      handleOpenChange(false);
    } catch (err) {
      console.error(err);
      setError("Could not create album");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>New album</DialogTitle>
          <DialogDescription>
            Add members and media once it exists. Members see every item in the album.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 text-sm">
          <label className="block">
            <span className="mb-1 block font-medium">Name</span>
            <input
              required
              autoFocus
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={`w-full rounded-md border px-2 py-1 ${TOUCH_INPUT_CLASS}`}
            />
          </label>
          {error && <p className="text-red-500">{error}</p>}
          <DialogFooter>
            <button
              type="submit"
              disabled={submitting || name.trim() === ""}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            >
              {submitting ? "Creating…" : "Create album"}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MembersPanel({
  album,
  onChanged,
  onLeft,
}: {
  album: Album;
  // Members or their contributions changed: the album's counts are stale.
  onChanged: () => void;
  // Called with the album the caller left, even if the panel closed meanwhile.
  onLeft: (albumId: string) => void;
}) {
  const me = useCurrentUser();
  const [members, setMembers] = useState<AlbumMember[] | null>(null);
  // The user directory; only the album owner adds members, so only they load it.
  const [directory, setDirectory] = useState<DirectoryUser[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // False once the dialog closed. The panel is keyed by album, so this also covers
  // switching to another album's members.
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadMembers = useCallback(
    () =>
      api
        .listAlbumMembers(album.id)
        // The owner first, then everyone else in the backend's order.
        .then((list) => setMembers([...list].sort((a, b) => Number(b.is_owner) - Number(a.is_owner))))
        .catch((e) => {
          console.error(e);
          setError(describeError("Could not load members", e));
        }),
    [album.id]
  );

  useEffect(() => {
    loadMembers();
  }, [loadMembers]);

  useEffect(() => {
    if (!album.is_owner) return;
    api
      .listUsers()
      .then(setDirectory)
      .catch((e) => {
        console.error(e);
        setError("Could not load the user list");
      });
  }, [album.is_owner]);

  const candidates =
    directory && members ? directory.filter((u) => !members.some((m) => m.user_id === u.id)) : [];
  const visibleCandidates = candidates.filter((u) => matchesSearch(query, u.display_name, u.email));

  const addMember = async (u: DirectoryUser) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addAlbumMember(album.id, u.id);
      await loadMembers();
      onChanged();
    } catch (err) {
      console.error(err);
      setError(describeError("Could not add member", err, "the user is not available, or the album no longer exists"));
    } finally {
      setBusy(false);
    }
  };

  const removeMember = async (m: AlbumMember) => {
    const name = userLabel(m, "this member");
    setBusy(true);
    setError(null);
    const [items, slideshows] = await countMember(album.id, m.user_id);
    // Counting a large album takes a while; a dialog closed meanwhile must not ask.
    if (!mounted.current) return;
    if (!confirm(removeMemberConfirmMessage(name, album.name, items, slideshows))) {
      setBusy(false);
      return;
    }
    try {
      await api.removeAlbumMember(album.id, m.user_id);
      await loadMembers();
      onChanged();
    } catch (err) {
      console.error(err);
      setError(describeError("Could not remove member", err));
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    setBusy(true);
    setError(null);
    // The counts only make the confirm precise; leaving works without them.
    const [ownItems, ownSlideshows] = await countOwn(album.id, me.id);
    // Counting a large album takes a while; a dialog closed meanwhile must not ask.
    if (!mounted.current) return;
    if (!confirm(leaveConfirmMessage(album.name, ownItems, ownSlideshows))) {
      setBusy(false);
      return;
    }
    try {
      await api.removeAlbumMember(album.id, me.id);
      onLeft(album.id);
    } catch (err) {
      console.error(err);
      setError(describeError("Could not leave album", err));
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-words">Members of "{album.name}"</DialogTitle>
        <DialogDescription>
          {album.is_owner
            ? "Members see every item in the album and can add their own media."
            : `Owned by ${album.owner_name ?? "another user"}. Members see every item in the album.`}
        </DialogDescription>
      </DialogHeader>

      {members === null ? (
        !error && <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        // Phones held sideways scroll the whole dialog instead of lists nested inside it.
        <ul aria-label="Members" className="max-h-64 space-y-1 overflow-y-auto text-sm short:max-h-none">
          {members.map((m) => {
            const name = userLabel(m, "Unknown user");
            return (
              <li key={m.user_id} className="flex items-center justify-between gap-2">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {name}
                  {m.user_id === me.id && <span className="text-muted-foreground"> (you)</span>}
                  {m.is_owner && <span className="ml-2 text-xs text-muted-foreground">Owner</span>}
                </span>
                {album.is_owner && !m.is_owner && (
                  <button
                    onClick={() => removeMember(m)}
                    disabled={busy}
                    aria-label={`Remove ${name}`}
                    className={`${ROW_BUTTON_CLASS} text-red-600 hover:bg-red-50`}
                  >
                    Remove
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {album.is_owner && members && directory && (
        candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">Everyone in the user list is already a member.</p>
        ) : (
          <div className="space-y-2 text-sm">
            <p className="font-medium">Add members</p>
            {candidates.length >= SEARCH_MIN_ITEMS && (
              <SearchInput
                value={query}
                onChange={setQuery}
                label="Search users"
                placeholder="Search by name or email…"
              />
            )}
            {visibleCandidates.length === 0 ? (
              <p className="text-muted-foreground">No matching users.</p>
            ) : (
              <ul aria-label="Users to add" className="max-h-48 space-y-1 overflow-y-auto short:max-h-none">
                {visibleCandidates.map((u) => {
                  const name = userLabel(u, u.id);
                  return (
                    <li key={u.id} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {name}
                        {u.display_name && u.email && (
                          <span className="ml-2 text-xs text-muted-foreground">{u.email}</span>
                        )}
                      </span>
                      <button
                        onClick={() => addMember(u)}
                        disabled={busy}
                        aria-label={`Add ${name}`}
                        className={`${ROW_BUTTON_CLASS} hover:bg-muted`}
                      >
                        Add
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )
      )}

      {error && <p className="text-sm text-red-500">{error}</p>}

      {!album.is_owner && (
        <DialogFooter>
          <button
            onClick={leave}
            disabled={busy}
            className="rounded-lg border px-4 py-2 text-sm font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
          >
            Leave album
          </button>
        </DialogFooter>
      )}
    </>
  );
}

// The open album's grid, and the gallery open over it with the item it opened on (a cell, or the
// URL's item).
interface Grid {
  id: string;
}
interface Gallery {
  itemId: string;
}

function gridFromUrl(): Grid | null {
  const route = currentRoute();
  return route.tab === "albums" && route.collectionId !== null ? { id: route.collectionId } : null;
}

function galleryFromUrl(): Gallery | null {
  const route = currentRoute();
  return route.tab === "albums" && route.collectionId !== null && route.itemId !== null ? { itemId: route.itemId } : null;
}

// A saved slideshow open over the page (#103): from the URL, or from the album's list, whose card's
// Slideshows button gets the focus back when it closes (fromCard).
interface Slideshow extends SlideshowRoute {
  fromCard: boolean;
}

function slideshowFromUrl(): Slideshow | null {
  const route = currentRoute();
  return route.tab === "albums" && route.slideshow ? { ...route.slideshow, fromCard: false } : null;
}

export function AlbumsPage() {
  const me = useCurrentUser();
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Where a slideshow made after its list was closed is, since nothing opens it (SlideshowsDialog):
  // said until a list of slideshows is opened again.
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // Ids, not Album objects, so the grid, the gallery and the dialog follow refreshed counts and names.
  const [grid, setGrid] = useState<Grid | null>(gridFromUrl);
  const [gallery, setGallery] = useState<Gallery | null>(galleryFromUrl);
  const [membersId, setMembersId] = useState<string | null>(null);
  // The album whose slideshows are listed (the card's Slideshows dialog), and the slideshow open.
  const [slideshowsId, setSlideshowsId] = useState<string | null>(null);
  const [slideshow, setSlideshow] = useState<Slideshow | null>(slideshowFromUrl);
  // Each card's Slideshows button, by album, for the focus to come back to.
  const slideshowButtons = useRef(new Map<string, HTMLButtonElement>());
  // The album whose button gets the focus once the slideshow view has gone, or the list closed.
  const [refocus, setRefocus] = useState<string | null>(null);
  // The album whose list was opened last: the list's dialog has closed by the time Radix asks
  // where the focus goes.
  const lastListed = useRef<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [lastViewed, rememberViewed] = useLastViewed(me.id, "albums");
  const lastViewedCard = useRef<HTMLElement>(null);
  useRevealLastViewed(lastViewedCard, albums !== null && grid === null);
  // As last rendered, for back and forward, which report before the views they closed have rendered.
  const gridRef = useRef(grid);
  gridRef.current = grid;
  const galleryRef = useRef(gallery);
  galleryRef.current = gallery;
  const slideshowRef = useRef(slideshow);
  slideshowRef.current = slideshow;
  const gridHandle = useRef<MediaGridHandle>(null);

  const load = useCallback(() => {
    api
      .listAlbums()
      .then(setAlbums)
      .catch((e) => {
        console.error(e);
        setError("Could not load albums");
      });
  }, []);

  useEffect(load, [load]);

  const gridAlbum = albums?.find((a) => a.id === grid?.id) ?? null;
  const subtitle = !gridAlbum || gridAlbum.is_owner ? undefined : `by ${gridAlbum.owner_name ?? "another user"}`;
  const membersAlbum = albums?.find((a) => a.id === membersId) ?? null;
  const slideshowsAlbum = albums?.find((a) => a.id === slideshowsId) ?? null;

  // The album left the list: deleted, or the caller is no longer a member. That is also how a grid
  // from the URL learns that its album was never readable. The gallery over it goes too.
  useEffect(() => {
    if (grid === null || albums === null || albums.some((a) => a.id === grid.id)) return;
    setGrid(null);
    setGallery(null);
    setError("That album is not available: it was deleted, or you are not a member.");
  }, [albums, grid]);

  // Back or forward onto the entry of a grid, or of the gallery over it, while they are closed
  // (forward after back): open them again, the gallery on the URL's item. They take those entries
  // over, as this runs before history is brought in line. An album no longer in the list never
  // renders them, and the effect above says why.
  useHistoryChange(() => {
    const route = currentRoute();
    if (route.tab !== "albums") return;
    // A slideshow's entry (forward after back): it opens again, unless one is open already.
    const show = route.slideshow;
    if (show) {
      if (slideshowRef.current === null) setSlideshow((open) => open ?? { ...show, fromCard: false });
      return;
    }
    if (route.collectionId === null) return;
    const { collectionId, itemId } = route;
    if (gridRef.current === null) setGrid((open) => open ?? { id: collectionId });
    if (itemId !== null && galleryRef.current === null) setGallery((open) => open ?? { itemId });
  });

  // The album is the one marked on the list, and its counts may have changed meanwhile.
  const closeGrid = useCallback(() => {
    const open = gridRef.current;
    if (open) rememberViewed(open.id);
    setGrid(null);
    setGallery(null);
    load();
  }, [rememberViewed, load]);

  // Back on the grid where it was, on the item the gallery was on.
  const closeGallery = (lastItemId: string | null) => {
    setGallery(null);
    if (lastItemId !== null) gridHandle.current?.focusItem(lastItemId);
  };

  // Play, Edit or a slideshow just made, from the album's list: the list closes as the view opens.
  const openSlideshow = (albumId: string, slideshowId: string, edit: boolean) => {
    setSlideshowsId(null);
    setSlideshow({ albumId, slideshowId, edit, fromCard: true });
  };

  // Its card's counts may have changed (a slideshow made from the list), and the focus goes back to
  // the button that listed it.
  const closeSlideshow = () => {
    const open = slideshowRef.current;
    setSlideshow(null);
    if (open?.fromCard) setRefocus(open.albumId);
    load();
  };

  // After the view has gone, so nothing in it takes the focus back.
  useEffect(() => {
    if (refocus === null) return;
    slideshowButtons.current.get(refocus)?.focus();
    setRefocus(null);
  }, [refocus]);

  const startRename = (album: Album) => {
    setRenaming(album.id);
    setRenameValue(album.name);
  };

  const saveRename = async (album: Album) => {
    const name = renameValue.trim();
    setRenaming(null);
    if (!name || name === album.name) return;
    setError(null);
    setAlbums((prev) => prev?.map((a) => (a.id === album.id ? { ...a, name } : a)) ?? prev);
    try {
      await api.renameAlbum(album.id, name);
    } catch (e) {
      console.error(e);
      setError(describeError("Could not rename album", e));
    }
    load();
  };

  const deleteAlbum = async (album: Album) => {
    if (!confirm(`Delete album "${album.name}"? Media are not deleted. Members lose access to the items shared through this album.`))
      return;
    setError(null);
    try {
      await api.deleteAlbum(album.id);
    } catch (e) {
      console.error(e);
      setError(describeError("Could not delete album", e));
    }
    load();
  };

  // Rejecting keeps the item in the gallery, which shows the error; it stays here once the album
  // closes.
  const removeItem = async (albumId: string, item: MediaItem) => {
    setError(null);
    try {
      await api.removeFromAlbum(albumId, { mediaIds: [item.id] });
    } catch (e) {
      setError(describeError(`Could not remove "${item.filename}" from the album`, e));
      throw e;
    } finally {
      load();
    }
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Albums</h1>
        <button
          onClick={() => setCreating(true)}
          className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground touch:min-h-11"
        >
          <Plus className="h-4 w-4" />
          New album
        </button>
      </div>
      {error && <p className="mb-2 text-sm text-red-500">{error}</p>}
      {notice && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {albums && albums.length === 0 && (
        <p className="text-muted-foreground">
          No albums yet. Create one to share media with other users, or ask someone to add you to theirs.
        </p>
      )}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {albums?.map((album) => (
          <article
            key={album.id}
            ref={album.id === lastViewed ? lastViewedCard : undefined}
            aria-label={album.name}
            aria-current={album.id === lastViewed || undefined}
            className={`cursor-pointer rounded-lg border bg-card p-4 shadow-sm transition-colors hover:bg-accent ${
              album.id === lastViewed ? LAST_VIEWED_CLASS : ""
            }`}
            onClick={() => renaming !== album.id && setGrid({ id: album.id })}
          >
            {renaming === album.id ? (
              <form
                className="flex gap-2"
                onClick={(e) => e.stopPropagation()}
                onSubmit={(e) => {
                  e.preventDefault();
                  saveRename(album);
                }}
              >
                <input
                  required
                  autoFocus
                  maxLength={200}
                  aria-label="Album name"
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                  className={`min-w-0 flex-1 rounded border px-2 py-1 text-sm ${TOUCH_INPUT_CLASS}`}
                />
                <button
                  type="submit"
                  className="shrink-0 rounded bg-primary px-2 py-1 text-xs text-primary-foreground touch:min-h-11 touch:px-3 touch:text-sm"
                >
                  Save
                </button>
                <button
                  type="button"
                  onClick={() => setRenaming(null)}
                  className={`shrink-0 text-muted-foreground hover:text-foreground ${TEXT_BUTTON_CLASS}`}
                >
                  Cancel
                </button>
              </form>
            ) : (
              // A long name takes the whole line and pushes the actions below it.
              <div className="flex flex-wrap items-start justify-between gap-x-2">
                <h2 className="min-w-0 font-medium touch:py-2.5">
                  {/* No handler: its click bubbles to the card, so keyboard users can open it too. */}
                  <button type="button" className="text-left [overflow-wrap:anywhere] hover:underline">
                    {album.name}
                  </button>
                </h2>
                <div className="ml-auto flex shrink-0 flex-wrap justify-end gap-2 touch:gap-0">
                  <button
                    ref={(el) => {
                      if (el) slideshowButtons.current.set(album.id, el);
                      else slideshowButtons.current.delete(album.id);
                    }}
                    className={`text-muted-foreground hover:text-foreground ${TEXT_BUTTON_CLASS}`}
                    aria-label={`${slideshowsButtonLabel(album.slideshow_count)} of ${album.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      lastListed.current = album.id;
                      setNotice(null);
                      setSlideshowsId(album.id);
                    }}
                  >
                    {slideshowsButtonLabel(album.slideshow_count)}
                  </button>
                  <button
                    className={`text-muted-foreground hover:text-foreground ${TEXT_BUTTON_CLASS}`}
                    aria-label={`Members of ${album.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMembersId(album.id);
                    }}
                  >
                    Members
                  </button>
                  {album.is_owner && (
                    <>
                      <button
                        className={`text-muted-foreground hover:text-foreground ${TEXT_BUTTON_CLASS}`}
                        aria-label={`Rename ${album.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          startRename(album);
                        }}
                      >
                        Rename
                      </button>
                      <button
                        className={`text-destructive hover:text-destructive/80 ${TEXT_BUTTON_CLASS}`}
                        aria-label={`Delete ${album.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          deleteAlbum(album);
                        }}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
            <p className="mt-1 text-sm text-muted-foreground">
              Owner: {album.is_owner ? "You" : album.owner_name ?? "another user"}
            </p>
            <p className="text-sm text-muted-foreground">
              {plural(album.member_count, "member")} · {plural(album.media_count, "item")}
            </p>
            <p className="text-sm text-muted-foreground">{formatDateRange(album.start_date, album.end_date)}</p>
          </article>
        ))}
      </div>

      <NewAlbumDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={() => {
          setError(null);
          load();
        }}
      />

      <Dialog open={membersAlbum !== null} onOpenChange={(open) => !open && setMembersId(null)}>
        <DialogContent className="max-w-md">
          {membersAlbum && (
            <MembersPanel
              key={membersAlbum.id}
              album={membersAlbum}
              onChanged={load}
              onLeft={(id) => {
                // Another album's members may have been opened while leaving was in flight.
                setMembersId((cur) => (cur === id ? null : cur));
                load();
              }}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Outside the cards: React events bubble out of the dialog's portal into its parent, and a
          card click opens the album's grid. */}
      <SlideshowsDialog
        album={slideshowsAlbum}
        onOpenChange={(open) => !open && setSlideshowsId(null)}
        onOpen={(show, edit) => openSlideshow(show.album_id, show.id, edit)}
        onChanged={load}
        onCreatedAfterClose={(show) => setNotice(madeSlideshowMessage(show.name, show.album_name))}
        // The dialog has no trigger of its own, so Radix would leave the focus on <body>: it goes
        // back to the card's button, unless the dialog closed for a slideshow view, which has it.
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (slideshowRef.current === null) setRefocus(lastListed.current);
        }}
      />

      {/* Opened from the URL, the grid and the gallery are open before the list says what the
          album is. The grid, then the gallery over it: siblings in this order, so that a link to
          the gallery opens both and each takes its own history entry (history.ts restores them in
          order). */}
      {grid && (gridAlbum || albums === null) && (
        <CollectionGridView
          ref={gridHandle}
          tab="albums"
          collectionId={grid.id}
          title={gridAlbum?.name ?? ""}
          subtitle={subtitle}
          count={gridAlbum?.media_count ?? null}
          params={{ album_id: grid.id }}
          covered={gallery !== null}
          onOpen={(item) => setGallery({ itemId: item.id })}
          onClose={closeGrid}
        />
      )}
      {grid && gallery && (gridAlbum || albums === null) && (
        <MediaGalleryOverlay
          title={gridAlbum?.name ?? ""}
          subtitle={subtitle}
          params={{ album_id: grid.id }}
          route={{ tab: "albums", collectionId: grid.id }}
          initialItemId={gallery.itemId}
          onClose={closeGallery}
          onMediaDeleted={load}
          // An item unticked in the album menu, deleted or removed: the grid and the grid's count
          // (the album's media_count) follow.
          onItemDropped={() => {
            gridHandle.current?.reload();
            load();
          }}
          // The album owner may remove any item, a member only their own.
          canRemoveFromAlbum={(item) => !!gridAlbum?.is_owner || item.owner_id === me.id}
          onRemoveFromAlbum={(item) => removeItem(grid.id, item)}
          // An album keeps its items, but its dates follow their capture times, and so does the
          // grid's order.
          onTimesChanged={() => {
            load();
            gridHandle.current?.reload();
          }}
        />
      )}
      {/* After the grid and the gallery: from a link it opens over the page alone, on the entry
          startHistory made for it above the page's. Opened before the list is in, it says itself
          when it cannot be opened. */}
      {slideshow && (
        <SlideshowView
          key={`${slideshow.slideshowId}:${slideshow.edit}`}
          albumId={slideshow.albumId}
          slideshowId={slideshow.slideshowId}
          edit={slideshow.edit}
          url={routeUrl(slideshowRoute(slideshow.albumId, slideshow.slideshowId, slideshow.edit))}
          currentUserId={me.id}
          onClose={closeSlideshow}
          onUnavailable={(message) => {
            closeSlideshow();
            setError(message);
          }}
        />
      )}
    </div>
  );
}
