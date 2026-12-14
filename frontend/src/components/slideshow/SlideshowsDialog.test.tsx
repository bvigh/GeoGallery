import { useState } from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/api/client";
import { SEARCH_MIN_ITEMS } from "@/lib/search";
import type { Album, SavedSlideshow, SlideshowSummary } from "@/types";
import { SlideshowsDialog } from "./SlideshowsDialog";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    api: { listSlideshows: vi.fn(), deleteSlideshow: vi.fn(), get: vi.fn(), createSlideshow: vi.fn() },
  };
});

const mockApi = api as unknown as Record<
  "listSlideshows" | "deleteSlideshow" | "get" | "createSlideshow",
  ReturnType<typeof vi.fn>
>;

const album: Album = {
  id: "a1",
  name: "Family",
  owner_id: "u-bob",
  owner_name: "Bob",
  is_owner: false,
  member_count: 3,
  media_count: 40,
  start_date: null,
  end_date: null,
  created_at: "2026-01-01T00:00:00Z",
  last_added_at: null,
  slideshow_count: 2,
};

function summary(fields: Partial<SlideshowSummary>): SlideshowSummary {
  return {
    id: "s1",
    album_id: "a1",
    name: "Summer",
    owner_id: "u-me",
    owner_name: "Me",
    is_author: true,
    can_delete: true,
    entry_count: 12,
    length_s: 270,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...fields,
  };
}

const mine = summary({ id: "s1", name: "Summer" });
const bobs = summary({ id: "s2", name: "Winter", owner_id: "u-bob", owner_name: "Bob", is_author: false, can_delete: false, entry_count: 1, length_s: 5 });

// The dialog as the Albums page keeps it: open on an album until it closes itself.
function Host(props: { onOpen: () => void; onChanged: () => void; onCreatedAfterClose: () => void }) {
  const [open, setOpen] = useState<Album | null>(album);
  return (
    <SlideshowsDialog
      album={open}
      onOpenChange={(next) => !next && setOpen(null)}
      onOpen={props.onOpen}
      onChanged={props.onChanged}
      onCreatedAfterClose={props.onCreatedAfterClose}
    />
  );
}

function mount() {
  const onOpen = vi.fn();
  const onChanged = vi.fn();
  const onCreatedAfterClose = vi.fn();
  render(<Host onOpen={onOpen} onChanged={onChanged} onCreatedAfterClose={onCreatedAfterClose} />);
  return {
    onOpen,
    onChanged,
    onCreatedAfterClose,
    dialog: screen.getByRole("dialog", { name: 'Slideshows of "Family"' }),
  };
}

const rowOf = (name: string) => screen.getByText(name, { selector: "p" }).closest("li")!;

describe("SlideshowsDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.listSlideshows.mockResolvedValue([mine, bobs]);
    mockApi.deleteSlideshow.mockResolvedValue(undefined);
    mockApi.get.mockResolvedValue([]);
  });

  it("lists the album's slideshows: whose, how long, and what the caller may do with each", async () => {
    const { dialog } = mount();
    expect(within(dialog).getByText("Loading…")).toBeInTheDocument();
    expect(mockApi.listSlideshows).toHaveBeenCalledWith("a1", expect.any(AbortSignal));

    const list = await within(dialog).findByRole("list", { name: "Slideshows" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    const summer = within(rowOf("Summer"));
    expect(summer.getByText("Yours · 12 entries · 4 min 30 s")).toBeInTheDocument();
    expect(summer.getByRole("button", { name: "Play Summer" })).toBeInTheDocument();
    expect(summer.getByRole("button", { name: "Edit Summer" })).toBeInTheDocument();
    expect(summer.getByRole("button", { name: "Delete Summer" })).toBeInTheDocument();

    const winter = within(rowOf("Winter"));
    expect(winter.getByText("by Bob · 1 entry · 5 s")).toBeInTheDocument();
    expect(winter.getByRole("button", { name: "Play Winter" })).toBeInTheDocument();
    expect(winter.queryByRole("button", { name: "Edit Winter" })).not.toBeInTheDocument();
    expect(winter.queryByRole("button", { name: "Delete Winter" })).not.toBeInTheDocument();
  });

  it("offers Delete on another member's slideshow to the album's owner", async () => {
    mockApi.listSlideshows.mockResolvedValue([{ ...bobs, can_delete: true }]);
    const { dialog } = mount();
    expect(await within(dialog).findByRole("button", { name: "Delete Winter" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Edit Winter" })).not.toBeInTheDocument();
  });

  it("plays a slideshow, and opens the author's in the editor", async () => {
    const { onOpen, dialog } = mount();
    await userEvent.click(await within(dialog).findByRole("button", { name: "Play Winter" }));
    expect(onOpen).toHaveBeenLastCalledWith(bobs, false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Edit Summer" }));
    expect(onOpen).toHaveBeenLastCalledWith(mine, true);
  });

  it("says when there is none", async () => {
    mockApi.listSlideshows.mockResolvedValue([]);
    const { dialog } = mount();
    expect(await within(dialog).findByText(/No slideshows yet/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "New slideshow…" })).toBeInTheDocument();
  });

  it("says why the list could not be loaded, and tries again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.listSlideshows.mockRejectedValueOnce(new ApiError("GET failed: 404", 404));
    const { dialog } = mount();
    expect(
      await within(dialog).findByText("Could not load the slideshows: the album no longer exists, or you are no longer a member"),
    ).toBeInTheDocument();
    const retry = within(dialog).getByRole("button", { name: "Try again" });
    expect(retry).toHaveClass("touch:min-h-11");
    await userEvent.click(retry);
    expect(await within(dialog).findByText("Summer")).toBeInTheDocument();
    expect(mockApi.listSlideshows).toHaveBeenCalledTimes(2);
  });

  it("aborts the list when it closes", async () => {
    mockApi.listSlideshows.mockReturnValue(new Promise(() => {}));
    mount();
    const signal = mockApi.listSlideshows.mock.calls[0][1] as AbortSignal;
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(signal.aborted).toBe(true);
  });

  describe("delete", () => {
    it("asks first, then deletes, reloads the list and reports the change", async () => {
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
      const { onChanged, dialog } = mount();
      const remove = await within(dialog).findByRole("button", { name: "Delete Summer" });

      await userEvent.click(remove);
      expect(confirmSpy).toHaveBeenLastCalledWith('Delete the slideshow "Summer"? Its items stay in the album.');
      expect(mockApi.deleteSlideshow).not.toHaveBeenCalled();

      mockApi.listSlideshows.mockResolvedValue([bobs]);
      await userEvent.click(remove);
      expect(mockApi.deleteSlideshow).toHaveBeenCalledWith("s1");
      await waitFor(() => expect(within(dialog).queryByText("Summer")).not.toBeInTheDocument());
      expect(onChanged).toHaveBeenCalledTimes(1);
    });

    it("names whose slideshow the album's owner deletes", async () => {
      const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
      mockApi.listSlideshows.mockResolvedValue([{ ...bobs, can_delete: true }]);
      const { dialog } = mount();
      await userEvent.click(await within(dialog).findByRole("button", { name: "Delete Winter" }));
      expect(confirmSpy).toHaveBeenCalledWith('Delete Bob\'s slideshow "Winter"? Its items stay in the album.');
    });

    it("keeps the button focusable while it deletes, and sends one request", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      let finish!: () => void;
      mockApi.deleteSlideshow.mockReturnValue(new Promise<void>((r) => (finish = r)));
      const { dialog } = mount();
      const remove = await within(dialog).findByRole("button", { name: "Delete Summer" });
      await userEvent.click(remove);
      expect(remove).toHaveTextContent("Deleting…");
      expect(remove).toHaveAttribute("aria-disabled", "true");
      expect(remove).toBeEnabled();
      await userEvent.click(remove);
      expect(mockApi.deleteSlideshow).toHaveBeenCalledTimes(1);
      await act(async () => finish());
    });

    it("says who may delete it on a 403", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.deleteSlideshow.mockRejectedValue(new ApiError("DELETE failed: 403", 403));
      const { onChanged, dialog } = mount();
      await userEvent.click(await within(dialog).findByRole("button", { name: "Delete Summer" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        'Could not delete "Summer": only its author or the album\'s owner can delete it.',
      );
      expect(onChanged).not.toHaveBeenCalled();
    });

    it("takes a slideshow already gone off the list", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      mockApi.deleteSlideshow.mockRejectedValue(new ApiError("DELETE failed: 404", 404));
      const { onChanged, dialog } = mount();
      const remove = await within(dialog).findByRole("button", { name: "Delete Summer" });
      mockApi.listSlideshows.mockResolvedValue([bobs]);
      await userEvent.click(remove);
      await waitFor(() => expect(within(dialog).queryByText("Summer")).not.toBeInTheDocument());
      expect(onChanged).toHaveBeenCalledTimes(1);
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("searches a long list by name or author", async () => {
    const many = Array.from({ length: SEARCH_MIN_ITEMS }, (_, i) =>
      summary({ id: `s${i}`, name: i === 3 ? "Lake trip" : `Show ${i}`, owner_name: i === 5 ? "Carol" : "Me" }),
    );
    mockApi.listSlideshows.mockResolvedValue(many);
    const { dialog } = mount();
    const search = await within(dialog).findByRole("searchbox", { name: "Search slideshows" });
    await userEvent.type(search, "lake");
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(1);
    await userEvent.clear(search);
    await userEvent.type(search, "carol");
    expect(within(dialog).getByText("Show 5")).toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, "nothing like it");
    expect(within(dialog).getByText("No matching slideshows.")).toBeInTheDocument();
  });

  it("has no search field for a short list", async () => {
    const { dialog } = mount();
    await within(dialog).findByText("Summer");
    expect(within(dialog).queryByRole("searchbox")).not.toBeInTheDocument();
  });

  it("makes a new slideshow and opens it in the editor", async () => {
    const created = { ...mine, id: "s9", name: "Family" } as SavedSlideshow;
    mockApi.createSlideshow.mockResolvedValue(created);
    const { onOpen, onChanged, dialog } = mount();
    await userEvent.click(within(dialog).getByRole("button", { name: "New slideshow…" }));
    const make = await screen.findByRole("dialog", { name: "New slideshow" });
    expect(within(make).getByRole("textbox", { name: "Name" })).toHaveValue("Family");
    await userEvent.click(within(make).getByRole("button", { name: "Make slideshow" }));
    expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: "Family" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(created, true);
  });

  it("opens a slideshow made while the new slideshow's dialog was closed but the list stayed", async () => {
    let finish!: (show: SavedSlideshow) => void;
    mockApi.createSlideshow.mockReturnValue(new Promise<SavedSlideshow>((r) => (finish = r)));
    const { onOpen, onCreatedAfterClose, dialog } = mount();
    await userEvent.click(within(dialog).getByRole("button", { name: "New slideshow…" }));
    const make = await screen.findByRole("dialog", { name: "New slideshow" });
    await userEvent.click(within(make).getByRole("button", { name: "Make slideshow" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New slideshow" })).not.toBeInTheDocument());

    const created = { ...mine, id: "s9", name: "Family" } as SavedSlideshow;
    await act(async () => finish(created));
    expect(onOpen).toHaveBeenCalledWith(created, true);
    expect(onCreatedAfterClose).not.toHaveBeenCalled();
  });

  it("only counts a slideshow made after the list closed, and tells the host, opening nothing", async () => {
    let finish!: (show: SavedSlideshow) => void;
    mockApi.createSlideshow.mockReturnValue(new Promise<SavedSlideshow>((r) => (finish = r)));
    const { onOpen, onChanged, onCreatedAfterClose, dialog } = mount();
    await userEvent.click(within(dialog).getByRole("button", { name: "New slideshow…" }));
    const make = await screen.findByRole("dialog", { name: "New slideshow" });
    await userEvent.click(within(make).getByRole("button", { name: "Make slideshow" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New slideshow" })).not.toBeInTheDocument());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    const created = { ...mine, id: "s9", name: "Family" } as SavedSlideshow;
    await act(async () => finish(created));
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(onCreatedAfterClose).toHaveBeenCalledWith(created);
  });

  it("closes the new slideshow's dialog alone on Escape", async () => {
    const { dialog } = mount();
    await userEvent.click(within(dialog).getByRole("button", { name: "New slideshow…" }));
    await screen.findByRole("dialog", { name: "New slideshow" });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New slideshow" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog", { name: 'Slideshows of "Family"' })).toBeInTheDocument();
  });

  it("makes its row buttons finger-sized on touch", async () => {
    mockApi.listSlideshows.mockResolvedValue([mine]);
    const { dialog } = mount();
    for (const name of ["Play Summer", "Edit Summer", "Delete Summer"]) {
      expect(await within(dialog).findByRole("button", { name })).toHaveClass("touch:min-h-11", "touch:min-w-11");
    }
    expect(within(dialog).getByRole("button", { name: "New slideshow…" })).toHaveClass("touch:min-h-11");
  });
});
