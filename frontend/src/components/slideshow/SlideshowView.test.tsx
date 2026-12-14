import { StrictMode, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/api/client";
import { BACK_DEPTH_KEY } from "@/lib/history";
import { SLIDESHOW_UNAVAILABLE } from "@/lib/slideshows";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import type { SlideshowEditorProps } from "@/components/slideshow/editor/SlideshowEditor";
import type { SlideshowPlayerProps } from "@/components/slideshow/SlideshowPlayer";
import type { SavedSlideshow, SavedSlideshowEntry } from "@/types";
import { SlideshowView, type SlideshowViewProps } from "./SlideshowView";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return { ApiError: actual.ApiError, api: { getSlideshow: vi.fn() } };
});

// The player and the editor are views of their own (tested apart): here each holds a history
// entry with its URL, as the real ones do, and takes the focus as it mounts.
const views = vi.hoisted(() => ({
  player: null as SlideshowPlayerProps | null,
  editor: null as SlideshowEditorProps | null,
  playerMounts: 0,
  editorMounts: 0,
}));
vi.mock("@/components/slideshow/SlideshowPlayer", async () => {
  const { useLayoutEffect, useRef } = await import("react");
  const { useCloseOnBack } = await import("@/lib/history");
  return {
    SlideshowPlayer: (props: SlideshowPlayerProps) => {
      views.player = props;
      const root = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        views.playerMounts++;
        root.current?.focus();
      }, []);
      useCloseOnBack(() => props.onClose(0), true, props.url ?? null);
      return <div ref={root} tabIndex={-1} role="dialog" aria-label={`Player: ${props.title}`} data-testid="player" />;
    },
  };
});
vi.mock("@/components/slideshow/editor/SlideshowEditor", async () => {
  const { useLayoutEffect, useRef } = await import("react");
  const { useCloseOnBack } = await import("@/lib/history");
  return {
    SlideshowEditor: (props: SlideshowEditorProps) => {
      views.editor = props;
      const root = useRef<HTMLDivElement>(null);
      useLayoutEffect(() => {
        views.editorMounts++;
        root.current?.focus();
      }, []);
      useCloseOnBack(props.onClose, true, props.url);
      return <div ref={root} tabIndex={-1} role="dialog" aria-label={`Edit slideshow: ${props.initial.name}`} data-testid="editor" />;
    },
  };
});

const getSlideshow = vi.mocked(api.getSlideshow);

const ALBUM = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
const SHOW = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
const PLAY_URL = `/albums/${ALBUM}/slideshows/${SHOW}`;
const EDIT_URL = `${PLAY_URL}/edit`;

function entry(id: string, fields: Partial<SavedSlideshowEntry> = {}): SavedSlideshowEntry {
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
      lat: 1,
      lng: 2,
      gps_confidence: 0.9,
      taken_at: "2024-05-12T10:00:00Z",
      owner_id: "u-me",
      owner_name: "Me",
      initial_yaw: null,
      initial_pitch: null,
      initial_fov: null,
      duration_sec: null,
      width_px: 4000,
      height_px: 3000,
    },
    ...fields,
  };
}

function saved(fields: Partial<SavedSlideshow> = {}): SavedSlideshow {
  return {
    id: SHOW,
    album_id: ALBUM,
    album_name: "Family",
    name: "Summer",
    owner_id: "u-me",
    owner_name: "Me",
    is_author: true,
    can_delete: true,
    entry_count: 2,
    length_s: 10,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
    version: 4,
    photo_s: 6,
    transition: "cut",
    auto_motion: false,
    video_sound: true,
    trail: false,
    entries: [entry("m1", { duration_s: 3 }), entry("m2")],
    ...fields,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
      edit={false}
      url={PLAY_URL}
      currentUserId="u-me"
      onClose={onClose}
      onUnavailable={onUnavailable}
      onChanged={onChanged}
      {...props}
    />,
  );
  return { onClose, onUnavailable, onChanged, ...result };
}

const shell = () => screen.queryByRole("dialog", { name: /^Slideshow/ });

describe("SlideshowView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    views.player = null;
    views.editor = null;
    views.playerMounts = 0;
    views.editorMounts = 0;
    window.history.replaceState(null, "", "/albums");
  });

  afterEach(async () => {
    cleanup();
    // The view's entry is popped before the next test looks at history.
    await settleHistory();
    vi.restoreAllMocks();
  });

  describe("loading", () => {
    it("holds the view's entry, keys and focus while the slideshow loads, and asks for no tiles to play", async () => {
      getSlideshow.mockReturnValue(new Promise(() => {}));
      const opener = document.createElement("button");
      document.body.append(opener);
      opener.focus();
      const { onClose, unmount } = mount();
      await settleHistory();

      const view = shell()!;
      expect(view).toHaveClass("fixed", "inset-0", "z-[1000]");
      expect(view).toHaveAttribute("aria-modal", "true");
      expect(view).toHaveAccessibleName("Slideshow");
      expect(screen.getByRole("status")).toHaveTextContent("Loading slideshow…");
      expect(document.activeElement).toBe(view);
      expect(screen.getByRole("button", { name: "Close" })).toHaveClass("touch:min-h-11", "touch:min-w-11");
      expect(getSlideshow).toHaveBeenCalledWith(SHOW, { includeTiles: false, signal: expect.any(AbortSignal) });
      expect(depth()).toBe(1);
      expect(here()).toBe(PLAY_URL);

      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).toHaveBeenCalledTimes(1);
      await userEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledTimes(2);

      // The focus goes back to what opened the view.
      unmount();
      expect(document.activeElement).toBe(opener);
      await settleHistory();
      expect(depth()).toBe(0);
      expect(here()).toBe("/albums");
      opener.remove();
    });

    it("closes on back", async () => {
      getSlideshow.mockReturnValue(new Promise(() => {}));
      const { onClose } = mount();
      await settleHistory();
      act(() => window.history.back());
      await settleHistory();
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("leaves Escape to a dialog over it, and keeps Tab inside", async () => {
      getSlideshow.mockReturnValue(new Promise(() => {}));
      const outside = document.createElement("button");
      document.body.append(outside);
      const { onClose } = mount();
      await settleHistory();

      const over = document.createElement("div");
      over.setAttribute("data-app-dialog", "");
      over.setAttribute("data-state", "open");
      document.body.append(over);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(onClose).not.toHaveBeenCalled();
      over.remove();

      // From behind the view, Tab comes into it; from its only control, it wraps there.
      outside.focus();
      fireEvent.keyDown(window, { key: "Tab" });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
      const tab = fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      expect(tab).toBe(false);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
      outside.remove();
    });

    // The album's list of slideshows closes as its Play opens the view.
    it("keeps the focus when a dialog closes in the commit that opens it", async () => {
      getSlideshow.mockReturnValue(new Promise(() => {}));
      function Host() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <Dialog open={!open}>
              <DialogContent>
                <DialogTitle>Slideshows</DialogTitle>
                <DialogDescription>The list</DialogDescription>
                <button type="button" onClick={() => setOpen(true)}>
                  Play
                </button>
              </DialogContent>
            </Dialog>
            {open && (
              <SlideshowView
                albumId={ALBUM}
                slideshowId={SHOW}
                edit={false}
                url={PLAY_URL}
                currentUserId="u-me"
                onClose={() => setOpen(false)}
                onUnavailable={() => {}}
              />
            )}
          </>
        );
      }
      render(<Host />);
      await userEvent.click(screen.getByRole("button", { name: "Play" }));
      // Radix gives the focus back a tick after its dialog has gone.
      await settleHistory();
      expect(screen.queryByRole("button", { name: "Play" })).not.toBeInTheDocument();
      expect(document.activeElement).toBe(shell());
    });

    it("holds one entry in StrictMode, which the player takes over", async () => {
      const answer = deferred<SavedSlideshow>();
      getSlideshow.mockReturnValue(answer.promise);
      render(
        <StrictMode>
          <SlideshowView
            albumId={ALBUM}
            slideshowId={SHOW}
            edit={false}
            url={PLAY_URL}
            currentUserId="u-me"
            onClose={() => {}}
            onUnavailable={() => {}}
          />
        </StrictMode>,
      );
      await settleHistory();
      expect(depth()).toBe(1);
      const length = window.history.length;
      await act(async () => answer.resolve(saved()));
      await settleHistory();
      expect(screen.getByTestId("player")).toBeInTheDocument();
      expect(depth()).toBe(1);
      expect(window.history.length).toBe(length);
      expect(here()).toBe(PLAY_URL);
    });

    it("aborts the request when it closes, and takes no answer after", async () => {
      const answer = deferred<SavedSlideshow>();
      getSlideshow.mockReturnValue(answer.promise);
      const { unmount, onUnavailable } = mount();
      const signal = getSlideshow.mock.calls[0][1]!.signal!;
      unmount();
      expect(signal.aborted).toBe(true);
      await act(async () => answer.resolve(saved()));
      expect(views.player).toBeNull();
      expect(onUnavailable).not.toHaveBeenCalled();
    });
  });

  describe("playing", () => {
    it("plays the slideshow on the view's entry, with its entries and settings", async () => {
      const answer = deferred<SavedSlideshow>();
      getSlideshow.mockReturnValue(answer.promise);
      const { onClose } = mount();
      await settleHistory();
      expect(depth()).toBe(1);
      const length = window.history.length;

      await act(async () => answer.resolve(saved()));
      await settleHistory();
      expect(shell()).toBeNull();
      expect(screen.getByTestId("player")).toHaveFocus();
      const player = views.player!;
      expect(player.title).toBe("Summer");
      expect(player.url).toBe(PLAY_URL);
      expect(player.currentUserId).toBe("u-me");
      expect(player.settings).toEqual({ photo_s: 6, transition: "cut", auto_motion: false, video_sound: true, trail: false });
      expect(player.entries).toEqual([
        { item: saved().entries[0].item, duration_s: 3, clip_start_s: null, clip_end_s: null, sound: null, motion: null },
        { item: saved().entries[1].item, duration_s: null, clip_start_s: null, clip_end_s: null, sound: null, motion: null },
      ]);
      // The player took the shell's entry over: one entry for the whole view.
      expect(depth()).toBe(1);
      expect(window.history.length).toBe(length);
      expect(here()).toBe(PLAY_URL);

      act(() => player.onClose(1));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("closes the player on back, leaving the page's entry", async () => {
      getSlideshow.mockResolvedValue(saved());
      const { onClose } = mount();
      await screen.findByTestId("player");
      await settleHistory();
      act(() => window.history.back());
      await settleHistory();
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(depth()).toBe(0);
    });

    it("plays someone else's slideshow from its edit link, on the play URL", async () => {
      getSlideshow.mockResolvedValue(saved({ is_author: false, owner_id: "u-bob", owner_name: "Bob" }));
      mount({ edit: true, url: EDIT_URL });
      await screen.findByTestId("player");
      await settleHistory();
      expect(views.editorMounts).toBe(0);
      expect(views.player!.url).toBe(PLAY_URL);
      // history.ts writes a view's URL at most every 250 ms.
      await vi.waitFor(() => expect(here()).toBe(PLAY_URL));
      expect(depth()).toBe(1);
    });

    it("keeps the URL of what is under it without one of its own", async () => {
      window.history.replaceState(null, "", "/trips");
      getSlideshow.mockResolvedValue(saved());
      mount({ url: null });
      await screen.findByTestId("player");
      await settleHistory();
      expect(views.player!.url).toBeNull();
      expect(here()).toBe("/trips");
      expect(depth()).toBe(1);
    });
  });

  describe("editing", () => {
    it("opens the author's slideshow in the editor, with its tiles, on the view's entry", async () => {
      const answer = deferred<SavedSlideshow>();
      getSlideshow.mockReturnValue(answer.promise);
      const { onClose, onChanged } = mount({ edit: true, url: EDIT_URL });
      await settleHistory();
      const length = window.history.length;
      expect(getSlideshow).toHaveBeenCalledWith(SHOW, { includeTiles: true, signal: expect.any(AbortSignal) });
      // Not black: it turns into the editor.
      expect(shell()).toHaveClass("bg-background");

      const show = saved();
      await act(async () => answer.resolve(show));
      await settleHistory();
      expect(screen.getByTestId("editor")).toHaveFocus();
      const editor = views.editor!;
      expect(editor.initial).toBe(show);
      expect(editor.url).toBe(EDIT_URL);
      expect(editor.currentUserId).toBe("u-me");
      expect(views.playerMounts).toBe(0);
      expect(depth()).toBe(1);
      expect(window.history.length).toBe(length);
      expect(here()).toBe(EDIT_URL);

      const stored = saved({ name: "Summer, edited", version: 5 });
      act(() => editor.onSaved!(stored));
      expect(onChanged).toHaveBeenCalledWith(stored);
      act(() => editor.onClose());
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("gives the editor no URL when the view has none", async () => {
      getSlideshow.mockResolvedValue(saved());
      mount({ edit: true, url: null });
      await screen.findByTestId("editor");
      expect(views.editor!.url).toBeNull();
    });
  });

  describe("an empty slideshow", () => {
    it("says so to someone else, with nothing to edit", async () => {
      getSlideshow.mockResolvedValue(saved({ is_author: false, entries: [], entry_count: 0 }));
      mount();
      expect(await screen.findByText("This slideshow has no entries yet.")).toBeInTheDocument();
      expect(shell()).toHaveAccessibleName("Slideshow: Summer");
      expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      expect(views.playerMounts).toBe(0);
    });

    it("offers its author the editor, which opens on the edit URL with the tiles", async () => {
      getSlideshow.mockResolvedValue(saved({ entries: [], entry_count: 0 }));
      mount();
      await settleHistory();
      const edit = await screen.findByRole("button", { name: "Edit" });
      expect(edit).toHaveClass("touch:min-h-11");
      expect(here()).toBe(PLAY_URL);

      await userEvent.click(edit);
      await screen.findByTestId("editor");
      await settleHistory();
      expect(getSlideshow).toHaveBeenLastCalledWith(SHOW, { includeTiles: true, signal: expect.any(AbortSignal) });
      expect(views.editor!.url).toBe(EDIT_URL);
      // history.ts writes a view's URL at most every 250 ms.
      await vi.waitFor(() => expect(here()).toBe(EDIT_URL));
      expect(depth()).toBe(1);
    });

    it("mounts the editor once, on the slideshow fetched again with its tiles", async () => {
      const toPlay = saved({ entries: [], entry_count: 0 });
      const withTiles = saved({ entries: [], entry_count: 0, version: 5 });
      const second = deferred<SavedSlideshow>();
      getSlideshow.mockResolvedValueOnce(toPlay).mockReturnValueOnce(second.promise);
      mount();
      const edit = await screen.findByRole("button", { name: "Edit" });

      fireEvent.click(edit);
      // The loading shell at once, never the editor on the slideshow fetched to play.
      expect(screen.getByRole("status")).toHaveTextContent("Loading slideshow…");
      expect(document.activeElement).toBe(shell());
      expect(views.editorMounts).toBe(0);

      await act(async () => second.resolve(withTiles));
      expect(views.editorMounts).toBe(1);
      expect(getSlideshow).toHaveBeenCalledTimes(2);
      expect(getSlideshow).toHaveBeenLastCalledWith(SHOW, { includeTiles: true, signal: expect.any(AbortSignal) });
      expect(views.editor!.initial).toBe(withTiles);
    });
  });

  describe("when it cannot open", () => {
    it("says why on a 404", async () => {
      getSlideshow.mockRejectedValue(new ApiError("GET /slideshows/x failed: 404", 404));
      const { onUnavailable } = mount();
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith(SLIDESHOW_UNAVAILABLE));
      expect(views.playerMounts).toBe(0);
    });

    it("refuses a slideshow of another album than the link names", async () => {
      getSlideshow.mockResolvedValue(saved({ album_id: "11111111-2222-4333-8444-555555555555" }));
      const { onUnavailable } = mount();
      await vi.waitFor(() => expect(onUnavailable).toHaveBeenCalledWith(SLIDESHOW_UNAVAILABLE));
      expect(views.playerMounts).toBe(0);
      expect(shell()).toBeInTheDocument();
    });

    it("says a failure in the view, and tries again with the focus kept in it", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      getSlideshow.mockRejectedValueOnce(new ApiError("GET /slideshows/x failed: 500", 500));
      const { onUnavailable } = mount();
      const retry = await screen.findByRole("button", { name: "Try again" });
      expect(screen.getByText("Could not load the slideshow.")).toBeInTheDocument();
      expect(onUnavailable).not.toHaveBeenCalled();
      expect(retry).toHaveClass("touch:min-h-11");

      const answer = deferred<SavedSlideshow>();
      getSlideshow.mockReturnValueOnce(answer.promise);
      retry.focus();
      fireEvent.click(retry);
      expect(screen.getByRole("status")).toHaveTextContent("Loading slideshow…");
      expect(document.activeElement).toBe(shell());
      await act(async () => answer.resolve(saved()));
      expect(screen.getByTestId("player")).toBeInTheDocument();
      expect(getSlideshow).toHaveBeenCalledTimes(2);
    });
  });
});
