import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/api/client";
import { restoreLayout, stubStripLayout } from "@/components/slideshow/editor/editorTestUtils";
import { drawnTransform, withVideoSound } from "@/components/viewer/viewerTestUtils";
import { flatTransform, flatViewAt } from "@/lib/cameraPath";
import { BACK_DEPTH_KEY } from "@/lib/history";
import { toTransform } from "@/lib/zoom";
import type { FlatKeyframe, SavedSlideshow, SavedSlideshowEntry, SlideshowSaveInput, SlideshowSaveResult } from "@/types";
import { catchMedia, settle, showClock, stubImages } from "./slideshowTestUtils";
import { SlideshowView, type SlideshowViewProps } from "./SlideshowView";

// The saved slideshow's views together (#103): SlideshowView with the real editor, and the real
// player over the editor, as the Albums page opens them from a link. Each is tested apart with the
// others as stand-ins; here the history entries, the keys and the focus pass from one to the next.

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ...actual,
    api: {
      getSlideshow: vi.fn(),
      saveSlideshow: vi.fn(),
      getMediaUrls: vi.fn(),
      getMediaUrl: vi.fn(),
      getKeyframes: vi.fn(),
      listMediaPage: vi.fn(),
    },
  };
});

// jsdom has no WebGL. The rest of three.js runs for real.
vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("@/components/viewer/viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

// The player's corner map, without Leaflet's layout.
vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: ReactNode }) => <div data-testid="map">{children}</div>,
  TileLayer: () => null,
  CircleMarker: () => null,
  Marker: () => null,
  Polyline: () => null,
  useMap: () => ({
    flyTo: vi.fn(),
    setView: vi.fn(),
    fitBounds: vi.fn(),
    getSize: () => ({ x: 288, y: 192 }),
    on: vi.fn(),
    off: vi.fn(),
    invalidateSize: vi.fn(),
    getContainer: () => document.createElement("div"),
    keyboard: { disable: vi.fn() },
    attributionControl: { setPrefix: vi.fn() },
  }),
  useMapEvents: () => null,
}));

const mockApi = vi.mocked(api);

const ALBUM = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
const SHOW = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
const ME = "u-me";
const PLAY_URL = `/albums/${ALBUM}/slideshows/${SHOW}`;
const EDIT_URL = `${PLAY_URL}/edit`;

function entry(id: string, day: number): SavedSlideshowEntry {
  return {
    media_id: id,
    duration_s: null,
    clip_start_s: null,
    clip_end_s: null,
    sound: null,
    motion: null,
    item: {
      id,
      filename: `${id}.jpg`,
      media_type: "photo",
      lat: 47.5,
      lng: 19.05,
      gps_confidence: 1,
      taken_at: new Date(Date.UTC(2024, 4, day, 10)).toISOString(),
      owner_id: ME,
      owner_name: "Me",
      initial_yaw: null,
      initial_pitch: null,
      initial_fov: null,
      duration_sec: null,
      width_px: 4000,
      height_px: 3000,
      tile: null,
    },
  };
}

function saved(fields: Partial<SavedSlideshow> = {}): SavedSlideshow {
  const entries = [entry("m1", 1), entry("m2", 2), entry("m3", 3)];
  return {
    id: SHOW,
    album_id: ALBUM,
    album_name: "Family",
    name: "Summer",
    owner_id: ME,
    owner_name: "Me",
    is_author: true,
    can_delete: true,
    entry_count: entries.length,
    length_s: 15,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    version: 4,
    photo_s: 5,
    transition: "fade",
    auto_motion: true,
    video_sound: true,
    trail: true,
    entries,
    ...fields,
  };
}

const depth = () => ((window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] as number) ?? 0;
const here = () => window.location.pathname + window.location.search;

// jsdom traverses history in zero-delay timer steps; enough rounds let a traversal land.
async function settleHistory() {
  await act(async () => {
    for (let round = 0; round < 12; round++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(props: Partial<SlideshowViewProps> = {}) {
  const onClose = vi.fn();
  const onUnavailable = vi.fn();
  const onChanged = vi.fn();
  const result = render(
    <SlideshowView
      albumId={ALBUM}
      slideshowId={SHOW}
      edit
      url={EDIT_URL}
      currentUserId={ME}
      onClose={onClose}
      onUnavailable={onUnavailable}
      onChanged={onChanged}
      {...props}
    />,
    { wrapper: withVideoSound(false) },
  );
  return { onClose, onUnavailable, onChanged, ...result };
}

const editor = () => screen.getByRole("dialog", { name: "Edit slideshow: Summer" });
const playerDialog = () => screen.queryByRole("dialog", { name: "Slideshow: Summer" });
const strip = () => screen.getByRole("listbox", { name: "Entries" });
const option = (n: number) => strip().querySelector<HTMLElement>(`[data-index="${n - 1}"]`)!;

describe("SlideshowView with the editor and the player", () => {
  let clock: ReturnType<typeof showClock>;

  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, "", "/albums");
    clock = showClock();
    catchMedia();
    stubImages();
    stubStripLayout(400);
    mockApi.getSlideshow.mockResolvedValue(saved());
    mockApi.getMediaUrls.mockImplementation(async (id) => ({ url: `https://s3.test/${id}`, preview_url: null }));
    mockApi.getMediaUrl.mockImplementation(async (id) => `https://s3.test/${id}`);
    mockApi.getKeyframes.mockResolvedValue([]);
  });

  afterEach(async () => {
    cleanup();
    restoreLayout();
    vi.restoreAllMocks();
    // The views' entries are popped before the next test looks at history.
    await settleHistory();
  });

  it("opens an edit link in the editor on the view's own entry, with the focus, and closes it on Escape", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const { onClose, unmount } = mount();
    await settle();
    await settleHistory();

    expect(mockApi.getSlideshow).toHaveBeenCalledWith(SHOW, { includeTiles: true, signal: expect.any(AbortSignal) });
    expect(editor()).toHaveFocus();
    // The editor took over the loading shell's entry: one entry, showing the edit URL.
    expect(depth()).toBe(1);
    expect(here()).toBe(EDIT_URL);

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    unmount();
    expect(opener).toHaveFocus();
    await settleHistory();
    expect(depth()).toBe(0);
    expect(here()).toBe("/albums");
    opener.remove();
  });

  it("closes the editor on back", async () => {
    const { onClose } = mount();
    await settle();
    await settleHistory();
    expect(editor()).toBeInTheDocument();

    act(() => window.history.back());
    await settleHistory();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("plays over the editor on an entry of its own that keeps the editor's URL, and gives the keys back when it closes", async () => {
    const { onClose } = mount();
    await settle();
    await settleHistory();

    // Play from here, on the second entry.
    fireEvent.click(option(2));
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Entries" })).getByRole("button", { name: "Play from here" }));
    await settle();
    await settleHistory();
    const player = playerDialog()!;
    expect(player).toBeInTheDocument();
    expect(player).toContainElement(document.activeElement as HTMLElement);
    expect(depth()).toBe(2);
    expect(here()).toBe(EDIT_URL);
    // It plays the show as the editor has it, from the entry chosen.
    expect(within(player).getByText("2 / 3")).toBeInTheDocument();

    // Escape is the player's: the editor stays open.
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle();
    await settleHistory();
    expect(playerDialog()).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(editor()).toBeInTheDocument();
    expect(depth()).toBe(1);
    expect(here()).toBe(EDIT_URL);
    expect(option(2)).toHaveAttribute("aria-selected", "true");

    // Back from a show opened again closes only the show.
    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Play slideshow" }));
    await settle();
    await settleHistory();
    expect(playerDialog()).toBeInTheDocument();
    act(() => window.history.back());
    await settleHistory();
    expect(playerDialog()).not.toBeInTheDocument();
    expect(editor()).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // And now Escape is the editor's again.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  // The stage draws an entry's camera path through the show's own slide (#104): the show starts it
  // from the very view the stage shows at the path's start.
  it("plays an entry's path from the view the editor's stage shows at its start", async () => {
    const path: FlatKeyframe[] = [
      { t: 0, x: 0.3, y: 0.4, zoom: 2 },
      { t: 1, x: 0.7, y: 0.6, zoom: 3 },
    ];
    mockApi.getSlideshow.mockResolvedValue(saved({ entries: [{ ...entry("m1", 1), motion: path }, entry("m2", 2), entry("m3", 3)] }));
    mount();
    await settle();
    await settleHistory();
    await clock.frame();
    // Every element is 400 × 104 here (stubStripLayout): the stage's frame and the show's stage
    // alike, and the photo 4000 × 3000 (stubImages).
    const atStart = toTransform(flatTransform(flatViewAt(path, 0)!, { width: 4000, height: 3000 }, { width: 400, height: 104 }));
    const preview = screen.getByRole("region", { name: "Preview" });
    expect(drawnTransform(preview.querySelector<HTMLElement>('[aria-roledescription="camera view"] img')!)).toBe(atStart);

    fireEvent.click(within(screen.getByRole("toolbar", { name: "Entries" })).getByRole("button", { name: "Play from here" }));
    await settle();
    await settleHistory();
    await clock.frame();
    const player = playerDialog()!;
    expect(within(player).getByText("1 / 3")).toBeInTheDocument();
    expect(drawnTransform(player.querySelector<HTMLElement>('[data-slide="0"] img')!)).toBe(atStart);
  });

  it("saves the author's changes and tells the host", async () => {
    mockApi.saveSlideshow.mockImplementation(
      async (_id: string, input: SlideshowSaveInput): Promise<SlideshowSaveResult> => ({
        ...saved({ name: input.name, version: input.version + 1 }),
        dropped: 0,
      }),
    );
    const { onChanged } = mount();
    await settle();
    await settleHistory();

    fireEvent.change(screen.getByRole("textbox", { name: "Slideshow name" }), { target: { value: "Summer 2024" } });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(mockApi.saveSlideshow).toHaveBeenCalledWith(SHOW, expect.objectContaining({ version: 4, name: "Summer 2024" }));
    expect(onChanged.mock.calls[0][0]).toMatchObject({ id: SHOW, name: "Summer 2024", version: 5 });
  });

  // The Trips page's "Make a slideshow…": the editor has no URL, so back and forward never name
  // the Albums tab under the Trips page.
  it("keeps the page's URL under an editor without one, and under the player over it", async () => {
    window.history.replaceState(null, "", "/trips");
    const { onClose } = mount({ url: null });
    await settle();
    await settleHistory();
    expect(editor()).toHaveFocus();
    expect(depth()).toBe(1);
    expect(here()).toBe("/trips");

    fireEvent.click(within(screen.getByRole("banner")).getByRole("button", { name: "Play slideshow" }));
    await settle();
    await settleHistory();
    expect(playerDialog()).toBeInTheDocument();
    expect(depth()).toBe(2);
    expect(here()).toBe("/trips");

    act(() => window.history.back());
    await settleHistory();
    expect(playerDialog()).not.toBeInTheDocument();
    act(() => window.history.back());
    await settleHistory();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(here()).toBe("/trips");
  });

  it("opens someone else's slideshow from an edit link in the player, on its play URL", async () => {
    mockApi.getSlideshow.mockResolvedValue(saved({ owner_id: "u-bob", owner_name: "Bob", is_author: false, can_delete: false }));
    const { onClose } = mount();
    await settle();
    await settleHistory();

    expect(playerDialog()).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: /^Edit slideshow/ })).not.toBeInTheDocument();
    expect(depth()).toBe(1);
    expect(here()).toBe(PLAY_URL);

    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
