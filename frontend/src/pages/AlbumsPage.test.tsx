import type { ComponentProps } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api, ApiError } from "@/api/client";
import { BACK_DEPTH_KEY, startHistory } from "@/lib/history";
import { readLastViewed, writeLastViewed } from "@/lib/lastViewed";
import { currentRoute, viewUrls } from "@/lib/routes";
import { AlbumsPage } from "@/pages/AlbumsPage";
import { AuthContext } from "@/components/auth/AuthContext";
import type * as Gallery from "@/components/MediaGalleryOverlay";
import type * as Grid from "@/components/grid/MediaGrid";
import type { Album, AlbumMember, CurrentUser, DirectoryUser, MediaItem } from "@/types";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    api: {
      listMedia: vi.fn(),
      listAlbums: vi.fn(),
      createAlbum: vi.fn(),
      renameAlbum: vi.fn(),
      deleteAlbum: vi.fn(),
      listAlbumMembers: vi.fn(),
      addAlbumMember: vi.fn(),
      removeAlbumMember: vi.fn(),
      removeFromAlbum: vi.fn(),
      listUsers: vi.fn(),
    },
  };
});

type GalleryProps = ComponentProps<typeof Gallery.MediaGalleryOverlay>;
type GridProps = ComponentProps<typeof Grid.MediaGrid>;

// The real grid needs layout, pages and tiles; the page decides its params, and a cell opens its
// item (CELL: routes take UUIDs only). Its handle's calls are recorded.
const CELL = vi.hoisted(() => "3f2e1d0c-4b5a-4c69-8d7e-6f5a4b3c2d1e");
const grid = vi.hoisted(() => ({ props: null as GridProps | null, focusItem: vi.fn(), reload: vi.fn() }));
vi.mock("@/components/grid/MediaGrid", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    MediaGrid: forwardRef<Grid.MediaGridHandle, GridProps>(function MediaGrid(props, ref) {
      grid.props = props;
      useImperativeHandle(ref, () => ({ focusItem: grid.focusItem, reload: grid.reload }), []);
      return (
        <div data-testid="grid" data-params={JSON.stringify(props.params)}>
          <button type="button" onClick={() => props.onOpen({ id: CELL } as MediaItem)}>
            Open the cell
          </button>
        </div>
      );
    }),
  };
});

// The real overlay needs Leaflet and media URLs; the page only decides its props. With ownsEntry
// set, it holds a history entry showing its route, as the real one does (on the item it was opened
// on, which it reports when it closes).
const gallery = vi.hoisted(() => ({ props: null as GalleryProps | null, ownsEntry: false }));
vi.mock("@/components/MediaGalleryOverlay", async () => {
  const { useCloseOnBack } = await import("@/lib/history");
  const { galleryRoute, routeUrl } = await import("@/lib/routes");
  return {
    MediaGalleryOverlay: (props: GalleryProps) => {
      gallery.props = props;
      const { route } = props;
      const url = route ? routeUrl(galleryRoute(route.tab, route.collectionId, props.initialItemId ?? null)) : null;
      useCloseOnBack(() => props.onClose(props.initialItemId ?? null), gallery.ownsEntry, url);
      return <div data-testid="gallery" data-title={props.title} data-params={JSON.stringify(props.params)} />;
    },
  };
});

const mockApi = api as unknown as Record<
  | "listMedia"
  | "listAlbums"
  | "createAlbum"
  | "renameAlbum"
  | "deleteAlbum"
  | "listAlbumMembers"
  | "addAlbumMember"
  | "removeAlbumMember"
  | "removeFromAlbum"
  | "listUsers",
  ReturnType<typeof vi.fn>
>;

const me: CurrentUser = { id: "u-me", email: "me@example.test", display_name: "Me", role: "user" };

const owned: Album = {
  id: "a1",
  name: "Iceland 2025",
  owner_id: "u-me",
  owner_name: "Me",
  is_owner: true,
  member_count: 2,
  media_count: 12,
  start_date: "2025-06-01T10:00:00Z",
  end_date: "2025-06-14T18:00:00Z",
  created_at: "2025-05-01T00:00:00Z",
  last_added_at: null,
};

const shared: Album = {
  id: "a2",
  name: "Family",
  owner_id: "u-bob",
  owner_name: "Bob",
  is_owner: false,
  member_count: 3,
  media_count: 1,
  start_date: null,
  end_date: null,
  created_at: "2025-05-02T00:00:00Z",
  last_added_at: null,
};

const ownedMembers: AlbumMember[] = [
  { user_id: "u-bob", display_name: "Bob", email: "bob@example.test", is_owner: false, added_at: "2025-05-03T00:00:00Z" },
  { user_id: "u-me", display_name: "Me", email: "me@example.test", is_owner: true, added_at: "2025-05-01T00:00:00Z" },
];

const sharedMembers: AlbumMember[] = [
  { user_id: "u-bob", display_name: "Bob", email: "bob@example.test", is_owner: true, added_at: "2025-05-02T00:00:00Z" },
  { user_id: "u-me", display_name: "Me", email: "me@example.test", is_owner: false, added_at: "2025-05-04T00:00:00Z" },
];

const directory: DirectoryUser[] = [
  { id: "u-me", display_name: "Me", email: "me@example.test" },
  { id: "u-bob", display_name: "Bob", email: "bob@example.test" },
  { id: "u-carol", display_name: null, email: "carol@example.test" },
  { id: "u-dave", display_name: "Dave", email: null },
];

function makeItem(id: string, ownerId: string): MediaItem {
  return {
    id,
    filename: `${id}.jpg`,
    media_type: "photo",
    lat: null,
    lng: null,
    gps_confidence: null,
    gps_source: null,
    taken_at: null,
    storage_key: `media/${ownerId}/${id}.jpg`,
    trip_id: null,
    owner_id: ownerId,
    owner_name: null,
  };
}

// The browser's back (-1) or forward (1) button: resolves once the popstate has been handled.
async function traverse(delta: number) {
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    window.history.go(delta);
    await popped;
  });
}

// Lets a traversal the history module started (leaving an entry nobody owns) land.
async function settleHistory() {
  await act(async () => {
    for (let round = 0; round < 12; round++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// jsdom has no scrollIntoView.
const scrollIntoView = vi.fn();

function storageUnavailable() {
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  });
}

function renderPage() {
  return render(
    <AuthContext.Provider value={me}>
      <AlbumsPage />
    </AuthContext.Provider>
  );
}

function card(name: string): HTMLElement {
  return screen.getByRole("article", { name });
}

// The album's grid view, full screen over the list.
const albumView = (name?: string) => screen.queryByRole("dialog", name === undefined ? undefined : { name });

// A card opens its album's grid.
async function openAlbum(album: Album) {
  await userEvent.click(await screen.findByRole("button", { name: album.name }));
  expect(albumView(album.name)).toBeInTheDocument();
}

// A cell of the grid opens the gallery over it.
async function openCell() {
  await userEvent.click(screen.getByRole("button", { name: "Open the cell" }));
  expect(screen.getByTestId("gallery")).toBeInTheDocument();
}

async function backToAlbums() {
  await userEvent.click(screen.getByRole("button", { name: "Back to albums" }));
  expect(albumView()).not.toBeInTheDocument();
}

// The app opened at this URL: App's startHistory puts the page's entry under the views' entries.
function openLink(url: string) {
  window.history.replaceState(null, "", url);
  startHistory(viewUrls(currentRoute()), "/albums");
}

async function openMembers(album: Album) {
  await userEvent.click(await screen.findByRole("button", { name: `Members of ${album.name}` }));
  return screen.findByRole("dialog");
}

describe("AlbumsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gallery.props = null;
    gallery.ownsEntry = false;
    grid.props = null;
    window.history.replaceState(null, "", "/albums");
    window.sessionStorage.clear();
    Element.prototype.scrollIntoView = scrollIntoView;
    mockApi.listAlbums.mockResolvedValue([owned, shared]);
    mockApi.createAlbum.mockResolvedValue({ ...owned, id: "a3", name: "Tokyo" });
    mockApi.renameAlbum.mockResolvedValue(undefined);
    mockApi.deleteAlbum.mockResolvedValue(undefined);
    mockApi.listAlbumMembers.mockImplementation((id: string) =>
      Promise.resolve(id === owned.id ? ownedMembers : sharedMembers)
    );
    mockApi.addAlbumMember.mockResolvedValue(undefined);
    mockApi.removeAlbumMember.mockResolvedValue(undefined);
    mockApi.removeFromAlbum.mockResolvedValue({ removed: 1 });
    mockApi.listUsers.mockResolvedValue(directory);
    mockApi.listMedia.mockResolvedValue([]);
  });

  afterEach(async () => {
    // The grid view's history entry, and any traversal its closing starts, settle before the next test.
    cleanup();
    await settleHistory();
    vi.restoreAllMocks();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("shows a card per album with owner, counts and date range", async () => {
    renderPage();
    await screen.findByRole("button", { name: owned.name });

    const mine = within(card(owned.name));
    expect(mine.getByText("Owner: You")).toBeInTheDocument();
    expect(mine.getByText("2 members · 12 items")).toBeInTheDocument();
    const from = new Date(owned.start_date!).toLocaleDateString();
    const to = new Date(owned.end_date!).toLocaleDateString();
    expect(mine.getByText(`${from} – ${to}`)).toBeInTheDocument();

    const theirs = within(card(shared.name));
    expect(theirs.getByText("Owner: Bob")).toBeInTheDocument();
    expect(theirs.getByText("3 members · 1 item")).toBeInTheDocument();
    expect(theirs.getByText("No dates")).toBeInTheDocument();
  });

  it.each([
    ["no owner name", { owner_name: null }, "Owner: another user"],
    ["one day", { start_date: "2025-06-01", end_date: "2025-06-01" }, new Date(2025, 5, 1).toLocaleDateString()],
  ])("formats a card with %s", async (_name, overrides, text) => {
    mockApi.listAlbums.mockResolvedValue([{ ...shared, ...overrides }]);
    renderPage();
    await screen.findByRole("button", { name: shared.name });
    expect(within(card(shared.name)).getByText(text)).toBeInTheDocument();
  });

  it("shows rename and delete only on albums the caller owns", async () => {
    renderPage();
    await screen.findByRole("button", { name: owned.name });

    expect(screen.getByRole("button", { name: `Rename ${owned.name}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Delete ${owned.name}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Rename ${shared.name}` })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Delete ${shared.name}` })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Members of ${shared.name}` })).toBeInTheDocument();
  });

  it("shows the empty state and a load error", async () => {
    mockApi.listAlbums.mockResolvedValueOnce([]);
    const { unmount } = renderPage();
    expect(await screen.findByText(/No albums yet/)).toBeInTheDocument();
    unmount();

    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.listAlbums.mockRejectedValueOnce(new Error("boom"));
    renderPage();
    expect(await screen.findByText("Could not load albums")).toBeInTheDocument();
  });

  it("creates an album with a trimmed name and refreshes the list", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "New album" }));
    const dialog = await screen.findByRole("dialog");

    mockApi.listAlbums.mockResolvedValue([owned, shared, { ...owned, id: "a3", name: "Tokyo" }]);
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "  Tokyo  ");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create album" }));

    expect(mockApi.createAlbum).toHaveBeenCalledWith("Tokyo");
    expect(await screen.findByRole("button", { name: "Tokyo" })).toBeInTheDocument();
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the dialog open with an error when creating fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.createAlbum.mockRejectedValue(new ApiError("POST /albums failed: 400", 400));
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "New album" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), "Tokyo");
    await userEvent.click(within(dialog).getByRole("button", { name: "Create album" }));

    expect(await within(dialog).findByText("Could not create album")).toBeInTheDocument();
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(1);
  });

  it("opens an album's grid from its card, a cell the gallery over it, and refreshes counts when the grid closes", async () => {
    renderPage();
    await openAlbum(shared);
    const view = albumView(shared.name)!;
    expect(within(view).getByRole("heading", { name: shared.name })).toBeInTheDocument();
    expect(within(view).getByText("by Bob · 1 item")).toBeInTheDocument();
    expect(grid.props).toMatchObject({ params: { album_id: shared.id }, label: shared.name, covered: false });
    expect(within(view).getByRole("button", { name: "Back to albums" })).toHaveClass("touch:h-11", "touch:w-11");

    await openCell();
    const el = screen.getByTestId("gallery");
    expect(el).toHaveAttribute("data-title", shared.name);
    expect(JSON.parse(el.getAttribute("data-params")!)).toEqual({ album_id: shared.id });
    expect(gallery.props!.subtitle).toBe("by Bob");
    // In the URL, on the cell's item.
    expect(gallery.props!.route).toEqual({ tab: "albums", collectionId: shared.id });
    expect(gallery.props!.initialItemId).toBe(CELL);
    expect(grid.props!.covered).toBe(true);

    // The grid where it was, on the gallery's last item.
    act(() => gallery.props!.onClose("m7"));
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(grid.focusItem).toHaveBeenCalledWith("m7");
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(1);

    await backToAlbums();
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(2);
  });

  it("reloads the albums and the grid after a time change in the gallery, whose dates and order follow it, and keeps the gallery", async () => {
    renderPage();
    await openAlbum(owned);
    await openCell();
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(1);

    mockApi.listAlbums.mockResolvedValue([{ ...owned, start_date: "2024-01-01T00:00:00Z" }, shared]);
    await act(async () => gallery.props!.onTimesChanged!({ tripId: "t1", itemId: CELL }));
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(2);
    expect(grid.reload).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", owned.name);
    expect(JSON.parse(screen.getByTestId("gallery").getAttribute("data-params")!)).toEqual({ album_id: owned.id });
    const from = new Date("2024-01-01T00:00:00Z").toLocaleDateString();
    expect(within(card(owned.name)).getByText((text) => text.startsWith(`${from} –`))).toBeInTheDocument();
  });

  it("loads the grid and the albums again when the gallery drops an item, and the albums when it deletes one", async () => {
    renderPage();
    await openAlbum(owned);
    await openCell();
    // Unticked in the album menu: the grid's header counts the album's items.
    mockApi.listAlbums.mockResolvedValue([{ ...owned, media_count: owned.media_count - 1 }, shared]);
    act(() => gallery.props!.onItemDropped!());
    expect(grid.reload).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(mockApi.listAlbums).toHaveBeenCalledTimes(2));
    const count = owned.media_count - 1;
    expect(within(albumView(owned.name)!).getByText(new RegExp(`${count} items?$`))).toBeInTheDocument();
    act(() => gallery.props!.onMediaDeleted!());
    await waitFor(() => expect(mockApi.listAlbums).toHaveBeenCalledTimes(3));
  });

  describe("last viewed album", () => {
    it("marks the album whose grid closed last and scrolls it into view once", async () => {
      renderPage();
      await openAlbum(shared);
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      await openCell();
      act(() => gallery.props!.onClose(CELL));
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      expect(scrollIntoView).not.toHaveBeenCalled();

      await backToAlbums();
      expect(screen.getByRole("article", { current: true })).toBe(card(shared.name));
      expect(card(shared.name)).toHaveClass("ring-2", "ring-primary");
      expect(card(owned.name)).not.toHaveClass("ring-2");
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      expect(scrollIntoView.mock.contexts).toEqual([card(shared.name)]);

      // The refresh after closing keeps the mark and leaves the scroll position alone.
      await waitFor(() => expect(mockApi.listAlbums).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(screen.getByRole("article", { current: true })).toBe(card(shared.name));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);

      await openAlbum(owned);
      await backToAlbums();
      expect(screen.getByRole("article", { current: true })).toBe(card(owned.name));
    });

    // A tab switch unmounts the page, and a reload mounts it again too.
    it("keeps the mark when the page mounts again", async () => {
      const { unmount } = renderPage();
      await openAlbum(shared);
      await backToAlbums();
      unmount();
      scrollIntoView.mockClear();

      renderPage();
      await screen.findByRole("button", { name: shared.name });
      expect(screen.getByRole("article", { current: true })).toBe(card(shared.name));
      expect(scrollIntoView.mock.contexts).toEqual([card(shared.name)]);
    });

    it("never marks the album another user viewed last in this browser tab", async () => {
      writeLastViewed("u-bob", "albums", shared.id);
      renderPage();
      await screen.findByRole("button", { name: shared.name });
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it("marks the album only until the page unmounts when storage is unavailable", async () => {
      storageUnavailable();
      const { unmount } = renderPage();
      await openAlbum(shared);
      await backToAlbums();
      expect(screen.getByRole("article", { current: true })).toBe(card(shared.name));
      unmount();

      renderPage();
      await screen.findByRole("button", { name: shared.name });
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
    });
  });

  it.each([
    ["owner, own item", owned, "u-me", true],
    ["owner, another member's item", owned, "u-bob", true],
    ["member, own item", shared, "u-me", true],
    ["member, another member's item", shared, "u-bob", false],
  ])("lets the gallery remove an item: %s", async (_name, album, itemOwner, allowed) => {
    renderPage();
    await openAlbum(album);
    await openCell();
    expect(gallery.props!.canRemoveFromAlbum!(makeItem("m1", itemOwner))).toBe(allowed);
  });

  it("closes the grid and the gallery and says why when their album leaves the list", async () => {
    renderPage();
    await openAlbum(shared);
    await openCell();
    // The owner deleted the album meanwhile; the refresh after a removal finds it gone.
    mockApi.listAlbums.mockResolvedValue([owned]);
    await act(() => gallery.props!.onRemoveFromAlbum!(makeItem("m1", "u-me")));

    expect(await screen.findByText("That album is not available: it was deleted, or you are not a member.")).toBeInTheDocument();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(albumView()).not.toBeInTheDocument();
    expect(readLastViewed(me.id, "albums")).toBeNull();
  });

  describe("grid and gallery from the URL", () => {
    const ALBUM = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
    const ITEM = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
    const linked: Album = { ...shared, id: ALBUM, name: "Linked" };
    const here = () => window.location.pathname + window.location.search;
    const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] ?? 0;

    it("opens the grid at once from the album's link, and names it once the list is in", async () => {
      let resolve!: (albums: Album[]) => void;
      mockApi.listAlbums.mockReturnValue(new Promise((r) => (resolve = r)));
      openLink(`/albums/${ALBUM}`);
      renderPage();
      expect(albumView("Album")).toBeInTheDocument();
      expect(grid.props!.params).toEqual({ album_id: ALBUM, order: "asc" });
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();

      await act(async () => resolve([owned, linked]));
      expect(within(albumView("Linked")!).getByText("by Bob · 1 item")).toBeInTheDocument();
    });

    it("opens the grid and the gallery at once on the URL's item, and takes the album's name and rights once the list is in", async () => {
      let resolve!: (albums: Album[]) => void;
      mockApi.listAlbums.mockReturnValue(new Promise((r) => (resolve = r)));
      openLink(`/albums/${ALBUM}?item=${ITEM}`);
      renderPage();

      expect(grid.props!.params).toEqual({ album_id: ALBUM, order: "asc" });
      expect(grid.props!.covered).toBe(true);
      const el = screen.getByTestId("gallery");
      expect(el).toHaveAttribute("data-title", "");
      expect(JSON.parse(el.getAttribute("data-params")!)).toEqual({ album_id: ALBUM });
      expect(gallery.props!.route).toEqual({ tab: "albums", collectionId: ALBUM });
      expect(gallery.props!.initialItemId).toBe(ITEM);
      expect(gallery.props!.subtitle).toBeUndefined();
      // Until the list says who owns the album, a member's own items are what anyone may remove.
      expect(gallery.props!.canRemoveFromAlbum!(makeItem("m1", "u-me"))).toBe(true);
      expect(gallery.props!.canRemoveFromAlbum!(makeItem("m2", "u-bob"))).toBe(false);

      await act(async () => resolve([owned, linked]));
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", "Linked");
      expect(gallery.props!.subtitle).toBe("by Bob");
      expect(gallery.props!.initialItemId).toBe(ITEM);
      expect(albumView("Linked")).toBeInTheDocument();

      await act(() => gallery.props!.onRemoveFromAlbum!(makeItem("m1", "u-me")));
      expect(mockApi.removeFromAlbum).toHaveBeenCalledWith(ALBUM, { mediaIds: ["m1"] });
    });

    it("closes both and says why when the album is not readable", async () => {
      openLink(`/albums/${ALBUM}?item=${ITEM}`);
      renderPage();
      expect(screen.getByTestId("gallery")).toBeInTheDocument();

      expect(await screen.findByText("That album is not available: it was deleted, or you are not a member.")).toBeInTheDocument();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(albumView()).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: owned.name })).toBeInTheDocument();
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      expect(readLastViewed(me.id, "albums")).toBeNull();
      await settleHistory();
      expect(here()).toBe("/albums");
    });

    it("stays open when the list cannot be loaded", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.listAlbums.mockRejectedValue(new Error("offline"));
      openLink(`/albums/${ALBUM}`);
      renderPage();
      // Said on the page under the grid, which stays open.
      expect(await screen.findByText("Could not load albums")).toBeInTheDocument();
      expect(albumView("Album")).toBeInTheDocument();
      expect(grid.props!.params).toEqual({ album_id: ALBUM, order: "asc" });
    });

    it("opens the gallery over the open grid when forward lands on its entry", async () => {
      gallery.ownsEntry = true;
      // Routes take UUIDs only: an album whose ID is one.
      mockApi.listAlbums.mockResolvedValue([owned, linked]);
      renderPage();
      await openAlbum(linked);
      await openCell();
      await settleHistory();
      expect(depth()).toBe(2);

      await traverse(-1);
      await settleHistory();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      await traverse(1);
      await settleHistory();
      expect(screen.getByTestId("gallery")).toBeInTheDocument();
      expect(gallery.props!.initialItemId).toBe(CELL);
      expect(albumView("Linked")).toBeInTheDocument();
      expect(depth()).toBe(2);
    });

    it("closes the gallery to the grid on back, on the gallery's item, then the grid to the list", async () => {
      gallery.ownsEntry = true;
      mockApi.listAlbums.mockResolvedValue([owned, linked]);
      openLink(`/albums/${ALBUM}?item=${ITEM}`);
      renderPage();
      await screen.findByRole("button", { name: "Linked" });
      await settleHistory();
      expect(depth()).toBe(2);

      await traverse(-1);
      await settleHistory();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(albumView("Linked")).toBeInTheDocument();
      expect(grid.focusItem).toHaveBeenCalledWith(ITEM);
      expect(here()).toBe(`/albums/${ALBUM}`);

      await traverse(-1);
      await settleHistory();
      expect(albumView()).not.toBeInTheDocument();
      expect(here()).toBe("/albums");
      expect(screen.getByRole("article", { current: true })).toBe(card("Linked"));
    });

    // The entries left behind by back. The mocked gallery owns no entry unless told to, and the
    // history module leaves an entry nobody takes over again afterwards; the real views take them
    // over (history.test.tsx).
    async function backThenForward(withItem: boolean) {
      window.history.pushState({ [BACK_DEPTH_KEY]: 1 }, "", `/albums/${ALBUM}`);
      if (withItem) window.history.pushState({ [BACK_DEPTH_KEY]: 2 }, "", `/albums/${ALBUM}?item=${ITEM}`);
      const steps = withItem ? 2 : 1;
      await traverse(-steps);
      expect(albumView()).not.toBeInTheDocument();
      await traverse(steps);
    }

    it("opens the grid again when forward lands on its entry", async () => {
      mockApi.listAlbums.mockResolvedValue([owned, linked]);
      renderPage();
      await screen.findByRole("button", { name: "Linked" });

      await backThenForward(false);
      expect(albumView("Linked")).toBeInTheDocument();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      await settleHistory();
    });

    it("opens the grid and the gallery on its item when forward lands on the gallery's entry", async () => {
      mockApi.listAlbums.mockResolvedValue([owned, linked]);
      renderPage();
      await screen.findByRole("button", { name: "Linked" });

      await backThenForward(true);
      expect(albumView("Linked")).toBeInTheDocument();
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", "Linked");
      expect(gallery.props!.route).toEqual({ tab: "albums", collectionId: ALBUM });
      expect(gallery.props!.initialItemId).toBe(ITEM);
      await settleHistory();
    });

    it("says why when forward lands on the entry of an album that is gone", async () => {
      renderPage();
      await screen.findByRole("button", { name: owned.name });

      await backThenForward(true);
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(albumView()).not.toBeInTheDocument();
      expect(screen.getByText("That album is not available: it was deleted, or you are not a member.")).toBeInTheDocument();
      await settleHistory();
    });
  });

  it("removes an item from the album and refreshes the counts", async () => {
    renderPage();
    await openAlbum(owned);
    await openCell();

    await act(() => gallery.props!.onRemoveFromAlbum!(makeItem("m1", "u-bob")));
    expect(mockApi.removeFromAlbum).toHaveBeenCalledWith(owned.id, { mediaIds: ["m1"] });
    await waitFor(() => expect(mockApi.listAlbums).toHaveBeenCalledTimes(2));
  });

  it("rejects to keep the item when removing fails, and shows why after the album closes", async () => {
    mockApi.removeFromAlbum.mockRejectedValue(new ApiError("POST /albums/a2/media/remove failed: 403", 403));
    renderPage();
    await openAlbum(shared);
    await openCell();

    await act(() => expect(gallery.props!.onRemoveFromAlbum!(makeItem("m1", "u-me"))).rejects.toThrow());
    act(() => gallery.props!.onClose(CELL));
    await backToAlbums();
    expect(
      await screen.findByText('Could not remove "m1.jpg" from the album: only the album owner can do that')
    ).toBeInTheDocument();
  });

  it("renames an album the caller owns", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: `Rename ${owned.name}` }));
    const input = screen.getByRole("textbox", { name: "Album name" });
    expect(input).toHaveValue(owned.name);
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();

    mockApi.listAlbums.mockResolvedValue([{ ...owned, name: "Iceland 2026" }, shared]);
    await userEvent.clear(input);
    await userEvent.type(input, "Iceland 2026{Enter}");

    expect(mockApi.renameAlbum).toHaveBeenCalledWith(owned.id, "Iceland 2026");
    expect(await screen.findByRole("button", { name: "Iceland 2026" })).toBeInTheDocument();
    await waitFor(() => expect(mockApi.listAlbums).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
  });

  it("does not call the API when a rename is cancelled or unchanged", async () => {
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: `Rename ${owned.name}` }));
    await userEvent.type(screen.getByRole("textbox", { name: "Album name" }), "x{Escape}");
    expect(screen.queryByRole("textbox", { name: "Album name" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: `Rename ${owned.name}` }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockApi.renameAlbum).not.toHaveBeenCalled();
  });

  it("deletes an album after a confirm that says media are kept", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderPage();
    const del = await screen.findByRole("button", { name: `Delete ${owned.name}` });

    await userEvent.click(del);
    expect(mockApi.deleteAlbum).not.toHaveBeenCalled();
    expect(confirmSpy.mock.calls[0][0]).toContain("Media are not deleted");

    mockApi.listAlbums.mockResolvedValue([shared]);
    await userEvent.click(del);
    expect(mockApi.deleteAlbum).toHaveBeenCalledWith(owned.id);
    await waitFor(() => expect(screen.queryByRole("button", { name: owned.name })).not.toBeInTheDocument());
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
  });

  it.each([
    [403, "Could not delete album: only the album owner can do that"],
    [404, "Could not delete album: the album no longer exists, or you are no longer a member"],
    [500, "Could not delete album"],
  ])("shows why deleting failed (%i)", async (status, message) => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.deleteAlbum.mockRejectedValue(new ApiError(`DELETE /albums/a1 failed: ${status}`, status));
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: `Delete ${owned.name}` }));
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  describe("members dialog", () => {
    it("lets the owner add a user who is not a member yet", async () => {
      renderPage();
      const dialog = await openMembers(owned);

      const list = await within(dialog).findByRole("list", { name: "Members" });
      // The owner is listed first.
      expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
        "Me (you)Owner",
        "BobRemove",
      ]);
      expect(mockApi.listAlbumMembers).toHaveBeenCalledWith(owned.id);

      const users = await within(dialog).findByRole("list", { name: "Users to add" });
      // Existing members (Me, Bob) are left out; a missing display name falls back to the email.
      expect(within(users).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
        "carol@example.testAdd",
        "DaveAdd",
      ]);
      // A short list needs no search field.
      expect(within(dialog).queryByRole("searchbox")).not.toBeInTheDocument();

      mockApi.listAlbumMembers.mockResolvedValue([
        ...ownedMembers,
        { user_id: "u-carol", display_name: null, email: "carol@example.test", is_owner: false, added_at: "2025-05-05T00:00:00Z" },
      ]);
      await userEvent.click(within(users).getByRole("button", { name: "Add carol@example.test" }));

      expect(mockApi.addAlbumMember).toHaveBeenCalledWith(owned.id, "u-carol");
      await waitFor(() =>
        expect(within(users).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["DaveAdd"])
      );
      expect(within(list).getByText("carol@example.test")).toBeInTheDocument();
      // Counts on the card are refreshed.
      expect(mockApi.listAlbums).toHaveBeenCalledTimes(2);
    });

    it("says so when everyone is already a member", async () => {
      mockApi.listUsers.mockResolvedValue(directory.slice(0, 2));
      renderPage();
      const dialog = await openMembers(owned);
      expect(await within(dialog).findByText("Everyone in the user list is already a member.")).toBeInTheDocument();
      expect(within(dialog).queryByRole("list", { name: "Users to add" })).not.toBeInTheDocument();
    });

    it("searches a long user list by name or email", async () => {
      mockApi.listUsers.mockResolvedValue([
        ...directory,
        ...Array.from({ length: 8 }, (_, i) => ({ id: `u-${i}`, display_name: `User ${i}`, email: `user${i}@example.test` })),
        { id: "u-balazs", display_name: "Balázs", email: "b@example.test" },
      ]);
      renderPage();
      const dialog = await openMembers(owned);
      const search = await within(dialog).findByRole("searchbox", { name: "Search users" });
      const names = () =>
        within(dialog)
          .queryAllByRole("button", { name: /^Add / })
          .map((b) => b.getAttribute("aria-label"));

      // Accents are ignored, and the email is searched too.
      await userEvent.type(search, "balazs");
      expect(names()).toEqual(["Add Balázs"]);
      await userEvent.clear(search);
      await userEvent.type(search, "carol@");
      expect(names()).toEqual(["Add carol@example.test"]);
      // Enter does not add anyone.
      await userEvent.type(search, "{Enter}");
      expect(mockApi.addAlbumMember).not.toHaveBeenCalled();

      await userEvent.type(search, "nobody");
      expect(within(dialog).getByText("No matching users.")).toBeInTheDocument();
      await userEvent.click(within(dialog).getByRole("button", { name: "Clear search" }));
      expect(names()).toHaveLength(11);
    });

    it("shows why adding a member failed", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.addAlbumMember.mockRejectedValue(new ApiError("POST /albums/a1/members failed: 404", 404));
      renderPage();
      const dialog = await openMembers(owned);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Add Dave" }));

      expect(
        await within(dialog).findByText(
          "Could not add member: the user is not available, or the album no longer exists"
        )
      ).toBeInTheDocument();
    });

    it("lets the owner remove a member after a confirm", async () => {
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
      renderPage();
      const dialog = await openMembers(owned);
      const remove = await within(dialog).findByRole("button", { name: "Remove Bob" });
      // The owner's own row has no remove button.
      expect(within(dialog).queryByRole("button", { name: "Remove Me" })).not.toBeInTheDocument();

      await userEvent.click(remove);
      expect(mockApi.removeAlbumMember).not.toHaveBeenCalled();
      expect(confirmSpy.mock.calls[0][0]).toContain("Their items will be removed from the album");

      mockApi.listAlbumMembers.mockResolvedValue(ownedMembers.filter((m) => m.user_id !== "u-bob"));
      await userEvent.click(remove);
      expect(mockApi.removeAlbumMember).toHaveBeenCalledWith(owned.id, "u-bob");
      const list = within(dialog).getByRole("list", { name: "Members" });
      await waitFor(() => expect(within(list).queryByText("Bob")).not.toBeInTheDocument());
      // Bob can be added again.
      const users = within(dialog).getByRole("list", { name: "Users to add" });
      expect(within(users).getByRole("button", { name: "Add Bob" })).toBeInTheDocument();
      expect(mockApi.listAlbums).toHaveBeenCalledTimes(2);
    });

    it("gives a member a read-only list and a leave button, without the user list", async () => {
      renderPage();
      const dialog = await openMembers(shared);

      const list = await within(dialog).findByRole("list", { name: "Members" });
      expect(within(list).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["BobOwner", "Me (you)"]);
      expect(within(dialog).getByRole("button", { name: "Leave album" })).toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: /^Remove/ })).not.toBeInTheDocument();
      expect(within(dialog).queryByRole("list", { name: "Users to add" })).not.toBeInTheDocument();
      expect(mockApi.listUsers).not.toHaveBeenCalled();
    });

    it("has no leave button for the album owner", async () => {
      renderPage();
      const dialog = await openMembers(owned);
      await within(dialog).findByRole("list", { name: "Members" });
      expect(within(dialog).queryByRole("button", { name: "Leave album" })).not.toBeInTheDocument();
    });

    it("leaves after a confirm that counts the caller's own items, then closes and refreshes", async () => {
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
      mockApi.listMedia.mockResolvedValue([makeItem("m1", "u-me"), makeItem("m2", "u-me")]);
      renderPage();
      const dialog = await openMembers(shared);

      mockApi.listAlbums.mockResolvedValue([owned]);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Leave album" }));

      expect(mockApi.listMedia).toHaveBeenCalledWith({ album_id: shared.id, owner: "mine" });
      expect(confirmSpy).toHaveBeenCalledWith(
        'Leave "Family"? Your 2 items will be removed from the album, and you will lose access to it.'
      );
      expect(mockApi.removeAlbumMember).toHaveBeenCalledWith(shared.id, me.id);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(await screen.findByRole("button", { name: owned.name })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: shared.name })).not.toBeInTheDocument();
    });

    // listMedia pages through the whole album (client.test.ts); the count is what it resolves to.
    it.each([
      ["a thousand items", () => Promise.resolve(Array.from({ length: 1000 }, (_, i) => makeItem(`m${i}`, "u-me"))), "Your 1000 items will be removed"],
      ["no own items", () => Promise.resolve([]), "You will lose access to its items."],
      ["a failed count", () => Promise.reject(new Error("boom")), "Your items will be removed"],
    ])("words the leave confirm for %s", async (_name, items, text) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
      mockApi.listMedia.mockImplementation(items);
      renderPage();
      const dialog = await openMembers(shared);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Leave album" }));

      await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
      expect(confirmSpy.mock.calls[0][0]).toContain(text);
      // Cancelling keeps the membership and the dialog.
      expect(mockApi.removeAlbumMember).not.toHaveBeenCalled();
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Leave album" })).toBeEnabled());
    });

    it("does not ask to leave once the dialog was closed while counting", async () => {
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
      let resolveCount!: (items: MediaItem[]) => void;
      mockApi.listMedia.mockReturnValue(new Promise<MediaItem[]>((r) => (resolveCount = r)));
      renderPage();
      const dialog = await openMembers(shared);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Leave album" }));
      expect(mockApi.listMedia).toHaveBeenCalledWith({ album_id: shared.id, owner: "mine" });

      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await act(async () => resolveCount([makeItem("m1", "u-me")]));

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(mockApi.removeAlbumMember).not.toHaveBeenCalled();
    });

    it("does not ask to leave once another album's members were opened while counting", async () => {
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
      let resolveCount!: (items: MediaItem[]) => void;
      mockApi.listMedia.mockReturnValue(new Promise<MediaItem[]>((r) => (resolveCount = r)));
      renderPage();
      const dialog = await openMembers(shared);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Leave album" }));
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      const other = await openMembers(owned);
      await act(async () => resolveCount([]));

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(mockApi.removeAlbumMember).not.toHaveBeenCalled();
      expect(within(other).getByRole("heading", { name: `Members of "${owned.name}"` })).toBeInTheDocument();
    });

    it("keeps another album's members open when an earlier leave finishes", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      let finishLeave!: () => void;
      mockApi.removeAlbumMember.mockReturnValue(new Promise<void>((r) => (finishLeave = r)));
      renderPage();
      const dialog = await openMembers(shared);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Leave album" }));
      await waitFor(() => expect(mockApi.removeAlbumMember).toHaveBeenCalledWith(shared.id, me.id));
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      const other = await openMembers(owned);
      expect(screen.getByRole("article", { name: shared.name, hidden: true })).toBeInTheDocument();
      mockApi.listAlbums.mockResolvedValue([owned]);
      await act(async () => finishLeave());

      // The left album drops off the page (hidden behind the open dialog), and the
      // dialog the user opened since stays.
      await waitFor(() =>
        expect(screen.queryByRole("article", { name: shared.name, hidden: true })).not.toBeInTheDocument()
      );
      expect(mockApi.listAlbums).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("dialog")).toBe(other);
      expect(within(other).getByRole("heading", { name: `Members of "${owned.name}"` })).toBeInTheDocument();
    });

    it("keeps the dialog open with an error when leaving fails", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.removeAlbumMember.mockRejectedValue(new ApiError("DELETE /albums/a2/members/u-me failed: 404", 404));
      renderPage();
      const dialog = await openMembers(shared);
      await userEvent.click(await within(dialog).findByRole("button", { name: "Leave album" }));

      expect(
        await within(dialog).findByText(
          "Could not leave album: the album no longer exists, or you are no longer a member"
        )
      ).toBeInTheDocument();
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });

    it("shows why the members could not be loaded", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.listAlbumMembers.mockRejectedValue(new ApiError("GET /albums/a2/members failed: 404", 404));
      renderPage();
      const dialog = await openMembers(shared);
      expect(
        await within(dialog).findByText(
          "Could not load members: the album no longer exists, or you are no longer a member"
        )
      ).toBeInTheDocument();
    });
  });

  it("makes the card actions and the members dialog's rows finger-sized on touch", async () => {
    renderPage();
    await screen.findByRole("button", { name: owned.name });
    for (const name of [`Members of ${owned.name}`, `Rename ${owned.name}`, `Delete ${owned.name}`]) {
      expect(screen.getByRole("button", { name })).toHaveClass("touch:min-h-11", "touch:min-w-11");
    }
    expect(screen.getByRole("button", { name: "New album" })).toHaveClass("touch:min-h-11");

    const dialog = await openMembers(owned);
    expect(await within(dialog).findByRole("button", { name: "Remove Bob" })).toHaveClass("touch:min-h-11");
    expect(await within(dialog).findByRole("button", { name: "Add Dave" })).toHaveClass("touch:min-h-11");
  });
});
