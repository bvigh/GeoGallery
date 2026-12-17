import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { api, ApiError } from "@/api/client";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useCloseOnBack } from "@/lib/history";
import {
  chooseSubtitles,
  cuesLabel,
  guessLanguage,
  languageName,
  languageOptions,
  MAX_SUBTITLE_BYTES,
  SUBTITLE_TOO_LARGE,
  subtitlesChanged,
} from "@/lib/subtitles";
import type { MediaItem, SubtitleTrack } from "@/types";

// 16px text on touch: iOS zooms the page into a smaller focused field and stays zoomed.
const FIELD_CLASS = "w-full min-w-0 rounded-md border bg-background px-2 py-1 touch:min-h-11 touch:text-base";

type Item = Pick<MediaItem, "id" | "filename">;

interface Props {
  open: boolean;
  item: Item | null;
  onClose: () => void;
}

// The owner adds subtitles to one of their videos, replaces or deletes them. A shadcn dialog, so the
// view behind it leaves its keys alone (keyBelongsToDialog), and the phone's back gesture closes only
// the dialog.
export function SubtitlesDialog({ open, item, onClose }: Props) {
  const shown = open && item !== null;
  useCloseOnBack(onClose, shown);
  return (
    <Dialog
      open={shown}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Subtitles</DialogTitle>
          <DialogDescription>
            Everyone who can open this video sees them. The player's captions button, or the C key, changes the
            language and turns them off.
          </DialogDescription>
        </DialogHeader>
        {item && <VideoTracks key={item.id} item={item} />}
      </DialogContent>
    </Dialog>
  );
}

function VideoTracks({ item }: { item: Item }) {
  // null until they are in.
  const [tracks, setTracks] = useState<SubtitleTrack[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoadFailed(false);
    api.listSubtitles(item.id, controller.signal).then(
      (loaded) => {
        if (!controller.signal.aborted) setTracks(loaded);
      },
      (err) => {
        if (controller.signal.aborted) return;
        console.error(err);
        setLoadFailed(true);
      }
    );
    return () => controller.abort();
  }, [item.id, attempt]);

  const change: TracksProps["onChange"] = (next) => setTracks((current) => current && next(current));

  return (
    <div className="min-w-0 space-y-4 text-sm">
      <p className="break-all font-medium">{item.filename}</p>
      {tracks ? (
        <>
          <TrackList item={item} tracks={tracks} onChange={change} />
          <AddTrack item={item} tracks={tracks} onChange={change} />
        </>
      ) : loadFailed ? (
        <div className="space-y-2">
          <p className="text-red-500">Could not load the subtitles.</p>
          <button
            type="button"
            className="rounded-lg border px-3 py-1.5 hover:bg-muted touch:min-h-11"
            onClick={() => setAttempt((n) => n + 1)}
          >
            Try again
          </button>
        </div>
      ) : (
        <p className="text-muted-foreground">Loading…</p>
      )}
    </div>
  );
}

interface TracksProps {
  item: Item;
  tracks: SubtitleTrack[];
  // Given the list as it is by then, since an add and a delete can overlap.
  onChange: (next: (tracks: SubtitleTrack[]) => SubtitleTrack[]) => void;
}

function TrackList({ item, tracks, onChange }: TracksProps) {
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const remove = async (language: string) => {
    const name = languageName(language);
    if (deleting || !window.confirm(`Delete the ${name} subtitles of "${item.filename}"?`)) return;
    setDeleting(language);
    setError(null);
    try {
      await api.deleteSubtitles(item.id, language);
    } catch (err) {
      // A 404: they are gone already, deleted in another tab.
      if (!(err instanceof ApiError && err.status === 404)) {
        console.error(err);
        setError(`Could not delete the ${name} subtitles.`);
        setDeleting(null);
        return;
      }
    }
    setDeleting(null);
    onChange((current) => current.filter((t) => t.language !== language));
    subtitlesChanged();
  };

  if (tracks.length === 0) return <p className="text-muted-foreground">This video has no subtitles yet.</p>;
  return (
    <div>
      <ul className="divide-y rounded-md border">
        {tracks.map(({ language, cues }) => (
          <li key={language} className="flex items-center gap-3 px-3 py-1.5">
            <span className="min-w-0 flex-1">
              {languageName(language)} <span className="text-muted-foreground">· {cuesLabel(cues)}</span>
            </span>
            <button
              type="button"
              className="shrink-0 rounded px-2 py-1 text-red-500 hover:bg-muted aria-disabled:opacity-50 touch:min-h-11 touch:min-w-11"
              aria-label={`Delete ${languageName(language)} subtitles`}
              aria-disabled={deleting !== null}
              onClick={() => remove(language)}
            >
              {deleting === language ? "Deleting…" : "Delete"}
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="mt-2 text-red-500">{error}</p>}
    </div>
  );
}

// The language of the last file added on this page, which the next video's is likely in too.
let lastLanguage: string | null = null;

function startLanguage(tracks: SubtitleTrack[]): string {
  return lastLanguage !== null && !tracks.some((t) => t.language === lastLanguage) ? lastLanguage : "";
}

function addError(err: unknown): string {
  if (err instanceof ApiError) {
    // The backend's reasons are written for the user: a file without subtitles, or too large.
    if ((err.status === 400 || err.status === 413) && err.reason) return err.reason;
    if (err.status === 404) return "This video is no longer available.";
  }
  return "Could not add the subtitles. Try again.";
}

function AddTrack({ item, tracks, onChange }: TracksProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [language, setLanguage] = useState(() => startLanguage(tracks));
  // Chosen in the list: a file's name does not change it any more.
  const chosen = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState("");
  const options = useMemo(() => languageOptions(navigator.languages), []);
  const replaces = tracks.some((t) => t.language === language);
  const hintId = useId();

  // An upload that finishes after the dialog closed still reaches the player behind it.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const pickFile = (picked: File | null) => {
    setFile(picked);
    setError(null);
    setAdded("");
    const named = picked && guessLanguage(picked.name);
    if (named && !chosen.current) setLanguage(named);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file || language === "" || saving) return;
    setAdded("");
    if (file.size > MAX_SUBTITLE_BYTES) {
      setError(SUBTITLE_TOO_LARGE);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const track = await api.putSubtitles(item.id, language, file);
      lastLanguage = track.language;
      // Shown at once, also to an owner who had turned subtitles off.
      chooseSubtitles(track.language);
      subtitlesChanged();
      if (!mounted.current) return;
      onChange((current) =>
        [...current.filter((t) => t.language !== track.language), track].sort((a, b) => (a.language < b.language ? -1 : 1))
      );
      setAdded(`${replaces ? "Replaced" : "Added"} the ${languageName(track.language)} subtitles: ${cuesLabel(track.cues)}.`);
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      chosen.current = false;
      setLanguage("");
    } catch (err) {
      console.error(err);
      if (mounted.current) setError(addError(err));
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="space-y-3 border-t pt-4">
      <div>
        <label className="block min-w-0">
          <span className="mb-1 block font-medium">Subtitle file</span>
          <input
            ref={fileRef}
            type="file"
            required
            accept=".srt,.vtt"
            aria-describedby={`${hintId}-file`}
            onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
            className="block w-full min-w-0 text-muted-foreground file:mr-3 file:rounded-md file:border file:border-solid file:border-border file:bg-background file:px-3 file:py-1.5 file:text-foreground hover:file:bg-muted touch:file:min-h-11"
          />
        </label>
        <p id={`${hintId}-file`} className="mt-1 text-xs text-muted-foreground">
          SubRip (.srt) or WebVTT (.vtt), at most 2 MB.
        </p>
      </div>
      <div>
        <label className="block min-w-0">
          <span className="mb-1 block font-medium">Language</span>
          <select
            required
            value={language}
            aria-describedby={replaces ? `${hintId}-language` : undefined}
            onChange={(e) => {
              chosen.current = true;
              setLanguage(e.target.value);
            }}
            className={FIELD_CLASS}
          >
            <option value="">Choose a language</option>
            {options.own.length > 0 && (
              <optgroup label="Your languages">
                {options.own.map(({ tag, name }) => (
                  <option key={tag} value={tag}>
                    {name}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="All languages">
              {options.others.map(({ tag, name }) => (
                <option key={tag} value={tag}>
                  {name}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {replaces && (
          <p id={`${hintId}-language`} className="mt-1 text-xs">
            This replaces the video's {languageName(language)} subtitles.
          </p>
        )}
      </div>
      {error && (
        <p role="alert" className="text-red-500">
          {error}
        </p>
      )}
      <p role="status" className="text-muted-foreground empty:hidden">
        {added}
      </p>
      <DialogFooter>
        <button
          type="submit"
          aria-disabled={saving}
          className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground aria-disabled:opacity-50"
        >
          {saving ? "Adding…" : replaces ? "Replace subtitles" : "Add subtitles"}
        </button>
      </DialogFooter>
    </form>
  );
}
