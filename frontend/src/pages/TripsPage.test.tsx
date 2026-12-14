import type { ComponentProps } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api, ApiError } from "../api/client";
import { BACK_DEPTH_KEY, startHistory } from "@/lib/history";
import { readLastViewed, writeLastViewed } from "@/lib/lastViewed";
import { currentRoute, viewUrls } from "@/lib/routes";
import { TripsPage } from "./TripsPage";
import { AuthContext } from "@/components/auth/AuthContext";
import type * as Gallery from "@/components/MediaGalleryOverlay";
import type * as Grid from "@/components/grid/MediaGrid";
import type * as SlideshowViewModule from "@/components/slideshow/SlideshowView";
import { FOLLOWUP_FAILED_SHIFT, SHIFT_OUTCOME_UNKNOWN } from "@/lib/timeEdit";
import type { Album, CurrentUser, MediaItem, SavedSlideshow, Trip } from "../types";

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api/client")>();
  return {
    ApiError: actual.ApiError,
    api: {
      get: vi.fn(),
      patch: vi.fn(),
      listAlbums: vi.fn(),
      createAlbum: vi.fn(),
      addToAlbum: vi.fn(),
      // The real Checks view.
      checks: vi.fn(),
      checksAgreement: vi.fn(),
      // The real shift dialog.
      listMedia: vi.fn(),
      shiftTimes: vi.fn(),
      createSlideshow: vi.fn(),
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
        <div data-testid="grid" data-params={JSON.stringify(props.params)} data-covered={String(!!props.covered)}>
          <button type="button" onClick={() => props.onOpen({ id: CELL } as MediaItem)}>
            Open m1
          </button>
        </div>
      );
    }),
  };
});

// The real overlay needs Leaflet and media URLs; the page only decides its props. With ownsEntry
// set, it holds a history entry showing its route, as the real one does (on the item it was opened
// on, which it reports when it closes), and openNested opens a view without a URL over it (the
// evidence view).
const gallery = vi.hoisted(() => ({
  props: null as GalleryProps | null,
  ownsEntry: false,
  openNested: null as (() => void) | null,
}));
vi.mock("@/components/MediaGalleryOverlay", async () => {
  const { useState } = await import("react");
  const { useCloseOnBack } = await import("@/lib/history");
  const { galleryRoute, routeUrl } = await import("@/lib/routes");
  return {
    MediaGalleryOverlay: (props: GalleryProps) => {
      gallery.props = props;
      const [nested, setNested] = useState(false);
      gallery.openNested = () => setNested(true);
      const { route } = props;
      const url = route ? routeUrl(galleryRoute(route.tab, route.collectionId, props.initialItemId ?? null)) : null;
      useCloseOnBack(() => props.onClose(props.initialItemId ?? null), gallery.ownsEntry, url);
      useCloseOnBack(() => setNested(false), nested);
      return (
        <div
          data-testid="gallery"
          data-title={props.title}
          data-params={JSON.stringify(props.params)}
          data-nested={String(nested)}
        />
      );
    },
  };
});

// The real view loads the slideshow and hosts the editor; the page only decides its props. It holds
// a history entry and takes the focus, as the real one does.
type SlideshowViewProps = ComponentProps<typeof SlideshowViewModule.SlideshowView>;
const slideshowView = vi.hoisted(() => ({ props: null as SlideshowViewProps | null }));
vi.mock("@/components/slideshow/SlideshowView", async () => {
  const { useEffect, useRef } = await import("react");
  const { useCloseOnBack } = await import("@/lib/history");
  return {
    SlideshowView: (props: SlideshowViewProps) => {
      slideshowView.props = props;
      useCloseOnBack(props.onClose, true, props.url);
      const ref = useRef<HTMLDivElement>(null);
      useEffect(() => ref.current?.focus(), []);
      return <div ref={ref} tabIndex={-1} data-testid="slideshow" />;
    },
  };
});

const mockApi = api as unknown as Record<
  | "get"
  | "patch"
  | "listAlbums"
  | "createAlbum"
  | "addToAlbum"
  | "checks"
  | "listMedia"
  | "shiftTimes"
  | "createSlideshow",
  ReturnType<typeof vi.fn>
>;

const sampleTrips: Trip[] = [
  {
    id: "t1",
    name: "Iceland 2024",
    start_date: "2024-07-01",
    end_date: "2024-07-14",
    media_count: 42,
    cover_key: null,
    user_edited: false,
  },
  {
    id: "t2",
    name: "Tokyo Winter",
    start_date: "2024-12-20",
    end_date: null,
    media_count: 5,
    cover_key: null,
    user_edited: false,
  },
];

function makeAlbum(overrides: Partial<Album>): Album {
  return {
    id: "a1",
    name: "Family",
    owner_id: "u-me",
    owner_name: "Me",
    is_owner: true,
    member_count: 2,
    media_count: 3,
    start_date: null,
    end_date: null,
    created_at: "2026-01-01T00:00:00Z",
    last_added_at: null,
    ...overrides,
  };
}

const family = makeAlbum({ id: "a1", name: "Family" });

const me: CurrentUser = { id: "u-me", email: "me@example.test", display_name: "Me", role: "user" };

// jsdom has no scrollIntoView.
const scrollIntoView = vi.fn();

function renderPage() {
  return render(
    <AuthContext.Provider value={me}>
      <TripsPage />
    </AuthContext.Provider>
  );
}

function card(name: string): HTMLElement {
  return screen.getByRole("article", { name });
}

// The trip's grid view, full screen over the list.
const tripView = (name?: string) => screen.queryByRole("dialog", name === undefined ? undefined : { name });

// A card opens its trip's grid.
async function openTrip(name: string) {
  await userEvent.click(within(await screen.findByRole("article", { name })).getByText(name));
  expect(tripView(name)).toBeInTheDocument();
}

// A cell of the grid opens the gallery over it.
async function openCell() {
  await userEvent.click(screen.getByRole("button", { name: "Open m1" }));
  expect(screen.getByTestId("gallery")).toBeInTheDocument();
}

// The app opened at this URL: App's startHistory puts the page's entry under the views' entries.
function openLink(url: string) {
  window.history.replaceState(null, "", url);
  startHistory(viewUrls(currentRoute()), "/trips");
}

async function backToTrips() {
  await userEvent.click(screen.getByRole("button", { name: "Back to trips" }));
  expect(tripView()).not.toBeInTheDocument();
}

function storageUnavailable() {
  vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
    throw new DOMException("The operation is insecure.", "SecurityError");
  });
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

function deferredTrips() {
  let resolve!: (trips: Trip[]) => void;
  const promise = new Promise<Trip[]>((r) => (resolve = r));
  return { promise, resolve };
}

// Cards render in API order: Iceland 2024 first.
async function openPickerForIceland() {
  await screen.findByText("Iceland 2024");
  await userEvent.click(screen.getAllByRole("button", { name: "Add to album…" })[0]);
  const dialog = await screen.findByRole("dialog", { name: 'Add "Iceland 2024" to an album' });
  await within(dialog).findByRole("radio", { name: "New album" });
  return dialog;
}

// The "Make a slideshow…" picker of a card, Iceland 2024's by default (the first card).
async function openSlideshowPicker(index = 0) {
  await screen.findByText("Iceland 2024");
  await userEvent.click(screen.getAllByRole("button", { name: "Make a slideshow…" })[index]);
  const dialog = await screen.findByRole("dialog", { name: "Make a slideshow" });
  await within(dialog).findByRole("radio", { name: "New album" });
  return dialog;
}

// The slideshow the server makes of a trip in an album.
const madeShow = (albumId: string, name: string) => ({ id: "s1", album_id: albumId, name }) as SavedSlideshow;

describe("TripsPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    slideshowView.props = null;
    gallery.props = null;
    gallery.ownsEntry = false;
    gallery.openNested = null;
    grid.props = null;
    window.history.replaceState(null, "", "/trips");
    window.sessionStorage.clear();
    Element.prototype.scrollIntoView = scrollIntoView;
    mockApi.get.mockResolvedValue(sampleTrips);
    mockApi.patch.mockResolvedValue({});
    mockApi.listAlbums.mockResolvedValue([family]);
    mockApi.createAlbum.mockResolvedValue(makeAlbum({ id: "a-new", name: "Iceland 2024" }));
    mockApi.addToAlbum.mockResolvedValue({ added: 42 });
    mockApi.createSlideshow.mockImplementation((albumId: string, input: { name: string }) =>
      Promise.resolve(madeShow(albumId, input.name))
    );
  });

  afterEach(async () => {
    // The grid view's history entry, and any traversal its closing starts, settle before the next test.
    cleanup();
    await settleHistory();
    vi.restoreAllMocks();
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it("displays trip names after API data loads", async () => {
    renderPage();
    expect(await screen.findByText("Iceland 2024")).toBeInTheDocument();
    expect(screen.getByText("Tokyo Winter")).toBeInTheDocument();
  });

  it("clicking Edit activates edit mode for that trip", async () => {
    renderPage();
    await screen.findByText("Iceland 2024");

    const editButtons = screen.getAllByRole("button", { name: "Edit" });
    await userEvent.click(editButtons[0]);

    const input = screen.getByDisplayValue("Iceland 2024");
    expect(input).toBeInTheDocument();
  });

  it("opens a trip's grid from its card, and a cell opens the gallery over it on that item", async () => {
    renderPage();
    await openTrip("Tokyo Winter");
    const view = tripView("Tokyo Winter")!;
    expect(within(view).getByRole("heading", { name: "Tokyo Winter" })).toBeInTheDocument();
    expect(within(view).getByText("5 items")).toBeInTheDocument();
    expect(grid.props).toMatchObject({ params: { trip_id: "t2" }, label: "Tokyo Winter", covered: false });
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    // The back button is finger-sized.
    expect(within(view).getByRole("button", { name: "Back to trips" })).toHaveClass("touch:h-11", "touch:w-11");

    await openCell();
    const el = screen.getByTestId("gallery");
    expect(el).toHaveAttribute("data-title", "Tokyo Winter");
    expect(JSON.parse(el.getAttribute("data-params")!)).toEqual({ trip_id: "t2" });
    // In the URL, on the cell's item; the grid under it leaves the keys to it.
    expect(gallery.props!.route).toEqual({ tab: "trips", collectionId: "t2" });
    expect(gallery.props!.initialItemId).toBe(CELL);
    expect(grid.props!.covered).toBe(true);

    // Closing the gallery shows the grid where it was, on the gallery's last item.
    act(() => gallery.props!.onClose("m7"));
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(tripView("Tokyo Winter")).toBeInTheDocument();
    expect(grid.focusItem).toHaveBeenCalledWith("m7");
    expect(grid.props!.covered).toBe(false);

    // A gallery that closed because it was emptied names no item.
    await openCell();
    grid.focusItem.mockClear();
    act(() => gallery.props!.onClose(null));
    expect(grid.focusItem).not.toHaveBeenCalled();

    await backToTrips();
    expect(screen.queryByTestId("grid")).not.toBeInTheDocument();
  });

  it("closes the grid on Escape, but not while the gallery is over it", async () => {
    renderPage();
    await openTrip("Tokyo Winter");
    await openCell();
    await userEvent.keyboard("{Escape}");
    expect(tripView("Tokyo Winter")).toBeInTheDocument();

    act(() => gallery.props!.onClose(CELL));
    await userEvent.keyboard("{Escape}");
    expect(tripView()).not.toBeInTheDocument();
  });

  it("loads the grid again when the gallery drops an item, and the trips when it deletes one", async () => {
    renderPage();
    await openTrip("Iceland 2024");
    await openCell();
    expect(mockApi.get).toHaveBeenCalledTimes(1);

    act(() => gallery.props!.onItemDropped!());
    expect(grid.reload).toHaveBeenCalledTimes(1);
    await act(async () => gallery.props!.onMediaDeleted!());
    expect(mockApi.get).toHaveBeenCalledTimes(2);
  });

  describe("last viewed trip", () => {
    it("marks the trip whose grid closed last and scrolls it into view", async () => {
      renderPage();
      await openTrip("Tokyo Winter");
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      // Not while a gallery over the grid closes: the list is not in sight yet.
      await openCell();
      act(() => gallery.props!.onClose(CELL));
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      expect(scrollIntoView).not.toHaveBeenCalled();

      await backToTrips();
      expect(screen.getByRole("article", { current: true })).toBe(card("Tokyo Winter"));
      expect(card("Tokyo Winter")).toHaveClass("ring-2", "ring-primary");
      expect(card("Iceland 2024")).not.toHaveClass("ring-2");
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      expect(scrollIntoView.mock.contexts[0]).toBe(card("Tokyo Winter"));

      await openTrip("Iceland 2024");
      await backToTrips();
      expect(screen.getByRole("article", { current: true })).toBe(card("Iceland 2024"));
      expect(scrollIntoView.mock.contexts[1]).toBe(card("Iceland 2024"));
    });

    // A tab switch unmounts the page, and a reload mounts it again too.
    it("keeps the mark when the page mounts again", async () => {
      const { unmount } = renderPage();
      await openTrip("Tokyo Winter");
      await backToTrips();
      unmount();
      scrollIntoView.mockClear();

      renderPage();
      await screen.findByText("Tokyo Winter");
      expect(screen.getByRole("article", { current: true })).toBe(card("Tokyo Winter"));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(card("Tokyo Winter"));
    });

    it("marks a trip whose ID is gone from the list on no card", async () => {
      writeLastViewed(me.id, "trips", "t-regrouped");
      renderPage();
      await screen.findByText("Tokyo Winter");
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it("marks the trip only until the page unmounts when storage is unavailable", async () => {
      storageUnavailable();
      const { unmount } = renderPage();
      await openTrip("Tokyo Winter");
      await backToTrips();
      expect(screen.getByRole("article", { current: true })).toBe(card("Tokyo Winter"));
      unmount();

      renderPage();
      await screen.findByText("Tokyo Winter");
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
    });
  });

  describe("grid and gallery from the URL", () => {
    const TRIP = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
    const ITEM = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
    const named: Trip = { ...sampleTrips[0], id: TRIP, name: "Named trip", user_edited: true };
    const here = () => window.location.pathname + window.location.search;
    const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] ?? 0;

    it("opens the grid at once from the trip's link, and names it once the list is in", async () => {
      let resolve!: (trips: Trip[]) => void;
      mockApi.get.mockReturnValue(new Promise((r) => (resolve = r)));
      openLink(`/trips/${TRIP}`);
      renderPage();

      expect(grid.props!.params).toEqual({ trip_id: TRIP, order: "asc" });
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(tripView("Trip")).toBeInTheDocument();

      await act(async () => resolve([...sampleTrips, named]));
      const view = tripView("Named trip")!;
      expect(within(view).getByText("42 items")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("opens the grid and the gallery over it at once from an item's link, and names them once the list is in", async () => {
      let resolve!: (trips: Trip[]) => void;
      mockApi.get.mockReturnValue(new Promise((r) => (resolve = r)));
      openLink(`/trips/${TRIP}?item=${ITEM}`);
      renderPage();

      expect(grid.props!.params).toEqual({ trip_id: TRIP, order: "asc" });
      expect(grid.props!.covered).toBe(true);
      const el = screen.getByTestId("gallery");
      expect(el).toHaveAttribute("data-title", "");
      expect(JSON.parse(el.getAttribute("data-params")!)).toEqual({ trip_id: TRIP });
      expect(gallery.props!.route).toEqual({ tab: "trips", collectionId: TRIP });
      expect(gallery.props!.initialItemId).toBe(ITEM);

      await act(async () => resolve([...sampleTrips, named]));
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", "Named trip");
      expect(tripView("Named trip")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("closes both and says why when the trip is not in the caller's list", async () => {
      openLink(`/trips/${TRIP}?item=${ITEM}`);
      renderPage();
      expect(screen.getByTestId("gallery")).toBeInTheDocument();

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "That trip is not available. Trips you have not edited get new links after each upload or time change."
      );
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(tripView()).not.toBeInTheDocument();
      expect(screen.getByText("Iceland 2024")).toBeInTheDocument();
      expect(screen.queryByRole("article", { current: true })).not.toBeInTheDocument();
      expect(readLastViewed(me.id, "trips")).toBeNull();
    });

    it("scrolls to the last viewed trip only once the grid closes, and then marks its own", async () => {
      writeLastViewed(me.id, "trips", "t2");
      mockApi.get.mockResolvedValue([...sampleTrips, named]);
      openLink(`/trips/${TRIP}?item=${ITEM}`);
      renderPage();
      await screen.findByText("Named trip", { selector: "article h2" });
      expect(screen.getByRole("article", { current: true })).toBe(card("Tokyo Winter"));
      expect(scrollIntoView).not.toHaveBeenCalled();

      act(() => gallery.props!.onClose(ITEM));
      expect(scrollIntoView).not.toHaveBeenCalled();
      await backToTrips();
      expect(screen.getByRole("article", { current: true })).toBe(card("Named trip"));
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(card("Named trip"));
      expect(readLastViewed(me.id, "trips")).toBe(TRIP);
    });

    it("stays open, without a name, when the list cannot be loaded", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.get.mockRejectedValue(new Error("offline"));
      openLink(`/trips/${TRIP}`);
      renderPage();
      await act(async () => {});
      expect(tripView("Trip")).toBeInTheDocument();
      expect(grid.props!.params).toEqual({ trip_id: TRIP, order: "asc" });
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    });

    // Each view owns its entry: the grid's showing the trip, the gallery's its item.
    it("closes the gallery to the grid on back, on the gallery's item, then the grid to the list", async () => {
      gallery.ownsEntry = true;
      mockApi.get.mockResolvedValue([...sampleTrips, named]);
      openLink(`/trips/${TRIP}?item=${ITEM}`);
      renderPage();
      await screen.findByText("Named trip", { selector: "article h2" });
      await settleHistory();
      expect(depth()).toBe(2);
      expect(here()).toBe(`/trips/${TRIP}?item=${ITEM}`);

      await traverse(-1);
      await settleHistory();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(tripView("Named trip")).toBeInTheDocument();
      expect(grid.focusItem).toHaveBeenCalledWith(ITEM);
      expect(here()).toBe(`/trips/${TRIP}`);

      await traverse(-1);
      await settleHistory();
      expect(tripView()).not.toBeInTheDocument();
      expect(here()).toBe("/trips");
      expect(screen.getByRole("article", { current: true })).toBe(card("Named trip"));
    });

    // The entries left behind by back. The mocked gallery owns no entry unless told to, and the
    // history module leaves an entry nobody takes over again afterwards; the real views take them
    // over (history.test.tsx).
    async function backThenForward(to: string, steps: number) {
      window.history.pushState({ [BACK_DEPTH_KEY]: 1 }, "", `/trips/${TRIP}`);
      if (to.includes("?")) window.history.pushState({ [BACK_DEPTH_KEY]: 2 }, "", to);
      await traverse(-steps);
      expect(tripView()).not.toBeInTheDocument();
      await traverse(steps);
    }

    it("opens the grid again when forward lands on its entry", async () => {
      mockApi.get.mockResolvedValue([...sampleTrips, named]);
      renderPage();
      await screen.findByText("Named trip");

      await backThenForward(`/trips/${TRIP}`, 1);
      expect(tripView("Named trip")).toBeInTheDocument();
      expect(grid.props!.params).toEqual({ trip_id: TRIP, order: "asc" });
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      await settleHistory();
    });

    it("opens the grid and the gallery on its item when forward lands on the gallery's entry", async () => {
      mockApi.get.mockResolvedValue([...sampleTrips, named]);
      renderPage();
      await screen.findByText("Named trip");

      await backThenForward(`/trips/${TRIP}?item=${ITEM}`, 2);
      expect(tripView("Named trip")).toBeInTheDocument();
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", "Named trip");
      expect(gallery.props!.route).toEqual({ tab: "trips", collectionId: TRIP });
      expect(gallery.props!.initialItemId).toBe(ITEM);
      await settleHistory();
    });

    it("opens the gallery over the open grid when forward lands on its entry", async () => {
      gallery.ownsEntry = true;
      mockApi.get.mockResolvedValue([...sampleTrips, named]);
      renderPage();
      await openTrip("Named trip");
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
      expect(tripView("Named trip")).toBeInTheDocument();
      expect(depth()).toBe(2);
    });

    it("says why when forward lands on the entry of a trip that is gone", async () => {
      renderPage();
      await screen.findByText("Iceland 2024");

      await backThenForward(`/trips/${TRIP}?item=${ITEM}`, 2);
      expect(tripView()).not.toBeInTheDocument();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("That trip is not available.");
      await settleHistory();
    });
  });

  it("opens the album picker for a trip without opening its gallery", async () => {
    renderPage();
    const dialog = await openPickerForIceland();

    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    expect(mockApi.listAlbums).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("textbox", { name: "New album name" })).toHaveValue("Iceland 2024");
    // Clicks inside the dialog must not reach the card either.
    await userEvent.click(await within(dialog).findByRole("radio", { name: "Family" }));
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
  });

  it("adds the trip to the chosen album and reports the count", async () => {
    renderPage();
    const dialog = await openPickerForIceland();

    await userEvent.click(await within(dialog).findByRole("radio", { name: "Family" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    expect(mockApi.addToAlbum).toHaveBeenCalledWith("a1", { tripId: "t1" });
    expect(mockApi.createAlbum).not.toHaveBeenCalled();
    expect(await screen.findByRole("status")).toHaveTextContent('Added 42 items to "Family"');
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
  });

  it("creates an album named after the trip and adds the trip to it", async () => {
    mockApi.listAlbums.mockResolvedValue([]);
    mockApi.addToAlbum.mockResolvedValue({ added: 1 });
    renderPage();
    const dialog = await openPickerForIceland();

    await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    expect(mockApi.createAlbum).toHaveBeenCalledWith("Iceland 2024");
    expect(mockApi.addToAlbum).toHaveBeenCalledWith("a-new", { tripId: "t1" });
    expect(await screen.findByRole("status")).toHaveTextContent('Added 1 item to "Iceland 2024"');
  });

  it("says so when the album already had everything", async () => {
    mockApi.addToAlbum.mockResolvedValue({ added: 0 });
    renderPage();
    const dialog = await openPickerForIceland();

    await userEvent.click(await within(dialog).findByRole("radio", { name: "Family" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      'Added 0 items to "Family": everything in the trip is already in it'
    );
  });

  it.each([
    {
      name: "a missing album or trip",
      err: new ApiError("POST /albums/a1/media failed: 404", 404),
      want: 'Could not add "Iceland 2024" to "Family": the album or the trip is no longer available',
    },
    {
      name: "any other failure",
      err: new ApiError("POST /albums/a1/media failed: 500", 500),
      want: 'Could not add "Iceland 2024" to "Family"',
    },
  ])("shows an error for $name", async ({ err, want }) => {
    mockApi.addToAlbum.mockRejectedValue(err);
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderPage();
    const dialog = await openPickerForIceland();

    await userEvent.click(await within(dialog).findByRole("radio", { name: "Family" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    expect((await screen.findByRole("alert")).textContent).toBe(want);
  });

  it("shows the add as pending until it settles, then lets it be dismissed", async () => {
    let resolve!: (v: { added: number }) => void;
    mockApi.addToAlbum.mockReturnValue(new Promise((r) => (resolve = r)));
    renderPage();
    const dialog = await openPickerForIceland();

    await userEvent.click(await within(dialog).findByRole("radio", { name: "Family" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Add" }));

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent('Adding "Iceland 2024" to "Family"…');
    expect(within(status).queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();

    resolve({ added: 42 });
    expect(await screen.findByText('Added 42 items to "Family"')).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("closing the picker adds nothing", async () => {
    renderPage();
    const dialog = await openPickerForIceland();

    await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockApi.addToAlbum).not.toHaveBeenCalled();
    expect(mockApi.createAlbum).not.toHaveBeenCalled();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
  });

  describe("a slideshow of a trip", () => {
    const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] ?? 0;
    const makeButton = (trip: string) => within(card(trip)).getByRole("button", { name: "Make a slideshow…" });

    it("asks for an album, named after the trip, without opening the trip", async () => {
      renderPage();
      const dialog = await openSlideshowPicker();

      expect(within(dialog).getByText(/The items of "Iceland 2024" go into the album you choose/)).toBeInTheDocument();
      expect(within(dialog).getByRole("textbox", { name: "New album name" })).toHaveValue("Iceland 2024");
      expect(within(dialog).getByRole("button", { name: "Make slideshow" })).toBeInTheDocument();
      // Clicks on the card's button and inside the dialog never reach the card.
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      expect(tripView("Iceland 2024")).toBeNull();
    });

    it("adds the trip to the album, makes the slideshow there and opens it in the editor, with no URL of its own", async () => {
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));

      expect(await screen.findByTestId("slideshow")).toBeInTheDocument();
      expect(mockApi.addToAlbum).toHaveBeenCalledWith("a1", { tripId: "t1" });
      expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: "Iceland 2024", trip_id: "t1" });
      // The trip first: a slideshow is made of the album's items.
      expect(mockApi.addToAlbum.mock.invocationCallOrder[0]).toBeLessThan(
        mockApi.createSlideshow.mock.invocationCallOrder[0]
      );
      expect(mockApi.createAlbum).not.toHaveBeenCalled();
      expect(slideshowView.props).toMatchObject({
        albumId: "a1",
        slideshowId: "s1",
        edit: true,
        url: null,
        currentUserId: "u-me",
      });
      expect(screen.getByRole("status")).toHaveTextContent(
        'Made the slideshow "Iceland 2024" in "Family". Find it under the album\'s Slideshows on the Albums page.'
      );
      // An entry of its own under the page's URL, so back closes it and never switches tabs.
      expect(window.location.pathname).toBe("/trips");
      expect(depth()).toBe(1);
      expect(screen.getByTestId("slideshow")).toHaveFocus();
      expect(tripView()).toBeNull();
    });

    it("makes the album first when a new one is chosen", async () => {
      mockApi.listAlbums.mockResolvedValue([]);
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));

      expect(await screen.findByTestId("slideshow")).toBeInTheDocument();
      expect(mockApi.createAlbum).toHaveBeenCalledWith("Iceland 2024");
      expect(mockApi.addToAlbum).toHaveBeenCalledWith("a-new", { tripId: "t1" });
      expect(mockApi.createSlideshow).toHaveBeenCalledWith("a-new", { name: "Iceland 2024", trip_id: "t1" });
      expect(slideshowView.props).toMatchObject({ albumId: "a-new", slideshowId: "s1" });
    });

    it("gives the focus back to the card's button when the editor closes, by back or by its own Close", async () => {
      renderPage();
      let dialog = await openSlideshowPicker(1);
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));
      await screen.findByTestId("slideshow");

      await traverse(-1);
      expect(screen.queryByTestId("slideshow")).not.toBeInTheDocument();
      expect(makeButton("Tokyo Winter")).toHaveFocus();
      expect(depth()).toBe(0);

      dialog = await openSlideshowPicker(0);
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));
      await screen.findByTestId("slideshow");
      act(() => slideshowView.props!.onClose());
      expect(screen.queryByTestId("slideshow")).not.toBeInTheDocument();
      expect(makeButton("Iceland 2024")).toHaveFocus();
      await settleHistory();
      expect(depth()).toBe(0);
      expect(window.location.pathname).toBe("/trips");
    });

    it("says why when the slideshow cannot be opened", async () => {
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));
      await screen.findByTestId("slideshow");

      act(() => slideshowView.props!.onUnavailable("That slideshow is not available."));
      expect(screen.queryByTestId("slideshow")).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("That slideshow is not available.");
      expect(makeButton("Iceland 2024")).toHaveFocus();
    });

    it("shows the slideshow as pending until it is made", async () => {
      let resolve!: (show: SavedSlideshow) => void;
      mockApi.createSlideshow.mockReturnValue(new Promise((r) => (resolve = r)));
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));

      const status = await screen.findByRole("status");
      expect(status).toHaveTextContent('Making a slideshow of "Iceland 2024" in "Family"…');
      expect(within(status).queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
      expect(screen.queryByTestId("slideshow")).not.toBeInTheDocument();

      await act(async () => resolve(madeShow("a1", "Iceland 2024")));
      expect(screen.getByTestId("slideshow")).toBeInTheDocument();
      expect(within(screen.getByRole("status")).getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    });

    it("only announces a slideshow made while the user went on to a trip's grid", async () => {
      let resolve!: (show: SavedSlideshow) => void;
      mockApi.createSlideshow.mockReturnValue(new Promise((r) => (resolve = r)));
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));
      await openTrip("Tokyo Winter");

      await act(async () => resolve(madeShow("a1", "Iceland 2024")));
      expect(screen.getByRole("status")).toHaveTextContent('Made the slideshow "Iceland 2024" in "Family".');
      expect(screen.queryByTestId("slideshow")).not.toBeInTheDocument();
      expect(tripView("Tokyo Winter")).toBeInTheDocument();
    });

    it.each([
      {
        name: "the trip could not be added (a 404)",
        add: new ApiError("POST /albums/a1/media failed: 404", 404),
        make: null,
        want: 'Could not add "Iceland 2024" to "Family", so no slideshow was made: the album or the trip is no longer available.',
      },
      {
        name: "the trip could not be added (another failure)",
        add: new ApiError("POST /albums/a1/media failed: 500", 500),
        make: null,
        want: 'Could not add "Iceland 2024" to "Family", so no slideshow was made.',
      },
      {
        name: "the slideshow was refused with a reason (a 409)",
        add: null,
        make: new ApiError("POST failed: 409", 409, "This selection has 1,450 items. A slideshow holds at most 1,000."),
        want: '"Iceland 2024" is in "Family", but the slideshow was not made: This selection has 1,450 items. A slideshow holds at most 1,000.',
      },
      {
        name: "the album or the trip went meanwhile (a 404)",
        add: null,
        make: new ApiError("POST failed: 404", 404),
        want: '"Iceland 2024" is in "Family", but the slideshow was not made: the album or the trip is no longer available.',
      },
      {
        name: "the slideshow failed otherwise",
        add: null,
        make: new ApiError("POST failed: 500", 500),
        want: '"Iceland 2024" is in "Family", but the slideshow was not made.',
      },
    ])("says so when $name, and opens nothing", async ({ add, make, want }) => {
      if (add) mockApi.addToAlbum.mockRejectedValue(add);
      if (make) mockApi.createSlideshow.mockRejectedValue(make);
      vi.spyOn(console, "error").mockImplementation(() => {});
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));

      expect((await screen.findByRole("alert")).textContent).toBe(want);
      if (add) expect(mockApi.createSlideshow).not.toHaveBeenCalled();
      expect(screen.queryByTestId("slideshow")).not.toBeInTheDocument();
      expect(depth()).toBe(0);
    });

    it.each([
      { name: "without items", items: 0, want: '"Iceland 2024" has no items to show in a slideshow.' },
      {
        name: "of more items than a slideshow holds",
        items: 1450,
        want: '"Iceland 2024" has 1,450 items. A slideshow holds at most 1,000.',
      },
    ])("refuses a trip $name before an album is chosen, adding nothing", async ({ items, want }) => {
      mockApi.get.mockResolvedValue([{ ...sampleTrips[0], media_count: items }, sampleTrips[1]]);
      renderPage();
      await screen.findByText("Iceland 2024");
      const button = makeButton("Iceland 2024");
      await userEvent.click(button);

      expect((await screen.findByRole("alert")).textContent).toBe(want);
      // No picker, so no album is made, and nothing is added or asked for.
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(mockApi.listAlbums).not.toHaveBeenCalled();
      expect(mockApi.createAlbum).not.toHaveBeenCalled();
      expect(mockApi.addToAlbum).not.toHaveBeenCalled();
      expect(mockApi.createSlideshow).not.toHaveBeenCalled();
      expect(tripView()).toBeNull();
      expect(button).toHaveFocus();
    });

    it("asks for an album for a trip of as many items as a slideshow holds", async () => {
      mockApi.get.mockResolvedValue([{ ...sampleTrips[0], media_count: 1000 }, sampleTrips[1]]);
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));
      expect(await screen.findByTestId("slideshow")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it.each([
      {
        name: "a name longer than a slideshow's, cut to 200 characters as the server counts them",
        trip: "\u{1F30B}".repeat(250),
        want: "\u{1F30B}".repeat(200),
      },
      { name: "a name of spaces, the album's instead", trip: "   ", want: "Family" },
      { name: "a name with spaces around it, trimmed", trip: "  Iceland 2024  ", want: "Iceland 2024" },
    ])("makes the slideshow under $name", async ({ trip, want }) => {
      mockApi.get.mockResolvedValue([{ ...sampleTrips[0], name: trip }, sampleTrips[1]]);
      renderPage();
      await screen.findByText("Tokyo Winter");
      await userEvent.click(screen.getAllByRole("button", { name: "Make a slideshow…" })[0]);
      const dialog = await screen.findByRole("dialog", { name: "Make a slideshow" });
      await userEvent.click(await within(dialog).findByRole("radio", { name: "Family" }));
      await userEvent.click(within(dialog).getByRole("button", { name: "Make slideshow" }));

      expect(await screen.findByTestId("slideshow")).toBeInTheDocument();
      expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: want, trip_id: "t1" });
    });

    it("makes nothing when the picker is closed", async () => {
      renderPage();
      const dialog = await openSlideshowPicker();
      await userEvent.click(within(dialog).getByRole("button", { name: "Close" }));

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(mockApi.addToAlbum).not.toHaveBeenCalled();
      expect(mockApi.createSlideshow).not.toHaveBeenCalled();
      expect(tripView()).toBeNull();
    });
  });

  it("cancels an edit without saving, by button or Escape", async () => {
    renderPage();
    await screen.findByText("Iceland 2024");

    await userEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    await userEvent.clear(screen.getByRole("textbox", { name: "Trip name" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Trip name" }), "Renamed");
    // A phone has no Escape key, so the button is the way out.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "Trip name" })).not.toBeInTheDocument();
    expect(screen.getByText("Iceland 2024")).toBeInTheDocument();
    expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();

    await userEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    await userEvent.type(screen.getByRole("textbox", { name: "Trip name" }), "{Escape}");
    expect(screen.queryByRole("textbox", { name: "Trip name" })).not.toBeInTheDocument();
    expect(mockApi.patch).not.toHaveBeenCalled();
  });

  it("labels the edit fields and saves them", async () => {
    renderPage();
    await screen.findByText("Iceland 2024");
    await userEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);

    expect(screen.getByLabelText("Start date")).toHaveValue("2024-07-01");
    expect(screen.getByLabelText("End date")).toHaveValue("2024-07-14");
    // iOS zooms into a focused field with text under 16px and stays zoomed.
    expect(screen.getByRole("textbox", { name: "Trip name" })).toHaveClass("touch:text-base");

    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockApi.patch).toHaveBeenCalledWith("/trips/t1", {
      name: "Iceland 2024",
      start_date: "2024-07-01",
      end_date: "2024-07-14",
    });
  });

  describe("checks", () => {
    const checksView = () => screen.queryByRole("dialog", { name: "Checks" });

    // A time changed there ran trip detection, which gave every trip nobody edited a new ID.
    it("loads the trips again when the view closes", async () => {
      mockApi.checks.mockReturnValue(new Promise(() => {}));
      renderPage();
      await screen.findByText("Iceland 2024");
      await userEvent.click(screen.getByRole("button", { name: "Checks" }));
      expect(mockApi.get).toHaveBeenCalledTimes(1);

      mockApi.get.mockResolvedValue([{ ...sampleTrips[0], id: "t1-new" }, sampleTrips[1]]);
      await userEvent.keyboard("{Escape}");
      expect(checksView()).not.toBeInTheDocument();
      await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
      expect(mockApi.get).toHaveBeenLastCalledWith("/trips");
      // The card now opens the trip under its new ID.
      await userEvent.click(screen.getByText("Iceland 2024"));
      expect(grid.props!.params).toEqual({ trip_id: "t1-new", order: "asc" });
      await settleHistory();
    });

    it("runs nothing until the header's button opens the view", async () => {
      mockApi.checks.mockReturnValue(new Promise(() => {}));
      renderPage();
      await screen.findByText("Iceland 2024");
      expect(mockApi.checks).not.toHaveBeenCalled();
      expect(checksView()).not.toBeInTheDocument();

      const button = screen.getByRole("button", { name: "Checks" });
      expect(button).toHaveClass("touch:min-h-11");
      await userEvent.click(button);
      expect(checksView()).toBeInTheDocument();
      expect(mockApi.checks).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();

      await userEvent.click(within(checksView()!).getByRole("button", { name: "Close" }));
      expect(checksView()).not.toBeInTheDocument();
      // The closed view's history entry is left again.
      await settleHistory();
    });

    it("opens again on a new run each time", async () => {
      mockApi.checks.mockReturnValue(new Promise(() => {}));
      renderPage();
      await screen.findByText("Iceland 2024");
      await userEvent.click(screen.getByRole("button", { name: "Checks" }));
      await userEvent.keyboard("{Escape}");
      expect(checksView()).not.toBeInTheDocument();
      await settleHistory();

      await userEvent.click(screen.getByRole("button", { name: "Checks" }));
      expect(mockApi.checks).toHaveBeenCalledTimes(2);
      expect(mockApi.checks.mock.calls[0][0].aborted).toBe(true);
      await userEvent.keyboard("{Escape}");
      await settleHistory();
    });
  });

  describe("shift times", () => {
    const dialog = () => screen.queryByRole("dialog", { name: 'Shift times in "Iceland 2024"' });

    function photo(id: string, taken_at: string | null): MediaItem {
      return {
        id,
        filename: `${id}.jpg`,
        media_type: "photo",
        lat: null,
        lng: null,
        gps_confidence: null,
        gps_source: null,
        taken_at,
        storage_key: `media/u-me/${id}.jpg`,
        trip_id: "t1",
        owner_id: "u-me",
        owner_name: "Me",
        camera_model: "DC-TZ200",
      };
    }
    const tripItems = [photo("p1", "2024-07-01T10:00:00Z"), photo("p2", "2024-07-02T10:00:00Z")];

    async function openShift() {
      renderPage();
      await screen.findByText("Iceland 2024");
      await userEvent.click(screen.getAllByRole("button", { name: "Shift times…" })[0]);
      expect(dialog()).toBeInTheDocument();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    }

    async function shiftOneHour() {
      await userEvent.type(within(dialog()!).getByLabelText("Hours"), "1");
      await userEvent.click(within(dialog()!).getByRole("button", { name: "Shift 2 items" }));
    }

    it("loads the trip's items into the dialog, shifts them and reloads the trips", async () => {
      mockApi.listMedia.mockResolvedValue(tripItems);
      mockApi.shiftTimes.mockResolvedValue({ shifted: 2, undated: 0, trips: [{ id: "t9", items: 2 }], followup_failed: false });
      await openShift();
      expect(mockApi.listMedia).toHaveBeenCalledWith({ trip_id: "t1" }, { signal: expect.any(AbortSignal) });
      expect(await within(dialog()!).findByRole("checkbox", { name: /DC-TZ200/ })).toBeChecked();
      expect(mockApi.get).toHaveBeenCalledTimes(1);

      const regrouped = [{ ...sampleTrips[0], id: "t9" }, sampleTrips[1]];
      mockApi.get.mockResolvedValue(regrouped);
      await shiftOneHour();

      expect(mockApi.shiftTimes).toHaveBeenCalledWith(["p1", "p2"], 3600);
      expect(await screen.findByRole("status")).toHaveTextContent("Shifted 2 items 1 h later.");
      expect(dialog()).not.toBeInTheDocument();
      await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
      expect(card("Iceland 2024")).toBeInTheDocument();
    });

    it("says when the follow-up failed", async () => {
      mockApi.listMedia.mockResolvedValue(tripItems);
      mockApi.shiftTimes.mockResolvedValue({ shifted: 2, undated: 0, trips: [{ id: "t1", items: 2 }], followup_failed: true });
      await openShift();
      await within(dialog()!).findByRole("checkbox", { name: /DC-TZ200/ });
      await shiftOneHour();
      expect(await screen.findByRole("alert")).toHaveTextContent(`Shifted 2 items 1 h later. ${FOLLOWUP_FAILED_SHIFT}`);
    });

    // A gateway's 504 after the commit: the shift may have been saved, and trips regrouped.
    it("reloads the trips and says why when the shift's answer did not come", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.listMedia.mockResolvedValue(tripItems);
      mockApi.shiftTimes.mockRejectedValue(new ApiError("POST /media/shift-time failed: 504", 504));
      await openShift();
      await within(dialog()!).findByRole("checkbox", { name: /DC-TZ200/ });
      mockApi.get.mockResolvedValue([{ ...sampleTrips[0], id: "t9" }, sampleTrips[1]]);
      await shiftOneHour();

      // Behind the dialog, which hides the page from the accessibility tree.
      expect(await screen.findByRole("alert", { hidden: true })).toHaveTextContent(
        "The server did not answer a shift in time, and it may have been saved. The trips are loaded again: check the items' times before shifting again."
      );
      await waitFor(() => expect(mockApi.get).toHaveBeenCalledTimes(2));
      // The dialog stays open, saying the same, with nothing more to apply.
      expect(within(dialog()!).getByText(SHIFT_OUTCOME_UNKNOWN)).toBeInTheDocument();
      expect(within(dialog()!).getByRole("button", { name: "Shift 2 items" })).toBeDisabled();
      expect(mockApi.shiftTimes).toHaveBeenCalledTimes(1);
      await userEvent.keyboard("{Escape}");
      await settleHistory();
    });

    it("says it is loading, and aborts the list when the dialog closes before it arrives", async () => {
      mockApi.listMedia.mockReturnValue(new Promise(() => {}));
      await openShift();
      expect(within(dialog()!).getByText("Loading items…")).toBeInTheDocument();
      const { signal } = mockApi.listMedia.mock.calls[0][1] as { signal: AbortSignal };
      expect(signal.aborted).toBe(false);

      await userEvent.keyboard("{Escape}");
      expect(dialog()).not.toBeInTheDocument();
      expect(signal.aborted).toBe(true);
      expect(mockApi.shiftTimes).not.toHaveBeenCalled();
      await settleHistory();
    });

    it("says when the items could not be loaded", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.listMedia.mockRejectedValue(new ApiError("GET /media failed: 500", 500));
      await openShift();
      expect(await within(dialog()!).findByText("Could not load the trip's items. Close this and try again.")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      await settleHistory();
    });

    it("never shows one trip's items in another trip's dialog", async () => {
      const tokyo = () => screen.queryByRole("dialog", { name: 'Shift times in "Tokyo Winter"' });
      mockApi.listMedia.mockResolvedValue(tripItems);
      await openShift();
      await within(dialog()!).findByRole("checkbox", { name: /DC-TZ200/ });
      await userEvent.keyboard("{Escape}");
      await settleHistory();

      mockApi.listMedia.mockReturnValue(new Promise(() => {}));
      await userEvent.click(screen.getAllByRole("button", { name: "Shift times…" })[1]);
      expect(within(tokyo()!).getByText("Loading items…")).toBeInTheDocument();
      expect(within(tokyo()!).queryByRole("checkbox")).not.toBeInTheDocument();
      expect(mockApi.listMedia).toHaveBeenLastCalledWith({ trip_id: "t2" }, { signal: expect.any(AbortSignal) });
      await userEvent.keyboard("{Escape}");
      await settleHistory();
    });
  });

  describe("a time change in the gallery", () => {
    const named: Trip = { ...sampleTrips[1], id: "t-named", name: "Named trip", user_edited: true };
    const regrouped: Trip = { ...sampleTrips[0], id: "t1-new", name: "Iceland 2024 (new)" };

    async function openIceland() {
      renderPage();
      await openTrip("Iceland 2024");
      await openCell();
      expect(gallery.props!.params).toEqual({ trip_id: "t1" });
    }

    it("keeps the grid and the gallery on a trip that is still listed, under its new name, the grid in its new order", async () => {
      await openIceland();
      mockApi.get.mockResolvedValue([{ ...sampleTrips[0], name: "Iceland, renamed" }, sampleTrips[1]]);
      await act(async () => gallery.props!.onTimesChanged!({ tripId: "t-other", itemId: CELL }));

      expect(mockApi.get).toHaveBeenCalledTimes(2);
      expect(gallery.props!.params).toEqual({ trip_id: "t1" });
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", "Iceland, renamed");
      expect(grid.props!.params).toEqual({ trip_id: "t1", order: "asc" });
      expect(tripView("Iceland, renamed")).toBeInTheDocument();
      expect(grid.reload).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("moves the grid and the gallery to the item's new trip when their own is gone, on the same item", async () => {
      await openIceland();
      mockApi.get.mockResolvedValue([regrouped, named]);
      await act(async () => gallery.props!.onTimesChanged!({ tripId: "t1-new", itemId: CELL }));

      expect(gallery.props).toMatchObject({
        title: "Iceland 2024 (new)",
        params: { trip_id: "t1-new" },
        route: { tab: "trips", collectionId: "t1-new" },
        initialItemId: CELL,
      });
      expect(grid.props!.params).toEqual({ trip_id: "t1-new", order: "asc" });
      expect(tripView("Iceland 2024 (new)")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      // The trip it now shows is the one marked when it closes.
      act(() => gallery.props!.onClose(CELL));
      await backToTrips();
      expect(readLastViewed(me.id, "trips")).toBe("t1-new");
    });

    it.each([
      ["the item is in no trip", null],
      ["the item's trip is not listed either", "t-unknown"],
    ])("closes the grid and the gallery and says why when their trip is gone and %s", async (_name, tripId) => {
      await openIceland();
      mockApi.get.mockResolvedValue([named]);
      await act(async () => gallery.props!.onTimesChanged!({ tripId, itemId: CELL }));

      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(tripView()).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The time change regrouped that trip, so it closed. Its items are in the trips listed here."
      );
      expect(screen.getByText("Named trip")).toBeInTheDocument();
    });

    it("leaves a grid closed or moved on meanwhile alone", async () => {
      await openIceland();
      const reload = deferredTrips();
      mockApi.get.mockReturnValue(reload.promise);
      const report = gallery.props!.onTimesChanged!;
      act(() => report({ tripId: "t1-new", itemId: CELL }));
      act(() => gallery.props!.onClose(CELL));
      await backToTrips();
      await openTrip("Tokyo Winter");

      await act(async () => reload.resolve([regrouped, sampleTrips[1]]));
      expect(grid.props!.params).toEqual({ trip_id: "t2", order: "asc" });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("moves the grid along though the gallery over it closed meanwhile", async () => {
      await openIceland();
      const reload = deferredTrips();
      mockApi.get.mockReturnValue(reload.promise);
      act(() => gallery.props!.onTimesChanged!({ tripId: "t1-new", itemId: CELL }));
      act(() => gallery.props!.onClose(CELL));

      await act(async () => reload.resolve([regrouped, sampleTrips[1]]));
      expect(grid.props!.params).toEqual({ trip_id: "t1-new", order: "asc" });
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
    });

    // The evidence view over the gallery holds the entry above the gallery's. Re-pointing the grid
    // and the gallery rewrites only the current entry's URL, so back from the evidence view lands on
    // an entry still naming the trip that is gone, until the history module writes the gallery's
    // URL there again; back from the gallery likewise lands on the grid's old entry.
    it("keeps a re-pointed grid and gallery when back from a view over them lands on the old trip's entries", async () => {
      // Routes take UUIDs only.
      const OLD = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
      const NEW = "5d0c2a77-3e4b-4f1a-9c8d-6e2f1b0a9d33";
      const ITEM = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
      const before: Trip = { ...sampleTrips[0], id: OLD, name: "Auto trip" };
      const after: Trip = { ...sampleTrips[0], id: NEW, name: "Auto trip, regrouped" };
      const here = () => window.location.pathname + window.location.search;
      gallery.ownsEntry = true;
      mockApi.get.mockResolvedValue([before, sampleTrips[1]]);
      openLink(`/trips/${OLD}?item=${ITEM}`);
      renderPage();
      await screen.findByText("Auto trip", { selector: "article h2" });
      await settleHistory();
      expect(here()).toBe(`/trips/${OLD}?item=${ITEM}`);
      act(() => gallery.openNested!());
      await settleHistory();
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-nested", "true");

      mockApi.get.mockResolvedValue([after, sampleTrips[1]]);
      await act(async () => gallery.props!.onTimesChanged!({ tripId: NEW, itemId: ITEM }));
      expect(gallery.props!.params).toEqual({ trip_id: NEW });
      await settleHistory();

      await traverse(-1);
      await settleHistory();
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-nested", "false");
      expect(gallery.props!.params).toEqual({ trip_id: NEW });
      expect(screen.getByTestId("gallery")).toHaveAttribute("data-title", "Auto trip, regrouped");
      // The history module writes the gallery's URL on its entry again (at most every 250 ms).
      await waitFor(() => expect(here()).toBe(`/trips/${NEW}?item=${ITEM}`));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      // Back again closes the gallery itself, quietly, and the grid's entry gets its URL.
      await traverse(-1);
      await settleHistory();
      expect(screen.queryByTestId("gallery")).not.toBeInTheDocument();
      expect(grid.props!.params).toEqual({ trip_id: NEW, order: "asc" });
      await waitFor(() => expect(here()).toBe(`/trips/${NEW}`));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();

      await traverse(-1);
      await settleHistory();
      expect(tripView()).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("keeps the grid and the gallery as they are when the trips cannot be reloaded", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await openIceland();
      mockApi.get.mockRejectedValue(new Error("offline"));
      await act(async () => gallery.props!.onTimesChanged!({ tripId: "t1-new", itemId: CELL }));
      expect(gallery.props!.params).toEqual({ trip_id: "t1" });
      expect(grid.props!.params).toEqual({ trip_id: "t1", order: "asc" });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("makes the card actions finger-sized on touch", async () => {
    renderPage();
    await screen.findByText("Iceland 2024");
    for (const name of ["Add to album…", "Make a slideshow…", "Shift times…", "Edit"]) {
      expect(screen.getAllByRole("button", { name })[0]).toHaveClass("touch:min-h-11", "touch:min-w-11");
    }
  });
});
