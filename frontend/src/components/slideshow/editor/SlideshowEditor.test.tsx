import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError, SLIDESHOW_STALE, type MediaPage } from "@/api/client";
import type { SlideshowPlayerProps } from "@/components/slideshow/SlideshowPlayer";
import { loadVideo, settle, stubImages, stubVideos } from "@/components/slideshow/slideshowTestUtils";
import type { SavedSlideshow, SlideshowItemDetails, SlideshowSaveInput, SlideshowSaveResult } from "@/types";
import { UNSAVED_CONFIRM } from "./editorText";
import {
  makeItem,
  makeMedia,
  makeSavedEntry,
  makeShow,
  photoShow,
  restoreLayout,
  settleHistory,
  stubStripLayout,
  VIEWER,
  waitForSave,
} from "./editorTestUtils";
import { SlideshowEditor, type SlideshowEditorProps } from "./SlideshowEditor";
import { TILE_URL_FRESH_MS } from "./strip";
import { AUTOSAVE_DELAY_MS, SAVE_FAILED, SAVE_GONE } from "./useAutosave";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    SLIDESHOW_STALE: actual.SLIDESHOW_STALE,
    SLIDESHOW_ITEMS_CHANGED: actual.SLIDESHOW_ITEMS_CHANGED,
    api: {
      getSlideshow: vi.fn(),
      saveSlideshow: vi.fn(),
      getMediaUrls: vi.fn(),
      listMediaPage: vi.fn(),
      // A 360° video's own keyframes, which the editor reads for the entry's camera path.
      getKeyframes: vi.fn(),
    },
  };
});

// A 360° entry's stage draws on a renderer that only records: jsdom has no WebGL.
vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

// The player over the editor, as a stand-in: its props, and a button that closes it on an entry.
const player: { props: SlideshowPlayerProps | null; closeOn: number } = { props: null, closeOn: 0 };
vi.mock("@/components/slideshow/SlideshowPlayer", () => ({
  SlideshowPlayer: (props: SlideshowPlayerProps) => {
    player.props = props;
    return (
      <div role="dialog" aria-label="The show">
        <button type="button" onClick={() => props.onClose(player.closeOn)}>
          Close the show
        </button>
      </div>
    );
  },
}));

const mockApi = vi.mocked(api);

// The server behind the mocked API: it stores what is sent, numbers the versions and gives each
// entry its item back; items in `gone` have left the album and are dropped from a save.
const server = {
  items: new Map<string, SlideshowItemDetails>(),
  gone: new Set<string>(),
  show: null as SavedSlideshow | null,
};

function stored(input: SlideshowSaveInput, base: SavedSlideshow): SlideshowSaveResult {
  const kept = input.entries.filter((e) => !server.gone.has(e.media_id));
  const result: SlideshowSaveResult = {
    ...base,
    name: input.name,
    photo_s: input.photo_s,
    transition: input.transition,
    auto_motion: input.auto_motion,
    video_sound: input.video_sound,
    trail: input.trail,
    version: input.version + 1,
    entry_count: kept.length,
    entries: kept.map((e) => ({
      media_id: e.media_id,
      duration_s: e.duration_s ?? null,
      clip_start_s: e.clip_start_s ?? null,
      clip_end_s: e.clip_end_s ?? null,
      sound: e.sound ?? null,
      motion: e.motion ?? null,
      item: server.items.get(e.media_id)!,
    })),
    dropped: input.entries.length - kept.length,
  };
  server.show = result;
  return result;
}

function renderEditor(show: SavedSlideshow, props: Partial<SlideshowEditorProps> = {}) {
  for (const e of show.entries) server.items.set(e.media_id, e.item);
  server.show = show;
  mockApi.saveSlideshow.mockImplementation(async (_id, input) => stored(input, show));
  const all: SlideshowEditorProps = {
    initial: show,
    url: null,
    currentUserId: VIEWER,
    onClose: vi.fn(),
    onSaved: vi.fn(),
    ...props,
  };
  const view = render(<SlideshowEditor {...all} />);
  return { ...view, props: all };
}

const editor = () => screen.getByRole("dialog", { name: /^Edit slideshow: / });
const strip = () => screen.getByRole("listbox", { name: "Entries" });
const options = () => within(strip()).getAllByRole("option");
const option = (n: number) => strip().querySelector<HTMLElement>(`[data-index="${n - 1}"]`)!;
const labels = () => options().map((o) => o.getAttribute("aria-label"));
const toolbar = () => screen.getByRole("toolbar", { name: "Entries" });
const tool = (name: string) => within(toolbar()).getByRole("button", { name });
const headerButton = (name: string) => within(screen.getByRole("banner")).getByRole("button", { name });
const saveStatus = () => editor().querySelector<HTMLElement>("[data-save-status]")!;
const summary = () => editor().querySelector("[data-show-summary]")!.textContent;
const panel = () => screen.getByRole("complementary", { name: "Entry settings" });
// The stage's frame carries the entry's name; the picture inside it is the slide's, with an empty alt.
const previewFrame = () =>
  screen.getByRole("region", { name: "Preview" }).querySelector<HTMLElement>('[aria-roledescription="camera view"]');
const previewImage = () => previewFrame()?.querySelector("img") ?? null;

function press(key: string, init: Partial<KeyboardEventInit> = {}, target: Element | null = document.activeElement) {
  return fireEvent.keyDown(target ?? document.body, { key, ...init });
}

async function goBack() {
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    window.history.back();
    await popped;
  });
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  server.items.clear();
  server.gone.clear();
  player.props = null;
  player.closeOn = 0;
  mockApi.getMediaUrls.mockImplementation(async (id) => ({ url: `https://s3.test/media/${id}`, preview_url: `https://s3.test/preview/${id}.jpg` }));
  mockApi.getKeyframes.mockResolvedValue([]);
  // The stage loads its picture outside the document, as the show does, and draws it once loaded.
  stubImages();
  stubStripLayout(400);
});

afterEach(async () => {
  vi.useRealTimers();
  // Before the stubs go: the stage pauses and empties its video as it unmounts.
  cleanup();
  vi.restoreAllMocks();
  restoreLayout();
  await settleHistory();
});

describe("SlideshowEditor", () => {
  describe("opening", () => {
    it("is a fullscreen view named for the slideshow, with the focus inside", async () => {
      const opener = document.createElement("button");
      document.body.appendChild(opener);
      opener.focus();
      const { unmount } = renderEditor(photoShow(3));
      expect(editor()).toHaveAttribute("aria-modal", "true");
      expect(editor()).toHaveAccessibleName("Edit slideshow: Lake trip");
      expect(editor()).toHaveClass("fixed", "inset-0", "z-[1000]");
      expect(editor()).toHaveFocus();
      expect(screen.getByRole("textbox", { name: "Slideshow name" })).toHaveValue("Lake trip");
      expect(saveStatus()).toHaveTextContent("Saved");
      expect(summary()).toBe("3 entries · about 15 s");
      expect(labels()).toEqual(["1: photo, May 1, 2024, 5 s", "2: photo, May 2, 2024, 5 s", "3: photo, May 3, 2024, 5 s"]);
      expect(option(1)).toHaveAttribute("aria-selected", "true");
      await settle();
      unmount();
      expect(opener).toHaveFocus();
      opener.remove();
    });

    it("shows the active photo's preview, else its original", async () => {
      mockApi.getMediaUrls.mockResolvedValueOnce({ url: "https://s3.test/media/p1", preview_url: null });
      renderEditor(photoShow(2));
      await settle();
      const preview = previewImage();
      expect(preview).toHaveAttribute("src", "https://s3.test/media/p1");
      expect(within(screen.getByRole("region", { name: "Preview" })).getByRole("group", { name: "photo, May 1, 2024" })).toContainElement(
        preview,
      );
      expect(preview).not.toHaveAttribute("crossorigin");
      fireEvent.click(option(2));
      await settle();
      expect(previewImage()).toHaveAttribute("src", "https://s3.test/preview/p2.jpg");
    });

    it("asks for an entry's URLs once within ten minutes", async () => {
      renderEditor(photoShow(2));
      await settle();
      fireEvent.click(option(2));
      await settle();
      fireEvent.click(option(1));
      await settle();
      expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["p1", "p2"]);
    });

    it("keeps an entry shown from the cache on its URLs once they are ten minutes old", async () => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      renderEditor(photoShow(2));
      await settle();
      const preview = () => within(screen.getByRole("region", { name: "Preview" }));
      now += 60_000;
      fireEvent.click(option(2));
      await settle();
      // p1's URLs are 9.5 minutes old: the cache's, without a request.
      now += 8.5 * 60_000;
      fireEvent.click(option(1));
      await settle();
      expect(previewImage()).toHaveAttribute("src", "https://s3.test/preview/p1.jpg");
      // Past ten minutes the editor renders again for a letter of the name: the picture stays.
      now += 60_000;
      fireEvent.change(screen.getByRole("textbox", { name: "Slideshow name" }), { target: { value: "Lake trip!" } });
      await settle();
      expect(previewImage()).toHaveAttribute("src", "https://s3.test/preview/p1.jpg");
      expect(preview().queryByText("Loading…")).toBeNull();
      expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["p1", "p2"]);
      // Shown anew, an entry whose URLs are over ten minutes old asks for new ones; p2's are not.
      fireEvent.click(option(2));
      await settle();
      fireEvent.click(option(1));
      await settle();
      expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["p1", "p2", "p1"]);
      expect(previewImage()).toHaveAttribute("src", "https://s3.test/preview/p1.jpg");
    });

    it("shows a copy of the entry on show anew: on the cache's URLs within ten minutes, on new ones after", async () => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      // URLs that tell one answer from another, as presigned URLs signed at different times do.
      mockApi.getMediaUrls.mockImplementation(async (id) => ({
        url: `https://s3.test/media/${id}?at=${now}`,
        preview_url: `https://s3.test/preview/${id}.jpg?at=${now}`,
      }));
      const asked = now;
      renderEditor(photoShow(1));
      await settle();
      now += 60_000;
      fireEvent.click(tool("Duplicate"));
      await settle();
      expect(option(2)).toHaveAttribute("aria-selected", "true");
      expect(previewImage()).toHaveAttribute("src", `https://s3.test/preview/p1.jpg?at=${asked}`);
      expect(mockApi.getMediaUrls).toHaveBeenCalledTimes(1);

      // Ten minutes after they were asked for, the URLs would run out under the next copy's picture.
      now += 10 * 60_000;
      fireEvent.click(tool("Duplicate"));
      await settle();
      expect(option(3)).toHaveAttribute("aria-selected", "true");
      expect(mockApi.getMediaUrls.mock.calls.map(([id]) => id)).toEqual(["p1", "p1"]);
      expect(previewImage()).toHaveAttribute("src", `https://s3.test/preview/p1.jpg?at=${now}`);
    });

    it("says when an entry cannot be loaded, and tries again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.getMediaUrls.mockRejectedValueOnce(new Error("offline"));
      renderEditor(photoShow(1));
      await settle();
      expect(screen.getByText("Could not load this item.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await settle();
      expect(previewImage()).toBeInTheDocument();
    });

    it("says what to do with a slideshow without entries", () => {
      renderEditor(makeShow([]));
      expect(screen.getAllByText("This slideshow has no entries yet. Add items to it.").length).toBeGreaterThan(0);
      expect(headerButton("Play slideshow")).toHaveAttribute("aria-disabled", "true");
      expect(tool("Play from here")).toHaveAttribute("aria-disabled", "true");
      expect(tool("Add items…")).not.toHaveAttribute("aria-disabled");
      expect(summary()).toBe("No entries");
    });
  });

  describe("the toolbar", () => {
    it("duplicates, removes and moves the selected entries", () => {
      renderEditor(photoShow(3));
      fireEvent.click(tool("Duplicate"));
      expect(labels().map((l) => l!.split(",")[0])).toEqual(["1: photo", "2: photo", "3: photo", "4: photo"]);
      expect(labels()[1]).toContain("May 1, 2024");
      expect(summary()).toBe("4 entries · about 20 s");
      tool("Remove").focus();
      fireEvent.click(tool("Remove"));
      expect(labels()).toHaveLength(3);
      // The next entry is selected, and the button keeps the focus for the next press.
      expect(tool("Remove")).not.toHaveAttribute("aria-disabled");
      expect(tool("Remove")).toHaveFocus();

      fireEvent.click(option(1));
      expect(tool("Move earlier")).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(tool("Move earlier"));
      expect(labels()[0]).toContain("May 1, 2024");
      fireEvent.click(tool("Move later"));
      expect(labels().map((l) => l!.split(", ")[1])).toEqual(["May 2", "May 1", "May 3"]);
    });

    it("sorts by time only when the entries are out of order", () => {
      renderEditor(photoShow(3));
      expect(tool("Sort by time")).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(option(3));
      fireEvent.click(tool("Move earlier"));
      expect(tool("Sort by time")).not.toHaveAttribute("aria-disabled");
      fireEvent.click(tool("Sort by time"));
      expect(labels().map((l) => l!.split(", ")[1])).toEqual(["May 1", "May 2", "May 3"]);
      expect(tool("Sort by time")).toHaveAttribute("aria-disabled", "true");
    });

    it("turns off what the selection cannot do, keeping the buttons focusable", () => {
      renderEditor(photoShow(2));
      fireEvent.click(option(1), { ctrlKey: true });
      for (const name of ["Duplicate", "Remove", "Move earlier", "Move later"]) {
        expect(tool(name)).toHaveAttribute("aria-disabled", "true");
        expect(tool(name)).not.toBeDisabled();
      }
      fireEvent.click(tool("Remove"));
      expect(labels()).toHaveLength(2);
    });

    it("adds items from the album after the selection or where their time fits", async () => {
      const show = photoShow(3);
      const added = [makeMedia("n1", { at: "2024-05-02T18:00:00Z" }), makeMedia("p1", { at: "2024-05-01T10:00:00Z" })];
      mockApi.listMediaPage.mockResolvedValue({ items: added, nextCursor: null } satisfies MediaPage);
      renderEditor(show);
      fireEvent.click(tool("Add items…"));
      await settle();
      const dialog = screen.getByRole("dialog", { name: "Add items" });
      expect(mockApi.listMediaPage.mock.calls[0][0]).toEqual({ album_id: "a1", order: "asc" });
      const n1 = within(dialog).getByRole("button", { name: "Photo, May 2, 2024" });
      expect(within(dialog).getByRole("button", { name: "Photo, May 1, 2024, in the show" })).toHaveTextContent("In show");
      fireEvent.click(n1);
      // In time order: where its time fits by default.
      expect(within(dialog).getByRole("radio", { name: "Where their capture time fits" })).toBeChecked();
      fireEvent.click(within(dialog).getByRole("button", { name: "Add 1 item" }));
      expect(screen.queryByRole("dialog", { name: "Add items" })).toBeNull();
      expect(labels().map((l) => l!.split(", ")[1])).toEqual(["May 1", "May 2", "May 2", "May 3"]);
      expect(option(3)).toHaveAttribute("aria-selected", "true");

      fireEvent.click(option(1));
      fireEvent.click(tool("Add items…"));
      await settle();
      const again = screen.getByRole("dialog", { name: "Add items" });
      fireEvent.click(within(again).getByRole("button", { name: "Photo, May 2, 2024, in the show" }));
      fireEvent.click(within(again).getByRole("radio", { name: "After the selection" }));
      fireEvent.click(within(again).getByRole("button", { name: "Add 1 item" }));
      expect(labels().map((l) => l!.split(", ")[1])).toEqual(["May 1", "May 2", "May 2", "May 2", "May 3"]);
    });

    it("adds nothing past a thousand entries", () => {
      renderEditor(photoShow(1000));
      expect(tool("Add items…")).toHaveAttribute("aria-disabled", "true");
      expect(tool("Duplicate")).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(tool("Add items…"));
      expect(screen.queryByRole("dialog", { name: "Add items" })).toBeNull();
    });
  });

  describe("the panel", () => {
    it("sets one photo's time, and back to the default with an empty field", () => {
      renderEditor(photoShow(2));
      const field = within(panel()).getByLabelText("Duration (seconds)");
      expect(field).toHaveValue("");
      expect(field).toHaveAttribute("placeholder", "5 s");
      expect(field).toHaveAccessibleDescription("0.5 to 600 seconds. Empty: the slideshow's default, 5 s.");
      fireEvent.change(field, { target: { value: "2,5" } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(labels()[0]).toBe("1: photo, May 1, 2024, 2.5 s");
      expect(field).toHaveValue("2.5");
      fireEvent.change(field, { target: { value: "" } });
      fireEvent.blur(field);
      expect(labels()[0]).toBe("1: photo, May 1, 2024, 5 s");
    });

    it("says why a photo's time is refused", () => {
      renderEditor(photoShow(1));
      const field = within(panel()).getByLabelText("Duration (seconds)");
      fireEvent.change(field, { target: { value: "700" } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(within(panel()).getByText("A photo stays 0.5 to 600 seconds.")).toBeInTheDocument();
      expect(labels()[0]).toContain("5 s");
    });

    it("starts the duration field afresh for another photo, dropping a refused time", () => {
      renderEditor(photoShow(2));
      const field = () => within(panel()).getByLabelText("Duration (seconds)");
      field().focus();
      fireEvent.change(field(), { target: { value: "700" } });
      fireEvent.blur(field());
      expect(field()).toHaveAttribute("aria-invalid", "true");
      // Both photos are on the default: the field's stored value reads the same for either.
      fireEvent.click(option(2));
      expect(within(panel()).getByRole("heading", { level: 3 })).toHaveTextContent("Photo, May 2, 2024");
      expect(field()).toHaveValue("");
      expect(field()).not.toHaveAttribute("aria-invalid");
      expect(within(panel()).queryByText("A photo stays 0.5 to 600 seconds.")).toBeNull();
      fireEvent.change(field(), { target: { value: "7" } });
      fireEvent.keyDown(field(), { key: "Enter" });
      expect(labels()).toEqual(["1: photo, May 1, 2024, 5 s", "2: photo, May 2, 2024, 7 s"]);
    });

    it("starts the duration field afresh when the selection takes in another photo", () => {
      renderEditor(photoShow(3));
      const field = () => within(panel()).getByRole("textbox", { name: /^Duration/ });
      field().focus();
      fireEvent.change(field(), { target: { value: "700" } });
      fireEvent.blur(field());
      expect(field()).toHaveAttribute("aria-invalid", "true");
      // Photo 2 joins photo 1: what was typed for photo 1 alone is not for it.
      fireEvent.click(option(2), { shiftKey: true });
      expect(field()).toHaveAccessibleName("Duration of the 2 photos (seconds)");
      expect(field()).toHaveValue("");
      expect(field()).not.toHaveAttribute("aria-invalid");
      // Losing one again keeps what is typed for both: it is still for the one left.
      fireEvent.change(field(), { target: { value: "700" } });
      fireEvent.blur(field());
      fireEvent.click(option(2), { ctrlKey: true });
      expect(field()).toHaveAccessibleName("Duration (seconds)");
      expect(field()).toHaveValue("700");
      expect(field()).toHaveAttribute("aria-invalid", "true");
      fireEvent.change(field(), { target: { value: "7" } });
      fireEvent.keyDown(field(), { key: "Enter" });
      expect(labels().map((l) => l!.split(", ").pop())).toEqual(["7 s", "5 s", "5 s"]);
    });

    it("keeps what is typed, and the focus, when a save drops one of the photos it is for", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      renderEditor(photoShow(3));
      const times = () => labels().map((l) => l!.split(", ").pop());
      fireEvent.click(option(2), { shiftKey: true });
      const field = within(panel()).getByLabelText("Duration of the 2 photos (seconds)");
      field.focus();
      fireEvent.change(field, { target: { value: "4" } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(times()).toEqual(["4 s", "4 s", "5 s"]);
      // The author goes on typing while the save of the 4 s answers that photo 2 left the album.
      fireEvent.change(field, { target: { value: "6" } });
      server.gone.add("p2");
      await waitForSave();
      expect(labels()).toHaveLength(2);
      expect(within(panel()).getByRole("heading", { level: 3 })).toHaveTextContent("Photo, May 1, 2024");
      const after = within(panel()).getByLabelText("Duration (seconds)");
      expect(after).toBe(field);
      expect(after).toHaveFocus();
      expect(after).toHaveValue("6");
      // Escape there is the field's, never the editor's close.
      fireEvent.keyDown(after, { key: "Escape" });
      expect(editor()).toBeInTheDocument();
      expect(after).toHaveValue("4");
      fireEvent.change(after, { target: { value: "6" } });
      fireEvent.keyDown(after, { key: "Enter" });
      expect(times()).toEqual(["6 s", "5 s"]);
    });

    it("puts photos of different times back on the default with an empty field", () => {
      const show = makeShow([
        makeSavedEntry(makeItem("p1"), { duration_s: 3 }),
        makeSavedEntry(makeItem("p2"), { duration_s: 8 }),
      ]);
      renderEditor(show);
      const times = () => labels().map((l) => l!.split(", ").pop());
      fireEvent.click(option(2), { shiftKey: true });
      const field = within(panel()).getByLabelText("Duration of the 2 photos (seconds)");
      expect(field).toHaveValue("");
      expect(field).toHaveAttribute("placeholder", "Mixed");
      expect(field).toHaveAccessibleDescription("0.5 to 600 seconds. Empty: the slideshow's default, 5 s.");
      // Tabbing through it changes nothing.
      field.focus();
      fireEvent.blur(field);
      expect(times()).toEqual(["3 s", "8 s"]);
      // Typed in and emptied again: both photos take the default.
      field.focus();
      fireEvent.change(field, { target: { value: "4" } });
      fireEvent.change(field, { target: { value: "" } });
      fireEvent.blur(field);
      expect(times()).toEqual(["5 s", "5 s"]);
      expect(field).toHaveAttribute("placeholder", "5 s");
      expect(within(panel()).getByLabelText("Duration of the 2 photos (seconds)")).toBe(field);
      // Enter on the empty field does it too.
      fireEvent.click(headerButton("Undo"));
      expect(times()).toEqual(["3 s", "8 s"]);
      expect(field).toHaveAttribute("placeholder", "Mixed");
      fireEvent.keyDown(field, { key: "Enter" });
      expect(times()).toEqual(["5 s", "5 s"]);
    });

    it("sets the time of every selected photo and the sound of every selected video at once", () => {
      const show = makeShow([
        makeSavedEntry(makeItem("p1"), { duration_s: 3 }),
        makeSavedEntry(makeItem("v1", { type: "video", length: 12 })),
        makeSavedEntry(makeItem("p2")),
        makeSavedEntry(makeItem("v2", { type: "video", length: 8 }), { sound: false }),
      ]);
      renderEditor(show);
      strip().querySelector<HTMLElement>("[tabindex='0']")!.focus();
      press("a", { ctrlKey: true });
      expect(within(panel()).getByRole("heading", { name: "4 entries selected" })).toBeInTheDocument();
      const duration = within(panel()).getByLabelText("Duration of the 2 photos (seconds)");
      expect(duration).toHaveAttribute("placeholder", "Mixed");
      fireEvent.change(duration, { target: { value: "4" } });
      fireEvent.keyDown(duration, { key: "Enter" });
      expect(labels().filter((l) => l!.includes("photo")).map((l) => l!.split(", ").pop())).toEqual(["4 s", "4 s"]);

      const sound = within(panel()).getByRole("group", { name: "Sound of the 2 videos" });
      for (const radio of within(sound).getAllByRole("radio")) expect(radio).not.toBeChecked();
      fireEvent.click(within(sound).getByRole("radio", { name: "With sound" }));
      expect(within(sound).getByRole("radio", { name: "With sound" })).toBeChecked();
      fireEvent.click(within(sound).getByRole("radio", { name: "The slideshow's default (with sound)" }));
      expect(within(sound).getByRole("radio", { name: "The slideshow's default (with sound)" })).toBeChecked();
    });

    it("says what to do with nothing selected", () => {
      renderEditor(photoShow(1));
      fireEvent.click(option(1), { ctrlKey: true });
      expect(within(panel()).getByText("Select an entry in the strip to change it.")).toBeInTheDocument();
    });

    it("shows the slideshow's settings and changes them", () => {
      renderEditor(photoShow(3));
      const button = headerButton("Settings");
      expect(button).toHaveAttribute("aria-expanded", "false");
      expect(screen.queryByRole("region", { name: "Slideshow settings" })).toBeNull();
      fireEvent.click(button);
      expect(button).toHaveAttribute("aria-expanded", "true");
      const settings = screen.getByRole("region", { name: "Slideshow settings" });
      expect(button).toHaveAttribute("aria-controls", settings.id);

      fireEvent.change(within(settings).getByLabelText("Default photo duration (seconds)"), { target: { value: "4" } });
      fireEvent.blur(within(settings).getByLabelText("Default photo duration (seconds)"));
      expect(summary()).toBe("3 entries · about 12 s");
      const blank = within(settings).getByLabelText("Default photo duration (seconds)");
      fireEvent.change(blank, { target: { value: "" } });
      fireEvent.blur(blank);
      expect(within(settings).getByText("Enter the default, such as 5.")).toBeInTheDocument();

      fireEvent.click(within(settings).getByRole("radio", { name: "Cut" }));
      expect(within(settings).getByRole("radio", { name: "Cut" })).toBeChecked();
      fireEvent.click(within(settings).getByRole("checkbox", { name: /Automatic motion/ }));
      expect(within(settings).getByRole("checkbox", { name: /Automatic motion/ })).not.toBeChecked();
      fireEvent.click(within(settings).getByRole("radio", { name: "Muted" }));
      expect(within(settings).getByRole("radio", { name: "Muted" })).toBeChecked();
      fireEvent.click(within(settings).getByRole("checkbox", { name: /The map's line/ }));
      expect(within(settings).getByRole("checkbox", { name: /The map's line/ })).not.toBeChecked();

      fireEvent.change(within(settings).getByLabelText("Name"), { target: { value: "Lake trip 2" } });
      expect(screen.getByRole("textbox", { name: "Slideshow name" })).toHaveValue("Lake trip 2");
      expect(editor()).toHaveAccessibleName("Edit slideshow: Lake trip 2");
    });

    it("marks an empty name as refused", () => {
      renderEditor(photoShow(1));
      const name = screen.getByRole("textbox", { name: "Slideshow name" });
      fireEvent.change(name, { target: { value: "   " } });
      expect(name).toHaveAttribute("aria-invalid", "true");
    });
  });

  describe("a video's clip", () => {
    function videoShow() {
      return makeShow([
        makeSavedEntry(makeItem("v1", { type: "video", length: null })),
        makeSavedEntry(makeItem("p1")),
      ]);
    }

    async function stageVideo() {
      await settle();
      const video = screen.getByRole("region", { name: "Preview" }).querySelector("video")!;
      return video;
    }

    it("plays the video without the browser's controls, its timeline once its length is known", async () => {
      stubVideos();
      renderEditor(videoShow());
      const video = await stageVideo();
      expect(video).toHaveAttribute("src", "https://s3.test/media/v1");
      expect(video).not.toHaveAttribute("controls");
      expect(screen.queryByRole("slider")).toBeNull();
      loadVideo(video, { duration: 20 });
      expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "20");
      // The strip still says the server's length is unknown: the clip is what is stored.
      expect(labels()[0]).toContain("length not known");
    });

    it("sets the clip with I and O at the playhead, and the strip marks it", async () => {
      stubVideos();
      renderEditor(videoShow());
      const video = await stageVideo();
      loadVideo(video, { duration: 20 });
      video.currentTime = 4;
      press("i", {}, document.body);
      video.currentTime = 9.5;
      press("o", {}, document.body);
      expect(screen.getByRole("slider", { name: "Clip start" })).toHaveAttribute("aria-valuenow", "4");
      expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "9.5");
      expect(labels()[0]).toBe("1: video, May 12, 2024, 5.5 s, clip");
      // I and O type in a field.
      const start = screen.getByLabelText("Start (seconds)");
      start.focus();
      video.currentTime = 1;
      press("i");
      expect(screen.getByRole("slider", { name: "Clip start" })).toHaveAttribute("aria-valuenow", "4");
      fireEvent.click(screen.getByRole("button", { name: "Clear clip" }));
      expect(labels()[0]).toBe("1: video, May 12, 2024, length not known");
    });

    it("plays the clip and pauses at its end", async () => {
      const { play, pause } = stubVideos();
      renderEditor(
        makeShow([makeSavedEntry(makeItem("v1", { type: "video", length: 20 }), { clip_start_s: 2, clip_end_s: 6 })]),
      );
      const video = await stageVideo();
      loadVideo(video, { duration: 20 });
      // The entry starts where its clip does.
      expect(video.currentTime).toBe(2);
      video.currentTime = 15;
      fireEvent.click(screen.getByRole("button", { name: "Play clip" }));
      expect(video.currentTime).toBe(2);
      expect(play).toHaveBeenCalled();
      await settle();
      expect(screen.getByRole("button", { name: "Pause video" })).toBeInTheDocument();
      video.currentTime = 6;
      fireEvent.timeUpdate(video);
      expect(pause).toHaveBeenCalledTimes(1);
    });

    it("plays and mutes the video with Space and M, but leaves Space to the strip and the buttons", async () => {
      const { play, pause } = stubVideos();
      renderEditor(videoShow());
      const video = await stageVideo();
      loadVideo(video, { duration: 20 });
      editor().focus();
      press(" ", { code: "Space" });
      expect(play).toHaveBeenCalledTimes(1);
      await settle();
      press(" ", { code: "Space" });
      expect(pause).toHaveBeenCalledTimes(1);
      const muted = video.muted;
      press("m", { code: "KeyM" });
      expect(video.muted).toBe(!muted);

      option(1).focus();
      press(" ", { code: "Space" });
      expect(option(1)).toHaveAttribute("aria-selected", "false");
      expect(play).toHaveBeenCalledTimes(1);
      // On a button Space presses it, and M is still the video's.
      const button = screen.getByRole("button", { name: "Set start" });
      button.focus();
      expect(press(" ", { code: "Space" })).toBe(true);
      expect(play).toHaveBeenCalledTimes(1);
      press("m", { code: "KeyM" });
      expect(video.muted).toBe(muted);
      // Not in a text field.
      screen.getByLabelText("Start (seconds)").focus();
      press("m", { code: "KeyM" });
      expect(video.muted).toBe(muted);
    });

    it("plays and pauses with Space on the focused playhead, through the playhead's own handler alone", async () => {
      const { play, pause } = stubVideos();
      renderEditor(videoShow());
      const video = await stageVideo();
      loadVideo(video, { duration: 20 });
      const playhead = within(screen.getByRole("group", { name: "Clip" })).getByRole("slider", { name: "Playhead" });
      playhead.focus();
      // listenVideoKeys stops a key it takes at the window, before anything on the page hears it, and
      // cancels its keyup: a press that reaches the document, with its keyup left alone, toggled the
      // video through the playhead alone, once.
      const heard = vi.fn();
      document.addEventListener("keydown", heard);
      try {
        // Its default prevented: Space would scroll the page.
        expect(press(" ", { code: "Space" })).toBe(false);
        expect(play).toHaveBeenCalledTimes(1);
        expect(pause).not.toHaveBeenCalled();
        expect(heard).toHaveBeenCalledTimes(1);
        expect(fireEvent.keyUp(playhead, { key: " ", code: "Space" })).toBe(true);
        await settle();
        // A held key repeats, and a repeat toggles nothing.
        expect(press(" ", { code: "Space", repeat: true })).toBe(false);
        expect(play).toHaveBeenCalledTimes(1);
        expect(pause).not.toHaveBeenCalled();
        // The next press pauses it, once.
        expect(press(" ", { code: "Space" })).toBe(false);
        expect(pause).toHaveBeenCalledTimes(1);
        expect(play).toHaveBeenCalledTimes(1);
        expect(heard).toHaveBeenCalledTimes(3);
        expect(playhead).toHaveFocus();
      } finally {
        document.removeEventListener("keydown", heard);
      }
    });
  });

  describe("undo and redo", () => {
    it("undo and redo with the buttons", () => {
      renderEditor(photoShow(3));
      expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");
      expect(headerButton("Redo")).toHaveAttribute("aria-disabled", "true");
      fireEvent.click(tool("Remove"));
      expect(labels()).toHaveLength(2);
      fireEvent.click(headerButton("Undo"));
      expect(labels()).toHaveLength(3);
      expect(headerButton("Redo")).not.toHaveAttribute("aria-disabled");
      fireEvent.click(headerButton("Redo"));
      expect(labels()).toHaveLength(2);
    });

    it("undo and redo with Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y, but not in a text field", () => {
      renderEditor(photoShow(3));
      option(1).focus();
      press("Delete");
      expect(labels()).toHaveLength(2);
      press("z", { ctrlKey: true });
      expect(labels()).toHaveLength(3);
      press("Z", { ctrlKey: true, shiftKey: true });
      expect(labels()).toHaveLength(2);
      press("z", { metaKey: true });
      expect(labels()).toHaveLength(3);
      press("y", { ctrlKey: true });
      expect(labels()).toHaveLength(2);

      const name = screen.getByRole("textbox", { name: "Slideshow name" });
      name.focus();
      expect(press("z", { ctrlKey: true })).toBe(true);
      expect(labels()).toHaveLength(2);

      // A checkbox takes no text: Ctrl+Z there still undoes.
      fireEvent.click(headerButton("Settings"));
      const box = screen.getByRole("checkbox", { name: /Automatic motion/ });
      box.focus();
      press("z", { ctrlKey: true });
      expect(labels()).toHaveLength(3);
    });

    it("undoes a name typed letter by letter in one step", () => {
      renderEditor(photoShow(1));
      const name = screen.getByRole("textbox", { name: "Slideshow name" });
      for (const value of ["Lake trip!", "Lake trip!!", "Lake trip!!!"]) fireEvent.change(name, { target: { value } });
      fireEvent.click(headerButton("Undo"));
      expect(name).toHaveValue("Lake trip");
    });
  });

  describe("saving", () => {
    it("saves a second after the last change and reports the stored slideshow", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { props } = renderEditor(photoShow(3));
      fireEvent.click(tool("Remove"));
      expect(saveStatus()).toHaveTextContent("Saving…");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS / 2);
      });
      fireEvent.click(tool("Remove"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(AUTOSAVE_DELAY_MS - 1);
      });
      expect(mockApi.saveSlideshow).not.toHaveBeenCalled();
      await waitForSave();
      expect(mockApi.saveSlideshow).toHaveBeenCalledTimes(1);
      const [id, input] = mockApi.saveSlideshow.mock.calls[0];
      expect(id).toBe("s1");
      expect(input.version).toBe(1);
      expect(input.entries.map((e) => e.media_id)).toEqual(["p3"]);
      expect(saveStatus()).toHaveTextContent("Saved");
      expect(props.onSaved).toHaveBeenCalledWith(expect.objectContaining({ version: 2, entry_count: 1 }));
    });

    it("sends each entry's own settings", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      renderEditor(makeShow([makeSavedEntry(makeItem("v1", { type: "video", length: 10 })), makeSavedEntry(makeItem("p1"))]));
      fireEvent.click(within(panel()).getByRole("radio", { name: "Muted" }));
      fireEvent.click(option(2));
      const field = within(panel()).getByLabelText("Duration (seconds)");
      fireEvent.change(field, { target: { value: "7" } });
      fireEvent.keyDown(field, { key: "Enter" });
      await waitForSave();
      expect(mockApi.saveSlideshow.mock.calls[0][1].entries).toEqual([
        { media_id: "v1", duration_s: null, clip_start_s: null, clip_end_s: null, sound: false, motion: null },
        { media_id: "p1", duration_s: 7, clip_start_s: null, clip_end_s: null, sound: null, motion: null },
      ]);
    });

    it("says why a save failed and tries again", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(console, "error").mockImplementation(() => {});
      renderEditor(photoShow(2));
      mockApi.saveSlideshow.mockRejectedValueOnce(new ApiError("PUT failed", 500));
      fireEvent.click(tool("Remove"));
      await waitForSave();
      expect(saveStatus()).toHaveTextContent(SAVE_FAILED);
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await settle();
      expect(mockApi.saveSlideshow).toHaveBeenCalledTimes(2);
      expect(saveStatus()).toHaveTextContent("Saved");
    });

    it("stops on a slideshow saved elsewhere, and reloads it as it is now", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(console, "error").mockImplementation(() => {});
      renderEditor(photoShow(3));
      mockApi.saveSlideshow.mockRejectedValueOnce(new ApiError("PUT failed", 409, SLIDESHOW_STALE));
      fireEvent.click(tool("Remove"));
      await waitForSave();
      const banner = screen.getByRole("alert");
      expect(banner).toHaveTextContent(
        "This slideshow was changed in another tab or window. Your changes here are not saved. Reload to edit it as it is now.",
      );
      expect(saveStatus()).toHaveTextContent("Not saved");
      // Nothing more is sent until it reloads.
      fireEvent.click(tool("Remove"));
      await waitForSave();
      expect(mockApi.saveSlideshow).toHaveBeenCalledTimes(1);

      const elsewhere = photoShow(5, { name: "Renamed elsewhere", version: 7 });
      mockApi.getSlideshow.mockResolvedValueOnce(elsewhere);
      fireEvent.click(within(banner).getByRole("button", { name: "Reload" }));
      await settle();
      expect(mockApi.getSlideshow).toHaveBeenCalledWith("s1", expect.objectContaining({ includeTiles: true }));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("textbox", { name: "Slideshow name" })).toHaveValue("Renamed elsewhere");
      expect(labels()).toHaveLength(5);
      expect(saveStatus()).toHaveTextContent("Saved");
      expect(headerButton("Undo")).toHaveAttribute("aria-disabled", "true");

      fireEvent.click(tool("Remove"));
      await waitForSave();
      expect(mockApi.saveSlideshow.mock.lastCall![1].version).toBe(7);
    });

    it("says when the reload fails", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.spyOn(console, "error").mockImplementation(() => {});
      renderEditor(photoShow(2));
      mockApi.saveSlideshow.mockRejectedValueOnce(new ApiError("PUT failed", 409, SLIDESHOW_STALE));
      fireEvent.click(tool("Remove"));
      await waitForSave();
      mockApi.getSlideshow.mockRejectedValueOnce(new ApiError("GET failed", 404));
      fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Reload" }));
      await settle();
      expect(screen.getByRole("alert")).toHaveTextContent(SAVE_GONE);
    });

    it("drops the entries whose items left the album, and says so", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      renderEditor(photoShow(4));
      server.gone.add("p2");
      server.gone.add("p3");
      fireEvent.click(option(4));
      fireEvent.click(tool("Duplicate"));
      await waitForSave();
      const notice = screen.getAllByText("2 entries were removed: their items left the album.").find((p) => !p.closest(".sr-only"));
      expect(notice).toBeInTheDocument();
      expect(labels().map((l) => l!.split(", ")[1])).toEqual(["May 1", "May 4", "May 4"]);
      // Said once to a screen reader, as the editor did it by itself.
      expect(editor().querySelector("p.sr-only[role=status]")).toHaveTextContent("2 entries were removed");
      // No second save for it.
      await waitForSave();
      expect(mockApi.saveSlideshow).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(screen.getAllByText(/were removed/).every((p) => p.matches(".sr-only"))).toBe(true);
    });
  });

  describe("playing", () => {
    it("plays the show from the first entry, mounted inside the click", () => {
      renderEditor(photoShow(3, { transition: "cut" }));
      fireEvent.click(option(2));
      let mountedInClick = false;
      const afterReact = () => {
        mountedInClick = screen.queryByRole("dialog", { name: "The show" }) !== null;
      };
      document.addEventListener("click", afterReact);
      try {
        fireEvent.click(headerButton("Play slideshow"));
      } finally {
        document.removeEventListener("click", afterReact);
      }
      expect(mountedInClick).toBe(true);
      expect(player.props!.startIndex).toBe(0);
      expect(player.props!.title).toBe("Lake trip");
      expect(player.props!.entries.map((e) => e.item.id)).toEqual(["p1", "p2", "p3"]);
      expect(player.props!.settings.transition).toBe("cut");
      expect(player.props!.currentUserId).toBe(VIEWER);
      expect(player.props!.url).toBeUndefined();
    });

    it("plays from the active entry, and shows the entry it closed on", async () => {
      renderEditor(photoShow(4));
      fireEvent.click(option(2));
      fireEvent.click(tool("Play from here"));
      expect(player.props!.startIndex).toBe(1);
      // The stage shows nothing under the show: no second video, no URL asked for.
      expect(screen.getByRole("region", { name: "Preview" }).querySelector("img")).toBeNull();
      // Every key is the show's.
      press("Escape", {}, document.body);
      press("Delete", {}, document.body);
      expect(screen.getByRole("dialog", { name: "The show" })).toBeInTheDocument();
      player.closeOn = 3;
      fireEvent.click(screen.getByRole("button", { name: "Close the show" }));
      expect(screen.queryByRole("dialog", { name: "The show" })).toBeNull();
      expect(option(4)).toHaveAttribute("aria-selected", "true");
      expect(options().filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
      await settle();
      expect(previewImage()).toHaveAttribute("src", "https://s3.test/preview/p4.jpg");
    });

    it("gives each opening a show of its own, as the slideshow is then", () => {
      renderEditor(photoShow(2));
      fireEvent.click(headerButton("Play slideshow"));
      const first = player.props;
      fireEvent.click(screen.getByRole("button", { name: "Close the show" }));
      fireEvent.click(tool("Remove"));
      fireEvent.click(headerButton("Play slideshow"));
      expect(player.props).not.toBe(first);
      expect(player.props!.entries).toHaveLength(1);
    });
  });

  describe("closing, keys and focus", () => {
    it("closes on its button and on Escape", () => {
      const { props } = renderEditor(photoShow(1));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(props.onClose).toHaveBeenCalledTimes(1);
      press("Escape", {}, document.body);
      expect(props.onClose).toHaveBeenCalledTimes(2);
    });

    it("leaves Escape to a text field, a dialog over it and a drag in the strip", async () => {
      mockApi.listMediaPage.mockResolvedValue({ items: [], nextCursor: null });
      const { props } = renderEditor(photoShow(3));
      press("Escape", {}, screen.getByRole("textbox", { name: "Slideshow name" }));
      expect(props.onClose).not.toHaveBeenCalled();

      fireEvent.click(tool("Add items…"));
      await settle();
      press("Escape", {}, screen.getByRole("dialog", { name: "Add items" }));
      expect(screen.queryByRole("dialog", { name: "Add items" })).toBeNull();
      expect(props.onClose).not.toHaveBeenCalled();

      const scroller = strip().parentElement!;
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, clientX: 50, clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 250, clientY: 50 });
      press("Escape", {}, option(1));
      expect(props.onClose).not.toHaveBeenCalled();
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: 250, clientY: 50 });
    });

    it("sends a change still waiting before it closes", async () => {
      const { props } = renderEditor(photoShow(3));
      let answer!: () => void;
      mockApi.saveSlideshow.mockImplementationOnce(
        (_id, input) => new Promise((resolve) => (answer = () => resolve(stored(input, photoShow(3))))),
      );
      fireEvent.click(tool("Remove"));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await settle();
      expect(mockApi.saveSlideshow).toHaveBeenCalledTimes(1);
      expect(props.onClose).not.toHaveBeenCalled();
      await act(async () => answer());
      await settle();
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("asks before it closes on changes it cannot save", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      const { props } = renderEditor(photoShow(3));
      mockApi.saveSlideshow.mockRejectedValue(new ApiError("PUT failed", 500));
      fireEvent.click(tool("Remove"));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await settle();
      expect(confirm).toHaveBeenCalledWith(UNSAVED_CONFIRM);
      expect(props.onClose).not.toHaveBeenCalled();
      expect(editor()).toBeInTheDocument();
      confirm.mockReturnValue(true);
      press("Escape", {}, document.body);
      await settle();
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("closes on the back gesture, and keeps its entry when the author stays", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      const { props } = renderEditor(photoShow(3));
      await settleHistory();
      mockApi.saveSlideshow.mockRejectedValue(new ApiError("PUT failed", 500));
      fireEvent.click(tool("Remove"));
      await goBack();
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(props.onClose).not.toHaveBeenCalled();
      // A new entry: back still closes it.
      await settleHistory();
      confirm.mockReturnValue(true);
      await goBack();
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("neither asks nor closes once it has gone while its close waited for a save", async () => {
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      const { props, unmount } = renderEditor(photoShow(2));
      let answer!: () => void;
      mockApi.saveSlideshow.mockImplementationOnce(
        (_id, input) => new Promise((resolve) => (answer = () => resolve(stored(input, photoShow(2))))),
      );
      fireEvent.change(screen.getByRole("textbox", { name: "Slideshow name" }), { target: { value: "Lake trip 2" } });
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await settle();
      expect(mockApi.saveSlideshow).toHaveBeenCalledTimes(1);
      // The page under the editor went (a second back), with the editor.
      unmount();
      await act(async () => answer());
      await settle();
      expect(confirm).not.toHaveBeenCalled();
      expect(props.onClose).not.toHaveBeenCalled();
    });

    it("leaves the focus in the name after a key in the strip that changed nothing", () => {
      renderEditor(photoShow(3));
      option(1).focus();
      // The first entry already: nothing changes.
      press("ArrowLeft");
      const name = screen.getByRole("textbox", { name: "Slideshow name" });
      name.focus();
      fireEvent.change(name, { target: { value: "Lake trip!" } });
      expect(name).toHaveFocus();
      press("Backspace");
      expect(labels()).toHaveLength(3);
    });

    it("shows its URL while open", async () => {
      const before = window.location.pathname;
      renderEditor(photoShow(1), { url: "/albums/a1/slideshows/s1/edit" });
      await settleHistory();
      expect(window.location.pathname).toBe("/albums/a1/slideshows/s1/edit");
      cleanup();
      await settleHistory();
      expect(window.location.pathname).toBe(before);
    });

    it("keeps Tab inside", () => {
      renderEditor(photoShow(2));
      // The focus fell to <body>.
      editor().blur();
      press("Tab", {}, document.body);
      expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
      press("Tab", { shiftKey: true });
      // The last control is the strip's active tile.
      expect(option(1)).toHaveFocus();
      press("Tab");
      expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
    });
  });

  describe("tiles", () => {
    it("asks for the slideshow again when a tile fails on data over 50 minutes old", async () => {
      const t0 = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValue(t0);
      renderEditor(photoShow(2));
      const img = option(1).querySelector("img")!;
      fireEvent.error(img);
      expect(mockApi.getSlideshow).not.toHaveBeenCalled();
      // A tile that fails on fresh data stays the kind's icon.
      expect(option(1).querySelector("[data-placeholder]")).not.toBeNull();

      now.mockReturnValue(t0 + TILE_URL_FRESH_MS);
      const fresh = photoShow(2);
      fresh.entries[1] = makeSavedEntry(makeItem("p2", { at: fresh.entries[1].item.taken_at, tile: "https://s3.test/tile/p2-new.webp" }));
      mockApi.getSlideshow.mockResolvedValueOnce(fresh);
      fireEvent.error(option(2).querySelector("img")!);
      fireEvent.error(option(2).querySelector("img") ?? option(2));
      await settle();
      expect(mockApi.getSlideshow).toHaveBeenCalledTimes(1);
      expect(mockApi.getSlideshow).toHaveBeenCalledWith("s1", expect.objectContaining({ includeTiles: true }));
      expect(option(2).querySelector("img")).toHaveAttribute("src", "https://s3.test/tile/p2-new.webp");
    });
  });

  it("gives its controls 44 px targets on touch", async () => {
    stubVideos();
    // The 360° video's own keyframes, which its entry follows without a path of its own.
    mockApi.getKeyframes.mockResolvedValue([
      { time: 0, yaw: 0.4, pitch: 0.1, fov: 60 },
      { time: 10, yaw: 1.4, pitch: 0.1, fov: 60 },
    ]);
    renderEditor(
      makeShow([
        // A photo with a path of two keyframes, at 1 s and 4 s of its 5.
        makeSavedEntry(makeItem("p1"), {
          motion: [
            { t: 0.2, x: 0.4, y: 0.5, zoom: 2 },
            { t: 0.8, x: 0.6, y: 0.5, zoom: 2 },
          ],
        }),
        makeSavedEntry(makeItem("w1", { type: "video_360", length: 20 })),
      ]),
    );
    await settle();
    const touchTarget = (el: Element) => expect(el).toHaveClass("touch:min-h-11", "touch:min-w-11");
    for (const name of ["Close", "Undo", "Redo", "Play slideshow", "Settings"]) touchTarget(headerButton(name));
    within(toolbar()).getAllByRole("button").forEach(touchTarget);
    expect(screen.getByRole("textbox", { name: "Slideshow name" })).toHaveClass("touch:min-h-11");
    expect(within(panel()).getByLabelText("Duration (seconds)")).toHaveClass("touch:min-h-11");

    // Under the stage: the camera path's stores, the preview's shapes (each label is the target) and
    // the photo's playhead.
    const cameraPath = screen.getByRole("group", { name: "Camera path" });
    const stores = within(cameraPath).getAllByRole("button");
    expect(stores.map((b) => b.textContent)).toEqual(["Set start view", "Add keyframe", "Set end view"]);
    stores.forEach(touchTarget);
    const shapes = within(cameraPath).getAllByRole("radio");
    expect(shapes.map((r) => r.closest("label")?.textContent)).toEqual(["Your screen", "16:9", "4:3", "9:16"]);
    for (const shape of shapes) expect(shape.closest("label")).toHaveClass("touch:min-h-11");
    expect(screen.getByRole("slider", { name: "Playhead" })).toHaveClass("touch:h-11");

    // In the panel's Keyframes section: each keyframe's Go to, Update and Delete, and Clear path.
    const keyframes = within(screen.getByRole("region", { name: "Keyframes" }));
    const rows = keyframes.getAllByRole("button", { name: /^(Go to|Update|Delete) keyframe \d of 2\b/ });
    expect(rows).toHaveLength(6);
    rows.forEach(touchTarget);
    touchTarget(keyframes.getByRole("button", { name: "Clear path" }));

    // A 360° video's: the Go to of each of the video's own keyframes, Own path for this entry, and
    // the clip's track, which takes the pointer for the playhead on it.
    fireEvent.click(option(2));
    await settle();
    const own = within(screen.getByRole("region", { name: "Keyframes" }));
    const goTos = own.getAllByRole("button", { name: /^Go to the video's keyframe \d of 2\b/ });
    expect(goTos).toHaveLength(2);
    goTos.forEach(touchTarget);
    touchTarget(own.getByRole("button", { name: "Own path for this entry" }));
    const playhead = within(screen.getByRole("group", { name: "Clip" })).getByRole("slider", { name: "Playhead" });
    expect(playhead.closest("[data-clip-track]")).toHaveClass("touch:h-11");
    within(screen.getByRole("group", { name: "Camera path" })).getAllByRole("button").forEach(touchTarget);
  });

  it("stays quick with a thousand entries", () => {
    renderEditor(photoShow(1000));
    expect(options().length).toBeLessThan(20);
    option(1).focus();
    const started = performance.now();
    for (let i = 0; i < 20; i++) press("ArrowRight");
    expect(option(21)).toHaveFocus();
    // Generous for a busy machine: a step renders the tiles it changes, not the thousand.
    expect(performance.now() - started).toBeLessThan(3000);
    press("ArrowRight", { altKey: true });
    expect(option(22)).toHaveFocus();
    expect(option(22)).toHaveAttribute("aria-label", "22: photo, May 21, 2024, 5 s");
  });
});
