import { createRef } from "react";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, type MediaPage } from "@/api/client";
import { AuthContext } from "@/components/auth/AuthContext";
import { MediaGrid, type MediaGridHandle } from "@/components/grid/MediaGrid";
import { formatDay } from "@/lib/grid";
import { browserTimeZone } from "@/lib/time";
import type { CurrentUser, MediaItem } from "@/types";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ApiError: actual.ApiError, api: { listMediaPage: vi.fn() } };
});

const listMediaPage = vi.mocked(api.listMediaPage);

const me: CurrentUser = { id: "u-me", email: "me@example.test", display_name: "Me", role: "user" };

// jsdom has no layout: the scroll container's size comes from here, and from Tailwind's sm on.
const screenSize = { width: 400, height: 300, wide: false };
// The grid's listeners for sm: the window crossing it.
const wideListeners = new Set<() => void>();

function item(n: number, overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: `m${n}`,
    filename: `m${n}.jpg`,
    media_type: "photo",
    lat: null,
    lng: null,
    gps_confidence: null,
    gps_source: null,
    // Noon UTC is the same day in every zone the tests may run in.
    taken_at: "2024-05-12T12:00:00Z",
    storage_key: `media/u-me/m${n}.jpg`,
    trip_id: null,
    owner_id: "u-me",
    owner_name: "Me",
    tile: { url: `https://s3.example/tiles/m${n}.webp`, width: 640, height: 480 },
    ...overrides,
  };
}

function items(count: number, from = 0): MediaItem[] {
  return Array.from({ length: count }, (_, i) => item(from + i));
}

function page(list: MediaItem[], nextCursor: string | null = null): MediaPage {
  return { items: list, nextCursor };
}

// A promise the test settles by hand.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const onOpen = vi.fn();

function renderGrid(props: Partial<React.ComponentProps<typeof MediaGrid>> = {}) {
  const ref = createRef<MediaGridHandle>();
  const all = { params: { trip_id: "t1" }, label: "Iceland", onOpen, ...props };
  const view = render(
    <AuthContext.Provider value={me}>
      <MediaGrid ref={ref} {...all} />
    </AuthContext.Provider>
  );
  const rerender = (next: Partial<React.ComponentProps<typeof MediaGrid>>) =>
    view.rerender(
      <AuthContext.Provider value={me}>
        <MediaGrid ref={ref} {...all} {...next} />
      </AuthContext.Provider>
    );
  return { ...view, ref, rerender };
}

const grid = () => screen.getByRole("grid");
const scroller = () => grid().parentElement!;
const cells = () => screen.queryAllByRole("gridcell");
const cellIndexes = () => cells().map((c) => Number(c.getAttribute("data-index")));
const cellAt = (index: number) => grid().querySelector<HTMLElement>(`[data-index="${index}"]`);

async function settle() {
  await act(async () => {});
}

// The user scrolls the grid to `top` px.
async function scrollTo(top: number) {
  await act(async () => {
    scroller().scrollTop = top;
    fireEvent.scroll(scroller());
  });
}

function press(key: string, init: Partial<KeyboardEventInit> = {}) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
}

beforeEach(() => {
  vi.clearAllMocks();
  listMediaPage.mockReset();
  Object.assign(screenSize, { width: 400, height: 300, wide: false });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => screenSize.width });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => screenSize.height });
  // The scroll container is as tall as the grid inside it says: the virtualizer scrolls no further.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
    configurable: true,
    get(this: HTMLElement) {
      const inner = this.querySelector<HTMLElement>(":scope > [role=grid]");
      return inner ? parseFloat(inner.style.height) || 0 : 0;
    },
  });
  // The virtualizer scrolls its element with scrollTo; jsdom's elements have none.
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
    this.dispatchEvent(new Event("scroll"));
  } as typeof HTMLElement.prototype.scrollTo;
  wideListeners.clear();
  window.matchMedia = vi.fn((query: string) => ({
    get matches() {
      return query === "(min-width: 640px)" && screenSize.wide;
    },
    media: query,
    addEventListener: vi.fn((_type: string, fn: () => void) => wideListeners.add(fn)),
    removeEventListener: vi.fn((_type: string, fn: () => void) => wideListeners.delete(fn)),
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  // @ts-expect-error jsdom has none; each test sets its own.
  delete window.matchMedia;
  // The prototype's own getters (always 0) again.
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
});

describe("MediaGrid", () => {
  describe("layout", () => {
    it.each([
      ["a 360 px phone", 360, false, 3],
      ["a 430 px phone", 430, false, 3],
      ["a 1024 px laptop", 1024, true, 4],
      ["a 1280 px laptop", 1280, true, 5],
    ])("fits %s with %i px into %i columns of square cells", async (_name, width, wide, columns) => {
      Object.assign(screenSize, { width, wide });
      listMediaPage.mockResolvedValue(page(items(12)));
      renderGrid();
      await settle();
      expect(grid()).toHaveAttribute("aria-colcount", String(columns));
      const row = screen.getAllByRole("row")[0];
      expect(within(row).getAllByRole("gridcell")).toHaveLength(columns);
      const side = Number(/repeat\(\d+, (\d+)px\)/.exec(row.style.gridTemplateColumns)![1]);
      expect(row.style.height).toBe(`${side}px`);
      expect(side).toBeGreaterThanOrEqual(wide ? 220 : 110);
    });

    it("says nothing is there once the list is in and empty", async () => {
      listMediaPage.mockResolvedValue(page([]));
      renderGrid({ emptyText: "No items in this trip." });
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(grid()).toHaveAttribute("aria-busy", "true");
      expect(await screen.findByText("No items in this trip.")).toBeInTheDocument();
      expect(grid()).not.toHaveAttribute("aria-busy");
      expect(grid()).toHaveAttribute("aria-rowcount", "0");
    });
  });

  describe("paging", () => {
    it("asks for pages of 200 with tiles, the next by its cursor before the end comes into view", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(200), "c2"));
      listMediaPage.mockResolvedValueOnce(page(items(200, 200), "c3"));
      listMediaPage.mockResolvedValueOnce(page(items(50, 400)));
      renderGrid({ params: { trip_id: "t1", media_type: ["photo"] } });
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(1);
      expect(listMediaPage.mock.calls[0]).toEqual([
        { trip_id: "t1", media_type: ["photo"] },
        { cursor: null, limit: 200, include: "tile", signal: expect.any(AbortSignal) },
      ]);
      // More may follow: the number of rows is not known.
      expect(grid()).toHaveAttribute("aria-rowcount", "-1");

      // 200 items in rows of 3 (cells of 128 px and 4 px gaps): the last row, 66, ends at 8844 px.
      // While the view still ends 6 rows before it (three screens of 2 rows), nothing more is asked.
      await scrollTo(7600);
      expect(listMediaPage).toHaveBeenCalledTimes(1);
      // From there on the next page is, with the end not yet in view.
      await scrollTo(7700);
      expect(listMediaPage).toHaveBeenCalledTimes(2);
      expect(listMediaPage.mock.calls[1][1]).toMatchObject({ cursor: "c2", limit: 200, include: "tile" });
      await settle();
      expect(grid()).toHaveAttribute("aria-rowcount", "-1");

      await scrollTo(17000);
      expect(listMediaPage).toHaveBeenCalledTimes(3);
      expect(listMediaPage.mock.calls[2][1]).toMatchObject({ cursor: "c3" });
      await settle();
      // The last page names no next one: every row is known now.
      expect(grid()).toHaveAttribute("aria-rowcount", String(Math.ceil(450 / 3)));
      await scrollTo(20000);
      expect(listMediaPage).toHaveBeenCalledTimes(3);
    });

    it("asks for nothing more while the end is far below", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(200), "c2"));
      renderGrid();
      await settle();
      await scrollTo(3000);
      expect(listMediaPage).toHaveBeenCalledTimes(1);
    });

    it("loads on, page after page, while a short list leaves the screen empty below it", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(3), "c2"));
      listMediaPage.mockResolvedValueOnce(page(items(3, 3)));
      renderGrid();
      await settle();
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(2);
      expect(cells()).toHaveLength(6);
    });

    it("aborts the request in flight when it unmounts", async () => {
      listMediaPage.mockReturnValue(new Promise(() => {}));
      const { unmount } = renderGrid();
      const { signal } = listMediaPage.mock.calls[0][1];
      expect(signal!.aborted).toBe(false);
      unmount();
      expect(signal!.aborted).toBe(true);
    });

    it("starts over from the top on new params, aborting the old list and dropping a late answer", async () => {
      const late = deferred<MediaPage>();
      listMediaPage.mockReturnValueOnce(late.promise);
      const { rerender } = renderGrid({ params: { trip_id: "t1" } });
      const first = listMediaPage.mock.calls[0][1].signal!;

      listMediaPage.mockResolvedValueOnce(page([item(7)]));
      rerender({ params: { trip_id: "t2" } });
      await settle();
      expect(first.aborted).toBe(true);
      expect(listMediaPage.mock.calls[1][0]).toEqual({ trip_id: "t2" });
      expect(cellIndexes()).toEqual([0]);
      expect(cells()[0]).toHaveAttribute("aria-label", expect.stringMatching(/^Photo, /));

      await act(async () => late.resolve(page(items(5))));
      expect(cells()).toHaveLength(1);
    });

    it("asks nothing again when params of the same content are passed anew", async () => {
      listMediaPage.mockResolvedValue(page(items(3)));
      const { rerender } = renderGrid({ params: { trip_id: "t1" } });
      await settle();
      rerender({ params: { trip_id: "t1" } });
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(1);
    });
  });

  describe("virtualisation", () => {
    it("renders only the rows near the viewport, wherever it is scrolled", async () => {
      listMediaPage.mockResolvedValue(page(items(200)));
      renderGrid();
      await settle();
      // About three rows in view and three more below: no more than a few dozen of 200 cells.
      expect(cells().length).toBeGreaterThanOrEqual(9);
      expect(cells().length).toBeLessThanOrEqual(24);
      expect(cellIndexes()).toContain(0);

      await scrollTo(4000);
      const shown = cellIndexes();
      // Row 30 starts at 3964 px.
      expect(shown).toContain(90);
      expect(shown.filter((i) => i > 2).every((i) => i >= 60 && i <= 140)).toBe(true);
      expect(shown.length).toBeLessThanOrEqual(30);
    });
  });

  describe("keyboard", () => {
    async function focusFirst(count = 200) {
      listMediaPage.mockResolvedValue(page(items(count)));
      renderGrid();
      await settle();
      act(() => cellAt(0)!.focus());
      return cellAt(0)!;
    }

    const focused = () => Number(document.activeElement?.getAttribute("data-index"));

    it("has one tab stop, which follows the focus", async () => {
      await focusFirst();
      expect(cells().filter((c) => c.tabIndex === 0)).toEqual([cellAt(0)]);
      act(() => cellAt(4)!.focus());
      expect(cells().filter((c) => c.tabIndex === 0)).toEqual([cellAt(4)]);
    });

    it.each([
      ["ArrowRight", {}, 4, 5],
      ["ArrowRight", {}, 5, 6],
      ["ArrowLeft", {}, 4, 3],
      ["ArrowDown", {}, 4, 7],
      ["ArrowUp", {}, 4, 1],
      ["Home", {}, 4, 3],
      ["End", {}, 4, 5],
      ["Home", { ctrlKey: true }, 4, 0],
    ])("moves the focus on %s %o from cell %i to %i", async (key, init, from, to) => {
      await focusFirst();
      act(() => cellAt(from)!.focus());
      press(key, init);
      await settle();
      expect(focused()).toBe(to);
      expect(cellAt(to)).toHaveAttribute("tabindex", "0");
    });

    it("moves a page of rows with PageDown and PageUp, scrolling the focused cell into view", async () => {
      await focusFirst();
      act(() => cellAt(1)!.focus());
      // 300 px show two whole rows of 132 px.
      press("PageDown");
      await settle();
      expect(focused()).toBe(7);
      press("PageDown");
      await settle();
      expect(focused()).toBe(13);
      expect(scroller().scrollTop).toBeGreaterThan(0);
      press("PageUp");
      await settle();
      expect(focused()).toBe(7);
    });

    it("goes to the last cell loaded with Ctrl+End, scrolled into view and rendered", async () => {
      await focusFirst();
      press("End", { ctrlKey: true });
      await settle();
      expect(focused()).toBe(199);
      // Row 66 starts at 8716 px.
      expect(scroller().scrollTop).toBeGreaterThan(8400);
      expect(cellIndexes()).not.toContain(30);
    });

    it("keeps the focused cell rendered and focused when the grid scrolls away from it", async () => {
      await focusFirst();
      act(() => cellAt(4)!.focus());
      await scrollTo(6000);
      expect(cellIndexes()).toContain(4);
      expect(document.activeElement).toBe(cellAt(4));
      expect(cellIndexes()).not.toContain(10);
      // Its row keeps its place in the grid.
      expect(cellAt(4)!.closest("[role=row]")).toHaveAttribute("aria-rowindex", "2");
    });

    it.each(["Enter", " "])("opens the focused cell's item on %j, as a click does", async (key) => {
      await focusFirst();
      act(() => cellAt(2)!.focus());
      press(key);
      expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "m2" }));

      onOpen.mockClear();
      fireEvent.click(cellAt(5)!);
      expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "m5" }));
    });

    it("leaves every key alone while a view covers it", async () => {
      listMediaPage.mockResolvedValue(page(items(20)));
      const { rerender } = renderGrid({ covered: true });
      await settle();
      act(() => cellAt(1)!.focus());
      press("ArrowRight");
      press("Enter");
      await settle();
      expect(focused()).toBe(1);
      expect(onOpen).not.toHaveBeenCalled();

      rerender({ covered: false });
      press("ArrowRight");
      await settle();
      expect(focused()).toBe(2);
    });

    it("marks its rows for assistive technology", async () => {
      await focusFirst(7);
      expect(grid()).toHaveAttribute("aria-label", "Iceland");
      expect(screen.getAllByRole("row").map((r) => r.getAttribute("aria-rowindex"))).toEqual(["1", "2", "3"]);
      expect(grid()).toHaveAttribute("aria-rowcount", "3");
    });
  });

  describe("cells", () => {
    const day = () => formatDay("2024-05-12T12:00:00Z", browserTimeZone());

    it("fills a cell with its tile, loaded lazily, and names it by kind and day", async () => {
      listMediaPage.mockResolvedValue(page([item(0)]));
      renderGrid();
      const cell = await screen.findByRole("gridcell", { name: `Photo, ${day()}` });
      const img = cell.querySelector("img")!;
      expect(img).toHaveAttribute("src", "https://s3.example/tiles/m0.webp");
      expect(img).toHaveAttribute("loading", "lazy");
      expect(img).toHaveAttribute("decoding", "async");
      expect(img).toHaveAttribute("alt", "");
      expect(img).toHaveClass("h-full", "w-full", "object-cover");
    });

    it("shows a placeholder until the tile is made, and when it fails to load", async () => {
      listMediaPage.mockResolvedValue(page([item(0, { tile: null }), item(1), item(2, { tile: undefined })]));
      renderGrid();
      await settle();
      expect(cellAt(0)!.querySelector("img")).toBeNull();
      expect(cellAt(0)!.querySelector("[data-placeholder]")).not.toBeNull();
      expect(cellAt(2)!.querySelector("[data-placeholder]")).not.toBeNull();

      fireEvent.error(cellAt(1)!.querySelector("img")!);
      expect(cellAt(1)!.querySelector("img")).toBeNull();
      expect(cellAt(1)!.querySelector("[data-placeholder]")).not.toBeNull();
    });

    it("marks 360° items, gives a video its length, and says whose a shared item is", async () => {
      listMediaPage.mockResolvedValue(
        page([
          item(0, { media_type: "photo_360" }),
          item(1, { media_type: "video_360", duration_sec: 83 }),
          item(2, { media_type: "video", duration_sec: null }),
          item(3, { owner_id: "u-bob", owner_name: "Bob" }),
          item(4),
        ])
      );
      renderGrid();
      await settle();
      expect(cellAt(0)).toHaveAccessibleName(`360° photo, ${day()}`);
      expect(within(cellAt(0)!).getByText("360°")).toBeInTheDocument();

      expect(cellAt(1)).toHaveAccessibleName(`360° video, 1:23, ${day()}`);
      expect(within(cellAt(1)!).getByText("360°")).toBeInTheDocument();
      expect(within(cellAt(1)!).getByText("1:23")).toBeInTheDocument();

      // Not measured yet: marked as a video, without a length.
      expect(cellAt(2)).toHaveAccessibleName(`Video, ${day()}`);
      expect(cellAt(2)!.querySelector(".ml-auto svg")).not.toBeNull();
      expect(within(cellAt(2)!).queryByText(/\d:\d\d/)).not.toBeInTheDocument();

      expect(cellAt(3)).toHaveAccessibleName(`Photo, ${day()}, shared by Bob`);
      expect(cellAt(3)).toHaveAttribute("title", "Shared by Bob");
      // The name only where a cell has room for it.
      expect(within(cellAt(3)!).getByText("Shared by Bob")).toHaveClass("hidden", "sm:inline");

      // A long name is cut before a shared video's length: both sit in one row.
      expect(within(cellAt(4)!).queryByText(/360°|Shared/)).not.toBeInTheDocument();
      expect(cellAt(4)).not.toHaveAttribute("title");
    });
  });

  describe("failures", () => {
    it("says so when the first page fails, and Try again asks for it again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      listMediaPage.mockRejectedValueOnce(new ApiError("GET /media failed: 500", 500));
      listMediaPage.mockResolvedValueOnce(page(items(3)));
      renderGrid();
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Could not load the items.");
      const button = within(alert).getByRole("button", { name: "Try again" });
      expect(button).toHaveClass("touch:min-h-11");

      fireEvent.click(button);
      await settle();
      expect(listMediaPage.mock.calls[1][1]).toMatchObject({ cursor: null });
      expect(cells()).toHaveLength(3);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      // The button went with the failure; the focus stayed in the grid.
      expect(scroller().contains(document.activeElement)).toBe(true);
    });

    it("keeps the items it has when a later page fails, and asks for that page again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      listMediaPage.mockResolvedValueOnce(page(items(3), "c2"));
      listMediaPage.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      listMediaPage.mockResolvedValueOnce(page(items(3, 3)));
      renderGrid();
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the items.");
      expect(cells()).toHaveLength(3);
      // No retry by itself.
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(2);

      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await settle();
      expect(listMediaPage.mock.calls[2][1]).toMatchObject({ cursor: "c2" });
      expect(cells()).toHaveLength(6);
    });
  });

  describe("handle", () => {
    it("focuses an item that is loaded, scrolling it into view", async () => {
      listMediaPage.mockResolvedValue(page(items(200)));
      const { ref } = renderGrid();
      await settle();
      act(() => ref.current!.focusItem("m150"));
      await settle();
      expect(document.activeElement).toBe(cellAt(150));
      expect(scroller().scrollTop).toBeGreaterThan(6000);
    });

    // The active cell already, so nothing about the grid changes but the focus (a gallery opened on
    // the first item and closed again).
    it("focuses the active cell's item, the focus being elsewhere", async () => {
      listMediaPage.mockResolvedValue(page(items(3)));
      const { ref } = renderGrid();
      await settle();
      const outside = document.createElement("button");
      document.body.append(outside);
      outside.focus();
      act(() => ref.current!.focusItem("m0"));
      await settle();
      expect(document.activeElement).toBe(cellAt(0));
      outside.remove();
    });

    it("loads pages until the item is there, then focuses it", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(200), "c2"));
      listMediaPage.mockResolvedValueOnce(page(items(200, 200), "c3"));
      listMediaPage.mockResolvedValueOnce(page(items(10, 400)));
      const { ref } = renderGrid();
      await settle();
      act(() => ref.current!.focusItem("m320"));
      await settle();
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(cellAt(320));
    });

    it("lets go of an item the last page does not hold", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(3), "c2"));
      listMediaPage.mockResolvedValueOnce(page(items(3, 3)));
      const { ref } = renderGrid();
      await settle();
      await settle();
      act(() => ref.current!.focusItem("gone"));
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(2);
      expect(document.activeElement).toBe(document.body);
    });

    it("loads the list again, keeping what it shows until the first page is in", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(6)));
      const { ref } = renderGrid();
      await settle();
      const reload = deferred<MediaPage>();
      listMediaPage.mockReturnValueOnce(reload.promise);
      act(() => ref.current!.reload());
      expect(listMediaPage).toHaveBeenCalledTimes(2);
      expect(listMediaPage.mock.calls[1][1]).toMatchObject({ cursor: null });
      expect(cells()).toHaveLength(6);

      await act(async () => reload.resolve(page([item(1), item(2)])));
      expect(cells().map((c) => c.querySelector("img")!.getAttribute("src"))).toEqual([
        "https://s3.example/tiles/m1.webp",
        "https://s3.example/tiles/m2.webp",
      ]);
    });

    it("keeps the active cell on its item when a reload moves it", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(6)));
      const { ref } = renderGrid();
      await settle();
      act(() => cellAt(4)!.focus());
      listMediaPage.mockResolvedValueOnce(page([item(4), item(0), item(1)]));
      act(() => ref.current!.reload());
      await settle();
      expect(cellAt(0)).toHaveAttribute("tabindex", "0");
      expect(cellAt(0)!.querySelector("img")).toHaveAttribute("src", "https://s3.example/tiles/m4.webp");
      // Its cell moved to another row, so it is a new element: the focus went along.
      expect(document.activeElement).toBe(cellAt(0));
    });

    it("takes the focus along to a moved item only when the grid had it", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(6)));
      const { ref } = renderGrid();
      await settle();
      const outside = document.createElement("button");
      document.body.append(outside);
      outside.focus();
      listMediaPage.mockResolvedValueOnce(page([item(4), item(0)]));
      act(() => ref.current!.reload());
      await settle();
      expect(document.activeElement).toBe(outside);
      outside.remove();
    });

    // A gallery closing over a grid whose reload is on its way: the item is looked for in the
    // reloaded list, not where it was.
    it("focuses an item in the list a reload brings, not the one it replaces", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(12)));
      const { ref } = renderGrid();
      await settle();
      const reloaded = deferred<MediaPage>();
      listMediaPage.mockReturnValueOnce(reloaded.promise);
      act(() => ref.current!.reload());
      act(() => ref.current!.focusItem("m10"));
      await settle();
      expect(document.activeElement).not.toBe(cellAt(10));
      await act(async () => reloaded.resolve(page([item(10), ...items(10)])));
      await settle();
      expect(document.activeElement).toBe(cellAt(0));
      expect(cellAt(0)!.querySelector("img")).toHaveAttribute("src", "https://s3.example/tiles/m10.webp");
    });

    it("keeps the focus on its cell when the window crosses sm and the columns change", async () => {
      Object.assign(screenSize, { width: 700, wide: false });
      listMediaPage.mockResolvedValueOnce(page(items(12)));
      renderGrid();
      await settle();
      expect(grid()).toHaveAttribute("aria-colcount", "6");
      act(() => cellAt(4)!.focus());
      expect(cellAt(4)!.closest("[role=row]")).toHaveAttribute("aria-rowindex", "1");

      Object.assign(screenSize, { wide: true });
      act(() => wideListeners.forEach((fn) => fn()));
      await settle();
      // 220 px cells from sm: three columns of 700 px, and cell 4 on the second row.
      expect(grid()).toHaveAttribute("aria-colcount", "3");
      expect(cellAt(4)!.closest("[role=row]")).toHaveAttribute("aria-rowindex", "2");
      expect(document.activeElement).toBe(cellAt(4));
    });
  });

  describe("tile URLs that ran out", () => {
    afterEach(() => vi.restoreAllMocks());

    it("asks for a tile's page again when it fails long after the page came, and shows the new URL", async () => {
      const t0 = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(t0);
      listMediaPage.mockResolvedValueOnce(page(items(3), "c2"));
      listMediaPage.mockResolvedValueOnce(page(items(3, 3)));
      renderGrid();
      await settle();
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(2);

      // An hour later, a tile of the second page fails: its URL ran out.
      now.mockReturnValue(t0 + 60 * 60 * 1000);
      listMediaPage.mockResolvedValueOnce(
        page(items(3, 3).map((m) => ({ ...m, tile: { ...m.tile!, url: m.tile!.url + "?fresh" } })))
      );
      fireEvent.error(cellAt(4)!.querySelector("img")!);
      fireEvent.error(cellAt(5)!.querySelector("img")!);
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(3);
      expect(listMediaPage.mock.calls[2][1]).toMatchObject({ cursor: "c2", include: "tile" });
      expect(cellAt(4)!.querySelector("img")).toHaveAttribute("src", "https://s3.example/tiles/m4.webp?fresh");
      expect(cellAt(5)!.querySelector("img")).toHaveAttribute("src", "https://s3.example/tiles/m5.webp?fresh");
      // The first page's rows keep theirs.
      expect(cellAt(0)!.querySelector("img")).toHaveAttribute("src", "https://s3.example/tiles/m0.webp");
    });

    it("leaves a tile that fails on a fresh page a placeholder, asking for nothing", async () => {
      listMediaPage.mockResolvedValueOnce(page(items(3)));
      renderGrid();
      await settle();
      fireEvent.error(cellAt(1)!.querySelector("img")!);
      await settle();
      expect(listMediaPage).toHaveBeenCalledTimes(1);
      expect(cellAt(1)!.querySelector("img")).toBeNull();
      expect(cellAt(1)!.querySelector("[data-placeholder]")).not.toBeNull();
    });
  });
});
