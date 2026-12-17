import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { api } from "@/api/client";
import { chooseSubtitles } from "@/lib/subtitles";
import { VideoSoundContext } from "@/lib/videoSound";
import { FullSizeVideo } from "./FullSizeVideo";
import { fakeCue, stubTextTracks, textTrack, trackModes } from "./viewerTestUtils";

vi.mock("@/api/client", () => ({
  api: { listSubtitles: vi.fn(), subtitlesUrl: (id: string, t: { language: string }) => `/${id}/${t.language}` },
}));

const listSubtitles = api.listSubtitles as unknown as Mock;

const URL = "https://s3.example/clip";

// The video under a video sound setting: known (true or false) or not yet (null).
function underSetting(startMuted: boolean | null) {
  return (
    <VideoSoundContext.Provider value={{ startMuted, report: () => {} }}>
      <FullSizeVideo src={URL} controls autoPlay />
    </VideoSoundContext.Provider>
  );
}

describe("FullSizeVideo", () => {
  it.each([true, false])("starts as the video sound setting says (muted: %s)", (startMuted) => {
    const { container } = render(underSetting(startMuted));
    expect(container.querySelector("video")!.muted).toBe(startMuted);
  });

  it("starts muted while the setting is not known", () => {
    const { container } = render(underSetting(null));
    expect(container.querySelector("video")!.muted).toBe(true);
  });

  it("leaves an open video alone when the setting loads or changes: M and its own controls decide", () => {
    const { container, rerender } = render(underSetting(null));
    const video = container.querySelector("video")!;
    rerender(underSetting(false));
    expect(video.muted).toBe(true);

    // The user turns the sound on, and the setting changes to muted elsewhere.
    video.muted = false;
    rerender(underSetting(true));
    expect(video.muted).toBe(false);
    expect(container.querySelector("video")).toBe(video);
  });

  it("gives the host its element, attributes and handlers", () => {
    const ref = createRef<HTMLVideoElement>();
    const onPlay = vi.fn();
    render(<FullSizeVideo ref={ref} src={URL} controls autoPlay className="h-full" onPlay={onPlay} />);
    const video = ref.current!;
    expect(video).toBeInstanceOf(HTMLVideoElement);
    expect(video).toHaveAttribute("src", URL);
    expect(video).toHaveAttribute("controls");
    expect(video.autoplay).toBe(true);
    expect(video).toHaveClass("h-full");
    fireEvent.play(video);
    expect(onPlay).toHaveBeenCalledOnce();
  });

  describe("with subtitles", () => {
    let stub: ReturnType<typeof stubTextTracks>;

    beforeEach(() => {
      stub = stubTextTracks();
      listSubtitles.mockReset().mockResolvedValue([
        { language: "en", cues: 1, updated_at: "v1" },
        { language: "hu", cues: 1, updated_at: "v1" },
      ]);
    });

    afterEach(() => {
      cleanup();
      act(() => chooseSubtitles(undefined));
      stub.restore();
    });

    async function renderVideo(props: Partial<React.ComponentProps<typeof FullSizeVideo>> = {}) {
      const ref = createRef<HTMLVideoElement>();
      const view = render(<FullSizeVideo ref={ref} src={URL} controls {...props} />);
      await act(async () => {});
      return { ...view, video: ref.current! };
    }

    it("shows those of the item it is given, as the browser's captions menu would", async () => {
      const { video } = await renderVideo({ subtitlesOf: "m1", subtitleClassName: "bottom-16" });
      expect(listSubtitles).toHaveBeenCalledExactlyOnceWith("m1", expect.any(AbortSignal));
      expect(trackModes(video)).toBe("en:showing hu:disabled");
      act(() => textTrack(video, "en").due(fakeCue("Hello")));
      expect(screen.getByTestId("subtitles")).toHaveTextContent("Hello");
      expect(screen.getByTestId("subtitles")).toHaveClass("bottom-16");
      fireEvent.keyDown(document.body, { key: "c" });
      expect(trackModes(video)).toBe("en:disabled hu:showing");
    });

    it("draws them in the host's slot, and leaves C to a view over it", async () => {
      const slot = document.body.appendChild(document.createElement("div"));
      const { video } = await renderVideo({ subtitlesOf: "m1", subtitleSlot: slot, subtitleKeys: false });
      act(() => textTrack(video, "en").due(fakeCue("Hello")));
      expect(slot).toHaveTextContent("Hello");
      fireEvent.keyDown(document.body, { key: "c" });
      expect(trackModes(video)).toBe("en:showing hu:disabled");
      slot.remove();
    });

    it("asks for none without an item, as in a Game round: what is said could give the place away", async () => {
      const { video } = await renderVideo();
      expect(listSubtitles).not.toHaveBeenCalled();
      expect(video.querySelectorAll("track")).toHaveLength(0);
      expect(screen.queryByTestId("subtitles")).not.toBeInTheDocument();
    });
  });
});
