import type { ComponentProps } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { AuthContext } from "@/components/auth/AuthContext";
import type * as Gallery from "@/components/MediaGalleryOverlay";
import type * as Grid from "@/components/grid/MediaGrid";
import { BACK_DEPTH_KEY, startHistory } from "@/lib/history";
import { currentRoute, viewUrls } from "@/lib/routes";
import { LibraryPage } from "@/pages/LibraryPage";
import type { Album, CurrentUser, MediaItem, Trip } from "@/types";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ApiError: actual.ApiError, api: { get: vi.fn(), listAlbums: vi.fn() } };
});

type GalleryProps = ComponentProps<typeof Gallery.MediaGalleryOverlay>;
type GridProps = ComponentProps<typeof Grid.MediaGrid>;

// The real grid needs layout, pages and tiles (MediaGrid.test.tsx); the page decides its params,
// and a cell opens its item (CELL: routes take UUIDs only). Its handle's calls are recorded.
const CELL = vi.hoisted(() => "3f2e1d0c-4b5a-4c69-8d7e-6f5a4b3c2d1e");
const grid = vi.hoisted(() => ({ props: null as GridProps | null, focusItem: vi.fn(), reload: vi.fn() }));
vi.mock("@/components/grid/MediaGrid", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return {
    MediaGrid: forwardRef<Grid.MediaGridHandle, GridProps>(function MediaGrid(props, ref) {
      grid.props = props;
      useImperativeHandle(ref, () => ({ focusItem: grid.focusItem, reload: grid.reload }), []);
      return (
        <div data-testid="grid">
          <button type="button" onClick={() => props.onOpen({ id: CELL } as MediaItem)}>
            Open the cell
          </button>
        </div>
      );
    }),
  };
});

// The real overlay needs Leaflet and media URLs. It owns a history entry showing its route on the
// item it was opened on, as the real one does, and reports that item when it closes.
const gallery = vi.hoisted(() => ({ props: null as GalleryProps | null }));
vi.mock("@/components/MediaGalleryOverlay", async () => {
  const { useCloseOnBack } = await import("@/lib/history");
  const { galleryRoute, routeUrl } = await import("@/lib/routes");
  return {
    MediaGalleryOverlay: (props: GalleryProps) => {
      gallery.props = props;
      const { route } = props;
      const url = route ? routeUrl(galleryRoute(route.tab, route.collectionId, props.initialItemId ?? null)) : null;
      useCloseOnBack(() => props.onClose(props.initialItemId ?? null), true, url);
      return <div data-testid="gallery" />;
    },
  };
});

const mockApi = vi.mocked(api);

const me: CurrentUser = { id: "u-me", email: "me@example.test", display_name: "Me", role: "user" };
const trip: Trip = {
  id: "t1",
  name: "Iceland 2024",
  start_date: "2024-07-01",
  end_date: "2024-07-14",
  media_count: 42,
  cover_key: null,
  user_edited: false,
};
const album: Album = {
  id: "a1",
  name: "Family",
  owner_id: "u-bob",
  owner_name: "Bob",
  is_owner: false,
  member_count: 2,
  media_count: 3,
  start_date: null,
  end_date: null,
  created_at: "2025-01-01T00:00:00Z",
  last_added_at: null,
};
const ITEM = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";

const here = () => window.location.pathname + window.location.search;
const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] ?? 0;

// The browser's back (-1) or forward (1) button: resolves once the popstate has been handled.
async function traverse(delta: number) {
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    window.history.go(delta);
    await popped;
  });
}

// Lets a traversal the history module started land.
async function settleHistory() {
  await act(async () => {
    for (let round = 0; round < 12; round++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function renderPage() {
  return render(
    <AuthContext.Provider value={me}>
      <LibraryPage />
    </AuthContext.Provider>
  );
}

// The app opened at this URL: App's startHistory puts the page's entry under the gallery's.
function openLink(url: string) {
  window.history.replaceState(null, "", url);
  startHistory(viewUrls(currentRoute()), "/library");
}

async function openCell() {
  await userEvent.click(screen.getByRole("button", { name: "Open the cell" }));
  expect(screen.getByTestId("gallery")).toBeInTheDocument();
}

describe("LibraryPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    grid.props = null;
    gallery.props = null;
    window.history.replaceState(null, "", "/library");
    mockApi.get.mockResolvedValue([trip]);
    mockApi.listAlbums.mockResolvedValue([album]);
  });

  afterEach(async () => {
    cleanup();
    await settleHistory();
    vi.restoreAllMocks();
  });

  it("shows everything the caller can read in a grid, under the Map's filters", async () => {
    renderPage();
    expect(screen.getByRole("heading", { name: "Library" })).toBeInTheDocument();
    expect(grid.props).toMatchObject({ params: {}, label: "Library", covered: false });
    expect(grid.props!.emptyText).toBe("No media yet. Upload some to get started.");
    expect(mockApi.get).toHaveBeenCalledWith("/trips");
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(1);

    // The filter panel lists the caller's trips and albums.
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    expect(await screen.findByRole("checkbox", { name: "Iceland 2024" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /^Family/ })).toBeInTheDocument();
  });

  it("narrows the grid with the filters", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /^Family/ }));
    expect(grid.props!.params).toEqual({ album_id: ["a1"] });
    expect(grid.props!.emptyText).toBe("No items match the filters.");
    expect(screen.getByRole("button", { name: /Filters/ })).toHaveTextContent("1");

    await userEvent.click(screen.getByRole("checkbox", { name: "video" }));
    expect(grid.props!.params).toEqual({ album_id: ["a1"], media_type: ["video"] });
  });

  it("opens the gallery over the grid on a cell, listing what the grid lists, in the URL on its item", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Iceland 2024" }));
    await openCell();
    expect(gallery.props).toMatchObject({
      title: "Library",
      params: { trip_id: ["t1"] },
      route: { tab: "library", collectionId: null },
      initialItemId: CELL,
    });
    expect(grid.props!.covered).toBe(true);
    await settleHistory();
    expect(here()).toBe(`/library?item=${CELL}`);
    expect(depth()).toBe(1);

    // Closing it shows the grid on the gallery's last item.
    act(() => gallery.props!.onClose("m9"));
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(grid.focusItem).toHaveBeenCalledWith("m9");
    expect(grid.props!.covered).toBe(false);
    await settleHistory();
    expect(here()).toBe("/library");
  });

  it("names no item to show when the gallery closed emptied", async () => {
    renderPage();
    await openCell();
    act(() => gallery.props!.onClose(null));
    expect(grid.focusItem).not.toHaveBeenCalled();
  });

  it("loads the grid again when the gallery drops an item or changes a time", async () => {
    renderPage();
    await openCell();
    act(() => gallery.props!.onItemDropped!());
    expect(grid.reload).toHaveBeenCalledTimes(1);
    act(() => gallery.props!.onTimesChanged!({ tripId: null, itemId: CELL }));
    expect(grid.reload).toHaveBeenCalledTimes(2);
  });

  // Trip detection gave the ticked auto trip a new ID: the grid and the gallery follow it.
  it("moves a ticked trip to its successor after a time change, the grid and the gallery with it", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Iceland 2024" }));
    await openCell();
    expect(gallery.props!.params).toEqual({ trip_id: ["t1"] });
    const successor = { ...trip, id: "t1-new" };
    mockApi.get.mockResolvedValue([successor]);
    await act(async () => gallery.props!.onTimesChanged!({ tripId: "t1-new", itemId: CELL }));
    await act(async () => {});
    expect(grid.props!.params).toEqual({ trip_id: ["t1-new"] });
    expect(gallery.props!.params).toEqual({ trip_id: ["t1-new"] });
    expect(mockApi.get).toHaveBeenLastCalledWith("/trips");
  });

  it("keeps the filters when the trips cannot be loaded again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Iceland 2024" }));
    await openCell();
    mockApi.get.mockRejectedValue(new Error("offline"));
    await act(async () => gallery.props!.onTimesChanged!({ tripId: "t1-new", itemId: CELL }));
    await act(async () => {});
    expect(grid.props!.params).toEqual({ trip_id: ["t1"] });
    expect(grid.reload).toHaveBeenCalledTimes(1);
  });

  it("closes the gallery on back, showing its item in the grid", async () => {
    renderPage();
    await openCell();
    await settleHistory();
    await traverse(-1);
    await settleHistory();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(grid.focusItem).toHaveBeenCalledWith(CELL);
    expect(here()).toBe("/library");
  });

  it("opens the gallery from its link over the whole library, on the link's item", async () => {
    openLink(`/library?item=${ITEM}`);
    renderPage();
    expect(gallery.props).toMatchObject({ params: {}, route: { tab: "library", collectionId: null }, initialItemId: ITEM });
    expect(grid.props).toMatchObject({ params: {}, covered: true });
    await settleHistory();
    expect(depth()).toBe(1);
    expect(here()).toBe(`/library?item=${ITEM}`);

    await traverse(-1);
    await settleHistory();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(here()).toBe("/library");
  });

  it("opens the gallery again under the filters set now when forward lands on its entry", async () => {
    renderPage();
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /^Family/ }));
    await openCell();
    await settleHistory();
    await traverse(-1);
    await settleHistory();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();

    await traverse(1);
    await settleHistory();
    expect(screen.getByTestId("gallery")).toBeInTheDocument();
    expect(gallery.props).toMatchObject({ params: { album_id: ["a1"] }, initialItemId: CELL });
    expect(depth()).toBe(1);
  });

  it("keeps working when the filter panel's lists cannot be loaded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.get.mockRejectedValue(new Error("offline"));
    mockApi.listAlbums.mockRejectedValue(new Error("offline"));
    renderPage();
    await act(async () => {});
    expect(grid.props!.params).toEqual({});
    await userEvent.click(screen.getByRole("button", { name: /Filters/ }));
    expect(screen.getByRole("checkbox", { name: "video" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: /^Family/ })).not.toBeInTheDocument();
  });
});
