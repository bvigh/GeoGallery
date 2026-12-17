import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTextTracks, type TextTrackOptions } from "./textTracks";
import { fakeCue, stubTextTracks, textTrack, trackModes } from "./viewerTestUtils";

const SOURCES = [
  { language: "ar", label: "Arabic", src: "/tracks/ar" },
  { language: "en", label: "English", src: "/tracks/en" },
  { language: "hu", label: "Hungarian", src: "/tracks/hu" },
];

let video: HTMLVideoElement;
let stub: ReturnType<typeof stubTextTracks>;

function attach(options: Partial<TextTrackOptions> = {}) {
  const on = { onCues: vi.fn(), onChoice: vi.fn(), onError: vi.fn() };
  const tracks = createTextTracks(video, SOURCES, { browserControls: true, ...on, ...options });
  return { ...on, tracks };
}

// The "change" a browser fires after a track's mode changed.
const changed = () => vi.advanceTimersByTimeAsync(0);

// A track turned on by the browser or its menu, the others off.
async function browserShows(language: string | null) {
  for (const { srclang, track } of video.querySelectorAll("track")) {
    track.mode = srclang === language ? "showing" : "disabled";
  }
  await changed();
}

function metadata() {
  Object.defineProperty(video, "readyState", { value: HTMLMediaElement.HAVE_METADATA, configurable: true });
  video.dispatchEvent(new Event("loadedmetadata"));
}

describe("createTextTracks", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    stub = stubTextTracks();
    video = document.createElement("video");
  });

  afterEach(() => {
    stub.restore();
    vi.useRealTimers();
  });

  it("gives the video a track per language, all of them off", () => {
    attach();
    expect(
      [...video.querySelectorAll("track")].map((t) => [t.kind, t.srclang, t.label, t.getAttribute("src")])
    ).toEqual([
      ["subtitles", "ar", "Arabic", "/tracks/ar"],
      ["subtitles", "en", "English", "/tracks/en"],
      ["subtitles", "hu", "Hungarian", "/tracks/hu"],
    ]);
    expect(trackModes(video)).toBe("ar:disabled en:disabled hu:disabled");
  });

  it("turns one on at a time: showing where the browser has a captions menu, hidden elsewhere", () => {
    const { tracks } = attach();
    tracks.show("en");
    expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");
    tracks.show("hu");
    expect(trackModes(video)).toBe("ar:disabled en:disabled hu:showing");
    tracks.show(null);
    expect(trackModes(video)).toBe("ar:disabled en:disabled hu:disabled");
    tracks.dispose();

    attach({ browserControls: false }).tracks.show("en");
    expect(trackModes(video)).toBe("ar:disabled en:hidden hu:disabled");
  });

  it.each([true, false])("reports the cues of the track that is on (browser's controls: %s)", (browserControls) => {
    const { tracks, onCues } = attach({ browserControls });
    tracks.show("en");
    const [first, second] = [fakeCue("One"), fakeCue("Two")];

    textTrack(video, "en").due(first, second);
    expect(onCues).toHaveBeenLastCalledWith([first, second]);
    textTrack(video, "en").due();
    expect(onCues).toHaveBeenLastCalledWith([]);

    textTrack(video, "en").due(first);
    tracks.show(null);
    expect(onCues).toHaveBeenLastCalledWith([]);
    // The cue that is due in the language turned on.
    tracks.show("en");
    expect(onCues).toHaveBeenLastCalledWith([first]);
  });

  it("marks the video while the app draws, so the browser's own drawing is hidden", () => {
    const { tracks } = attach();
    expect(video).toHaveAttribute("data-app-subtitles");
    tracks.dispose();
    expect(video).not.toHaveAttribute("data-app-subtitles");
  });

  it("does not take its own changes for the viewer's", async () => {
    const { tracks, onChoice } = attach();
    metadata();
    vi.advanceTimersByTime(5000);
    tracks.show("en");
    await changed();
    tracks.show(null);
    await changed();
    expect(onChoice).not.toHaveBeenCalled();
  });

  describe("a track the browser turned on or off", () => {
    it("is put back while the browser may still be choosing by itself", async () => {
      const { tracks, onChoice } = attach();
      tracks.show("en");
      await changed();

      // Before the metadata, as it comes, and in the second after it.
      await browserShows("ar");
      expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");
      metadata();
      await browserShows(null);
      expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");
      vi.advanceTimersByTime(900);
      await browserShows("hu");
      expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");
      expect(onChoice).not.toHaveBeenCalled();
    });

    it("is the viewer's choice after that", async () => {
      const { tracks, onChoice } = attach();
      tracks.show("en");
      metadata();
      vi.advanceTimersByTime(1000);

      await browserShows("hu");
      expect(onChoice).toHaveBeenLastCalledWith("hu");
      tracks.show("hu");
      await browserShows(null);
      expect(onChoice).toHaveBeenLastCalledWith(null);
      tracks.show(null);
      await browserShows("ar");
      expect(onChoice).toHaveBeenLastCalledWith("ar");
      expect(onChoice).toHaveBeenCalledTimes(3);
    });

    it("is waited for again on a video whose metadata was there before its subtitles", async () => {
      metadata();
      const { tracks, onChoice } = attach();
      tracks.show("en");
      await browserShows("ar");
      expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");
      expect(onChoice).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      await browserShows("ar");
      expect(onChoice).toHaveBeenCalledWith("ar");
    });

    it("is one more besides the app's: only the extra one goes off", async () => {
      const { tracks, onChoice } = attach();
      tracks.show("en");
      metadata();
      vi.advanceTimersByTime(1000);
      textTrack(video, "ar").mode = "showing";
      await changed();
      expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");
      expect(onChoice).not.toHaveBeenCalled();
    });

    it("is always put back without a captions menu to choose in", async () => {
      const { tracks, onChoice } = attach({ browserControls: false });
      tracks.show("en");
      metadata();
      vi.advanceTimersByTime(5000);
      await browserShows("ar");
      expect(trackModes(video)).toBe("ar:disabled en:hidden hu:disabled");
      expect(onChoice).not.toHaveBeenCalled();
    });
  });

  describe("where nothing of the page is on screen", () => {
    it("leaves the drawing to the browser in native full screen, and takes it back after", () => {
      const { tracks, onCues } = attach();
      tracks.show("en");
      const cue = fakeCue("One");
      textTrack(video, "en").due(cue);

      stub.setFullscreen(video);
      expect(video).not.toHaveAttribute("data-app-subtitles");
      expect(onCues).toHaveBeenLastCalledWith([]);
      expect(trackModes(video)).toBe("ar:disabled en:showing hu:disabled");

      stub.setFullscreen(null);
      expect(video).toHaveAttribute("data-app-subtitles");
      expect(onCues).toHaveBeenLastCalledWith([cue]);
    });

    it("keeps drawing while another element is in full screen, such as a slideshow", () => {
      const { tracks, onCues } = attach({ browserControls: false });
      tracks.show("en");
      const cue = fakeCue("One");
      textTrack(video, "en").due(cue);
      stub.setFullscreen(document.body);
      expect(onCues).toHaveBeenLastCalledWith([cue]);
    });

    it("leaves it to an iPhone's own player too, while that is open", () => {
      attach();
      video.dispatchEvent(new Event("webkitbeginfullscreen"));
      expect(video).not.toHaveAttribute("data-app-subtitles");
      video.dispatchEvent(new Event("webkitendfullscreen"));
      expect(video).toHaveAttribute("data-app-subtitles");
    });

    it("leaves it to the browser throughout where it has no Fullscreen API", () => {
      vi.spyOn(document, "fullscreenEnabled", "get").mockReturnValue(false);
      const { tracks, onCues } = attach();
      tracks.show("en");
      textTrack(video, "en").due(fakeCue("One"));
      expect(video).not.toHaveAttribute("data-app-subtitles");
      expect(onCues).not.toHaveBeenCalledWith([expect.anything()]);

      // A player without the browser's controls has only the app to draw them.
      const own = attach({ browserControls: false });
      expect(video).toHaveAttribute("data-app-subtitles");
      own.tracks.dispose();
    });
  });

  it("says which track could not be loaded", () => {
    const { onError } = attach();
    video.querySelectorAll("track")[1].dispatchEvent(new Event("error"));
    expect(onError).toHaveBeenCalledExactlyOnceWith("en");
  });

  it("leaves nothing on the video once disposed", async () => {
    const { tracks, onCues, onChoice, onError } = attach();
    tracks.show("en");
    const track = textTrack(video, "en");
    const el = video.querySelectorAll("track")[1];
    onCues.mockClear();

    tracks.dispose();
    expect(video.querySelectorAll("track")).toHaveLength(0);
    metadata();
    vi.advanceTimersByTime(5000);
    track.due(fakeCue("One"));
    el.dispatchEvent(new Event("error"));
    video.textTracks.dispatchEvent(new Event("change"));
    stub.setFullscreen(video);
    expect(onCues).not.toHaveBeenCalled();
    expect(onChoice).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
