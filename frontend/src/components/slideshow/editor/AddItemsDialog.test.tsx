import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type MediaPage } from "@/api/client";
import { itemDetailsOf } from "@/lib/slideshowEdit";
import { AddItemsDialog } from "./AddItemsDialog";
import { makeMedia, VIEWER } from "./editorTestUtils";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ApiError: actual.ApiError, api: { listMediaPage: vi.fn() } };
});

const listMediaPage = vi.mocked(api.listMediaPage);

type Props = ComponentProps<typeof AddItemsDialog>;

function page(items: ReturnType<typeof makeMedia>[], nextCursor: string | null = null): MediaPage {
  return { items, nextCursor };
}

// Items m1…mn a day apart from 1 May 2024, in the album's order.
function album(n: number, from = 1) {
  return Array.from({ length: n }, (_, i) =>
    makeMedia(`m${from + i}`, { at: new Date(Date.UTC(2024, 4, from + i, 12)).toISOString() }),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await act(async () => {});
}

// Lets the history entries of the views a test closed be popped: jsdom fires popstate as a task of
// its own, which a test that goes back itself would otherwise take for its own.
async function settleHistory() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

function renderDialog(overrides: Partial<Props> = {}) {
  const props: Props = {
    open: true,
    albumId: "a1",
    counts: new Map(),
    room: 1000,
    hasSelection: true,
    inTimeOrder: false,
    viewerId: VIEWER,
    timeZone: "UTC",
    onAdd: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  const view = render(<AddItemsDialog {...props} />);
  return { ...view, props };
}

const tiles = () => within(screen.getByRole("list", { name: "The album's items" })).queryAllByRole("button");
const tile = (id: string) => tiles().find((b) => b.querySelector(`img[src$="/${id}.webp"]`))!;
const addButton = () => screen.getByRole("button", { name: /^Add/ });
const status = () => within(screen.getByRole("dialog")).getByRole("status");

beforeEach(() => {
  listMediaPage.mockReset();
});

// A dialog left open would pop its history entry after the next test began.
afterEach(async () => {
  cleanup();
  await settleHistory();
});

describe("AddItemsDialog", () => {
  it("loads the album's items with their tiles, page after page, oldest first", async () => {
    listMediaPage.mockResolvedValueOnce(page(album(2), "c2")).mockResolvedValueOnce(page(album(1, 3)));
    renderDialog();
    await settle();
    expect(listMediaPage).toHaveBeenCalledTimes(2);
    expect(listMediaPage.mock.calls[0][0]).toEqual({ album_id: "a1", order: "asc" });
    expect(listMediaPage.mock.calls[0][1]).toMatchObject({ cursor: null, limit: 500, include: "tile" });
    expect(listMediaPage.mock.calls[1][1]).toMatchObject({ cursor: "c2" });
    expect(tiles()).toHaveLength(3);
    expect(status()).toHaveTextContent("3 items · 0 picked");
    expect(tile("m1").querySelector("img")).toHaveAttribute("loading", "lazy");
    expect(tile("m1")).toHaveAccessibleName("Photo, May 1, 2024");
  });

  it("shows the first pages while the rest load", async () => {
    const second = deferred<MediaPage>();
    listMediaPage.mockResolvedValueOnce(page(album(2), "c2")).mockReturnValueOnce(second.promise);
    renderDialog();
    await settle();
    expect(tiles()).toHaveLength(2);
    expect(status()).toHaveTextContent("Loading… (2 so far)");
    await act(async () => second.resolve(page(album(1, 3))));
    expect(status()).toHaveTextContent("3 items");
  });

  it("asks again under the filters, cancelling the request before", async () => {
    const first = deferred<MediaPage>();
    listMediaPage.mockReturnValueOnce(first.promise).mockResolvedValue(page(album(1)));
    renderDialog();
    const firstSignal = listMediaPage.mock.calls[0][1]!.signal!;
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-05-01" } });
    expect(firstSignal.aborted).toBe(true);
    await settle();
    expect(listMediaPage.mock.calls[1][0]).toEqual({ album_id: "a1", order: "asc", from_date: "2024-05-01" });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2024-05-31" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Videos" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "360° videos" }));
    await settle();
    expect(listMediaPage.mock.lastCall![0]).toEqual({
      album_id: "a1",
      order: "asc",
      from_date: "2024-05-01",
      to_date: "2024-05-31",
      media_type: ["video", "video_360"],
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Videos" }));
    await settle();
    expect(listMediaPage.mock.lastCall![0]).toMatchObject({ media_type: ["video_360"] });
    // The answer of the cancelled request is never shown.
    await act(async () => first.resolve(page(album(5, 20))));
    expect(tiles()).toHaveLength(1);
  });

  it("says when no item matches the filters", async () => {
    listMediaPage.mockResolvedValue(page([]));
    renderDialog();
    await settle();
    expect(screen.getByText("No item of the album matches these filters.")).toBeInTheDocument();
  });

  it("cancels the list's request when it closes", async () => {
    listMediaPage.mockReturnValue(new Promise(() => {}));
    const { props, rerender } = renderDialog();
    const signal = listMediaPage.mock.calls[0][1]!.signal!;
    rerender(<AddItemsDialog {...props} open={false} />);
    expect(signal.aborted).toBe(true);
  });

  it("asks for nothing while closed", () => {
    renderDialog({ open: false });
    expect(listMediaPage).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says when the items cannot be loaded, and tries again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    listMediaPage.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(page(album(2)));
    renderDialog();
    await settle();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load the album's items.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(tiles()).toHaveLength(2);
  });

  it("adds the picked items in the order they were taken, where the author chose", async () => {
    listMediaPage.mockResolvedValue(page(album(4)));
    const { props } = renderDialog();
    await settle();
    expect(addButton()).toHaveAttribute("aria-disabled", "true");
    expect(addButton()).toHaveTextContent("Add items");
    fireEvent.click(tile("m3"));
    fireEvent.click(tile("m1"));
    fireEvent.click(tile("m2"));
    fireEvent.click(tile("m2"));
    expect(tile("m3")).toHaveAttribute("aria-pressed", "true");
    expect(tile("m2")).toHaveAttribute("aria-pressed", "false");
    expect(status()).toHaveTextContent("4 items · 2 picked");
    expect(addButton()).toHaveTextContent("Add 2 items");
    // Not in time order: after the selection by default.
    expect(screen.getByRole("radio", { name: "After the selection" })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Where their capture time fits" }));
    fireEvent.click(addButton());
    const items = album(4);
    expect(props.onAdd).toHaveBeenCalledWith([itemDetailsOf(items[0]), itemDetailsOf(items[2])], "by-time");
    expect(props.onClose).toHaveBeenCalled();
  });

  it("puts the items where their time fits by default in a show in time order", async () => {
    listMediaPage.mockResolvedValue(page(album(1)));
    renderDialog({ inTimeOrder: true, hasSelection: false });
    await settle();
    expect(screen.getByRole("radio", { name: "Where their capture time fits" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "At the end" })).not.toBeChecked();
  });

  it("marks the items the show has, and keeps them pickable", async () => {
    listMediaPage.mockResolvedValue(page(album(3)));
    renderDialog({ counts: new Map([["m1", 1], ["m2", 2]]) });
    await settle();
    expect(tile("m1")).toHaveTextContent("In show");
    expect(tile("m1")).toHaveAccessibleName("Photo, May 1, 2024, in the show");
    expect(tile("m2")).toHaveTextContent("×2");
    expect(tile("m2")).toHaveAccessibleName("Photo, May 2, 2024, in the show 2 times");
    expect(tile("m3")).not.toHaveTextContent("In show");
    fireEvent.click(tile("m1"));
    expect(tile("m1")).toHaveAttribute("aria-pressed", "true");
  });

  it("names another member's item as theirs", async () => {
    listMediaPage.mockResolvedValue(page([makeMedia("m9", { owner: "u-bob", ownerName: "Bob", type: "video_360" })]));
    renderDialog();
    await settle();
    expect(tile("m9")).toHaveAccessibleName("360° video, May 12, 2024, shared by Bob");
    expect(tile("m9")).toHaveTextContent("360°");
  });

  it("refuses more items than the show has room for, and says why", async () => {
    listMediaPage.mockResolvedValue(page(album(3)));
    const { props } = renderDialog({ room: 2 });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Pick all 3" }));
    expect(addButton()).toHaveTextContent("Add 3 items");
    expect(addButton()).toHaveAttribute("aria-disabled", "true");
    expect(addButton()).toHaveAccessibleDescription(
      "A slideshow holds at most 1,000 entries: there is room for 2 more items.",
    );
    fireEvent.click(addButton());
    expect(props.onAdd).not.toHaveBeenCalled();
    fireEvent.click(tile("m3"));
    expect(addButton()).not.toHaveAttribute("aria-disabled");
    fireEvent.click(addButton());
    expect(props.onAdd).toHaveBeenCalledTimes(1);
  });

  it("picks every item and clears the picks", async () => {
    listMediaPage.mockResolvedValue(page(album(3)));
    renderDialog();
    await settle();
    const clear = screen.getByRole("button", { name: "Clear picks" });
    expect(clear).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("button", { name: "Pick all 3" }));
    expect(tiles().every((t) => t.getAttribute("aria-pressed") === "true")).toBe(true);
    expect(screen.getByRole("button", { name: "Pick all 3" })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(clear);
    expect(tiles().some((t) => t.getAttribute("aria-pressed") === "true")).toBe(false);
  });

  it("keeps a pick that a filter hides", async () => {
    listMediaPage.mockResolvedValueOnce(page(album(3))).mockResolvedValueOnce(page(album(1, 3)));
    const { props } = renderDialog();
    await settle();
    fireEvent.click(tile("m1"));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2024-05-03" } });
    await settle();
    expect(tiles()).toHaveLength(1);
    fireEvent.click(tile("m3"));
    expect(addButton()).toHaveTextContent("Add 2 items");
    fireEvent.click(addButton());
    expect(vi.mocked(props.onAdd).mock.calls[0][0].map((i) => i.id)).toEqual(["m1", "m3"]);
  });

  it("shows 200 items at a time", async () => {
    listMediaPage.mockResolvedValue(page(album(250)));
    renderDialog();
    await settle();
    expect(tiles()).toHaveLength(200);
    fireEvent.click(screen.getByRole("button", { name: "Show more (50 left)" }));
    expect(tiles()).toHaveLength(250);
    expect(screen.queryByRole("button", { name: /Show more/ })).toBeNull();
  });

  it("closes on Cancel and on Escape, adding nothing", async () => {
    listMediaPage.mockResolvedValue(page(album(1)));
    const { props } = renderDialog();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(2);
    expect(props.onAdd).not.toHaveBeenCalled();
  });

  it("closes on the back gesture", async () => {
    listMediaPage.mockResolvedValue(page(album(1)));
    const { props } = renderDialog();
    await settle();
    await act(async () => {
      const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
      window.history.back();
      await popped;
    });
    await settle();
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("gives its controls 44 px targets on touch", async () => {
    listMediaPage.mockResolvedValue(page(album(1)));
    renderDialog();
    await settle();
    for (const name of ["Cancel", "Add items", "Pick all 1", "Clear picks"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("touch:min-h-11");
    }
    expect(screen.getByLabelText("From")).toHaveClass("touch:min-h-11");
    expect(screen.getByRole("checkbox", { name: "Photos" }).closest("label")).toHaveClass("touch:min-h-11");
    expect(screen.getByRole("radio", { name: "After the selection" }).closest("label")).toHaveClass("touch:min-h-11");
  });
});
