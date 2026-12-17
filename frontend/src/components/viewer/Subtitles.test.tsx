import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { api } from "@/api/client";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { chooseSubtitles, subtitlesChanged, useSubtitles } from "@/lib/subtitles";
import type { SubtitleTrack } from "@/types";
import { Subtitles, SubtitlesButton } from "./Subtitles";
import { fakeCue, stubTextTracks, textTrack, trackModes } from "./viewerTestUtils";

vi.mock("@/api/client", async (importOriginal) => {
  const { api: actual } = await importOriginal<typeof import("@/api/client")>();
  return { api: { listSubtitles: vi.fn(), subtitlesUrl: actual.subtitlesUrl } };
});

const listSubtitles = api.listSubtitles as unknown as Mock;

const track = (language: string, updated_at = "2026-12-17T08:00:00Z"): SubtitleTrack => ({ language, cues: 2, updated_at });

type Props = Partial<React.ComponentProps<typeof Subtitles>> & { mediaId?: string | null };

// A player as the app's are: its video, what is drawn over it, and a captions button of its own.
function Player({ mediaId = "m1", ...props }: Props) {
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const subtitles = useSubtitles(mediaId);
  return (
    <>
      <video key={mediaId} data-testid="video" ref={setVideo} />
      <Subtitles video={video} subtitles={subtitles} browserControls {...props} />
      {subtitles.tracks.length > 0 && <SubtitlesButton subtitles={subtitles} />}
    </>
  );
}

const video = () => screen.getByTestId<HTMLVideoElement>("video");
const overlay = () => screen.queryByTestId("subtitles");
// The cues drawn, the lowest first.
const lines = () => [...document.querySelectorAll('[data-testid="subtitles"] > [lang]')] as HTMLElement[];
const notice = () => screen.getByRole("status").textContent;
const pressC = (init: KeyboardEventInit = {}) => fireEvent.keyDown(document.body, { key: "c", code: "KeyC", ...init });

async function renderPlayer(props: Props = {}) {
  const view = render(<Player {...props} />);
  await act(async () => {});
  return { ...view, show: (next: Props) => view.rerender(<Player {...next} />) };
}

function due(language: string, ...cues: VTTCue[]) {
  act(() => textTrack(video(), language).due(...cues));
}

describe("Subtitles", () => {
  let stub: ReturnType<typeof stubTextTracks>;

  beforeEach(() => {
    vi.useFakeTimers();
    stub = stubTextTracks();
    listSubtitles.mockReset().mockResolvedValue([track("ar"), track("en"), track("hu")]);
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US"]);
  });

  afterEach(() => {
    cleanup();
    act(() => chooseSubtitles(undefined));
    stub.restore();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("gives the video its tracks, by name and in their own version, with the viewer's language on", async () => {
    await renderPlayer();
    expect([...video().querySelectorAll("track")].map((t) => [t.label, t.getAttribute("src")])).toEqual([
      ["Arabic", "/api/media/m1/subtitles/ar?v=2026-12-17T08%3A00%3A00Z"],
      ["English", "/api/media/m1/subtitles/en?v=2026-12-17T08%3A00%3A00Z"],
      ["Hungarian", "/api/media/m1/subtitles/hu?v=2026-12-17T08%3A00%3A00Z"],
    ]);
    expect(trackModes(video())).toBe("ar:disabled en:showing hu:disabled");
  });

  it("draws the cues that are due, with their markup, and takes no clicks from the video", async () => {
    await renderPlayer();
    expect(lines()).toHaveLength(0);

    due("en", fakeCue("First,\non <i>two</i> lines"), fakeCue("Second"));
    expect(lines().map((el) => el.innerHTML)).toEqual(["First,\non <i>two</i> lines", "Second"]);
    for (const line of lines()) {
      expect(line).toHaveAttribute("lang", "en");
      // Arabic and Hebrew run from the right by themselves.
      expect(line).toHaveAttribute("dir", "auto");
      expect(line).toHaveClass("whitespace-pre-line");
    }
    expect(overlay()).toHaveClass("pointer-events-none", "flex-col-reverse");

    due("en", fakeCue("Second"));
    expect(lines().map((el) => el.textContent)).toEqual(["Second"]);
    due("en");
    expect(lines()).toHaveLength(0);
  });

  it("draws nothing, and leaves C to the page, for a video without subtitles", async () => {
    listSubtitles.mockResolvedValue([]);
    await renderPlayer();
    expect(overlay()).not.toBeInTheDocument();
    expect(video().querySelectorAll("track")).toHaveLength(0);
    // fireEvent returns false when the event was cancelled.
    expect(pressC()).toBe(true);
  });

  describe("the C key", () => {
    it("goes to the next language, then off, and says so for a moment", async () => {
      await renderPlayer();
      expect(notice()).toBe("");

      expect(pressC()).toBe(false);
      expect(trackModes(video())).toBe("ar:disabled en:disabled hu:showing");
      expect(notice()).toBe("Subtitles: Hungarian");
      act(() => vi.advanceTimersByTime(1499));
      expect(notice()).toBe("Subtitles: Hungarian");
      act(() => vi.advanceTimersByTime(1));
      expect(notice()).toBe("");

      pressC();
      expect(trackModes(video())).toBe("ar:disabled en:disabled hu:disabled");
      expect(notice()).toBe("Subtitles off");
      pressC();
      expect(notice()).toBe("Subtitles: Arabic");
    });

    it("stays with a dialog over the player and with a text field", async () => {
      await renderPlayer();
      const field = document.body.appendChild(document.createElement("input"));
      expect(fireEvent.keyDown(field, { key: "c", code: "KeyC" })).toBe(true);
      field.remove();
      render(
        <Dialog open>
          <DialogContent>
            <DialogTitle>Over it</DialogTitle>
            <DialogDescription>Keys stay here</DialogDescription>
          </DialogContent>
        </Dialog>
      );
      expect(pressC()).toBe(true);
      expect(trackModes(video())).toBe("ar:disabled en:showing hu:disabled");
    });

    it("stays with the host that has the keys", async () => {
      const { show } = await renderPlayer({ keys: false });
      expect(pressC()).toBe(true);
      expect(trackModes(video())).toBe("ar:disabled en:showing hu:disabled");
      show({ keys: true });
      expect(pressC()).toBe(false);
    });
  });

  it("follows the choice made in the browser's own menu, and says so", async () => {
    await renderPlayer();
    Object.defineProperty(video(), "readyState", { value: HTMLMediaElement.HAVE_METADATA });
    act(() => {
      video().dispatchEvent(new Event("loadedmetadata"));
      vi.advanceTimersByTime(1000);
    });
    await act(async () => {
      textTrack(video(), "en").mode = "disabled";
      textTrack(video(), "ar").mode = "showing";
    });
    expect(notice()).toBe("Subtitles: Arabic");
    due("ar", fakeCue("مرحبا"));
    expect(lines()[0]).toHaveAttribute("lang", "ar");
  });

  it("keeps the viewer's choice for the next video, without saying it again", async () => {
    const { show } = await renderPlayer();
    pressC();
    act(() => vi.advanceTimersByTime(1500));
    const left = video();

    show({ mediaId: "m2" });
    await act(async () => {});
    expect(video()).not.toBe(left);
    expect(left.querySelectorAll("track")).toHaveLength(0);
    expect(trackModes(video())).toBe("ar:disabled en:disabled hu:showing");
    expect(notice()).toBe("");
  });

  it("leaves the last video's subtitles and notice behind", async () => {
    const { show } = await renderPlayer();
    due("en", fakeCue("Still here"));
    pressC();
    pressC();
    expect(notice()).toBe("Subtitles off");

    show({ mediaId: "m2" });
    await act(async () => {});
    expect(lines()).toHaveLength(0);
    expect(notice()).toBe("");
  });

  it("says that a track could not be loaded, for the video it is", async () => {
    const { show } = await renderPlayer();
    act(() => {
      video().querySelectorAll("track")[1].dispatchEvent(new Event("error"));
    });
    expect(notice()).toBe("Could not load the English subtitles.");
    act(() => vi.advanceTimersByTime(3999));
    expect(notice()).toBe("Could not load the English subtitles.");
    act(() => vi.advanceTimersByTime(1));
    expect(notice()).toBe("");

    act(() => {
      video().querySelectorAll("track")[1].dispatchEvent(new Event("error"));
    });
    show({ mediaId: "m2" });
    await act(async () => {});
    expect(notice()).toBe("");
  });

  it("loads a replaced track anew, and a new one beside it", async () => {
    listSubtitles.mockResolvedValue([track("en")]);
    await renderPlayer();
    listSubtitles.mockResolvedValue([track("de"), track("en", "2026-12-17T09:30:00Z")]);
    await act(async () => subtitlesChanged());
    expect([...video().querySelectorAll("track")].map((t) => t.getAttribute("src"))).toEqual([
      "/api/media/m1/subtitles/de?v=2026-12-17T08%3A00%3A00Z",
      "/api/media/m1/subtitles/en?v=2026-12-17T09%3A30%3A00Z",
    ]);
    expect(trackModes(video())).toBe("de:disabled en:showing");
  });

  describe("where they are drawn", () => {
    it("over the bottom of the player, at the host's height", async () => {
      const { show } = await renderPlayer();
      expect(overlay()).toHaveClass("absolute", "bottom-3");
      show({ className: "bottom-16" });
      expect(overlay()).toHaveClass("absolute", "bottom-16");
      expect(overlay()).not.toHaveClass("bottom-3");
    });

    it("in the host's slot, once it has one", async () => {
      const slot = document.body.appendChild(document.createElement("div"));
      const { show } = await renderPlayer({ slot: null });
      expect(overlay()).not.toBeInTheDocument();
      show({ slot });
      expect(slot).toContainElement(overlay());
      expect(overlay()).not.toHaveClass("absolute");
      due("en", fakeCue("Over the label"));
      expect(slot).toHaveTextContent("Over the label");
      slot.remove();
    });
  });

  it("gives an app's own bar a button that says what is on and goes on to the next", async () => {
    await renderPlayer({ browserControls: false });
    expect(trackModes(video())).toBe("ar:disabled en:hidden hu:disabled");
    const button = screen.getByRole("button", { name: "Subtitles: English" });
    expect(button).toHaveAttribute("title", "Subtitles (C)");
    fireEvent.click(button);
    expect(button).toHaveAccessibleName("Subtitles: Hungarian");
    fireEvent.click(button);
    expect(button).toHaveAccessibleName("Subtitles: off");
    expect(trackModes(video())).toBe("ar:disabled en:disabled hu:disabled");
  });

  it("leaves no timer, track or key behind", async () => {
    const { unmount } = await renderPlayer();
    const left = video();
    pressC();
    unmount();
    expect(left.querySelectorAll("track")).toHaveLength(0);
    expect(left).not.toHaveAttribute("data-app-subtitles");
    expect(vi.getTimerCount()).toBe(0);
    expect(pressC()).toBe(true);
  });
});
