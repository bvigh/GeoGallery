// A video's subtitles as the browser's own text tracks: <track> elements on the <video>, of which at
// most one is on. The browser reads the files and says which cues are due; components/viewer/Subtitles
// draws them, the same way over a flat video, a 360° one and a slide.
//
// With the browser's controls the track that is on is "showing", so their captions menu says what is
// on and can change it. The browser would then draw the cues itself, along the bottom of the video,
// where the gallery's label is: while the app draws them, data-app-subtitles on the <video> hides the
// browser's (index.css). In native full screen nothing of the page is on screen, so there the
// browser draws them.

export interface TextTrackSource {
  language: string;
  // As the browser's captions menu lists it.
  label: string;
  src: string;
}

export interface TextTrackOptions {
  browserControls: boolean;
  // The cues to draw now, in the track's order; none while the browser draws them.
  onCues: (cues: VTTCue[]) => void;
  // The viewer chose another track, or none, in the browser's own menu.
  onChoice: (language: string | null) => void;
  onError: (language: string) => void;
}

export interface TextTracks {
  // Turns this language's track on and every other off; null for none.
  show: (language: string | null) => void;
  dispose: () => void;
}

// Browsers choose a track by themselves once the metadata is in (by the languages and the captions
// setting of the system), and can do so after the app has: what they change this soon after it is
// not the viewer's choice.
const SETTLE_MS = 1000;

export function createTextTracks(
  video: HTMLVideoElement,
  sources: readonly TextTrackSource[],
  { browserControls, onCues, onChoice, onError }: TextTrackOptions
): TextTracks {
  const on: TextTrackMode = browserControls ? "showing" : "hidden";
  let shown: string | null = null;
  let settled = false;
  let settling: ReturnType<typeof setTimeout> | undefined;
  // iPhones play full screen in the system's player, not through the Fullscreen API.
  let systemPlayer = false;

  const listening = new AbortController();
  const { signal } = listening;

  const tracks = sources.map(({ language, label, src }) => {
    const el = document.createElement("track");
    el.kind = "subtitles";
    el.srclang = language;
    el.label = label;
    el.src = src;
    el.addEventListener("error", () => onError(language), { signal });
    el.track.addEventListener(
      "cuechange",
      () => {
        if (language === shown) draw();
      },
      { signal }
    );
    video.append(el);
    return { language, el, track: el.track };
  });

  // Without the Fullscreen API there is no telling that the browser's player took over, so it draws
  // the subtitles throughout. An iPhone has no such API, and it plays the app's flat videos only in
  // the system's player, since none of them is playsInline.
  function browserDraws(): boolean {
    return browserControls && (!document.fullscreenEnabled || systemPlayer || document.fullscreenElement === video);
  }

  function draw() {
    const track = browserDraws() ? undefined : tracks.find((t) => t.language === shown)?.track;
    onCues(Array.from(track?.activeCues ?? []) as VTTCue[]);
  }

  function placeChanged() {
    video.toggleAttribute("data-app-subtitles", !browserDraws());
    draw();
  }

  function impose() {
    for (const { language, track } of tracks) {
      const mode = language === shown ? on : "disabled";
      if (track.mode !== mode) track.mode = mode;
    }
  }

  // Fired after any change of mode, the app's own ones too.
  function onModeChange() {
    const showing = tracks.filter((t) => t.track.mode === "showing").map((t) => t.language);
    const wanted = on === "showing" && shown !== null ? [shown] : [];
    if (showing.length === wanted.length && showing[0] === wanted[0]) return;
    const viewers = browserControls && settled && !(shown !== null && showing.includes(shown));
    if (viewers) onChoice(showing[0] ?? null);
    else impose();
  }

  function settle() {
    settled = false;
    clearTimeout(settling);
    settling = setTimeout(() => {
      settled = true;
    }, SETTLE_MS);
  }

  video.textTracks.addEventListener("change", onModeChange, { signal });
  if (video.readyState >= HTMLMediaElement.HAVE_METADATA) settle();
  video.addEventListener("loadedmetadata", settle, { signal });
  document.addEventListener("fullscreenchange", placeChanged, { signal });
  for (const [type, full] of [["webkitbeginfullscreen", true], ["webkitendfullscreen", false]] as const) {
    video.addEventListener(
      type,
      () => {
        systemPlayer = full;
        placeChanged();
      },
      { signal }
    );
  }
  placeChanged();

  return {
    show(language) {
      shown = language;
      impose();
      draw();
    },
    dispose() {
      listening.abort();
      clearTimeout(settling);
      tracks.forEach(({ el }) => el.remove());
      video.removeAttribute("data-app-subtitles");
    },
  };
}
