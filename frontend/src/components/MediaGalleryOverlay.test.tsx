import type { ComponentProps, ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api, ApiError } from "@/api/client";
import { MediaGalleryOverlay } from "@/components/MediaGalleryOverlay";
import { AuthContext } from "@/components/auth/AuthContext";
import type { EvidenceViewProps } from "@/components/evidence/EvidenceView";
import type { SlideshowPlayerProps } from "@/components/slideshow/SlideshowPlayer";
import {
  fakeCue,
  stubMediaPlayback,
  stubTextTracks,
  textTrack,
  trackModes,
  withVideoSound,
} from "@/components/viewer/viewerTestUtils";
import { GALLERY_SETTINGS } from "@/lib/slideshow";
import { chooseSubtitles } from "@/lib/subtitles";
import { formatInstant } from "@/lib/time";
import { BACK_DEPTH_KEY } from "@/lib/history";
import { FOLLOWUP_FAILED, FOLLOWUP_FAILED_SHIFT, SHIFT_OUTCOME_UNKNOWN } from "@/lib/timeEdit";
import type { Album, CurrentUser, MediaItem, OrientationKeyframe, SetTakenAtResult } from "@/types";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    api: {
      listMedia: vi.fn(),
      getMediaUrl: vi.fn(),
      getMediaUrls: vi.fn(),
      getKeyframes: vi.fn(),
      listSubtitles: vi.fn(),
      subtitlesUrl: actual.api.subtitlesUrl,
      delete: vi.fn(),
      // The real AlbumMenu in the header.
      listAlbums: vi.fn(),
      mediaAlbums: vi.fn(),
      addToAlbum: vi.fn(),
      removeFromAlbum: vi.fn(),
      // The view editor.
      updateViewSettings: vi.fn(),
      replaceKeyframes: vi.fn(),
      // The capture time editor and the shift dialog.
      setTakenAt: vi.fn(),
      shiftTimes: vi.fn(),
    },
  };
});

// The latest props of the evidence view. EvidenceView.test.tsx tests the view itself; this file's
// Leaflet mock is too narrow for its map.
const evidence = vi.hoisted(() => ({ props: null as EvidenceViewProps | null }));
vi.mock("@/components/evidence/EvidenceView", () => ({
  EvidenceView: (props: EvidenceViewProps) => {
    evidence.props = props;
    return <div data-testid="evidence-view" data-media={props.mediaId} />;
  },
}));

// The latest props of the slideshow player, and how often it rendered. SlideshowPlayer.test.tsx
// tests the player itself, which plays real media elements and draws spheres and a map of its own.
const player = vi.hoisted(() => ({ props: null as SlideshowPlayerProps | null, renders: 0 }));
vi.mock("@/components/slideshow/SlideshowPlayer", () => ({
  SlideshowPlayer: (props: SlideshowPlayerProps) => {
    player.props = props;
    player.renders += 1;
    return <div data-testid="slideshow-player" />;
  },
}));

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children: ReactNode }) => <div data-testid="map">{children}</div>,
  TileLayer: () => null,
  // A button per dot (every located item), so a test can click one.
  CircleMarker: ({ center, eventHandlers }: { center: [number, number]; eventHandlers?: { click?: () => void } }) => (
    <button aria-label={`Dot at ${center.join(",")}`} onClick={() => eventHandlers?.click?.()} />
  ),
  // The current item's marker; it carries its stacking offset.
  Marker: ({
    position,
    eventHandlers,
    zIndexOffset,
  }: {
    position: [number, number];
    eventHandlers?: { click?: () => void };
    zIndexOffset?: number;
  }) => (
    <button
      aria-label={`Marker at ${position.join(",")}`}
      data-z-index-offset={zIndexOffset ?? 0}
      onClick={() => eventHandlers?.click?.()}
    />
  ),
  useMap: () => leafletMap,
  useMapEvents: () => null,
}));

// The one Leaflet map every useMap() gets (the gallery's map controller, the mini map's size sync
// and the location editor). Like Leaflet, it caches a size that only invalidateSize re-measures,
// and it fires "resize" when that size changes.
const leafletMap = vi.hoisted(() => {
  const onResize = new Set<() => void>();
  const shownSize = { x: 288, y: 192 };
  const map = {
    // Leaflet's cached size, and what the container measures right now.
    size: { ...shownSize },
    measured: { ...shownSize },
    flyTo: vi.fn(),
    setView: vi.fn(),
    fitBounds: vi.fn(),
    getZoom: () => 13,
    getSize: () => ({ ...map.size }),
    getContainer: () => document.createElement("div"),
    invalidateSize: vi.fn(() => {
      if (map.size.x === map.measured.x && map.size.y === map.measured.y) return;
      map.size = { ...map.measured };
      for (const fn of [...onResize]) fn();
    }),
    on: (type: string, fn: () => void) => {
      if (type === "resize") onResize.add(fn);
    },
    off: (type: string, fn: () => void) => {
      if (type === "resize") onResize.delete(fn);
    },
    reset() {
      onResize.clear();
      map.size = { ...shownSize };
      map.measured = { ...shownSize };
    },
  };
  return map;
});

vi.mock("leaflet", () => ({
  // canvas: the renderer the gallery draws its dots with.
  default: { divIcon: vi.fn(() => ({})), latLngBounds: vi.fn(() => ({})), canvas: vi.fn(() => ({})) },
}));

// Every URL a 360° viewer was rendered with, in order: the real ones build a WebGL renderer and
// load the texture for each.
const viewerUrls = vi.hoisted(() => [] as string[]);
// What the view editor captures from its viewer: the view on screen and, for a video, the time.
const capturedView = { yaw: 1, pitch: 0.5, fov: 80 };
const capturedTime = 2.5;
type Ref<T> = { current: T | null };
type ViewerProps = {
  url: string;
  contained?: boolean;
  initialYaw?: number | null;
  keyframes?: unknown[];
  captureRef?: Ref<() => typeof capturedView>;
  captureTimeRef?: Ref<() => number>;
  controlRef?: Ref<{ pause: () => void; seek: (t: number) => void; seekAndApply: (t: number) => void }>;
  subtitlesOf?: string;
  subtitleSlot?: HTMLElement | null;
  subtitleKeys?: boolean;
};
// What the 360° viewer on screen was given of its subtitles (Video360.test.tsx tests what it draws).
let sphereSubtitles: Pick<ViewerProps, "subtitlesOf" | "subtitleSlot" | "subtitleKeys"> = {};
function viewerAttrs({ url, initialYaw, keyframes, captureRef, captureTimeRef, controlRef, ...subtitles }: ViewerProps) {
  sphereSubtitles = subtitles;
  viewerUrls.push(url);
  if (captureRef) captureRef.current = () => capturedView;
  if (captureTimeRef) captureTimeRef.current = () => capturedTime;
  if (controlRef) controlRef.current = { pause: () => {}, seek: () => {}, seekAndApply: () => {} };
  return {
    "data-url": url,
    "data-editor": String(!!captureRef),
    "data-yaw": String(initialYaw ?? ""),
    "data-keyframes": String(keyframes?.length ?? ""),
  };
}
vi.mock("@/components/viewer/Panorama360", () => ({
  default: (props: ViewerProps) => <div data-testid="panorama" {...viewerAttrs(props)} />,
}));
vi.mock("@/components/viewer/Video360", () => ({
  default: (props: ViewerProps) => <div data-testid="video360" {...viewerAttrs(props)} />,
}));

const mockApi = api as unknown as Record<
  | "listMedia"
  | "getMediaUrl"
  | "getMediaUrls"
  | "getKeyframes"
  | "listSubtitles"
  | "delete"
  | "listAlbums"
  | "mediaAlbums"
  | "addToAlbum"
  | "removeFromAlbum"
  | "updateViewSettings"
  | "replaceKeyframes"
  | "setTakenAt"
  | "shiftTimes",
  ReturnType<typeof vi.fn>
>;

// jsdom traverses history in zero-delay timer steps; enough rounds let any traversal a previous
// test's unmount started land before this one looks at history.
async function settleHistory() {
  await act(async () => {
    for (let round = 0; round < 12; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

// A one-finger horizontal swipe over the photo (jsdom has no layout: client = local coordinates).
function swipe(el: Element, fromX: number, toX: number) {
  const at = (x: number) => ({ pointerId: 1, pointerType: "touch", button: 0, clientX: x, clientY: 100 });
  fireEvent.pointerDown(el, at(fromX));
  fireEvent.pointerMove(el, at((fromX + toX) / 2));
  fireEvent.pointerMove(el, at(toX));
  fireEvent.pointerUp(el, at(toX));
}

// The position label's "n / N": plain text in a gallery of one, else n is the value of the item
// number field (which is empty while it has focus). Found under an open dialog too, which hides
// the gallery from the accessibility tree.
function getPosition(text: string): HTMLElement {
  const [n, count] = text.split(" / ");
  if (count === "1") return screen.getByText(text);
  const field = screen.getByRole<HTMLInputElement>("textbox", { name: `Item number, 1 to ${count}`, hidden: true });
  if (field.value !== n) throw new Error(`The position is ${field.value} / ${count}, not ${text}`);
  return field;
}
const findPosition = (text: string) => waitFor(() => getPosition(text));
const positionField = () => screen.getByRole<HTMLInputElement>("textbox", { name: /^Item number/ });

// The box around the position label, which also holds the arrows while the map is large.
const labelBox = (position = "1 / 2") => getPosition(position).closest<HTMLElement>(".items-center.gap-2")!;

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

const iceland: Album = {
  id: "a1",
  name: "Iceland",
  owner_id: "u-me",
  owner_name: "Me",
  is_owner: true,
  member_count: 2,
  media_count: 2,
  start_date: null,
  end_date: null,
  created_at: "2025-01-01T00:00:00Z",
  last_added_at: null,
};
const family: Album = { ...iceland, id: "a2", name: "Family" };

const me: CurrentUser = { id: "u-me", email: "me@example.test", display_name: "Me", role: "user" };

function makeItem(id: string, overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id,
    filename: `${id}.jpg`,
    media_type: "photo",
    lat: 64.1,
    lng: -21.9,
    gps_confidence: 1,
    gps_source: "exif",
    taken_at: null,
    storage_key: `media/u-me/${id}.jpg`,
    trip_id: null,
    owner_id: "u-me",
    owner_name: "Me",
    ...overrides,
  };
}

const own = makeItem("own", { taken_at: "2025-06-01T10:00:00Z" });
const shared = makeItem("shared", { taken_at: "2025-06-02T10:00:00Z", owner_id: "u-bob", owner_name: "Bob" });

type Props = ComponentProps<typeof MediaGalleryOverlay>;

// startMuted: the user's video sound setting, once the app has it (videos start muted until then).
function renderOverlay(props: Partial<Props> = {}, { startMuted }: { startMuted?: boolean } = {}) {
  const all: Props = { title: "Iceland", params: { album_id: "a1" }, onClose: vi.fn(), ...props };
  const ui = (
    <AuthContext.Provider value={me}>
      <MediaGalleryOverlay {...all} />
    </AuthContext.Provider>
  );
  const view = startMuted === undefined ? render(ui) : render(ui, { wrapper: withVideoSound(startMuted) });
  return { ...view, props: all };
}

describe("MediaGalleryOverlay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    leafletMap.reset();
    viewerUrls.length = 0;
    mockApi.listMedia.mockResolvedValue([shared, own]);
    mockApi.getMediaUrl.mockResolvedValue("https://s3.example/x");
    mockApi.getKeyframes.mockResolvedValue([]);
    mockApi.listSubtitles.mockResolvedValue([]);
  });

  it("fetches media with the given params and shows the title", async () => {
    renderOverlay({ subtitle: "by Bob" });

    expect(await findPosition("1 / 2")).toBeInTheDocument();
    expect(mockApi.listMedia).toHaveBeenCalledWith({ album_id: "a1" });
    expect(screen.getByText("Iceland")).toBeInTheDocument();
    expect(screen.getByText("by Bob")).toBeInTheDocument();
  });

  it("names the browser's zone beside the capture time", async () => {
    const zone = vi
      .spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions")
      .mockReturnValue({ timeZone: "Asia/Tokyo" } as Intl.ResolvedDateTimeFormatOptions);
    renderOverlay();
    await findPosition("1 / 2");

    const label = screen.getByText(formatInstant(own.taken_at!, "Asia/Tokyo", { seconds: false }));
    expect(label.textContent).toContain("Asia/Tokyo");
    // Below sm the label sits beside the mini map, and the zone comes last: an ellipsis would take it first.
    expect(label.className.split(/\s+/)).not.toContain("truncate");
    expect(label).toHaveClass("break-words", "sm:truncate");
    zone.mockRestore();
  });

  it("does not refetch when re-rendered with equal params", async () => {
    const { rerender, props } = renderOverlay();
    await findPosition("1 / 2");

    rerender(
      <AuthContext.Provider value={me}>
        <MediaGalleryOverlay {...props} params={{ album_id: "a1" }} />
      </AuthContext.Provider>
    );
    expect(mockApi.listMedia).toHaveBeenCalledTimes(1);
  });

  it("shows owner-only actions for the caller's own item and hides them for a shared one", async () => {
    renderOverlay();
    // Sorted by taken_at: the own item comes first.
    await findPosition("1 / 2");
    expect(screen.getByRole("button", { name: "Delete media" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit GPS location" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit capture time" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Albums" })).toBeInTheDocument();
    expect(screen.queryByText(/Shared by/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Shared by Bob")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete media" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit GPS location" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit capture time" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Albums" })).toBeInTheDocument();
  });

  it.each([
    ["allowed", true, true, true],
    ["not allowed", false, true, false],
    ["without a remove handler", true, false, false],
  ])("remove-from-album action when %s", async (_name, allowed, withHandler, shown) => {
    const canRemoveFromAlbum = vi.fn(() => allowed);
    renderOverlay({
      canRemoveFromAlbum,
      onRemoveFromAlbum: withHandler ? vi.fn().mockResolvedValue(undefined) : undefined,
    });
    await findPosition("1 / 2");

    expect(!!screen.queryByRole("button", { name: "Remove from album" })).toBe(shown);
  });

  it("asks canRemoveFromAlbum per item", async () => {
    renderOverlay({
      canRemoveFromAlbum: (item) => item.owner_id === me.id,
      onRemoveFromAlbum: vi.fn().mockResolvedValue(undefined),
    });
    await findPosition("1 / 2");
    expect(screen.getByRole("button", { name: "Remove from album" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await findPosition("2 / 2");
    expect(screen.queryByRole("button", { name: "Remove from album" })).not.toBeInTheDocument();
  });

  it("drops the item once it is removed from the album, and tells the host", async () => {
    const onRemoveFromAlbum = vi.fn().mockResolvedValue(undefined);
    const onItemDropped = vi.fn();
    renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum, onItemDropped });
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));

    expect(onRemoveFromAlbum).toHaveBeenCalledWith(own);
    expect(await findPosition("1 / 1")).toBeInTheDocument();
    expect(screen.getByText("Shared by Bob")).toBeInTheDocument();
    expect(onItemDropped).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a server error", new ApiError("POST /albums/a1/media/remove failed: 500", 500), 'Could not remove "own.jpg" from the album'],
    [
      "an owner-only action",
      new ApiError("POST /albums/a1/media/remove failed: 403", 403),
      'Could not remove "own.jpg" from the album: only the album owner can do that',
    ],
    ["a network error", new TypeError("Failed to fetch"), 'Could not remove "own.jpg" from the album'],
  ])("keeps the item and says why when removing it from the album fails with %s", async (_name, err, message) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onRemoveFromAlbum = vi.fn().mockRejectedValue(err);
    renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum });
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(onRemoveFromAlbum).toHaveBeenCalledTimes(1);
    expect(getPosition("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove from album" })).toBeEnabled();
  });

  it("clears the action error when moving to another item", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn().mockRejectedValue(new Error("boom")) });
    await findPosition("1 / 2");
    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
    await screen.findByRole("alert");

    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await findPosition("2 / 2")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("disables remove and delete for the item while its removal is in flight", async () => {
    const removal = deferred<void>();
    renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn(() => removal.promise) });
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
    expect(screen.getByRole("button", { name: "Remove from album" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete media" })).toBeDisabled();

    await act(async () => removal.resolve());
    expect(await findPosition("1 / 1")).toBeInTheDocument();
  });

  it("keeps the item and says why when deleting it fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const onMediaDeleted = vi.fn();
    const onItemDropped = vi.fn();
    const request = deferred<void>();
    mockApi.delete.mockReturnValue(request.promise);
    renderOverlay({ onMediaDeleted, onItemDropped });
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Delete media" }));
    expect(screen.getByRole("button", { name: "Delete media" })).toBeDisabled();
    await act(async () => request.reject(new ApiError("DELETE /media/own failed: 500", 500)));

    expect(await screen.findByRole("alert")).toHaveTextContent('Could not delete "own.jpg"');
    expect(mockApi.delete).toHaveBeenCalledWith("/media/own");
    expect(getPosition("1 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete media" })).toBeEnabled();
    expect(onMediaDeleted).not.toHaveBeenCalled();
    expect(onItemDropped).not.toHaveBeenCalled();
  });

  it("drops an item that was already deleted elsewhere", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const onMediaDeleted = vi.fn();
    const onItemDropped = vi.fn();
    mockApi.delete.mockRejectedValue(new ApiError("DELETE /media/own failed: 404", 404));
    renderOverlay({ onMediaDeleted, onItemDropped });
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Delete media" }));

    expect(await findPosition("1 / 1")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(onMediaDeleted).toHaveBeenCalledTimes(1);
    expect(onItemDropped).toHaveBeenCalledTimes(1);
  });

  // Its item is gone: a grid under it has nothing to show it on.
  it("closes once the last item is removed, naming no item", async () => {
    mockApi.listMedia.mockResolvedValue([own]);
    const { props } = renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn().mockResolvedValue(undefined) });
    await findPosition("1 / 1");

    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));

    await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
    expect(props.onClose).toHaveBeenCalledWith(null);
  });

  it("explains a video whose picture the browser cannot decode, for that item only", async () => {
    mockApi.listMedia.mockResolvedValue([
      makeItem("hevc", { media_type: "video", taken_at: "2025-06-01T10:00:00Z" }),
      makeItem("next", { media_type: "video", taken_at: "2025-06-02T10:00:00Z" }),
    ]);
    mockApi.getMediaUrl.mockImplementation((id: string) => Promise.resolve(`https://s3.example/${id}`));
    const { container } = renderOverlay();
    await findPosition("1 / 2");
    await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src", "https://s3.example/hevc"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // What Chromium on Linux does without an HEVC decoder: audio data, a 0×0 picture.
    const video = container.querySelector("video")!;
    Object.defineProperty(video, "readyState", { value: 2 });
    act(() => {
      video.dispatchEvent(new Event("loadeddata"));
    });
    expect(screen.getByRole("link", { name: "How to enable HEVC playback" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src", "https://s3.example/next"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not close an album that was empty from the start", async () => {
    mockApi.listMedia.mockResolvedValue([]);
    const { props } = renderOverlay();

    expect(await screen.findByText("No media here")).toBeInTheDocument();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it.each([
    ["in order", [0, 1]],
    ["out of order", [1, 0]],
  ])("keeps both items out when two removals overlap and finish %s", async (_name, order) => {
    const items = [
      makeItem("first", { taken_at: "2025-06-01T10:00:00Z" }),
      makeItem("second", { taken_at: "2025-06-02T10:00:00Z" }),
      makeItem("third", { taken_at: "2025-06-03T10:00:00Z" }),
    ];
    mockApi.listMedia.mockResolvedValue(items);
    const removals = [deferred<void>(), deferred<void>()];
    const onRemoveFromAlbum = vi.fn((item: MediaItem) => removals[item.id === "first" ? 0 : 1].promise);
    renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum });
    await findPosition("1 / 3");

    // Remove the first item, move on, and remove the second before either answers.
    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await findPosition("2 / 3");
    await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
    expect(onRemoveFromAlbum.mock.calls.map(([item]) => item.id)).toEqual(["first", "second"]);

    for (const i of order) await act(async () => removals[i].resolve());

    expect(await findPosition("1 / 1")).toBeInTheDocument();
    expect(screen.getByText("third.jpg")).toBeInTheDocument();
  });

  it("closes from the close button and from Escape", async () => {
    const { props } = renderOverlay();
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Close gallery" }));
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await userEvent.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });

  it("closes when the browser goes back", async () => {
    await settleHistory();
    const { props } = renderOverlay();
    await findPosition("1 / 2");
    await waitFor(() => expect((window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY]).toBeGreaterThan(0));

    await act(async () => {
      const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
      window.history.back();
      await popped;
    });

    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("swipes between photos", async () => {
    mockApi.getMediaUrl.mockImplementation((id: string) => Promise.resolve(`https://s3.example/${id}`));
    renderOverlay();
    const photo = await screen.findByRole("img", { name: "own.jpg" });

    // Right to left is the next photo.
    swipe(photo.parentElement!, 300, 100);
    expect(await screen.findByRole("img", { name: "shared.jpg" })).toBeInTheDocument();
    expect(getPosition("2 / 2")).toBeInTheDocument();

    swipe(screen.getByRole("img", { name: "shared.jpg" }).parentElement!, 100, 300);
    expect(await screen.findByRole("img", { name: "own.jpg" })).toBeInTheDocument();
    expect(getPosition("1 / 2")).toBeInTheDocument();
  });

  it("shows the item whose marker is clicked", async () => {
    mockApi.listMedia.mockResolvedValue([own, { ...shared, lat: 48.2, lng: 16.4 }]);
    renderOverlay();
    await findPosition("1 / 2");

    await userEvent.click(screen.getByRole("button", { name: "Dot at 48.2,16.4" }));

    expect(await findPosition("2 / 2")).toBeInTheDocument();
    expect(screen.getByText("Shared by Bob")).toBeInTheDocument();
  });

  // Every located item is a dot on one canvas; only the item on screen has a marker of its own,
  // lifted above the dots (Leaflet stacks markers by screen row).
  it("marks the current item over the dots of every located item", async () => {
    mockApi.listMedia.mockResolvedValue([own, { ...shared, lat: 48.2, lng: 16.4 }]);
    renderOverlay();
    await findPosition("1 / 2");
    const markers = () => screen.getAllByRole("button", { name: /^Marker at / });
    expect(screen.getByRole("button", { name: "Dot at 64.1,-21.9" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dot at 48.2,16.4" })).toBeInTheDocument();
    expect(markers()).toHaveLength(1);
    expect(markers()[0]).toHaveAccessibleName("Marker at 64.1,-21.9");
    expect(markers()[0]).toHaveAttribute("data-z-index-offset", "1000");

    await userEvent.click(screen.getByRole("button", { name: "Dot at 48.2,16.4" }));
    expect(await findPosition("2 / 2")).toBeInTheDocument();
    expect(markers()).toHaveLength(1);
    expect(markers()[0]).toHaveAccessibleName("Marker at 48.2,16.4");
  });

  it("has no marker for a current item without a position, and keeps the dots", async () => {
    mockApi.listMedia.mockResolvedValue([own, { ...shared, lat: null, lng: null }]);
    renderOverlay();
    await findPosition("1 / 2");
    await userEvent.keyboard("{ArrowRight}");
    expect(await findPosition("2 / 2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Marker at / })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dot at 64.1,-21.9" })).toBeInTheDocument();
  });

  it("shows no map when no item has a location", async () => {
    mockApi.listMedia.mockResolvedValue([
      makeItem("a", { lat: null, lng: null, taken_at: "2025-06-01T10:00:00Z" }),
      makeItem("b", { lat: null, lng: null, taken_at: "2025-06-02T10:00:00Z" }),
    ]);
    renderOverlay();
    await findPosition("1 / 2");

    expect(screen.queryByTestId("map")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Hide map" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeInTheDocument();
  });

  it("moves the arrows beside the position label while the map is large", async () => {
    renderOverlay();
    await findPosition("1 / 2");
    // At the screen edges, the arrows are left out at either end of the list.
    expect(screen.queryByRole("button", { name: "Previous" })).not.toBeInTheDocument();

    // A tap: user-event's mouse would first hover-expand the map, which turns this button into
    // "Keep map large" under the pointer (the next test covers that path).
    fireEvent.click(screen.getByRole("button", { name: "Enlarge map" }));

    // In the bottom row they stay, disabled at the ends, so the label does not jump.
    expect(screen.getByRole("button", { name: "Previous" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await findPosition("2 / 2")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(await findPosition("1 / 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Shrink map" }));
    expect(screen.queryByRole("button", { name: "Previous" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("moves the arrows beside the label when a mouse keeps the hover-enlarged map large", async () => {
    const { container } = renderOverlay();
    await findPosition("1 / 2");
    const map = container.querySelector("[data-size]")!;

    // Hovering only enlarges the map for a moment: the arrows stay at the screen edges.
    fireEvent.pointerEnter(map, { pointerType: "mouse" });
    expect(map).toHaveAttribute("data-size", "large");
    const sideNext = screen.getByRole("button", { name: "Next" });
    expect(sideNext).toHaveClass("absolute");

    fireEvent.click(screen.getByRole("button", { name: "Keep map large" }));
    fireEvent.pointerLeave(map, { pointerType: "mouse" });
    expect(map).toHaveAttribute("data-size", "large");
    const label = labelBox();
    expect(within(label).getByRole("button", { name: "Previous" })).toBeDisabled();
    expect(within(label).getByRole("button", { name: "Next" })).toBeEnabled();
  });

  it("keeps the chosen map size when the list reloads", async () => {
    const { rerender, props, container } = renderOverlay();
    await findPosition("1 / 2");
    fireEvent.click(screen.getByRole("button", { name: "Hide map" }));
    expect(container.querySelector("[data-size]")).toHaveAttribute("data-size", "hidden");

    rerender(
      <AuthContext.Provider value={me}>
        <MediaGalleryOverlay {...props} params={{ album_id: "a2" }} />
      </AuthContext.Provider>
    );
    await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));
    await findPosition("1 / 2");

    expect(container.querySelector("[data-size]")).toHaveAttribute("data-size", "hidden");
    expect(screen.getByRole("button", { name: "Show map" })).toBeInTheDocument();
  });

  describe("mini map view", () => {
    const far = { ...shared, lat: 48.2, lng: 16.4 };

    it("flies to each item while the map has a size", async () => {
      mockApi.listMedia.mockResolvedValue([own, far]);
      renderOverlay();
      await findPosition("1 / 2");
      expect(leafletMap.flyTo).toHaveBeenLastCalledWith([64.1, -21.9], 13, expect.anything());

      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(leafletMap.flyTo).toHaveBeenLastCalledWith([48.2, 16.4], 13, expect.anything());
    });

    // In a browser flyTo on a 0×0 map throws (NaN maths) inside the effect, which blanked the app.
    it("does not fly a map hidden through a window resize, and shows the latest item once it is back", async () => {
      mockApi.listMedia.mockResolvedValue([own, far]);
      renderOverlay();
      await findPosition("1 / 2");
      fireEvent.click(screen.getByRole("button", { name: "Hide map" }));
      // Leaflet's own window-resize handler measures the display: none container as 0×0.
      leafletMap.measured = { x: 0, y: 0 };
      act(() => {
        leafletMap.invalidateSize();
      });
      leafletMap.flyTo.mockClear();

      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(leafletMap.flyTo).not.toHaveBeenCalled();
      expect(leafletMap.setView).not.toHaveBeenCalled();

      // Showing the map re-measures it; the view jumps to the current item without animating.
      leafletMap.measured = { x: 288, y: 192 };
      fireEvent.click(screen.getByRole("button", { name: "Show map" }));
      expect(leafletMap.setView).toHaveBeenCalledTimes(1);
      expect(leafletMap.setView).toHaveBeenCalledWith([48.2, 16.4], 13, { animate: false });
      expect(leafletMap.flyTo).not.toHaveBeenCalled();

      // Once only, and the next item flies again.
      leafletMap.measured = { x: 576, y: 384 };
      act(() => {
        leafletMap.invalidateSize();
      });
      expect(leafletMap.setView).toHaveBeenCalledTimes(1);
      await userEvent.keyboard("{ArrowLeft}");
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      expect(leafletMap.flyTo).toHaveBeenCalledWith([64.1, -21.9], 13, expect.anything());
    });

    // fitBounds on a 0×0 map sets the zoom to Infinity, which breaks every later move.
    it("fits a map that has no size yet to the items only once it is measured", async () => {
      leafletMap.size = { x: 0, y: 0 };
      leafletMap.measured = { x: 0, y: 0 };
      mockApi.listMedia.mockResolvedValue([
        makeItem("nogps", { lat: null, lng: null, taken_at: "2025-05-01T10:00:00Z" }),
        far,
      ]);
      renderOverlay();
      await findPosition("1 / 2");
      expect(leafletMap.fitBounds).not.toHaveBeenCalled();

      leafletMap.measured = { x: 288, y: 192 };
      act(() => {
        leafletMap.invalidateSize();
      });
      expect(leafletMap.fitBounds).toHaveBeenCalledTimes(1);
      expect(leafletMap.fitBounds).toHaveBeenCalledWith(expect.anything(), { padding: [40, 40], animate: false });
      expect(leafletMap.flyTo).not.toHaveBeenCalled();
    });
  });

  describe("video keys", () => {
    const flat = makeItem("flat", { media_type: "video", taken_at: "2025-06-01T10:00:00Z" });

    async function renderVideo() {
      mockApi.listMedia.mockResolvedValue([flat]);
      const { container } = renderOverlay();
      await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src"));
      return container.querySelector("video")!;
    }

    it("plays and pauses on Space and mutes on M, with focus on the video or not", async () => {
      const { play, pause } = stubMediaPlayback();
      const video = await renderVideo();

      fireEvent.keyDown(video, { code: "Space", key: " " });
      expect(play).toHaveBeenCalledOnce();
      fireEvent.keyDown(document.body, { code: "Space", key: " " });
      expect(pause).toHaveBeenCalledOnce();
      expect(play).toHaveBeenCalledOnce();

      // Muted to start: no setting says otherwise here.
      expect(video.muted).toBe(true);
      fireEvent.keyDown(video, { key: "m" });
      expect(video.muted).toBe(false);
      fireEvent.keyDown(document.body, { key: "m" });
      expect(video.muted).toBe(true);
      play.mockRestore();
      pause.mockRestore();
    });

    it.each([true, false])(
      "starts every video as the video sound setting says (muted: %s), whatever M did to the one before",
      async (startMuted) => {
        const next = makeItem("next", { media_type: "video", taken_at: "2025-06-02T10:00:00Z" });
        mockApi.listMedia.mockResolvedValue([flat, next]);
        mockApi.getMediaUrl.mockImplementation((id: string) => Promise.resolve(`https://s3.example/${id}`));
        const { container } = renderOverlay({}, { startMuted });
        await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src", "https://s3.example/flat"));
        const first = container.querySelector("video")!;
        expect(first.muted).toBe(startMuted);
        expect(first.autoplay).toBe(true);

        fireEvent.keyDown(document.body, { key: "m" });
        expect(first.muted).toBe(!startMuted);
        fireEvent.keyDown(document.body, { key: "ArrowRight" });
        await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src", "https://s3.example/next"));
        expect(container.querySelector("video")!.muted).toBe(startMuted);
      }
    );

    it("leaves the video alone while the location editor covers it", async () => {
      const { play, pause } = stubMediaPlayback();
      const video = await renderVideo();
      await userEvent.click(screen.getByRole("button", { name: "Edit GPS location" }));

      fireEvent.keyDown(document.body, { code: "Space", key: " " });
      fireEvent.keyDown(document.body, { key: "m" });
      expect(play).not.toHaveBeenCalled();
      expect(video.muted).toBe(true);
      play.mockRestore();
      pause.mockRestore();
    });
  });

  describe("location editor", () => {
    const second = makeItem("second", { lat: 48.2, lng: 16.4, taken_at: "2025-06-02T10:00:00Z" });
    const editorTitle = /^Edit GPS location —/;

    it("keeps the gallery's keys off the editor: the arrows do nothing, Escape closes only the editor", async () => {
      mockApi.listMedia.mockResolvedValue([own, second]);
      const { props } = renderOverlay();
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: "Edit GPS location" }));
      expect(screen.getByText(editorTitle)).toHaveTextContent("own.jpg");

      // Focus is on the toolbar button behind the editor, not in a field.
      await userEvent.keyboard("{ArrowRight}");
      expect(screen.getByText(editorTitle)).toHaveTextContent("own.jpg");
      expect(getPosition("1 / 2")).toBeInTheDocument();

      await userEvent.keyboard("{Escape}");
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();

      // Back in the gallery, its keys work again.
      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("closes the editor when its item goes away instead of showing the next one", async () => {
      mockApi.listMedia.mockResolvedValue([own, second]);
      const removal = deferred<void>();
      renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn(() => removal.promise) });
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
      await userEvent.click(screen.getByRole("button", { name: "Edit GPS location" }));
      expect(screen.getByText(editorTitle)).toHaveTextContent("own.jpg");

      // The removal lands while the editor is open, and the gallery moves on to the second item.
      await act(async () => removal.resolve());
      expect(await findPosition("1 / 1")).toBeInTheDocument();
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
    });

    it("does not reopen the editor when its item is shown again", async () => {
      mockApi.listMedia.mockResolvedValue([own, second]);
      renderOverlay();
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: "Edit GPS location" }));
      expect(screen.getByText(editorTitle)).toBeInTheDocument();

      // On screen the editor covers the mini map; a marker click stands in for any change of item.
      fireEvent.click(screen.getByRole("button", { name: "Dot at 48.2,16.4" }));
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Dot at 64.1,-21.9" }));
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
    });
  });

  describe("Why here?", () => {
    const first = makeItem("first", { taken_at: "2025-06-01T10:00:00Z" });
    const bob = makeItem("bob", { taken_at: "2025-06-02T10:00:00Z", owner_id: "u-bob", owner_name: "Bob" });
    const third = makeItem("third", { taken_at: "2025-06-03T10:00:00Z" });
    const fourth = makeItem("fourth", { taken_at: "2025-06-04T10:00:00Z" });
    const pano = makeItem("pano", { media_type: "photo_360", taken_at: "2025-06-01T10:00:00Z" });
    const entry = () => screen.getByRole("button", { name: /Why here\?/ });
    const toolbarButtons = () =>
      within(screen.getByRole("button", { name: "Close gallery" }).parentElement!).getAllByRole("button");

    async function openEvidence(items: MediaItem[], props: Partial<Props> = {}) {
      mockApi.listMedia.mockResolvedValue(items);
      const view = renderOverlay(props);
      await findPosition(`1 / ${items.length}`);
      await userEvent.click(entry());
      expect(screen.getByTestId("evidence-view")).toBeInTheDocument();
      return view;
    }

    beforeEach(() => {
      evidence.props = null;
    });

    it("makes the position label of an own item the entry point", async () => {
      mockApi.listMedia.mockResolvedValue([own]);
      renderOverlay();
      await findPosition("1 / 1");

      const button = entry();
      expect(button).toHaveAccessibleName(expect.stringContaining("Why here?"));
      expect(button).toHaveClass("touch:min-h-11");
      expect(within(button).getByText("own.jpg")).toBeInTheDocument();
      expect(
        within(button).getByText(formatInstant(own.taken_at!, Intl.DateTimeFormat().resolvedOptions().timeZone, { seconds: false }))
      ).toBeInTheDocument();
      expect(button.querySelector("svg")).not.toBeNull();
      // The position stays beside it: in a gallery of two or more it is a field, which a button
      // cannot hold. The label sits in a pointer-events-none column.
      expect(within(button).queryByText("1 / 1")).not.toBeInTheDocument();
      expect(button.parentElement).toHaveClass("pointer-events-auto");
      expect(within(button.parentElement!).getByText("1 / 1")).toBeInTheDocument();
    });

    it("keeps the label's text and adds no entry on a shared item", async () => {
      mockApi.listMedia.mockResolvedValue([shared]);
      renderOverlay();
      await findPosition("1 / 1");
      expect(getPosition("1 / 1").closest("button")).toBeNull();
      expect(screen.queryByRole("button", { name: /Why here\?/ })).not.toBeInTheDocument();
      expect(screen.getByText(formatInstant(shared.taken_at!, Intl.DateTimeFormat().resolvedOptions().timeZone, { seconds: false }))).toBeInTheDocument();
    });

    it("adds no button to the toolbar", async () => {
      const removable = { canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn() };
      mockApi.listMedia.mockResolvedValue([{ ...pano }]);
      renderOverlay(removable);
      await findPosition("1 / 1");
      expect(toolbarButtons().map((b) => b.getAttribute("aria-label"))).toEqual([
        "Albums",
        "Edit GPS location",
        "Edit capture time",
        "Edit default view",
        "Remove from album",
        "Delete media",
        "Close gallery",
      ]);
    });

    it("reaches an item without a location, which the map cannot show", async () => {
      const unlocated = makeItem("unlocated", { lat: null, lng: null });
      await openEvidence([unlocated]);
      expect(evidence.props).toMatchObject({ mediaId: "unlocated", isOwn: true });
    });

    it("unmounts the viewer while the view is open, and brings it back", async () => {
      mockApi.listMedia.mockResolvedValue([pano]);
      renderOverlay();
      await screen.findByTestId("panorama");

      await userEvent.click(entry());
      expect(screen.queryByTestId("panorama")).not.toBeInTheDocument();

      act(() => evidence.props!.onClose());
      expect(await screen.findByTestId("panorama")).toBeInTheDocument();
    });

    it("keeps its keys off while the view is open", async () => {
      const { props } = await openEvidence([first, third]);
      await userEvent.keyboard("{ArrowRight}");
      expect(getPosition("1 / 2")).toBeInTheDocument();
      expect(evidence.props!.mediaId).toBe("first");

      await userEvent.keyboard("{Escape}");
      expect(props.onClose).not.toHaveBeenCalled();

      act(() => evidence.props!.onClose());
      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("does not play a video from the keys meant for the view", async () => {
      const { play } = stubMediaPlayback();
      mockApi.listMedia.mockResolvedValue([makeItem("v", { media_type: "video" })]);
      renderOverlay();
      await findPosition("1 / 1");
      await userEvent.click(entry());
      expect(document.querySelector("video")).toBeNull();

      fireEvent.keyDown(document.body, { code: "Space", key: " " });
      expect(play).not.toHaveBeenCalled();
      play.mockRestore();
    });

    it("steps through own items only and wraps", async () => {
      await openEvidence([first, bob, third, fourth]);

      act(() => evidence.props!.onNext!());
      expect(evidence.props!.mediaId).toBe("third");
      act(() => evidence.props!.onNext!());
      expect(evidence.props!.mediaId).toBe("fourth");
      act(() => evidence.props!.onNext!());
      expect(evidence.props!.mediaId).toBe("first");
      act(() => evidence.props!.onPrev!());
      expect(evidence.props!.mediaId).toBe("fourth");
    });

    it("keeps the gallery on the item the view shows", async () => {
      await openEvidence([first, bob, third]);
      act(() => evidence.props!.onNext!());
      act(() => evidence.props!.onClose());
      expect(await findPosition("3 / 3")).toBeInTheDocument();
    });

    it("counts only own items in the position", async () => {
      await openEvidence([first, bob, third]);
      expect(evidence.props!.position).toBe("1 / 2");
      act(() => evidence.props!.onNext!());
      expect(evidence.props!.position).toBe("2 / 2");
    });

    it("offers no stepping with fewer than two own items", async () => {
      await openEvidence([first, bob]);
      expect(evidence.props!.onPrev).toBeUndefined();
      expect(evidence.props!.onNext).toBeUndefined();
      expect(evidence.props!.position).toBeUndefined();
    });

    it("applies a saved location to its item and refetches the list", async () => {
      await openEvidence([first, third]);
      expect(mockApi.listMedia).toHaveBeenCalledTimes(1);
      const refetch = deferred<MediaItem[]>();
      mockApi.listMedia.mockReturnValue(refetch.promise);

      act(() => evidence.props!.onLocationSaved("first", 12.5, 34.5));
      expect(mockApi.listMedia).toHaveBeenCalledTimes(2);
      act(() => evidence.props!.onClose());
      expect(await screen.findByRole("button", { name: "Marker at 12.5,34.5" })).toBeInTheDocument();
      await act(async () => refetch.resolve([{ ...first, lat: 48.2, lng: 16.4 }, third]));
    });

    it("tells the parent when an item's location may have changed", async () => {
      const onItemsChanged = vi.fn();
      await openEvidence([first, third], { onItemsChanged });
      mockApi.listMedia.mockResolvedValue([first, third]);
      expect(onItemsChanged).not.toHaveBeenCalled();
      act(() => evidence.props!.onLocationSaved("first", 12.5, 34.5));
      expect(onItemsChanged).toHaveBeenCalledTimes(1);
      act(() => evidence.props!.onRematched());
      expect(onItemsChanged).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(3));
    });

    it("leaves the other items alone when the saved item is not in the gallery", async () => {
      await openEvidence([first, third]);
      mockApi.listMedia.mockResolvedValue([first, third]);
      act(() => evidence.props!.onLocationSaved("behind", 12.5, 34.5));
      await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("button", { name: "Marker at 12.5,34.5" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Dot at 12.5,34.5" })).not.toBeInTheDocument();
    });

    it("refetches the list after a re-match, keeping the place", async () => {
      await openEvidence([first, third]);
      act(() => evidence.props!.onNext!());
      mockApi.listMedia.mockResolvedValue([first, { ...third, lat: 1, lng: 2 }]);

      act(() => evidence.props!.onRematched());
      await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));
      act(() => evidence.props!.onClose());
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(await screen.findByRole("button", { name: "Marker at 1,2" })).toBeInTheDocument();
    });
  });

  describe("capture times", () => {
    const early = makeItem("early", { taken_at: "2025-06-01T10:00:00Z", camera_model: "DC-TZ200" });
    const late = makeItem("late", { taken_at: "2025-06-03T10:00:00Z", camera_model: "DC-TZ200" });
    const bobs = makeItem("bobs", { taken_at: "2025-06-02T10:00:00Z", owner_id: "u-bob", owner_name: "Bob" });
    const timeDialog = () => screen.queryByRole("dialog", { name: "Edit capture time" });
    const shiftDialog = () => screen.queryByRole("dialog", { name: /^Shift times/ });
    const shiftButton = () => screen.queryByRole("button", { name: "Shift times…" });
    const saved = (taken_at: string, trip_id: string | null = "t-new"): SetTakenAtResult => ({
      taken_at,
      trip_id,
      followup_failed: false,
    });

    // The editor starts from the stored time, which there is nothing to save in: a date moves it.
    async function saveTime() {
      await userEvent.click(screen.getByRole("button", { name: "Edit capture time" }));
      changeDate();
      await userEvent.click(within(timeDialog()!).getByRole("button", { name: "Save time" }));
    }

    function changeDate(date = "2025-06-02") {
      fireEvent.change(within(timeDialog()!).getByLabelText("Date"), { target: { value: date } });
    }

    beforeEach(() => {
      evidence.props = null;
    });

    it("gives the time editor a 44px target on touch", async () => {
      mockApi.listMedia.mockResolvedValue([early]);
      renderOverlay();
      await findPosition("1 / 1");
      expect(screen.getByRole("button", { name: "Edit capture time" })).toHaveClass("touch:min-h-11", "touch:min-w-11");
    });

    // An own located 360° item in a trip has seven buttons, 7 × 44 px: on a 360 px phone the
    // toolbar would otherwise take all of the row but the title's padding.
    it("lets a full toolbar wrap rather than run off a narrow phone or squeeze the title out", async () => {
      mockApi.listMedia.mockResolvedValue([{ ...early, media_type: "photo_360" }]);
      renderOverlay({ params: { trip_id: "t1" }, route: { tab: "trips", collectionId: "t1" } });
      await findPosition("1 / 1");
      const toolbar = screen.getByRole("button", { name: "Close gallery" }).parentElement!;
      expect(toolbar.querySelectorAll("a, button")).toHaveLength(7);
      expect(toolbar).toHaveClass("flex-wrap", "justify-end", "max-w-[calc(100%-6rem)]");
      // The 6rem left: the title's least width and the gap beside it.
      expect(screen.getByText("Iceland")).toHaveClass("min-w-[5.5rem]", "truncate");
      expect(toolbar.parentElement).toHaveClass("gap-2");
    });

    it("gives the toolbar the row while no title is shown", async () => {
      mockApi.listMedia.mockResolvedValue([early]);
      renderOverlay({ title: "" });
      await findPosition("1 / 1");
      const toolbar = screen.getByRole("button", { name: "Close gallery" }).parentElement!;
      expect(toolbar).toHaveClass("max-w-[calc(100%-2rem)]");
    });

    it("saves a time, then stays on the item in its new place in the order", async () => {
      const onItemsChanged = vi.fn();
      const onTimesChanged = vi.fn();
      mockApi.listMedia.mockResolvedValue([early, late]);
      renderOverlay({ onItemsChanged, onTimesChanged });
      await findPosition("1 / 2");
      expect(timeDialog()).not.toBeInTheDocument();

      // Moved past the other item: the list comes back in a new order.
      const moved = { ...early, taken_at: "2025-06-04T10:00:00Z" };
      mockApi.setTakenAt.mockResolvedValue(saved(moved.taken_at));
      mockApi.listMedia.mockResolvedValue([late, moved]);
      await userEvent.click(screen.getByRole("button", { name: "Edit capture time" }));
      expect(within(timeDialog()!).getByText("early.jpg")).toBeInTheDocument();
      changeDate("2025-06-04");
      await userEvent.click(within(timeDialog()!).getByRole("button", { name: "Save time" }));

      expect(mockApi.setTakenAt).toHaveBeenCalledWith("early", expect.stringMatching(/^2025-06-0/), expect.anything());
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Why here\? early\.jpg/ })).toBeInTheDocument();
      expect(timeDialog()).not.toBeInTheDocument();
      expect(mockApi.listMedia).toHaveBeenCalledTimes(2);
      expect(onItemsChanged).toHaveBeenCalledTimes(1);
      expect(onTimesChanged).toHaveBeenCalledWith({ tripId: "t-new", itemId: "early", notice: null });
    });

    it("shows the saved time at once, before the list comes back", async () => {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      mockApi.listMedia.mockResolvedValue([early, late]);
      renderOverlay();
      await findPosition("1 / 2");
      mockApi.setTakenAt.mockResolvedValue(saved("2025-06-01T08:00:00Z"));
      mockApi.listMedia.mockReturnValue(new Promise(() => {}));
      await saveTime();
      expect(await screen.findByText(formatInstant("2025-06-01T08:00:00Z", zone, { seconds: false }))).toBeInTheDocument();
    });

    it("says when the save's follow-up failed, until the user moves on", async () => {
      mockApi.listMedia.mockResolvedValue([early, late]);
      renderOverlay();
      await findPosition("1 / 2");
      mockApi.setTakenAt.mockResolvedValue({ ...saved(early.taken_at!), followup_failed: true });
      await saveTime();
      expect(await screen.findByRole("status")).toHaveTextContent(FOLLOWUP_FAILED);

      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it("keeps the list on screen when its trip was regrouped, then follows the page to the new trip on the same item", async () => {
      const onTimesChanged = vi.fn();
      const other = makeItem("other", { taken_at: "2025-05-01T10:00:00Z" });
      mockApi.listMedia.mockResolvedValue([early, late]);
      const { rerender, props } = renderOverlay({ params: { trip_id: "t-old" }, onTimesChanged });
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: "Next" }));
      await findPosition("2 / 2");

      // Trip detection gave every trip nobody edited a new ID: the old one lists nothing.
      mockApi.setTakenAt.mockResolvedValue(saved("2025-06-03T09:00:00Z"));
      mockApi.listMedia.mockResolvedValue([]);
      await saveTime();
      await waitFor(() => expect(onTimesChanged).toHaveBeenCalledWith({ tripId: "t-new", itemId: "late", notice: null }));
      await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(getPosition("2 / 2")).toBeInTheDocument();
      expect(screen.queryByText("No media here")).not.toBeInTheDocument();

      // The page moves the gallery there; the new trip holds the item among others.
      mockApi.listMedia.mockResolvedValue([other, early, { ...late, taken_at: "2025-06-03T09:00:00Z" }]);
      rerender(
        <AuthContext.Provider value={me}>
          <MediaGalleryOverlay {...props} params={{ trip_id: "t-new" }} />
        </AuthContext.Provider>
      );
      expect(await findPosition("3 / 3")).toBeInTheDocument();
      expect(mockApi.listMedia).toHaveBeenLastCalledWith({ trip_id: "t-new" });
      expect(screen.getByRole("button", { name: /Why here\? late\.jpg/ })).toBeInTheDocument();
      expect(screen.queryByText(/That item is not in this/)).not.toBeInTheDocument();
    });

    it("starts at the first item when new params do not hold the current one, and says so", async () => {
      mockApi.listMedia.mockResolvedValue([early, late]);
      const route = { tab: "trips" as const, collectionId: "t1" };
      const { rerender, props } = renderOverlay({ params: { trip_id: "t1" }, route });
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: "Next" }));
      await findPosition("2 / 2");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();

      mockApi.listMedia.mockResolvedValue([own, early]);
      rerender(
        <AuthContext.Provider value={me}>
          <MediaGalleryOverlay {...props} params={{ trip_id: "t2" }} route={{ ...route, collectionId: "t2" }} />
        </AuthContext.Provider>
      );
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Why here\? own\.jpg/ })).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("The item you were on is no longer in this trip.");

      // Until the user moves on.
      await userEvent.click(screen.getByRole("button", { name: "Next" }));
      await findPosition("2 / 2");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it("drops a refresh that answers after the params changed", async () => {
      mockApi.listMedia.mockResolvedValue([early, late]);
      const { rerender, props } = renderOverlay({ params: { trip_id: "t1" } });
      await findPosition("1 / 2");
      const stale = deferred<MediaItem[]>();
      mockApi.listMedia.mockReturnValue(stale.promise);
      mockApi.setTakenAt.mockResolvedValue(saved(early.taken_at!));
      await saveTime();
      await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));

      mockApi.listMedia.mockResolvedValue([early, late, own]);
      rerender(
        <AuthContext.Provider value={me}>
          <MediaGalleryOverlay {...props} params={{ trip_id: "t2" }} />
        </AuthContext.Provider>
      );
      expect(await findPosition("1 / 3")).toBeInTheDocument();
      await act(async () => stale.resolve([late]));
      expect(getPosition("1 / 3")).toBeInTheDocument();
    });

    // Two refreshes in flight (a time change, then a re-match): the later list wins, whichever
    // answers last.
    it("keeps the later refresh's list when an earlier one answers after it", async () => {
      mockApi.listMedia.mockResolvedValue([early, late]);
      renderOverlay();
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: /Why here\?/ }));
      const first = deferred<MediaItem[]>();
      const second = deferred<MediaItem[]>();
      mockApi.listMedia.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      act(() => evidence.props!.onTimeChanged!("early", saved("2025-06-05T10:00:00Z")));
      act(() => evidence.props!.onRematched());
      expect(mockApi.listMedia).toHaveBeenCalledTimes(3);

      const moved = { ...early, taken_at: "2025-06-05T10:00:00Z", lat: 1, lng: 2 };
      await act(async () => second.resolve([late, moved]));
      await waitFor(() => expect(evidence.props!.position).toBe("2 / 2"));
      // The earlier answer still had the old order and position.
      await act(async () => first.resolve([early, late]));
      expect(evidence.props!.position).toBe("2 / 2");
      act(() => evidence.props!.onClose());
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Marker at 1,2" })).toBeInTheDocument();
    });

    // The evidence view can change the item behind a track point: its trip says nothing of where
    // the gallery's item went.
    it("hints at no trip after a time change to an item the gallery is not on", async () => {
      const onTimesChanged = vi.fn();
      mockApi.listMedia.mockResolvedValue([early, late]);
      renderOverlay({ onTimesChanged });
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: /Why here\?/ }));
      act(() => evidence.props!.onTimeChanged!("behind", saved("2025-06-05T10:00:00Z", "t3")));
      expect(onTimesChanged).toHaveBeenCalledWith({ tripId: null, itemId: "early", notice: null });
      await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));
    });

    it("refreshes and tells the page after a time change in the evidence view, keeping its item", async () => {
      const onItemsChanged = vi.fn();
      const onTimesChanged = vi.fn();
      mockApi.listMedia.mockResolvedValue([early, late]);
      renderOverlay({ onItemsChanged, onTimesChanged });
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: /Why here\?/ }));
      expect(evidence.props!.position).toBe("1 / 2");

      mockApi.listMedia.mockResolvedValue([late, { ...early, taken_at: "2025-06-05T10:00:00Z" }]);
      act(() => evidence.props!.onTimeChanged!("early", saved("2025-06-05T10:00:00Z", "t3")));
      expect(onItemsChanged).toHaveBeenCalledTimes(1);
      expect(onTimesChanged).toHaveBeenCalledWith({ tripId: "t3", itemId: "early", notice: null });
      await waitFor(() => expect(evidence.props!.position).toBe("2 / 2"));
      expect(evidence.props!.mediaId).toBe("early");
    });

    describe("shift", () => {
      it("is offered from an own dated item on, with a 44px target", async () => {
        mockApi.listMedia.mockResolvedValue([bobs, makeItem("undated")]);
        const { unmount } = renderOverlay();
        await findPosition("1 / 2");
        expect(shiftButton()).not.toBeInTheDocument();
        unmount();

        mockApi.listMedia.mockResolvedValue([{ ...bobs, taken_at: "2025-05-01T10:00:00Z" }, early]);
        renderOverlay();
        await findPosition("1 / 2");
        expect(shiftButton()).toHaveClass("touch:min-h-11");
        // A shared item is current, and the gallery still offers it.
        expect(screen.getByText("Shared by Bob")).toBeInTheDocument();
      });

      it("hands the dialog the gallery's items and moves the ticked ones", async () => {
        const onTimesChanged = vi.fn();
        mockApi.listMedia.mockResolvedValue([early, bobs, late]);
        mockApi.shiftTimes.mockResolvedValue({ shifted: 2, undated: 0, trips: [{ id: "t2", items: 2 }], followup_failed: false });
        renderOverlay({ onTimesChanged });
        await findPosition("1 / 3");

        await userEvent.click(shiftButton()!);
        const dialog = shiftDialog()!;
        expect(dialog).toHaveAccessibleName('Shift times in "Iceland"');
        expect(within(dialog).getByRole("checkbox", { name: /DC-TZ200/ })).toBeChecked();
        expect(within(dialog).getByText(/1 item shared by others is left out/)).toBeInTheDocument();
        await userEvent.type(within(dialog).getByLabelText("Days"), "2");
        mockApi.listMedia.mockResolvedValue([bobs, { ...early, taken_at: "2025-06-03T10:00:00Z" }, { ...late, taken_at: "2025-06-05T10:00:00Z" }]);
        await userEvent.click(within(dialog).getByRole("button", { name: "Shift 2 items" }));

        expect(mockApi.shiftTimes).toHaveBeenCalledWith(["early", "late"], 172800);
        await waitFor(() => expect(onTimesChanged).toHaveBeenCalledWith({ tripId: "t2", itemId: "early", notice: "Shifted 2 items 2 d later." }));
        expect(await screen.findByText("Shifted 2 items 2 d later.")).toBeInTheDocument();
        expect(shiftDialog()).not.toBeInTheDocument();
        // Now after Bob's: the gallery stays on it in its new place.
        expect(await findPosition("2 / 3")).toBeInTheDocument();
      });

      it("hints at no trip when the shifted items are in none", async () => {
        const onTimesChanged = vi.fn();
        mockApi.listMedia.mockResolvedValue([early]);
        mockApi.shiftTimes.mockResolvedValue({ shifted: 1, undated: 0, trips: [], followup_failed: true });
        renderOverlay({ onTimesChanged });
        await findPosition("1 / 1");
        await userEvent.click(shiftButton()!);
        await userEvent.type(within(shiftDialog()!).getByLabelText("Minutes"), "5");
        await userEvent.click(within(shiftDialog()!).getByRole("button", { name: "Shift 1 item" }));
        await waitFor(() =>
          expect(onTimesChanged).toHaveBeenCalledWith({
            tripId: null,
            itemId: "early",
            notice: `Shifted 1 item 5 min later. ${FOLLOWUP_FAILED_SHIFT}`,
          })
        );
        expect(await screen.findByRole("status")).toHaveTextContent(`Shifted 1 item 5 min later. ${FOLLOWUP_FAILED_SHIFT}`);
      });

      it("shows the shifted times at once, before the list comes back", async () => {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        mockApi.listMedia.mockResolvedValue([early]);
        mockApi.shiftTimes.mockResolvedValue({ shifted: 1, undated: 0, trips: [{ id: "t1", items: 1 }], followup_failed: false });
        renderOverlay();
        await findPosition("1 / 1");
        mockApi.listMedia.mockReturnValue(new Promise(() => {}));
        await userEvent.click(shiftButton()!);
        await userEvent.type(within(shiftDialog()!).getByLabelText("Hours"), "2");
        await userEvent.click(within(shiftDialog()!).getByRole("button", { name: "Shift 1 item" }));
        expect(await screen.findByText(formatInstant("2025-06-01T12:00:00Z", zone, { seconds: false }))).toBeInTheDocument();
      });

      // The trip most shifted items went to is most likely this one, regrouped; when the current
      // item, which was not shifted, is not in it, the gallery says so.
      it("says so when the trip the shift points to does not hold the item the gallery was on", async () => {
        const onTimesChanged = vi.fn();
        const phone = makeItem("phone", { taken_at: "2025-06-02T10:00:00Z", camera_model: "SM-S921B" });
        const route = { tab: "trips" as const, collectionId: "t1" };
        mockApi.listMedia.mockResolvedValue([early, phone, late]);
        mockApi.shiftTimes.mockResolvedValue({ shifted: 2, undated: 0, trips: [{ id: "t2", items: 2 }], followup_failed: false });
        const { rerender, props } = renderOverlay({ params: { trip_id: "t1" }, route, onTimesChanged });
        await findPosition("1 / 3");
        await userEvent.click(screen.getByRole("button", { name: "Next" }));
        await findPosition("2 / 3");

        await userEvent.click(shiftButton()!);
        await userEvent.click(within(shiftDialog()!).getByRole("checkbox", { name: /DC-TZ200/ }));
        await userEvent.type(within(shiftDialog()!).getByLabelText("Days"), "30");
        mockApi.listMedia.mockResolvedValue([]);
        await userEvent.click(within(shiftDialog()!).getByRole("button", { name: "Shift 2 items" }));
        await waitFor(() => expect(onTimesChanged).toHaveBeenCalledWith({ tripId: "t2", itemId: "phone", notice: "Shifted 2 items 30 d later." }));

        mockApi.listMedia.mockResolvedValue([
          { ...early, taken_at: "2025-07-01T10:00:00Z" },
          { ...late, taken_at: "2025-07-03T10:00:00Z" },
        ]);
        rerender(
          <AuthContext.Provider value={me}>
            <MediaGalleryOverlay {...props} params={{ trip_id: "t2" }} route={{ ...route, collectionId: "t2" }} />
          </AuthContext.Provider>
        );
        expect(await screen.findByText("The item you were on is no longer in this trip.")).toBeInTheDocument();
        expect(getPosition("1 / 2")).toBeInTheDocument();
      });

      // A gateway's 504 after the commit: the shift may have been saved.
      it("refreshes and tells the page, with no trip to follow, when the shift's answer did not come", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const onItemsChanged = vi.fn();
        const onTimesChanged = vi.fn();
        mockApi.listMedia.mockResolvedValue([early, late]);
        mockApi.shiftTimes.mockRejectedValue(new ApiError("POST failed: 504", 504));
        renderOverlay({ onItemsChanged, onTimesChanged });
        await findPosition("1 / 2");
        await userEvent.click(shiftButton()!);
        await userEvent.type(within(shiftDialog()!).getByLabelText("Hours"), "1");
        await userEvent.click(within(shiftDialog()!).getByRole("button", { name: "Shift 2 items" }));

        // The page may close the gallery, so the hint carries what the gallery says.
        await waitFor(() =>
          expect(onTimesChanged).toHaveBeenCalledWith({ tripId: null, itemId: "early", notice: SHIFT_OUTCOME_UNKNOWN })
        );
        expect(onItemsChanged).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(mockApi.listMedia).toHaveBeenCalledTimes(2));
        // The dialog stays, with Apply off; the gallery behind it says the same.
        expect(within(shiftDialog()!).getByRole("button", { name: "Shift 2 items" })).toBeDisabled();
        expect(screen.getAllByText(SHIFT_OUTCOME_UNKNOWN)).toHaveLength(2);
      });
    });

    describe("keys under the dialogs", () => {
      const clip = makeItem("clip", { media_type: "video", taken_at: "2025-06-01T10:00:00Z" });

      async function renderClip() {
        mockApi.listMedia.mockResolvedValue([clip, late]);
        const view = renderOverlay();
        await waitFor(() => expect(view.container.querySelector("video")).toHaveAttribute("src"));
        return { ...view, video: view.container.querySelector("video")! };
      }

      it.each([
        ["the time editor", "Edit capture time", "Edit capture time"],
        ["the shift dialog", "Shift times…", 'Shift times in "Iceland"'],
      ])("leaves the gallery and the video alone under %s, and Escape closes only it", async (_name, opener, dialogName) => {
        const { play, pause } = stubMediaPlayback();
        const { props, video } = await renderClip();
        await userEvent.click(screen.getByRole("button", { name: opener }));
        expect(screen.getByRole("dialog", { name: dialogName })).toBeInTheDocument();

        fireEvent.keyDown(document.body, { code: "Space", key: " " });
        fireEvent.keyDown(document.body, { key: "m" });
        fireEvent.keyDown(document.body, { key: "ArrowRight" });
        expect(play).not.toHaveBeenCalled();
        expect(video.muted).toBe(true);
        expect(getPosition("1 / 2")).toBeInTheDocument();

        await userEvent.keyboard("{Escape}");
        expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeInTheDocument();
        expect(props.onClose).not.toHaveBeenCalled();

        // Back in the gallery, its keys and the video's work again.
        fireEvent.keyDown(document.body, { code: "Space", key: " " });
        expect(play).toHaveBeenCalledOnce();
        play.mockRestore();
        pause.mockRestore();
      });

      it.each([
        ["the time editor", "Edit capture time", "Edit capture time"],
        ["the shift dialog", "Shift times…", 'Shift times in "Iceland"'],
      ])("closes %s on the back gesture without closing the gallery", async (_name, opener, dialogName) => {
        await settleHistory();
        mockApi.listMedia.mockResolvedValue([early, late]);
        const { props } = renderOverlay();
        await findPosition("1 / 2");
        const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] as number;
        await waitFor(() => expect(depth()).toBe(1));
        await userEvent.click(screen.getByRole("button", { name: opener }));
        await waitFor(() => expect(depth()).toBe(2));

        await act(async () => {
          const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
          window.history.back();
          await popped;
        });

        expect(screen.queryByRole("dialog", { name: dialogName })).not.toBeInTheDocument();
        expect(props.onClose).not.toHaveBeenCalled();
        expect(depth()).toBe(1);
      });
    });
  });

  describe("subtitles", () => {
    const clip = makeItem("clip", { media_type: "video", filename: "clip.mp4", taken_at: "2025-06-01T10:00:00Z" });
    const sphere = makeItem("sphere", { media_type: "video_360", filename: "sphere.mp4", taken_at: "2025-06-02T10:00:00Z" });
    const photo = makeItem("photo", { taken_at: "2025-06-03T10:00:00Z" });
    const theirs = makeItem("theirs", { ...clip, id: "theirs", taken_at: "2025-06-04T10:00:00Z", owner_id: "u-bob", owner_name: "Bob" });
    let stub: ReturnType<typeof stubTextTracks>;

    beforeEach(() => {
      stubMediaPlayback();
      stub = stubTextTracks();
      mockApi.listMedia.mockResolvedValue([clip, sphere, photo, theirs]);
      mockApi.listSubtitles.mockResolvedValue([
        { language: "en", cues: 2, updated_at: "v1" },
        { language: "hu", cues: 2, updated_at: "v1" },
      ]);
    });

    // A dialog left open would pop its history entry after the next test began.
    afterEach(async () => {
      cleanup();
      await settleHistory();
      act(() => chooseSubtitles(undefined));
      stub.restore();
      vi.restoreAllMocks();
    });

    const flatVideo = () => document.querySelector("video")!;
    const overlay = () => screen.queryByTestId("subtitles");
    const next = () => userEvent.click(screen.getByRole("button", { name: "Next" }));
    const editButton = () => screen.queryByRole("button", { name: "Subtitles" });

    it("stand on the position label, which covers the bottom of the video, with the map beside them", async () => {
      renderOverlay();
      await findPosition("1 / 4");
      await waitFor(() => expect(trackModes(flatVideo())).toBe("en:showing hu:disabled"));
      act(() => textTrack(flatVideo(), "en").due(fakeCue("Hello")));
      expect(overlay()).toHaveTextContent("Hello");

      const slot = overlay()!.parentElement!;
      expect(slot).toHaveClass("absolute", "bottom-full");
      expect(slot.parentElement).toBe(labelBox("1 / 4"));
      // As far from the map as the label is.
      for (const name of labelBox("1 / 4").className.split(" ").filter((c) => /^(sm|lg|xl|short):p[lrx]-/.test(c))) {
        expect(slot).toHaveClass(name);
      }
    });

    it("are drawn the same way over a 360° video", async () => {
      renderOverlay();
      await findPosition("1 / 4");
      await next();
      await screen.findByTestId("video360");
      expect(sphereSubtitles).toMatchObject({ subtitlesOf: "sphere", subtitleKeys: true });
      expect(sphereSubtitles.subtitleSlot!.parentElement).toBe(labelBox("2 / 4"));
    });

    it("are asked for videos only, another member's included", async () => {
      renderOverlay({ initialItemId: "photo" });
      await findPosition("3 / 4");
      expect(mockApi.listSubtitles).not.toHaveBeenCalled();
      await next();
      await findPosition("4 / 4");
      await waitFor(() => expect(trackModes(flatVideo())).toBe("en:showing hu:disabled"));
      expect(mockApi.listSubtitles).toHaveBeenCalledExactlyOnceWith("theirs", expect.any(AbortSignal));
    });

    it("are the owner's to change, on videos alone", async () => {
      renderOverlay();
      await findPosition("1 / 4");
      expect(editButton()).toHaveClass("touch:min-h-11", "touch:min-w-11");
      await next();
      await findPosition("2 / 4");
      expect(editButton()).toBeInTheDocument();
      await next();
      await findPosition("3 / 4");
      expect(editButton()).not.toBeInTheDocument();
      await next();
      await findPosition("4 / 4");
      expect(editButton()).not.toBeInTheDocument();
    });

    it("are edited in a dialog over the video, which keeps the gallery's and the video's keys", async () => {
      const { props } = renderOverlay();
      await findPosition("1 / 4");
      await waitFor(() => expect(trackModes(flatVideo())).toBe("en:showing hu:disabled"));
      await userEvent.click(editButton()!);
      const dialog = await screen.findByRole("dialog", { name: "Subtitles" });
      expect(await within(dialog).findByRole("button", { name: "Delete English subtitles" })).toBeInTheDocument();
      expect(within(dialog).getByText("clip.mp4")).toBeInTheDocument();

      for (const key of ["ArrowRight", "c", "m"]) fireEvent.keyDown(document.body, { key });
      expect(getPosition("1 / 4")).toBeInTheDocument();
      expect(trackModes(flatVideo())).toBe("en:showing hu:disabled");
      expect(flatVideo().muted).toBe(true);

      await userEvent.keyboard("{Escape}");
      await settleHistory();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: "c" });
      expect(trackModes(flatVideo())).toBe("en:disabled hu:showing");
    });

    it("leave C to an editor over the video", async () => {
      renderOverlay();
      await findPosition("1 / 4");
      await waitFor(() => expect(trackModes(flatVideo())).toBe("en:showing hu:disabled"));
      await userEvent.click(screen.getByRole("button", { name: "Edit GPS location" }));
      fireEvent.keyDown(document.body, { key: "c" });
      expect(trackModes(flatVideo())).toBe("en:showing hu:disabled");
    });
  });

  describe("view editor", () => {
    const pano = makeItem("pano", { media_type: "photo_360", taken_at: "2025-06-01T10:00:00Z", initial_yaw: 0 });
    const video = makeItem("video", { media_type: "video_360", taken_at: "2025-06-01T10:00:00Z" });
    const second = makeItem("second", { taken_at: "2025-06-02T10:00:00Z" });
    const storedKeyframe = { time: 1, yaw: 0, pitch: 0, fov: 75 };
    const editorTitle = /^Edit default view —/;

    beforeEach(() => {
      mockApi.updateViewSettings.mockResolvedValue(undefined);
      mockApi.replaceKeyframes.mockResolvedValue(undefined);
    });

    it.each([
      ["an own 360° photo", pano, true],
      ["an own 360° video", video, true],
      ["an own flat photo", own, false],
      ["an own flat video", makeItem("flat", { media_type: "video" }), false],
      ["a shared 360° photo", { ...pano, owner_id: "u-bob", owner_name: "Bob" }, false],
      ["a shared 360° video", { ...video, owner_id: "u-bob", owner_name: "Bob" }, false],
    ])("offers the editor for %s: %s", async (_name, item, shown) => {
      mockApi.listMedia.mockResolvedValue([item]);
      renderOverlay();
      await findPosition("1 / 1");

      expect(!!screen.queryByRole("button", { name: "Edit default view" })).toBe(shown);
    });

    it("saves the current view as default and shows it in the gallery", async () => {
      mockApi.listMedia.mockResolvedValue([pano]);
      renderOverlay();
      await waitFor(() => expect(screen.getByTestId("panorama")).toHaveAttribute("data-yaw", "0"));
      await userEvent.click(screen.getByRole("button", { name: "Edit default view" }));
      expect(screen.getByText(editorTitle)).toHaveTextContent("pano.jpg");

      // Only the editor's viewer: one underneath would hold a second WebGL context.
      expect(screen.getAllByTestId("panorama")).toHaveLength(1);
      expect(screen.getByTestId("panorama")).toHaveAttribute("data-editor", "true");

      await userEvent.click(screen.getByRole("button", { name: "Set current view as default" }));
      expect(mockApi.updateViewSettings).toHaveBeenCalledWith("pano", {
        initial_yaw: 1,
        initial_pitch: 0.5,
        initial_fov: 80,
      });
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
      expect(screen.getByTestId("panorama")).toHaveAttribute("data-editor", "false");
      expect(screen.getByTestId("panorama")).toHaveAttribute("data-yaw", "1");
      expect(mockApi.listMedia).toHaveBeenCalledTimes(1);
    });

    it("waits for a video's keyframes, then saves them and plays them in the gallery", async () => {
      mockApi.listMedia.mockResolvedValue([video]);
      const keyframes = deferred<(typeof storedKeyframe)[]>();
      mockApi.getKeyframes.mockReturnValue(keyframes.promise);
      renderOverlay();
      await findPosition("1 / 1");
      // Opened from an empty list, saving would delete the stored keyframes.
      expect(screen.getByRole("button", { name: "Edit default view" })).toBeDisabled();

      await act(async () => keyframes.resolve([storedKeyframe]));
      await userEvent.click(screen.getByRole("button", { name: "Edit default view" }));
      expect(screen.getAllByTestId("video360")).toHaveLength(1);
      expect(screen.getByTestId("video360")).toHaveAttribute("data-keyframes", "1");

      await userEvent.click(screen.getByRole("button", { name: "+ Add keyframe at current time" }));
      await userEvent.click(screen.getByRole("button", { name: "Save keyframes" }));
      expect(mockApi.replaceKeyframes).toHaveBeenCalledWith("video", [
        storedKeyframe,
        { time: capturedTime, ...capturedView },
      ]);
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
      expect(screen.getByTestId("video360")).toHaveAttribute("data-editor", "false");
      expect(screen.getByTestId("video360")).toHaveAttribute("data-keyframes", "2");
      expect(mockApi.getKeyframes).toHaveBeenCalledTimes(1);
    });

    it("stays open and says why when saving fails", async () => {
      mockApi.listMedia.mockResolvedValue([pano]);
      mockApi.updateViewSettings.mockRejectedValue(new ApiError("boom", 500));
      vi.spyOn(console, "error").mockImplementation(() => {});
      renderOverlay();
      await findPosition("1 / 1");
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit default view" })).toBeEnabled());
      await userEvent.click(screen.getByRole("button", { name: "Edit default view" }));

      await userEvent.click(screen.getByRole("button", { name: "Set current view as default" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not save the default view");
      expect(screen.getByText(editorTitle)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Set current view as default" })).toBeEnabled();
    });

    it("keeps the gallery's keys off the editor: the arrows do nothing, Escape closes only the editor", async () => {
      mockApi.listMedia.mockResolvedValue([pano, second]);
      const { props } = renderOverlay();
      await findPosition("1 / 2");
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit default view" })).toBeEnabled());
      await userEvent.click(screen.getByRole("button", { name: "Edit default view" }));

      // Focus is on the toolbar button behind the editor, not in a field.
      await userEvent.keyboard("{ArrowRight}");
      expect(screen.getByText(editorTitle)).toHaveTextContent("pano.jpg");
      expect(getPosition("1 / 2")).toBeInTheDocument();

      await userEvent.keyboard("{Escape}");
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("panorama")).toHaveAttribute("data-editor", "false");

      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
    });

    it("closes on the back gesture without closing the gallery", async () => {
      await settleHistory();
      mockApi.listMedia.mockResolvedValue([pano]);
      const { props } = renderOverlay();
      await findPosition("1 / 1");
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit default view" })).toBeEnabled());
      const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] as number;
      const galleryDepth = depth();
      await userEvent.click(screen.getByRole("button", { name: "Edit default view" }));
      await waitFor(() => expect(depth()).toBe(galleryDepth + 1));

      await act(async () => {
        const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
        window.history.back();
        await popped;
      });

      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(screen.getByTestId("panorama")).toHaveAttribute("data-editor", "false");
    });

    it("closes the editor when its item goes away", async () => {
      mockApi.listMedia.mockResolvedValue([pano, second]);
      const removal = deferred<void>();
      renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn(() => removal.promise) });
      await findPosition("1 / 2");
      await waitFor(() => expect(screen.getByRole("button", { name: "Edit default view" })).toBeEnabled());
      await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
      await userEvent.click(screen.getByRole("button", { name: "Edit default view" }));
      expect(screen.getByText(editorTitle)).toBeInTheDocument();

      await act(async () => removal.resolve());
      expect(await findPosition("1 / 1")).toBeInTheDocument();
      expect(screen.queryByText(editorTitle)).not.toBeInTheDocument();
    });
  });

  describe("jump", () => {
    // In the gallery's order (by taken_at, undated last). d4 is Bob's, shared through the album.
    const jumpItems = [
      makeItem("d1", { taken_at: "2025-06-01T10:00:00Z" }),
      makeItem("d2", { taken_at: "2025-06-01T15:30:00Z" }),
      makeItem("d3", { taken_at: "2025-06-03T08:00:00Z" }),
      makeItem("d4", { taken_at: "2025-06-03T09:00:00Z", owner_id: "u-bob", owner_name: "Bob" }),
      makeItem("undated"),
    ];
    let zone: ReturnType<typeof vi.spyOn>;
    const useZone = (timeZone: string) =>
      zone.mockReturnValue({ timeZone } as Intl.ResolvedDateTimeFormatOptions);

    async function renderJump(items: MediaItem[] = jumpItems) {
      mockApi.listMedia.mockResolvedValue(items);
      const view = renderOverlay();
      await findPosition(`1 / ${items.length}`);
      return view;
    }

    async function openGoToDate() {
      await userEvent.click(screen.getByRole("button", { name: "Go to date" }));
      const dialog = await screen.findByRole("dialog", { name: "Go to date" });
      return { dialog, day: within(dialog).getByLabelText<HTMLInputElement>("Day") };
    }

    beforeEach(() => {
      // The times and days follow the browser's zone; a fixed one keeps the tests off the machine's.
      zone = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions");
      useZone("UTC");
    });
    afterEach(() => zone.mockRestore());

    it("jumps to the item number typed, clamped to 1..N", async () => {
      await renderJump();
      const field = positionField();

      await userEvent.click(field);
      // Typing replaces the number: the field empties, showing it as a placeholder.
      expect(field).toHaveValue("");
      expect(field).toHaveAttribute("placeholder", "1");
      await userEvent.keyboard("3{Enter}");
      expect(await findPosition("3 / 5")).toBe(field);
      expect(await screen.findByRole("img", { name: "d3.jpg" })).toBeInTheDocument();
      // Enter leaves the field, so the gallery's keys work at once.
      expect(field).not.toHaveFocus();

      await userEvent.click(field);
      await userEvent.keyboard("0{Enter}");
      expect(await findPosition("1 / 5")).toBe(field);

      // The field holds as many digits as N has: "99" is 9, the last item.
      await userEvent.click(field);
      await userEvent.keyboard("99{Enter}");
      expect(await findPosition("5 / 5")).toBe(field);
    });

    it("jumps when the field is left, and not after Escape or with nothing typed", async () => {
      const { props } = await renderJump();
      const field = positionField();

      // The iPhone's number pad has no Enter: its Done button leaves the field.
      await userEvent.click(field);
      await userEvent.keyboard("4");
      act(() => field.blur());
      expect(await findPosition("4 / 5")).toBe(field);

      await userEvent.click(field);
      await userEvent.keyboard("2{Escape}");
      expect(field).not.toHaveFocus();
      expect(getPosition("4 / 5")).toBe(field);
      expect(props.onClose).not.toHaveBeenCalled();

      await userEvent.click(field);
      act(() => field.blur());
      expect(getPosition("4 / 5")).toBe(field);
      await userEvent.click(field);
      await userEvent.keyboard("{Enter}");
      expect(getPosition("4 / 5")).toBe(field);
    });

    it("takes digits only", async () => {
      await renderJump();
      const field = positionField();
      await userEvent.click(field);
      await userEvent.keyboard("a-2");
      expect(field).toHaveValue("2");
      await userEvent.keyboard("{Enter}");
      expect(await findPosition("2 / 5")).toBe(field);
    });

    it("keeps the gallery's keys off the field", async () => {
      const { props } = await renderJump();
      const field = positionField();
      await userEvent.click(field);

      await userEvent.keyboard("{ArrowRight}{ArrowRight}{ArrowLeft}");
      expect(field).toHaveFocus();
      // Escape leaves the field, not the gallery.
      await userEvent.keyboard("{Escape}");
      expect(getPosition("1 / 5")).toBe(field);
      expect(props.onClose).not.toHaveBeenCalled();

      // Out of the field, the keys step again.
      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 5")).toBe(field);
      await userEvent.keyboard("{Escape}");
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps the video keys off the field", async () => {
      const { play, pause } = stubMediaPlayback();
      const flat = makeItem("flat", { media_type: "video", taken_at: "2025-06-01T10:00:00Z" });
      const { container } = await renderJump([flat, ...jumpItems.slice(1)]);
      await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src"));
      await userEvent.click(positionField());

      await userEvent.keyboard(" m");
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(container.querySelector("video")!.muted).toBe(true);
      play.mockRestore();
      pause.mockRestore();
    });

    it("gives the field and the calendar 44px targets on touch", async () => {
      await renderJump();
      expect(positionField()).toHaveClass("touch:min-h-11", "touch:min-w-11");
      expect(positionField()).toHaveAttribute("inputmode", "numeric");
      expect(screen.getByRole("button", { name: "Go to date" })).toHaveClass("touch:h-11", "touch:w-11");
    });

    it("shows a plain position and no jump in a gallery of one", async () => {
      await renderJump([jumpItems[0]]);
      expect(screen.getByText("1 / 1")).toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: /^Item number/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Go to date" })).not.toBeInTheDocument();
    });

    it("goes to the first item taken on or after a day", async () => {
      await renderJump();
      const { dialog, day } = await openGoToDate();
      // On the current item's day, offering the days the gallery spans.
      expect(day).toHaveValue("2025-06-01");
      expect(day).toHaveAttribute("min", "2025-06-01");
      expect(day).toHaveAttribute("max", "2025-06-03");
      expect(dialog).toHaveTextContent("in UTC like the times in the gallery");

      // Nothing on 2 June: the first item of the 3rd.
      fireEvent.change(day, { target: { value: "2025-06-02" } });
      await userEvent.click(within(dialog).getByRole("button", { name: "Go" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await findPosition("3 / 5")).toBeInTheDocument();

      // Enter in the field goes too; an item later on the day goes back to the day's first.
      await userEvent.keyboard("{ArrowRight}");
      await findPosition("4 / 5");
      const again = await openGoToDate();
      expect(again.day).toHaveValue("2025-06-03");
      await userEvent.type(again.day, "{Enter}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(await findPosition("3 / 5")).toBeInTheDocument();
    });

    it("opens on the last dated day from an undated item, which no day reaches", async () => {
      await renderJump();
      await userEvent.click(positionField());
      await userEvent.keyboard("5{Enter}");
      await findPosition("5 / 5");

      const { dialog, day } = await openGoToDate();
      expect(day).toHaveValue("2025-06-03");
      await userEvent.click(within(dialog).getByRole("button", { name: "Go" }));
      expect(await findPosition("3 / 5")).toBeInTheDocument();
    });

    it("takes the day in the browser's zone", async () => {
      // 15:30 UTC on 1 June is 00:30 on 2 June in Tokyo.
      useZone("Asia/Tokyo");
      await renderJump();
      const { dialog, day } = await openGoToDate();
      expect(dialog).toHaveTextContent("in Asia/Tokyo");
      fireEvent.change(day, { target: { value: "2025-06-02" } });
      await userEvent.click(within(dialog).getByRole("button", { name: "Go" }));
      expect(await findPosition("2 / 5")).toBeInTheDocument();
    });

    // The field's max refuses such a day in a browser; this is the fallback without it.
    it("says so when no item was taken on or after the day", async () => {
      await renderJump();
      const { dialog, day } = await openGoToDate();
      fireEvent.change(day, { target: { value: "2025-06-04" } });
      fireEvent.submit(day.form!);

      expect(within(dialog).getByRole("alert")).toHaveTextContent("No item was taken on or after that day.");
      expect(getPosition("1 / 5")).toBeInTheDocument();
      fireEvent.change(day, { target: { value: "2025-06-03" } });
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    });

    it("keeps the gallery's keys off the date dialog", async () => {
      const { props } = await renderJump();
      await openGoToDate();

      await userEvent.keyboard("{ArrowRight}");
      expect(getPosition("1 / 5")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
      expect(getPosition("1 / 5")).toBeInTheDocument();
    });

    it("offers no date jump when no item is dated", async () => {
      await renderJump([makeItem("a"), makeItem("b")]);
      expect(positionField()).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Go to date" })).not.toBeInTheDocument();
    });
  });

  // jsdom has no layout: these pin the classes that place the controls per screen.
  describe("layout", () => {

    it("keeps the position label in place while the mouse enlarges the map", async () => {
      const { container } = renderOverlay();
      await findPosition("1 / 2");
      const map = container.querySelector("[data-size]")!;
      // From sm the map is out of the flow, and the label keeps clear of its chosen width (on
      // both sides on a wide screen, so it is centred there).
      expect(map).toHaveClass("sm:absolute", "short:static");
      expect(labelBox()).toHaveClass("sm:pr-[18.5rem]", "xl:pl-[18.5rem]", "short:px-0");
      const before = labelBox().className;

      fireEvent.pointerEnter(map, { pointerType: "mouse" });
      expect(map).toHaveAttribute("data-size", "large");
      expect(labelBox().className).toBe(before);

      fireEvent.click(screen.getByRole("button", { name: "Hide map" }));
      expect(labelBox()).toHaveClass("sm:px-[5.5rem]");
    });

    it("keeps the label and its arrows beside a large map on a short screen", async () => {
      const { container } = renderOverlay();
      await findPosition("1 / 2");
      fireEvent.click(screen.getByRole("button", { name: "Enlarge map" }));

      // Under the map while it spans the width (below lg); beside it from lg and on any short
      // screen, where there is no height for both.
      const row = labelBox().parentElement!;
      expect(row).toHaveClass("flex-col-reverse", "lg:flex-row", "short:flex-row");
      expect(labelBox()).toHaveClass("lg:flex-1", "short:flex-1", "lg:pr-[36.5rem]");
      expect(container.querySelector("[data-size]")).toHaveClass("lg:absolute", "short:static");
      expect(within(labelBox() as HTMLElement).getByRole("button", { name: "Next" })).toBeInTheDocument();
    });

    // shrink-0 would let a large map on a short column run off the bottom of the screen; with
    // min-h-0 the row gives up height and the map's max-h-full caps it.
    it("lets the bottom row shrink, in the row and the stacked layout", async () => {
      renderOverlay();
      await findPosition("1 / 2");
      expect(labelBox().parentElement).toHaveClass("min-h-0", "flex-row");
      expect(labelBox().parentElement).not.toHaveClass("shrink-0");

      fireEvent.click(screen.getByRole("button", { name: "Enlarge map" }));
      expect(labelBox().parentElement).toHaveClass("min-h-0", "flex-col-reverse");
      expect(labelBox().parentElement).not.toHaveClass("shrink-0");
    });

    it("puts the side arrows on a dark disc with a 44px target", async () => {
      renderOverlay();
      await findPosition("1 / 2");

      expect(screen.getByRole("button", { name: "Next" })).toHaveClass("rounded-full", "bg-black/40", "h-11", "w-11");
    });
  });

  describe("album menu", () => {
    beforeEach(() => {
      mockApi.listAlbums.mockResolvedValue([iceland, family]);
      mockApi.mediaAlbums.mockResolvedValue([
        { id: "a1", name: "Iceland" },
        { id: "a2", name: "Family" },
      ]);
      mockApi.removeFromAlbum.mockResolvedValue({ removed: 1 });
    });

    it("drops an item unticked from the album the gallery shows", async () => {
      renderOverlay({ params: { album_id: "a1" } });
      await findPosition("1 / 2");

      await userEvent.click(screen.getByRole("button", { name: "Albums" }));
      const dialog = await screen.findByRole("dialog");
      await userEvent.click(await within(dialog).findByRole("checkbox", { name: "Iceland" }));

      expect(mockApi.removeFromAlbum).toHaveBeenCalledWith("a1", { mediaIds: ["own"] });
      expect(await findPosition("1 / 1")).toBeInTheDocument();
      expect(screen.getByText("Shared by Bob")).toBeInTheDocument();
    });

    it("keeps an item unticked from another album", async () => {
      renderOverlay({ params: { album_id: "a1" } });
      await findPosition("1 / 2");

      await userEvent.click(screen.getByRole("button", { name: "Albums" }));
      const dialog = await screen.findByRole("dialog");
      const box = await within(dialog).findByRole("checkbox", { name: "Family" });
      await userEvent.click(box);

      await waitFor(() => expect(box).toBeEnabled());
      expect(mockApi.removeFromAlbum).toHaveBeenCalledWith("a2", { mediaIds: ["own"] });
      expect(getPosition("1 / 2")).toBeInTheDocument();
    });

    // Focus falls back to <body> in a browser when the ticked checkbox is disabled while its
    // request runs; jsdom keeps it, so the test blurs by hand. Keys then go straight to window.
    it.each([
      ["inside the dialog", false],
      ["fallen back to <body>", true],
    ])("keeps the gallery's keys off the album dialog with focus %s", async (_where, onBody) => {
      const { props } = renderOverlay();
      await findPosition("1 / 2");
      await userEvent.click(screen.getByRole("button", { name: "Albums" }));
      const dialog = await screen.findByRole("dialog");
      await within(dialog).findByRole("checkbox", { name: "Iceland" });
      if (onBody) act(() => (document.activeElement as HTMLElement).blur());
      expect(dialog.contains(document.activeElement)).toBe(!onBody);

      await userEvent.keyboard("{ArrowRight}");
      expect(getPosition("1 / 2")).toBeInTheDocument();
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();

      // Back in the gallery, its keys work again.
      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("place in the URL", () => {
    const route = { tab: "albums" as const, collectionId: "a1" };
    const location = () => window.location.pathname + window.location.search;

    it("opens on the item the URL names", async () => {
      renderOverlay({ route, initialItemId: "shared" });
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(screen.getByText("shared.jpg")).toBeInTheDocument();
      expect(screen.queryByText(/That item is not in this/)).not.toBeInTheDocument();
    });

    it.each([
      ["this album", "albums" as const, "c1"],
      ["this trip", "trips" as const, "c1"],
      // The Library lists what its filters select, which may leave out an item that is in the library.
      ["the list", "library" as const, null],
    ])("opens on the first item and says so when the item is not in %s", async (set, tab, collectionId) => {
      renderOverlay({ route: { tab, collectionId }, initialItemId: "gone" });
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent(`That item is not in ${set}.`);

      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      expect(screen.queryByText(`That item is not in ${set}.`)).not.toBeInTheDocument();
    });

    it("names its item in the Library's URL, which has no collection", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/library");
      const { unmount } = renderOverlay({ params: {}, route: { tab: "library", collectionId: null }, initialItemId: "shared" });
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await waitFor(() => expect(location()).toBe("/library?item=shared"));
      await userEvent.keyboard("{ArrowLeft}");
      await waitFor(() => expect(location()).toBe("/library?item=own"));
      unmount();
      await settleHistory();
      expect(location()).toBe("/library");
    });

    it("tells the host which item it was on when it closes, by any way", async () => {
      const { props } = renderOverlay({ route, initialItemId: "shared" });
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "Close gallery" }));
      expect(props.onClose).toHaveBeenLastCalledWith("shared");

      await userEvent.keyboard("{ArrowLeft}");
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
      expect(props.onClose).toHaveBeenLastCalledWith("own");
    });

    it("keeps its item in the URL while loading, then the current item, and leaves the page's URL when closed", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/albums");
      const list = deferred<MediaItem[]>();
      mockApi.listMedia.mockReturnValue(list.promise);
      const { unmount } = renderOverlay({ route, initialItemId: "shared" });
      await waitFor(() => expect(location()).toBe("/albums/a1?item=shared"));
      const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY];
      expect(depth()).toBe(1);

      await act(async () => list.resolve([shared, own]));
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await userEvent.keyboard("{ArrowLeft}");
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      await waitFor(() => expect(location()).toBe("/albums/a1?item=own"));
      expect(depth()).toBe(1);

      unmount();
      await settleHistory();
      expect(location()).toBe("/albums");
      expect(depth()).toBeUndefined();
    });

    it("follows new params on the same entry, the URL naming the current item while they load", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/trips");
      const trip = { tab: "trips" as const, collectionId: "t-old" };
      const { rerender, props, unmount } = renderOverlay({ params: { trip_id: "t-old" }, route: trip });
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      await waitFor(() => expect(location()).toBe("/trips/t-old?item=own"));
      const entries = window.history.length;

      const list = deferred<MediaItem[]>();
      mockApi.listMedia.mockReturnValue(list.promise);
      rerender(
        <AuthContext.Provider value={me}>
          <MediaGalleryOverlay {...props} params={{ trip_id: "t-new" }} route={{ tab: "trips", collectionId: "t-new" }} />
        </AuthContext.Provider>
      );
      await waitFor(() => expect(location()).toBe("/trips/t-new?item=own"));
      await act(async () => list.resolve([makeItem("first", { taken_at: "2025-01-01T00:00:00Z" }), own]));
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await settleHistory();
      expect(location()).toBe("/trips/t-new?item=own");
      expect(window.history.length).toBe(entries);
      expect((window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY]).toBe(1);
      unmount();
      await settleHistory();
    });

    it("names no item while the gallery is empty", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/albums");
      mockApi.listMedia.mockResolvedValue([]);
      const { unmount } = renderOverlay({ route });
      expect(await screen.findByText("No media here")).toBeInTheDocument();
      await waitFor(() => expect(location()).toBe("/albums/a1"));
      unmount();
      await settleHistory();
    });

    it("leaves the URL alone when kept out of it, though the route still names the trip", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/trips");
      const { unmount } = renderOverlay({ route: { tab: "trips", collectionId: "t1" }, inUrl: false, initialItemId: "gone" });
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("That item is not in this trip.");
      await userEvent.keyboard("{ArrowRight}");
      expect(await findPosition("2 / 2")).toBeInTheDocument();
      await settleHistory();
      expect(location()).toBe("/trips");
      // It still owns a history entry, so back closes it.
      expect((window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY]).toBe(1);
      unmount();
      await settleHistory();
    });

    it("leaves the URL alone without a route", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/albums");
      const { unmount } = renderOverlay();
      expect(await findPosition("1 / 2")).toBeInTheDocument();
      await settleHistory();
      expect(location()).toBe("/albums");
      unmount();
      await settleHistory();
    });
  });

  describe("media URL", () => {
    it.each([
      ["access is gone", new ApiError("GET /media/own/url failed: 404", 404), "You no longer have access to this item"],
      ["the request fails", new ApiError("GET /media/own/url failed: 500", 500), "Could not load media"],
    ])("says so when %s", async (_name, err, message) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.getMediaUrl.mockRejectedValue(err);
      renderOverlay();
      await findPosition("1 / 2");

      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    });

    it("shows the error only for the item whose URL failed", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockApi.getMediaUrl.mockImplementation((id: string) =>
        id === "own" ? Promise.reject(new ApiError("failed: 404", 404)) : Promise.resolve("https://s3.example/shared")
      );
      renderOverlay();
      expect(await screen.findByText("You no longer have access to this item")).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Next" }));
      expect(await screen.findByRole("img", { name: "shared.jpg" })).toHaveAttribute("src", "https://s3.example/shared");
      expect(screen.queryByText("You no longer have access to this item")).not.toBeInTheDocument();
    });

    describe("a HEIC photo", () => {
      const heic = makeItem("heic", { filename: "IMG_0001.HEIC", taken_at: "2025-06-03T10:00:00Z" });

      it("is shown from its JPEG preview, which a browser decodes", async () => {
        mockApi.listMedia.mockResolvedValue([heic]);
        mockApi.getMediaUrls.mockResolvedValue({ url: "https://s3.example/orig.heic", preview_url: "https://s3.example/prev.jpg" });
        renderOverlay();
        expect(await screen.findByRole("img", { name: "IMG_0001.HEIC" })).toHaveAttribute("src", "https://s3.example/prev.jpg");
        expect(mockApi.getMediaUrls).toHaveBeenCalledWith("heic");
        expect(mockApi.getMediaUrl).not.toHaveBeenCalled();
      });

      it.each([".heif", ".heic"])("is shown from its original until the preview is made (%s)", async (ext) => {
        mockApi.listMedia.mockResolvedValue([{ ...heic, filename: `photo${ext}` }]);
        mockApi.getMediaUrls.mockResolvedValue({ url: "https://s3.example/orig", preview_url: null });
        renderOverlay();
        expect(await screen.findByRole("img", { name: `photo${ext}` })).toHaveAttribute("src", "https://s3.example/orig");
      });

      it("leaves other photos, and HEIC files of other kinds, on their originals", async () => {
        const video = makeItem("clip", { filename: "clip.heic", media_type: "video", taken_at: "2025-06-04T10:00:00Z" });
        mockApi.listMedia.mockResolvedValue([own, video]);
        mockApi.getMediaUrl.mockImplementation((id: string) => Promise.resolve(`https://s3.example/${id}`));
        renderOverlay();
        expect(await screen.findByRole("img", { name: "own.jpg" })).toHaveAttribute("src", "https://s3.example/own");
        await userEvent.click(screen.getByRole("button", { name: "Next" }));
        await findPosition("2 / 2");
        expect(mockApi.getMediaUrls).not.toHaveBeenCalled();
        expect(mockApi.getMediaUrl).toHaveBeenCalledWith("clip");
      });
    });

    it("keeps the current item's URL when a slower one for the previous item arrives", async () => {
      const slow = deferred<string>();
      mockApi.getMediaUrl.mockImplementation((id: string) =>
        id === "own" ? slow.promise : Promise.resolve("https://s3.example/shared")
      );
      renderOverlay();
      await findPosition("1 / 2");
      expect(screen.getByText("Loading…")).toBeInTheDocument();

      // The shared item was prefetched, so its URL is ready straight away.
      await userEvent.click(screen.getByRole("button", { name: "Next" }));
      const img = await screen.findByRole("img", { name: "shared.jpg" });
      await act(async () => slow.resolve("https://s3.example/own"));

      expect(img).toHaveAttribute("src", "https://s3.example/shared");
    });

    // A step must never render a 360° viewer with the previous item's URL, not even for one
    // commit: the real viewer would build a renderer and load the old texture again.
    describe("stepping between 360° items", () => {
      const first = makeItem("p1", { media_type: "photo_360", taken_at: "2025-06-01T10:00:00Z" });
      const second = makeItem("v2", { media_type: "video_360", taken_at: "2025-06-02T10:00:00Z", keyframes: [] });

      // Records only the viewer renders from the step on. Clearing and clicking happen in one
      // synchronous block: userEvent.click yields for its pointer events first, and a late render
      // of the item still current then (correctly with its own URL) would count against the step.
      function step(name: "Next" | "Previous") {
        const button = screen.getByRole("button", { name });
        viewerUrls.length = 0;
        fireEvent.click(button);
      }

      it("shows the placeholder, not the previous URL, while the next URL loads", async () => {
        const slow = deferred<string>();
        mockApi.listMedia.mockResolvedValue([first, second]);
        mockApi.getMediaUrl.mockImplementation((id: string) =>
          id === "p1" ? Promise.resolve("https://s3.example/p1") : slow.promise
        );
        renderOverlay();
        expect(await screen.findByTestId("panorama")).toHaveAttribute("data-url", "https://s3.example/p1");

        step("Next");
        expect(getPosition("2 / 2")).toBeInTheDocument();
        expect(screen.getByText("Loading…")).toBeInTheDocument();
        expect(screen.queryByTestId("panorama")).not.toBeInTheDocument();
        expect(screen.queryByTestId("video360")).not.toBeInTheDocument();

        await act(async () => slow.resolve("https://s3.example/v2"));
        expect(screen.getByTestId("video360")).toHaveAttribute("data-url", "https://s3.example/v2");
        expect(viewerUrls.length).toBeGreaterThan(0);
        expect(viewerUrls.every((url) => url === "https://s3.example/v2")).toBe(true);
      });

      it("shows a prefetched item at once, with its own URL", async () => {
        mockApi.listMedia.mockResolvedValue([first, second]);
        mockApi.getMediaUrl.mockImplementation((id: string) => Promise.resolve(`https://s3.example/${id}`));
        renderOverlay();
        await screen.findByTestId("panorama");
        await waitFor(() => expect(mockApi.getMediaUrl).toHaveBeenCalledWith("v2"));

        step("Next");
        expect(screen.getByTestId("video360")).toHaveAttribute("data-url", "https://s3.example/v2");
        expect(viewerUrls.every((url) => url === "https://s3.example/v2")).toBe(true);

        step("Previous");
        expect(screen.getByTestId("panorama")).toHaveAttribute("data-url", "https://s3.example/p1");
        expect(viewerUrls.every((url) => url === "https://s3.example/p1")).toBe(true);
      });
    });
  });

  describe("slideshow", () => {
    const route = { tab: "albums" as const, collectionId: "a1" };
    const location = () => window.location.pathname + window.location.search;
    // Five own photos a day apart: p1 to p5 in the gallery's order.
    const five = [1, 2, 3, 4, 5].map((n) => makeItem(`p${n}`, { taken_at: `2025-06-0${n}T10:00:00Z` }));
    const playButton = () => screen.queryByRole("button", { name: "Play slideshow" });
    const shiftButton = () => screen.queryByRole("button", { name: "Shift times…" });
    const playerView = () => screen.queryByTestId("slideshow-player");
    // Every URL the server signed for an item, in order: each request gets a new one.
    let signed: Record<string, string[]>;

    function play() {
      fireEvent.click(playButton()!);
    }

    // The player closes on the entry at index: its button, Escape and the back gesture all end here.
    function closeShow(index: number) {
      act(() => player.props!.onClose(index));
    }

    beforeEach(() => {
      player.props = null;
      player.renders = 0;
      signed = {};
      mockApi.listMedia.mockResolvedValue(five);
      mockApi.getMediaUrl.mockImplementation((id: string) => {
        const urls = (signed[id] ??= []);
        urls.push(`https://s3.example/${id}?signature=${urls.length + 1}`);
        return Promise.resolve(urls[urls.length - 1]);
      });
    });

    afterEach(() => {
      cleanup();
      vi.restoreAllMocks();
    });

    it("offers Play slideshow once the list is in", async () => {
      // Never over "Loading…".
      const list = deferred<MediaItem[]>();
      mockApi.listMedia.mockReturnValue(list.promise);
      const many = renderOverlay();
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(playButton()).not.toBeInTheDocument();

      // Several items, on one of the caller's own: in one row with "Shift times…", Play first.
      await act(async () => list.resolve([own, shared]));
      await findPosition("1 / 2");
      const button = playButton()!;
      expect(button).toHaveAttribute("type", "button");
      expect(button).toHaveClass("touch:min-h-11", "pointer-events-auto");
      const row = button.parentElement!;
      expect(row).toHaveClass("flex", "max-w-full", "flex-wrap", "gap-1");
      expect(row.children).toHaveLength(2);
      expect(row.children[0]).toBe(button);
      expect(row.children[1]).toBe(shiftButton());

      // On another member's item as well: playing changes nothing.
      await userEvent.keyboard("{ArrowRight}");
      await findPosition("2 / 2");
      expect(screen.getByText("Shared by Bob")).toBeInTheDocument();
      expect(playButton()).toBeInTheDocument();

      // Not while another list loads over this one.
      mockApi.listMedia.mockReturnValue(deferred<MediaItem[]>().promise);
      many.rerender(
        <AuthContext.Provider value={me}>
          <MediaGalleryOverlay {...many.props} params={{ album_id: "a2" }} />
        </AuthContext.Provider>
      );
      expect(await screen.findByText("Loading…")).toBeInTheDocument();
      expect(playButton()).not.toBeInTheDocument();
      many.unmount();
      await settleHistory();

      // From one item on, also where nothing else is under the title: an own item without a
      // date has no times to shift.
      mockApi.listMedia.mockResolvedValue([makeItem("solo")]);
      const one = renderOverlay();
      await findPosition("1 / 1");
      expect(playButton()).toBeInTheDocument();
      expect(shiftButton()).not.toBeInTheDocument();
      one.unmount();
      await settleHistory();

      // Nor over "No media here".
      mockApi.listMedia.mockResolvedValue([]);
      renderOverlay();
      expect(await screen.findByText("No media here")).toBeInTheDocument();
      expect(playButton()).not.toBeInTheDocument();
    });

    it("opens the player with the gallery's items in order, on the item on screen", async () => {
      // The server's order is not the gallery's, which sorts by capture time.
      mockApi.listMedia.mockResolvedValue([...five].reverse());
      renderOverlay({ title: "Iceland" });
      await findPosition("1 / 5");
      await userEvent.keyboard("{ArrowRight}{ArrowRight}");
      await findPosition("3 / 5");
      expect(playerView()).not.toBeInTheDocument();

      play();
      expect(playerView()).toBeInTheDocument();
      const props = player.props!;
      expect(props.entries.map((entry) => entry.item.id)).toEqual(["p1", "p2", "p3", "p4", "p5"]);
      expect(props.entries[2]).toEqual({ item: five[2] });
      expect(props.startIndex).toBe(2);
      expect(props.settings).toBe(GALLERY_SETTINGS);
      expect(props.title).toBe("Iceland");
      expect(props.currentUserId).toBe(me.id);
    });

    // A browser lets video elements that were made inside a click play with sound later on. So
    // the player has to be mounted before the click is over, not in a render after it.
    it("mounts the player inside the click that opens it", async () => {
      renderOverlay();
      await findPosition("1 / 5");
      let mountedInClick: boolean | null = null;
      // On the document, so it runs after React's own listener on the root, still inside the click.
      const afterReact = () => {
        mountedInClick = playerView() !== null;
      };
      document.addEventListener("click", afterReact);
      try {
        play();
      } finally {
        document.removeEventListener("click", afterReact);
      }

      expect(mountedInClick).toBe(true);
    });

    it.each([
      ["photo", "photo" as const],
      ["video", "video" as const],
      ["360° photo", "photo_360" as const],
      ["360° video", "video_360" as const],
    ])("unmounts its own viewer under the show: a %s", async (_kind, media_type) => {
      mockApi.listMedia.mockResolvedValue([makeItem("item", { media_type, keyframes: [] })]);
      const { container } = renderOverlay();
      const viewer = () => container.querySelector('img, video, [data-testid="panorama"], [data-testid="video360"]');
      await waitFor(() => expect(viewer()).toBeInTheDocument());

      play();
      expect(playerView()).toBeInTheDocument();
      expect(viewer()).not.toBeInTheDocument();

      closeShow(0);
      await waitFor(() => expect(viewer()).toBeInTheDocument());
    });

    it("leaves the keys to the show", async () => {
      const { play: playVideo, pause: pauseVideo } = stubMediaPlayback();
      const clip = makeItem("clip", { media_type: "video", taken_at: "2025-06-01T10:00:00Z" });
      mockApi.listMedia.mockResolvedValue([clip, ...five.slice(1)]);
      const { container, props } = renderOverlay();
      await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src"));
      play();

      fireEvent.keyDown(document.body, { key: "ArrowRight" });
      expect(getPosition("1 / 5")).toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(props.onClose).not.toHaveBeenCalled();
      expect(playerView()).toBeInTheDocument();
      // Space and M reach no video, and the gallery does not take them (a key it takes is
      // cancelled): they are the show's.
      expect(fireEvent.keyDown(document.body, { code: "Space", key: " " })).toBe(true);
      expect(fireEvent.keyDown(document.body, { key: "m" })).toBe(true);
      expect(playVideo).not.toHaveBeenCalled();
      expect(pauseVideo).not.toHaveBeenCalled();

      // Once the show has closed they are the gallery's again.
      closeShow(0);
      await waitFor(() => expect(container.querySelector("video")).toHaveAttribute("src"));
      expect(fireEvent.keyDown(document.body, { code: "Space", key: " " })).toBe(false);
      expect(playVideo).toHaveBeenCalledOnce();
      fireEvent.keyDown(document.body, { key: "ArrowRight" });
      expect(await findPosition("2 / 5")).toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(props.onClose).toHaveBeenCalledTimes(1);
    });

    it("keeps the show's entries when the list changes under it", async () => {
      const keyframes = deferred<OrientationKeyframe[]>();
      mockApi.getKeyframes.mockReturnValue(keyframes.promise);
      const clip = makeItem("clip", { media_type: "video_360", taken_at: "2025-06-01T10:00:00Z" });
      mockApi.listMedia.mockResolvedValue([clip, ...five.slice(1)]);
      renderOverlay();
      expect(await screen.findByTestId("video360")).toHaveAttribute("data-keyframes", "");
      play();
      const { entries } = player.props!;
      const renders = player.renders;

      // The gallery's own request for the video's keyframes answers under the show, and puts
      // them in the gallery's list.
      await act(async () => keyframes.resolve([{ time: 0, yaw: 0, pitch: 0, fov: 75 }]));
      expect(player.renders).toBeGreaterThan(renders);
      expect(player.props!.entries).toBe(entries);
      expect(player.props!.startIndex).toBe(0);
      expect(entries[0].item).toBe(clip);

      closeShow(0);
      expect(await screen.findByTestId("video360")).toHaveAttribute("data-keyframes", "1");
    });

    it("returns to the item the show was on", async () => {
      await settleHistory();
      window.history.replaceState(null, "", "/albums");
      const { unmount } = renderOverlay({ route });
      expect(await screen.findByRole("img", { name: "p1.jpg" })).toBeInTheDocument();
      await waitFor(() => expect(location()).toBe("/albums/a1?item=p1"));

      // While the show plays, the gallery under it keeps its place.
      play();
      expect(getPosition("1 / 5")).toBeInTheDocument();

      closeShow(3);
      expect(playerView()).not.toBeInTheDocument();
      expect(getPosition("4 / 5")).toBeInTheDocument();
      expect(await screen.findByRole("img", { name: "p4.jpg" })).toHaveAttribute("src", signed.p4[0]);
      await waitFor(() => expect(location()).toBe("/albums/a1?item=p4"));
      unmount();
      await settleHistory();
    });

    // The gallery's URLs are signed for 15 minutes and a show can run for longer.
    it.each([
      ["the item it opened on", 0, "p1"],
      ["another item", 1, "p2"],
    ])("asks for a fresh URL after the show, closed on %s", async (_where, index, id) => {
      renderOverlay();
      expect(await screen.findByRole("img", { name: "p1.jpg" })).toHaveAttribute("src", signed.p1[0]);
      // The next item's URL was fetched ahead.
      await waitFor(() => expect(signed.p2).toHaveLength(1));
      play();

      closeShow(index);
      // Not on a URL from before the show, not even until the new one is in.
      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      const img = await screen.findByRole("img", { name: `${id}.jpg` });
      expect(signed[id]).toHaveLength(2);
      expect(img).toHaveAttribute("src", signed[id][1]);
      expect(signed[id][1]).not.toBe(signed[id][0]);
    });

    // A 360° viewer builds a renderer and loads the texture for every URL it is mounted with, and
    // the URL from before a long show has expired.
    it("mounts no 360° viewer on the URL from before the show", async () => {
      mockApi.listMedia.mockResolvedValue([makeItem("pano", { media_type: "photo_360" })]);
      renderOverlay();
      expect(await screen.findByTestId("panorama")).toHaveAttribute("data-url", signed.pano[0]);
      play();

      viewerUrls.length = 0;
      closeShow(0);
      expect(await screen.findByTestId("panorama")).toHaveAttribute("data-url", signed.pano[1]);
      expect(viewerUrls.length).toBeGreaterThan(0);
      expect(viewerUrls.every((url) => url === signed.pano[1])).toBe(true);
    });

    // The show signs its own URLs. A request of the gallery's would only sign one that is old by
    // the time the show closes.
    it("asks for no URL while the show is open", async () => {
      // The first item's URL, and the next one's fetched ahead, are still on their way.
      mockApi.getMediaUrl.mockReturnValue(deferred<string>().promise);
      renderOverlay();
      await findPosition("1 / 5");
      await waitFor(() => expect(mockApi.getMediaUrl).toHaveBeenCalledTimes(2));

      play();
      expect(mockApi.getMediaUrl).toHaveBeenCalledTimes(2);
    });

    it("stays where it was when the show's item is gone from the list", async () => {
      const removal = deferred<void>();
      mockApi.listMedia.mockResolvedValue(five.slice(0, 3));
      renderOverlay({ canRemoveFromAlbum: () => true, onRemoveFromAlbum: vi.fn(() => removal.promise) });
      await findPosition("1 / 3");
      // The last item is still being taken out of the album when the show starts on the first.
      await userEvent.keyboard("{ArrowRight}{ArrowRight}");
      await findPosition("3 / 3");
      await userEvent.click(screen.getByRole("button", { name: "Remove from album" }));
      await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
      await findPosition("1 / 3");
      play();
      await act(async () => removal.resolve());
      expect(player.props!.entries.map((entry) => entry.item.id)).toEqual(["p1", "p2", "p3"]);

      closeShow(2);
      expect(playerView()).not.toBeInTheDocument();
      expect(getPosition("1 / 2")).toBeInTheDocument();
      expect(await screen.findByRole("img", { name: "p1.jpg" })).toBeInTheDocument();
    });

    it("is not closed by the show", async () => {
      const { props } = renderOverlay();
      await findPosition("1 / 5");
      play();
      closeShow(4);

      expect(playerView()).not.toBeInTheDocument();
      expect(getPosition("5 / 5")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Close gallery" })).toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();

      // And it plays again, from where it is now.
      play();
      expect(player.props!.startIndex).toBe(4);
      closeShow(4);
      expect(await screen.findByRole("img", { name: "p5.jpg" })).toBeInTheDocument();
      expect(props.onClose).not.toHaveBeenCalled();
    });
  });
});
