import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { OrientationKeyframe } from "@/types";
import { api } from "@/api/client";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { chooseSubtitles } from "@/lib/subtitles";
import { VideoSoundContext } from "@/lib/videoSound";
import Video360 from "./Video360";
import { shortToCameraFov } from "./sphereMath";
import {
  fakeCue,
  fakeGL,
  manualFrames,
  pinch,
  pointer,
  rendered,
  renderedMesh,
  resetRendered,
  stubLayout,
  stubPointerCapture,
  stubTextTracks,
  textTrack,
  trackModes,
  wheel,
} from "./viewerTestUtils";

vi.mock("@/api/client", () => ({
  api: { listSubtitles: vi.fn(), subtitlesUrl: (id: string, t: { language: string }) => `/${id}/${t.language}` },
}));

// jsdom has no WebGL. The rest of three.js runs for real.
vi.mock("three", async (importOriginal) => {
  const { withFakeRenderer } = await import("./viewerTestUtils");
  return withFakeRenderer(await importOriginal());
});

type Capture = React.MutableRefObject<(() => { yaw: number; pitch: number; fov: number }) | null>;
type Control = React.MutableRefObject<{ pause: () => void; seek: (t: number) => void; seekAndApply: (t: number) => void } | null>;

// Video360 builds its <video> off the DOM; catch it on creation.
let video: HTMLVideoElement;
const createElement = document.createElement.bind(document);
let play: Mock<(this: HTMLMediaElement) => Promise<void>>;
let pause: Mock<(this: HTMLMediaElement) => void>;
let size: { w: number; h: number };
let unstubCapture: () => void;

beforeEach(() => {
  resetRendered();
  size = { w: 800, h: 450 };
  stubLayout(size);
  unstubCapture = stubPointerCapture();
  // Like a real element: `paused` follows these and they fire their events.
  play = vi.fn(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: false, configurable: true });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  pause = vi.fn(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: true, configurable: true });
    this.dispatchEvent(new Event("pause"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(play);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(pause);
  vi.spyOn(document, "createElement").mockImplementation((tag: string, options?: ElementCreationOptions) => {
    const el = createElement(tag, options);
    if (tag === "video") video = el as HTMLVideoElement;
    return el;
  });
});

afterEach(() => {
  // Unmount while the media and layout stubs are still in place.
  cleanup();
  vi.restoreAllMocks();
  unstubCapture();
});

function decodeAudioOnly() {
  Object.defineProperty(video, "readyState", { value: 2 });
  act(() => {
    video.dispatchEvent(new Event("loadeddata"));
  });
}

function renderVideo(props: Partial<React.ComponentProps<typeof Video360>> = {}) {
  const captureRef: Capture = { current: null };
  const utils = render(
    <Video360 url="https://s3.example/v360" onClose={() => {}} contained captureRef={captureRef} {...props} />
  );
  const canvas = utils.container.querySelector("canvas")!;
  // Autoplay has run; count only what the test does.
  play.mockClear();
  pause.mockClear();
  return { ...utils, canvas, capture: () => captureRef.current!() };
}

function tap(canvas: Element, pointerType: "touch" | "mouse" = "touch") {
  pointer(canvas, "pointerdown", 1, 300, 200, pointerType);
  pointer(canvas, "pointerup", 1, 302, 201, pointerType);
}

describe("Video360", () => {
  it("shows the decode notice when the picture never arrives", () => {
    render(<Video360 url="https://s3.example/hevc" onClose={() => {}} contained />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    decodeAudioOnly();
    expect(screen.getByRole("link", { name: "How to enable HEVC playback" })).toBeInTheDocument();
  });

  it("clears the notice for the next url", () => {
    const { rerender } = render(<Video360 url="https://s3.example/hevc" onClose={() => {}} />);
    decodeAudioOnly();
    expect(screen.getByRole("alert")).toBeInTheDocument();

    rerender(<Video360 url="https://s3.example/h264" onClose={() => {}} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not show the notice while the picture decodes", () => {
    render(<Video360 url="https://s3.example/h264" onClose={() => {}} contained />);
    Object.defineProperty(video, "readyState", { value: 4 });
    Object.defineProperty(video, "videoWidth", { value: 5760 });
    act(() => {
      video.dispatchEvent(new Event("loadeddata"));
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("flags a decode error on a video without audio", () => {
    render(<Video360 url="https://s3.example/silent-hevc" onClose={() => {}} contained />);
    Object.defineProperty(video, "error", { value: { code: 4 } });
    act(() => {
      video.dispatchEvent(new Event("error"));
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("pauses and plays on a tap, with feedback in the middle", () => {
    const { canvas } = renderVideo();
    tap(canvas);
    expect(pause).toHaveBeenCalledOnce();
    expect(play).not.toHaveBeenCalled();
    expect(screen.getByTestId("playback-flash")).toHaveAttribute("data-kind", "pause");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

    tap(canvas);
    expect(play).toHaveBeenCalledOnce();
    expect(screen.getByTestId("playback-flash")).toHaveAttribute("data-kind", "play");
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });

  it("toggles on a mouse click too, also full screen", () => {
    const { container } = render(<Video360 url="https://s3.example/v360" onClose={() => {}} />);
    pause.mockClear();
    tap(container.querySelector("canvas")!, "mouse");
    expect(pause).toHaveBeenCalledOnce();
  });

  it("hides the feedback after a moment", () => {
    vi.useFakeTimers();
    try {
      const { canvas } = renderVideo();
      tap(canvas);
      expect(screen.getByTestId("playback-flash")).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not toggle on a small mouse drag that a finger would still tap with", () => {
    const { canvas } = renderVideo();
    pointer(canvas, "pointerdown", 1, 300, 200, "mouse");
    pointer(canvas, "pointermove", 1, 306, 200, "mouse");
    pointer(canvas, "pointerup", 1, 306, 200, "mouse");
    expect(pause).not.toHaveBeenCalled();
    expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
  });

  it("leaves playback alone on a tap or click with tapToPlay off, as in the view editor", () => {
    const { canvas } = renderVideo({ tapToPlay: false });
    tap(canvas, "mouse");
    tap(canvas, "touch");
    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
    // The control bar and Space still play and pause.
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
    });
    expect(pause).toHaveBeenCalledOnce();
  });

  describe("with autoPlay off, as in the view editor", () => {
    const keyframes: OrientationKeyframe[] = [
      { time: 0, yaw: 0.5, pitch: 0.2, fov: 60 },
      { time: 4, yaw: 1, pitch: 0, fov: 90 },
    ];

    it("waits paused on the first frame, in the view the keyframes give at 0:00", () => {
      const frames = manualFrames();
      const captureRef: Capture = { current: null };
      render(
        <Video360
          url="https://s3.example/v360"
          onClose={() => {}}
          contained
          autoPlay={false}
          initialYaw={-1}
          initialFov={75}
          keyframes={keyframes}
          captureRef={captureRef}
        />
      );
      expect(play).not.toHaveBeenCalled();
      expect(video.paused).toBe(true);
      expect(video.currentTime).toBe(0);
      expect(video.src).toBe("https://s3.example/v360");
      expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

      for (let i = 0; i < 3; i++) frames.run();
      const view = captureRef.current!();
      expect(view.yaw).toBeCloseTo(0.5, 6);
      expect(view.pitch).toBeCloseTo(0.2, 6);
      expect(view.fov).toBeCloseTo(60, 9);
    });

    it("keeps the default view without keyframes", () => {
      const { capture } = renderVideo({ autoPlay: false, initialYaw: 0.3, initialPitch: -0.1, initialFov: 75 });
      const view = capture();
      expect(view.yaw).toBeCloseTo(0.3, 6);
      expect(view.pitch).toBeCloseTo(-0.1, 6);
      expect(view.fov).toBeCloseTo(75, 9);
    });

    it.each([
      ["muted", true, "Unmute"],
      ["with sound", false, "Mute"],
    ])("plays %s from the control bar or Space, as the setting says", async (_name, startMuted, muteButton) => {
      render(
        <VideoSoundContext.Provider value={{ startMuted, report: () => {} }}>
          <Video360 url="https://s3.example/v360" onClose={() => {}} contained autoPlay={false} tapToPlay={false} />
        </VideoSoundContext.Provider>
      );
      await act(async () => {});
      expect(play).not.toHaveBeenCalled();
      expect(video.muted).toBe(startMuted);
      expect(screen.getByRole("button", { name: muteButton })).toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Play" }));
      expect(play).toHaveBeenCalledOnce();
      expect(video.muted).toBe(startMuted);
      expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
      });
      expect(pause).toHaveBeenCalledOnce();
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
      });
      expect(play).toHaveBeenCalledTimes(2);
    });
  });

  it("leaves Space to a dialog open over it, wherever focus is", () => {
    renderVideo();
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Albums</DialogTitle>
          <DialogDescription>Pick some</DialogDescription>
        </DialogContent>
      </Dialog>
    );
    act(() => (document.activeElement as HTMLElement).blur());
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
    });
    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it("does not toggle on a drag", () => {
    const { canvas, capture } = renderVideo();
    pointer(canvas, "pointerdown", 1, 400, 200);
    pointer(canvas, "pointermove", 1, 350, 200);
    pointer(canvas, "pointerup", 1, 350, 200);
    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
    expect(Math.abs(capture().yaw)).toBeGreaterThan(0.05);
  });

  it("only zooms on a pinch: no toggle and no turn", () => {
    const { canvas, capture } = renderVideo({ initialFov: 75 });
    pinch(canvas, 400, 225, 100, 140);
    expect(pause).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    const view = capture();
    expect(view.fov).toBeLessThan(75);
    expect(view.yaw).toBeCloseTo(0, 1);
    expect(view.pitch).toBeCloseTo(0, 6);
  });

  it("does not toggle when a pinch starts as a tap", () => {
    const { canvas } = renderVideo();
    pointer(canvas, "pointerdown", 1, 300, 200);
    pointer(canvas, "pointerdown", 2, 400, 200);
    pointer(canvas, "pointerup", 2, 400, 200);
    pointer(canvas, "pointerup", 1, 300, 200);
    expect(pause).not.toHaveBeenCalled();
  });

  it("keeps the Space key", () => {
    renderVideo();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
    });
    expect(pause).toHaveBeenCalledOnce();
  });

  it("mutes and unmutes on M, and the control bar follows", () => {
    renderVideo();
    expect(video.muted).toBe(true);
    expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: "m" });
    expect(video.muted).toBe(false);
    expect(screen.getByRole("button", { name: "Mute" })).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: "m" });
    expect(video.muted).toBe(true);
    expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();
  });

  describe("video sound", () => {
    // The browser's answer to a play() with sound before the page has had a click or a key.
    const noSoundYet = () => new DOMException("play() with sound needs a user gesture", "NotAllowedError");

    // Video360 under a video sound setting: known (true or false) or not yet (null).
    function underSetting(startMuted: boolean | null) {
      return (
        <VideoSoundContext.Provider value={{ startMuted, report: () => {} }}>
          <Video360 url="https://s3.example/v360" onClose={() => {}} contained />
        </VideoSoundContext.Provider>
      );
    }

    it("starts with sound when the setting says so, and the control bar follows", async () => {
      render(underSetting(false));
      await act(async () => {});
      expect(play).toHaveBeenCalledOnce();
      expect(video.muted).toBe(false);
      expect(screen.getByRole("button", { name: "Mute" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();

      fireEvent.keyDown(document.body, { key: "m" });
      expect(video.muted).toBe(true);
      expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();
    });

    it("plays muted when the browser allows no sound yet, as after opening a link", async () => {
      const playing = play.getMockImplementation()!;
      play.mockImplementation(function (this: HTMLMediaElement) {
        return this.muted ? playing.call(this) : Promise.reject(noSoundYet());
      });
      render(underSetting(false));
      await act(async () => {});
      expect(play).toHaveBeenCalledTimes(2);
      expect(video.muted).toBe(true);
      expect(video.paused).toBe(false);
      expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();

      // The sound is a key away.
      fireEvent.keyDown(document.body, { key: "m" });
      expect(video.muted).toBe(false);
    });

    it("offers Play when the browser refuses even a muted start", async () => {
      play.mockImplementation(() => Promise.reject(noSoundYet()));
      render(underSetting(true));
      await act(async () => {});
      expect(play).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();
    });

    it("leaves a video already playing alone when the setting loads or changes", async () => {
      const { rerender } = render(underSetting(null));
      await act(async () => {});
      const playing = video;
      expect(playing.muted).toBe(true);

      rerender(underSetting(false));
      await act(async () => {});
      expect(video).toBe(playing);
      expect(playing.muted).toBe(true);
      expect(play).toHaveBeenCalledOnce();
      expect(screen.getByRole("button", { name: "Unmute" })).toBeInTheDocument();
    });

    it("starts the next video as the setting says now", async () => {
      const { rerender } = render(underSetting(true));
      await act(async () => {});
      rerender(
        <VideoSoundContext.Provider value={{ startMuted: false, report: () => {} }}>
          <Video360 url="https://s3.example/next360" onClose={() => {}} contained />
        </VideoSoundContext.Provider>
      );
      await act(async () => {});
      expect(video.src).toBe("https://s3.example/next360");
      expect(video.muted).toBe(false);
      expect(screen.getByRole("button", { name: "Mute" })).toBeInTheDocument();
    });
  });

  it("keeps Space and M after a drag on the seek bar", () => {
    renderVideo();
    const seekBar = screen.getByRole("slider", { name: "Seek" });
    fireEvent.keyDown(seekBar, { code: "Space", key: " " });
    expect(pause).toHaveBeenCalledOnce();
    fireEvent.keyDown(seekBar, { key: "m" });
    expect(video.muted).toBe(false);
  });

  it("leaves Space and M to a text field", () => {
    render(
      <>
        <Video360 url="https://s3.example/v360" onClose={() => {}} contained />
        <input aria-label="Keyframe time" />
      </>
    );
    pause.mockClear();
    const field = screen.getByRole("textbox", { name: "Keyframe time" });
    fireEvent.keyDown(field, { code: "Space", key: " " });
    fireEvent.keyDown(field, { key: "m" });
    expect(pause).not.toHaveBeenCalled();
    expect(video.muted).toBe(true);
  });

  it("plays from the control bar without feedback over the picture", async () => {
    renderVideo();
    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(pause).toHaveBeenCalledOnce();
    expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Unmute" }));
    expect(screen.getByRole("button", { name: "Mute" })).toBeInTheDocument();
    expect(screen.getByRole("slider", { name: "Seek" })).toBeInTheDocument();
  });

  it("zooms with the wheel", () => {
    const { canvas, capture } = renderVideo({ initialFov: 75 });
    wheel(canvas, 100);
    expect(capture().fov).toBeGreaterThan(75);
  });

  it("reports the short-side FOV on a portrait phone", () => {
    size.w = 400;
    size.h = 800;
    const { capture } = renderVideo({ initialFov: 75 });
    expect(capture().fov).toBeCloseTo(75, 9);
    expect(rendered.camera!.fov).toBeCloseTo(shortToCameraFov(75, 0.5), 9);
  });

  it("applies keyframes in the short-side convention on a portrait phone", () => {
    size.w = 400;
    size.h = 800;
    const keyframes: OrientationKeyframe[] = [
      { time: 0, yaw: 0, pitch: 0, fov: 90 },
      { time: 4, yaw: 1, pitch: 0.2, fov: 50 },
    ];
    const controlRef: Control = { current: null };
    const { capture } = renderVideo({ initialFov: 75, keyframes, controlRef });
    // Playing from 0:00, the first frame already follows the first keyframe.
    expect(capture().fov).toBeCloseTo(90, 9);
    expect(rendered.camera!.fov).toBeCloseTo(shortToCameraFov(90, 0.5), 9);

    act(() => controlRef.current!.seekAndApply(2));
    const view = capture();
    expect(view.yaw).toBeCloseTo(0.5, 6);
    expect(view.pitch).toBeCloseTo(0.1, 6);
    expect(view.fov).toBeCloseTo(70, 9);
    expect(rendered.camera!.fov).toBeCloseTo(shortToCameraFov(70, 0.5), 9);
  });

  describe("resuming a video with keyframes", () => {
    const keyframes: OrientationKeyframe[] = [
      { time: 0, yaw: 0, pitch: 0, fov: 75 },
      { time: 10, yaw: 1, pitch: 0, fov: 75 },
    ];

    it.each(["a tap", "Space"])("follows the camera path at once after %s", (how) => {
      let now = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const frames = manualFrames();
      const { canvas, capture } = renderVideo({ keyframes });
      act(() => screen.getByRole("button", { name: "Pause" }).click());
      expect(capture().yaw).toBeCloseTo(0, 6);
      Object.defineProperty(video, "currentTime", { value: 5, writable: true, configurable: true });

      if (how === "a tap") tap(canvas);
      else
        act(() => {
          window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", cancelable: true }));
        });
      expect(play).toHaveBeenCalledOnce();

      // Well inside the 5 s a drag holds the camera, and past the 1 s blend back to the path.
      now += 1100;
      frames.run();
      expect(capture().yaw).toBeCloseTo(0.5, 6);
    });

    it("still holds the camera after a drag", () => {
      let now = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      const frames = manualFrames();
      const { canvas, capture } = renderVideo({ keyframes });
      Object.defineProperty(video, "currentTime", { value: 5, writable: true, configurable: true });
      pointer(canvas, "pointerdown", 1, 400, 200);
      pointer(canvas, "pointermove", 1, 350, 200);
      pointer(canvas, "pointerup", 1, 350, 200);
      const dragged = capture().yaw;
      now += 1100;
      frames.run();
      expect(capture().yaw).toBeCloseTo(dragged, 6);
    });
  });

  describe("subtitles", () => {
    const listSubtitles = api.listSubtitles as unknown as Mock;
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

    const overlay = () => screen.queryByTestId("subtitles");

    it("lie over the picture, not in the sphere, so they stay in sight however the view turns", async () => {
      const { canvas } = renderVideo({ subtitlesOf: "m1" });
      await act(async () => {});
      expect(listSubtitles).toHaveBeenCalledExactlyOnceWith("m1", expect.any(AbortSignal));
      // No browser draws anything for a video that is not on the page.
      expect(trackModes(video)).toBe("en:hidden hu:disabled");
      act(() => textTrack(video, "en").due(fakeCue("Look left")));
      expect(overlay()).toHaveTextContent("Look left");
      expect(overlay()).toHaveClass("pointer-events-none", "absolute", "bottom-3");
      // Over the canvas's own box, above the control bar.
      expect(canvas.parentElement!.parentElement).toContainElement(overlay());
      expect(screen.getByRole("slider", { name: "Seek" }).parentElement).not.toContainElement(overlay());
    });

    it("are changed by a button in the control bar and by C, in the WebGL context there is", async () => {
      renderVideo({ subtitlesOf: "m1" });
      const before = video;
      const button = await screen.findByRole("button", { name: "Subtitles: English" });
      expect(button).toHaveClass("touch:h-11", "touch:w-11");
      fireEvent.click(button);
      expect(trackModes(video)).toBe("en:disabled hu:hidden");
      expect(button).toHaveAccessibleName("Subtitles: Hungarian");
      expect(fireEvent.keyDown(document.body, { key: "c", code: "KeyC" })).toBe(false);
      expect(button).toHaveAccessibleName("Subtitles: off");
      expect(video).toBe(before);
      expect(rendered.peak).toBe(1);
      expect(rendered.log).toEqual([]);
    });

    it("are drawn in the host's slot, and leave C to a view over it", async () => {
      const slot = document.body.appendChild(document.createElement("div"));
      renderVideo({ subtitlesOf: "m1", subtitleSlot: slot, subtitleKeys: false });
      await act(async () => {});
      act(() => textTrack(video, "en").due(fakeCue("Look left")));
      expect(slot).toHaveTextContent("Look left");
      expect(fireEvent.keyDown(document.body, { key: "c", code: "KeyC" })).toBe(true);
      expect(trackModes(video)).toBe("en:hidden hu:disabled");
      slot.remove();
    });

    it("follow the player to the next video", async () => {
      const { rerender } = render(<Video360 url="https://s3.example/a" onClose={() => {}} contained subtitlesOf="m1" />);
      await act(async () => {});
      const first = video;
      listSubtitles.mockResolvedValue([{ language: "hu", cues: 1, updated_at: "v1" }]);
      rerender(<Video360 url="https://s3.example/b" onClose={() => {}} contained subtitlesOf="m2" />);
      await act(async () => {});
      expect(video).not.toBe(first);
      expect(first.querySelectorAll("track")).toHaveLength(0);
      expect(trackModes(video)).toBe("hu:hidden");
    });

    it("are none, and add nothing to the bar, on a video without them", async () => {
      listSubtitles.mockResolvedValue([]);
      renderVideo({ subtitlesOf: "m1" });
      await act(async () => {});
      expect(overlay()).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /subtitles/i })).not.toBeInTheDocument();
    });

    it("are not asked for without an item, as in a Game round: what is said could give the place away", async () => {
      renderVideo();
      await act(async () => {});
      expect(listSubtitles).not.toHaveBeenCalled();
      expect(video.querySelectorAll("track")).toHaveLength(0);
    });
  });

  it("does not re-upload the frame on every animation frame", () => {
    const frames = manualFrames();
    renderVideo();
    Object.defineProperty(video, "readyState", { value: 4 });
    Object.defineProperty(video, "videoWidth", { value: 5760 });
    Object.defineProperty(video, "videoHeight", { value: 2880 });
    act(() => screen.getByRole("button", { name: "Pause" }).click());
    const texture = renderedMesh().material.map!;
    const version = texture.version;
    for (let i = 0; i < 5; i++) frames.run();
    expect(rendered.count).toBeGreaterThan(5);
    // VideoTexture flags each newly presented frame itself; a paused video presents none.
    expect(texture.version).toBe(version);
  });

  describe("without WebGL", () => {
    it("says so full screen, loads nothing and still closes", async () => {
      fakeGL.fail = true;
      const onClose = vi.fn();
      const { container } = render(<Video360 url="https://s3.example/v360" onClose={onClose} />);
      expect(screen.getByRole("alert")).toHaveTextContent("This device cannot show 360° views (WebGL unavailable).");
      expect(container.querySelector("canvas")).toBeNull();
      expect(screen.queryByRole("slider", { name: "Seek" })).not.toBeInTheDocument();
      expect(video.getAttribute("src")).toBeNull();
      expect(play).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Close 360 view" }));
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("says so inside its parent, which keeps working", async () => {
      fakeGL.fail = true;
      const next = vi.fn();
      render(
        <div className="relative">
          <Video360 url="https://s3.example/v360" onClose={() => {}} contained />
          <button type="button" onClick={next}>
            Next round
          </button>
        </div>
      );
      expect(screen.getByRole("alert")).toHaveTextContent("WebGL unavailable");
      await userEvent.click(screen.getByRole("button", { name: "Next round" }));
      expect(next).toHaveBeenCalledOnce();
    });
  });

  it("pauses and says so when the browser takes the context away, until it comes back", () => {
    const { canvas } = renderVideo();
    act(() => {
      canvas.dispatchEvent(new Event("webglcontextlost"));
    });
    expect(pause).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("lost its graphics context");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();

    act(() => {
      canvas.dispatchEvent(new Event("webglcontextrestored"));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("closes from the full-screen header", async () => {
    const onClose = vi.fn();
    render(<Video360 url="https://s3.example/v360" onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Close 360 view" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("has no close button when contained", () => {
    renderVideo();
    expect(screen.queryByRole("button", { name: "Close 360 view" })).not.toBeInTheDocument();
  });
});
