import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Captions, CaptionsOff } from "lucide-react";
import { api } from "@/api/client";
import {
  buttonLabel,
  choiceNotice,
  chooseSubtitles,
  cycleSubtitles,
  languageName,
  type VideoSubtitles,
} from "@/lib/subtitles";
import { cn } from "@/lib/utils";
import { listenVideoKeys } from "@/lib/videoKeys";
import { createTextTracks, type TextTracks } from "./textTracks";

// How long the player says what the subtitles were changed to, and that they could not be loaded.
const CHOICE_NOTICE_MS = 1500;
const ERROR_NOTICE_MS = 4000;

const LINE = "max-w-[92%] rounded bg-black/75 px-2 py-0.5 leading-snug text-white";

interface Props {
  // The video, once it exists. It may be out of the document, as a 360° one is.
  video: HTMLVideoElement | null;
  subtitles: VideoSubtitles;
  browserControls?: boolean;
  // An element to draw them in: the gallery's, above its label. Left out, they are drawn here, over
  // the bottom of the positioned parent; null while it does not exist yet.
  slot?: HTMLElement | null;
  // Off while a view over the player has the keys (a dialog keeps them by itself), and where the
  // host takes C with its own keys, as a slideshow does.
  keys?: boolean;
  className?: string;
}

// A video's subtitles over its picture, the same in every full-size player, and the C key, which goes
// through the languages and off. Pointers pass through to the video.
export function Subtitles({ video, subtitles, browserControls = false, slot, keys = true, className }: Props) {
  const { mediaId, tracks, language, choice } = subtitles;
  const [cues, setCues] = useState<readonly VTTCue[]>([]);
  const textTracks = useRef<TextTracks | null>(null);

  // Of one video: a slideshow goes on to the next with this still mounted.
  const [notice, setNotice] = useState<{ text: string; of: string | null } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout>>();
  const say = useCallback(
    (text: string, ms: number) => {
      clearTimeout(noticeTimer.current);
      setNotice({ text, of: mediaId });
      noticeTimer.current = setTimeout(() => setNotice(null), ms);
    },
    [mediaId]
  );
  useEffect(() => () => clearTimeout(noticeTimer.current), []);

  useEffect(() => {
    if (!video || mediaId === null || tracks.length === 0) return;
    const created = createTextTracks(
      video,
      tracks.map((t) => ({ language: t.language, label: languageName(t.language), src: api.subtitlesUrl(mediaId, t) })),
      {
        browserControls,
        onCues: setCues,
        onChoice: chooseSubtitles,
        onError: (failed) => say(`Could not load the ${languageName(failed)} subtitles.`, ERROR_NOTICE_MS),
      }
    );
    textTracks.current = created;
    return () => {
      created.dispose();
      textTracks.current = null;
      setCues([]);
    };
  }, [video, mediaId, tracks, browserControls, say]);

  // After the effect that makes the tracks, which starts with none of them on.
  useEffect(() => {
    textTracks.current?.show(language);
  }, [language, video, mediaId, tracks, browserControls]);

  // Says what the viewer chose, wherever they chose it, and nothing as a video opens.
  const said = useRef(choice);
  useEffect(() => {
    if (said.current === choice) return;
    said.current = choice;
    say(choiceNotice(choice ?? null), CHOICE_NOTICE_MS);
  }, [choice, say]);

  // Null without subtitles: C then stays with the page.
  const cycle = useRef<(() => void) | null>(null);
  cycle.current = tracks.length > 0 ? () => cycleSubtitles(subtitles) : null;
  useEffect(() => {
    if (!keys) return;
    return listenVideoKeys(() => (cycle.current ? { cycleSubtitles: cycle.current } : null));
  }, [keys]);

  if (tracks.length === 0 || slot === null) return null;
  const noticeText = notice?.of === mediaId ? notice.text : "";

  // The first cue lowest, as browsers stack them: a later one comes in above it and moves nothing.
  const box = (
    <div
      data-testid="subtitles"
      className={cn(
        "pointer-events-none flex max-h-[40vh] flex-col-reverse items-center gap-1 overflow-hidden px-2 text-center text-[clamp(1rem,3.5vmin,2.25rem)]",
        slot === undefined && "absolute inset-x-0 bottom-3",
        className
      )}
    >
      {cues.map((cue, i) => (
        <CueText key={i} cue={cue} language={language} />
      ))}
      <div role="status" className={cn(noticeText && LINE, "text-base")}>
        {noticeText}
      </div>
    </div>
  );
  return slot ? createPortal(box, slot) : box;
}

// One cue. The browser builds its markup, which can hold no more than italics, bold and underline:
// the server keeps nothing else of a file.
function CueText({ cue, language }: { cue: VTTCue; language: string | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    ref.current?.replaceChildren(cue.getCueAsHTML());
  }, [cue]);
  return <div ref={ref} dir="auto" lang={language ?? undefined} className={cn("whitespace-pre-line", LINE)} />;
}

// The captions button of a bar of the app's own: it says what is on, and a press goes on to the next
// language, then off.
export function SubtitlesButton({ subtitles, className }: { subtitles: VideoSubtitles; className?: string }) {
  const Icon = subtitles.language === null ? CaptionsOff : Captions;
  return (
    <button
      type="button"
      onClick={() => cycleSubtitles(subtitles)}
      className={className}
      aria-label={buttonLabel(subtitles)}
      title="Subtitles (C)"
    >
      <Icon className="h-4 w-4" aria-hidden="true" />
    </button>
  );
}
