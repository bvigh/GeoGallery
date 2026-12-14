import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/api/client";
import { SLIDESHOW_SOURCE_GONE } from "@/lib/slideshows";
import type { SavedSlideshow, Trip } from "@/types";
import { NewSlideshowDialog } from "./NewSlideshowDialog";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ApiError: actual.ApiError, api: { get: vi.fn(), createSlideshow: vi.fn() } };
});

const mockApi = api as unknown as { get: ReturnType<typeof vi.fn>; createSlideshow: ReturnType<typeof vi.fn> };

const album = { id: "a1", name: "Family" };

const trips: Trip[] = [
  { id: "t1", name: "Iceland", start_date: "2024-07-01", end_date: "2024-07-14", media_count: 4, cover_key: null, user_edited: false },
  { id: "t2", name: "Tokyo", start_date: "2024-12-20", end_date: null, media_count: 2, cover_key: null, user_edited: true },
];

const made = { id: "s1", album_id: "a1", name: "Family" } as SavedSlideshow;

// The dialog as a host keeps it: open until it closes itself.
function Host({ onCreated, initiallyOpen = true }: { onCreated: (show: SavedSlideshow) => void; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <NewSlideshowDialog open={open} onOpenChange={setOpen} album={album} onCreated={onCreated} />
    </>
  );
}

function mount() {
  const onCreated = vi.fn();
  render(<Host onCreated={onCreated} />);
  return { onCreated, dialog: screen.getByRole("dialog", { name: "New slideshow" }) };
}

const submit = () => screen.getByRole("button", { name: /^(Make slideshow|Making…)$/ });

describe("NewSlideshowDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.get.mockResolvedValue(trips);
    mockApi.createSlideshow.mockResolvedValue(made);
  });

  it("makes a slideshow of all of the album's items, named after the album, and closes", async () => {
    const { onCreated, dialog } = mount();
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveValue("Family");
    expect(within(dialog).getByRole("radio", { name: "All of the album's items" })).toBeChecked();
    expect(within(dialog).getByText(/holds at most 1,000 items/)).toBeInTheDocument();

    await userEvent.click(submit());
    expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: "Family" });
    expect(onCreated).toHaveBeenCalledWith(made);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("sends the name trimmed, and needs one", async () => {
    const { dialog } = mount();
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    await userEvent.clear(name);
    expect(submit()).toBeDisabled();
    await userEvent.type(name, "  Summer  ");
    await userEvent.click(submit());
    expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: "Summer" });
  });

  it("makes one of a trip of the caller's, the first one listed unless another is chosen", async () => {
    const { dialog } = mount();
    await userEvent.click(within(dialog).getByRole("radio", { name: "One of my trips" }));
    const trip = await within(dialog).findByRole("combobox", { name: "Trip" });
    expect(trip).toHaveValue("t1");
    expect(within(dialog).getByText(/The trip's items that are in the album/)).toBeInTheDocument();
    await userEvent.selectOptions(trip, "t2");
    await userEvent.click(submit());
    expect(mockApi.get).toHaveBeenCalledWith("/trips");
    expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: "Family", trip_id: "t2" });
  });

  it.each([
    ["no trips", () => Promise.resolve([]), "You have no trips."],
    ["a null list", () => Promise.resolve(null), "You have no trips."],
    ["a list that cannot be loaded", () => Promise.reject(new Error("offline")), "Could not load your trips."],
  ])("says so with %s, and makes nothing", async (_name, answer, text) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.get.mockImplementation(answer);
    const { dialog } = mount();
    await userEvent.click(within(dialog).getByRole("radio", { name: "One of my trips" }));
    expect(await within(dialog).findByText(text)).toBeInTheDocument();
    expect(within(dialog).getByText("Choose one of your trips.")).toBeInTheDocument();
    expect(submit()).toBeDisabled();
  });

  it("makes one of a date range, either end open", async () => {
    const { dialog } = mount();
    await userEvent.click(within(dialog).getByRole("radio", { name: "A date range" }));
    expect(within(dialog).getByText("Choose a first day, a last day or both.")).toBeInTheDocument();
    expect(submit()).toBeDisabled();

    const from = within(dialog).getByLabelText("From");
    const to = within(dialog).getByLabelText("To");
    fireEvent.change(from, { target: { value: "2024-07-10" } });
    fireEvent.change(to, { target: { value: "2024-07-01" } });
    expect(within(dialog).getByText("The first day is after the last.")).toBeInTheDocument();
    expect(submit()).toBeDisabled();

    fireEvent.change(to, { target: { value: "" } });
    await userEvent.click(submit());
    expect(mockApi.createSlideshow).toHaveBeenLastCalledWith("a1", { name: "Family", from_date: "2024-07-10" });
  });

  it("sends both ends of a range", async () => {
    const { dialog } = mount();
    await userEvent.click(within(dialog).getByRole("radio", { name: "A date range" }));
    fireEvent.change(within(dialog).getByLabelText("From"), { target: { value: "2024-07-01" } });
    fireEvent.change(within(dialog).getByLabelText("To"), { target: { value: "2024-07-01" } });
    await userEvent.click(submit());
    expect(mockApi.createSlideshow).toHaveBeenCalledWith("a1", { name: "Family", from_date: "2024-07-01", to_date: "2024-07-01" });
  });

  it.each([
    ["a 409's reason", new ApiError("POST failed: 409", 409, "This selection has 1,450 items. A slideshow holds at most 1,000."), "This selection has 1,450 items. A slideshow holds at most 1,000."],
    ["a 400's reason", new ApiError("POST failed: 400", 400, "invalid to_date"), "invalid to_date"],
    ["a 404", new ApiError("POST failed: 404", 404), SLIDESHOW_SOURCE_GONE],
    ["another failure", new ApiError("POST failed: 500", 500), "Could not make the slideshow."],
  ])("shows %s and keeps the entries", async (_name, err, text) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockApi.createSlideshow.mockRejectedValue(err);
    const { onCreated, dialog } = mount();
    await userEvent.click(within(dialog).getByRole("radio", { name: "A date range" }));
    fireEvent.change(within(dialog).getByLabelText("From"), { target: { value: "2024-07-01" } });
    await userEvent.click(submit());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(text);
    expect(onCreated).not.toHaveBeenCalled();
    expect(within(dialog).getByLabelText("From")).toHaveValue("2024-07-01");
    expect(submit()).toBeEnabled();
  });

  it("sends one request however often it is pressed, and says it is busy", async () => {
    let finish!: (show: SavedSlideshow) => void;
    mockApi.createSlideshow.mockReturnValue(new Promise((r) => (finish = r)));
    const { onCreated, dialog } = mount();
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.submit(name.closest("form")!);
    fireEvent.submit(name.closest("form")!);
    expect(await within(dialog).findByRole("button", { name: "Making…" })).toBeDisabled();
    expect(mockApi.createSlideshow).toHaveBeenCalledTimes(1);
    await act(async () => finish(made));
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  it("submits on Enter in the name field but not in a radio button or a date field", async () => {
    const { dialog } = mount();
    const range = within(dialog).getByRole("radio", { name: "A date range" });
    await userEvent.click(range);
    fireEvent.change(within(dialog).getByLabelText("From"), { target: { value: "2024-07-01" } });
    expect(fireEvent.keyDown(range, { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(within(dialog).getByLabelText("From"), { key: "Enter" })).toBe(false);
    expect(mockApi.createSlideshow).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(within(dialog).getByRole("textbox", { name: "Name" }), { key: "Enter" })).toBe(true);
  });

  it("starts afresh on every opening", async () => {
    const { dialog } = mount();
    await userEvent.type(within(dialog).getByRole("textbox", { name: "Name" }), " edited");
    await userEvent.click(within(dialog).getByRole("radio", { name: "A date range" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "Open" }));
    const again = await screen.findByRole("dialog", { name: "New slideshow" });
    expect(within(again).getByRole("textbox", { name: "Name" })).toHaveValue("Family");
    expect(within(again).getByRole("radio", { name: "All of the album's items" })).toBeChecked();
    expect(mockApi.get).toHaveBeenCalledTimes(2);
  });

  it("hands over a slideshow made after the dialog was closed, since it exists", async () => {
    let finish!: (show: SavedSlideshow) => void;
    mockApi.createSlideshow.mockReturnValue(new Promise((r) => (finish = r)));
    const { onCreated } = mount();
    await userEvent.click(submit());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await act(async () => finish(made));
    expect(onCreated).toHaveBeenCalledWith(made);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("makes its choices and fields finger-sized on touch", async () => {
    const { dialog } = mount();
    for (const name of ["All of the album's items", "One of my trips", "A date range"]) {
      expect(within(dialog).getByRole("radio", { name }).closest("label")).toHaveClass("touch:min-h-11");
    }
    expect(within(dialog).getByRole("textbox", { name: "Name" })).toHaveClass("touch:min-h-11", "touch:text-base");
    expect(submit()).toHaveClass("touch:min-h-11");
    await userEvent.click(within(dialog).getByRole("radio", { name: "One of my trips" }));
    expect(await within(dialog).findByRole("combobox", { name: "Trip" })).toHaveClass("touch:min-h-11");
  });
});
