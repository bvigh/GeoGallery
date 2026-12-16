import { useId, useState, type Dispatch } from "react";
import { itemKind } from "@/lib/challenge";
import { formatDay } from "@/lib/grid";
import { formatCount } from "@/lib/numbers";
import {
  formatSeconds,
  isPhotoEntry,
  isVideoEntry,
  MAX_PHOTO_S,
  MIN_PHOTO_S,
  parsePhotoDuration,
  type EditorAction,
  type EditorEntry,
} from "@/lib/slideshowEdit";
import type { CameraPath, SlideshowSettings } from "@/types";
import { CameraPathSection } from "./CameraPathSection";
import { CommitField } from "./CommitField";
import { NOTHING_SELECTED } from "./editorText";
import type { ItemKeyframes, PathStage } from "./pathStage";

// The time a photo may stay, as the duration fields say it.
const DURATION_RANGE = `${MIN_PHOTO_S} to ${MAX_PHOTO_S} seconds`;

// The value every entry has, or "mixed" when they differ.
function common<T>(values: readonly T[]): T | "mixed" {
  const first = values[0];
  return values.every((v) => v === first) ? first : "mixed";
}

interface EntryPanelProps {
  // The selected entries, in show order.
  selected: readonly EditorEntry[];
  settings: SlideshowSettings;
  dispatch: Dispatch<EditorAction>;
  timeZone: string;
  // The entry on the stage, whose camera path the Keyframes section shows whatever is selected,
  // and its place in the show, from 1.
  active: EditorEntry | null;
  activePosition: number;
  // The active entry's stage, null while it has none.
  pathStage: PathStage | null;
  // The active entry's item's own keyframes (useItemKeyframes).
  itemKeyframes: ItemKeyframes;
  announce: (text: string) => void;
}

// The selected entries' own settings (docs/slideshow.md, Step 2): a photo's time on screen, a
// video's sound. With several selected, each field sets every entry of its kind among them. A
// video's clip is set under the video on the stage. Then the camera path of the entry on the stage
// (#104), which the selection need not be: the section says which entry it is about when it is not
// exactly the one selected.
export function EntryPanel({
  selected,
  settings,
  dispatch,
  timeZone,
  active,
  activePosition,
  pathStage,
  itemKeyframes,
  announce,
}: EntryPanelProps) {
  const photos = selected.filter(isPhotoEntry);
  const videos = selected.filter(isVideoEntry);
  const one = selected.length === 1 ? selected[0] : null;
  // The very array the section gives: it finds where its focus goes after an action by identity.
  const onMotion = (key: string, motion: CameraPath | null) => dispatch({ type: "setMotion", key, motion });
  return (
    <>
      {selected.length === 0 ? (
        <p className="text-sm text-muted-foreground">{NOTHING_SELECTED}</p>
      ) : (
        <div className="space-y-4">
          <h3 className="text-sm font-semibold">
            {one
              ? `${capitalised(itemKind(one.item.media_type))}, ${(one.item.taken_at && formatDay(one.item.taken_at, timeZone)) || "no date"}`
              : `${formatCount(selected.length)} entries selected`}
          </h3>
          {photos.length > 0 && <DurationField photos={photos} several={!one} settings={settings} dispatch={dispatch} />}
          {videos.length > 0 && <SoundField videos={videos} several={!one} settings={settings} dispatch={dispatch} />}
          {one && isVideoEntry(one) && (
            <p className="text-xs text-muted-foreground">Set the part of the video to play under the video.</p>
          )}
        </div>
      )}
      {/* Not keyed by entry: it keeps the focus across entries itself. */}
      {active && (
        <CameraPathSection
          entry={active}
          position={activePosition}
          showsNote={!(one !== null && one.key === active.key)}
          settings={settings}
          stage={pathStage}
          itemKeyframes={itemKeyframes}
          onMotion={onMotion}
          announce={announce}
        />
      )}
    </>
  );
}

function capitalised(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function DurationField({
  photos,
  several,
  settings,
  dispatch,
}: {
  photos: readonly EditorEntry[];
  several: boolean;
  settings: SlideshowSettings;
  dispatch: Dispatch<EditorAction>;
}) {
  // What was typed, or refused, is for the photos selected when it was typed. A selection that
  // takes in another photo starts the field afresh (a new round), so the text is never stored for a
  // photo it was not typed for, though that photo's stored time may read the same. A selection that
  // only loses photos keeps the text, which is still for the photos left: one unselected, or one a
  // save dropped while the author types. The field stays mounted either way, so it keeps the focus.
  const keys = photos.map((e) => e.key).join(" ");
  const [targets, setTargets] = useState({ keys, round: 0 });
  if (targets.keys !== keys) {
    const before = new Set(targets.keys.split(" "));
    const narrowed = photos.every((e) => before.has(e.key));
    setTargets({ keys, round: narrowed ? targets.round : targets.round + 1 });
  }
  const value = common(photos.map((e) => e.duration_s));
  const defaultText = formatSeconds(settings.photo_s);
  const label = several ? `Duration of the ${photos.length === 1 ? "photo" : `${formatCount(photos.length)} photos`} (seconds)` : "Duration (seconds)";
  return (
    <CommitField
      label={label}
      value={value === "mixed" || value === null ? "" : String(value)}
      // Photos of different times: an empty field puts them all on the default.
      mixed={value === "mixed"}
      resetKey={targets.round}
      placeholder={value === "mixed" ? "Mixed" : defaultText}
      hint={`${DURATION_RANGE}. Empty: the slideshow's default, ${defaultText}.`}
      onCommit={(text) => {
        const parsed = parsePhotoDuration(text);
        if ("problem" in parsed) return parsed.problem;
        dispatch({ type: "setDuration", keys: photos.map((e) => e.key), value: parsed.value });
        return null;
      }}
    />
  );
}

function SoundField({
  videos,
  several,
  settings,
  dispatch,
}: {
  videos: readonly EditorEntry[];
  several: boolean;
  settings: SlideshowSettings;
  dispatch: Dispatch<EditorAction>;
}) {
  const name = useId();
  const value = common(videos.map((e) => e.sound));
  const options: { value: boolean | null; label: string }[] = [
    { value: null, label: `The slideshow's default (${settings.video_sound ? "with sound" : "muted"})` },
    { value: true, label: "With sound" },
    { value: false, label: "Muted" },
  ];
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm font-medium">
        {several ? `Sound of the ${videos.length === 1 ? "video" : `${formatCount(videos.length)} videos`}` : "Sound"}
      </legend>
      {options.map((option) => (
        <label key={String(option.value)} className="flex items-center gap-2 text-sm touch:min-h-11">
          <input
            type="radio"
            name={name}
            checked={value === option.value}
            onChange={() => dispatch({ type: "setSound", keys: videos.map((e) => e.key), value: option.value })}
            className="h-4 w-4"
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  );
}

interface SettingsSectionProps {
  id: string;
  name: string;
  settings: SlideshowSettings;
  dispatch: Dispatch<EditorAction>;
}

// The slideshow's own settings, which the header's Settings button shows and hides: its name, a
// photo's default time, the transition, the automatic motion, the videos' default sound and the
// corner map's line.
export function SettingsSection({ id, name, settings, dispatch }: SettingsSectionProps) {
  const transition = useId();
  const sound = useId();
  const nameId = useId();
  const set = (patch: Partial<SlideshowSettings>) => dispatch({ type: "setSettings", patch });
  return (
    <section id={id} aria-label="Slideshow settings" className="space-y-4 border-b pb-4">
      <h3 className="text-sm font-semibold">Slideshow settings</h3>
      <div className="space-y-1">
        <label htmlFor={nameId} className="block text-sm font-medium">
          Name
        </label>
        <input
          id={nameId}
          type="text"
          value={name}
          autoComplete="off"
          onChange={(e) => dispatch({ type: "rename", name: e.target.value, coalesce: "name" })}
          className="w-full rounded-md border bg-background px-2 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary touch:min-h-11"
        />
      </div>
      <CommitField
        label="Default photo duration (seconds)"
        value={String(settings.photo_s)}
        hint={`${DURATION_RANGE}, for every photo without a duration of its own.`}
        onCommit={(text) => {
          const parsed = parsePhotoDuration(text);
          if ("problem" in parsed) return parsed.problem;
          if (parsed.value === null) return "Enter the default, such as 5.";
          set({ photo_s: parsed.value });
          return null;
        }}
      />
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">Transition</legend>
        {(
          [
            ["fade", "Fade"],
            ["cut", "Cut"],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="flex items-center gap-2 text-sm touch:min-h-11">
            <input
              type="radio"
              name={transition}
              checked={settings.transition === value}
              onChange={() => set({ transition: value })}
              className="h-4 w-4"
            />
            {label}
          </label>
        ))}
      </fieldset>
      <label className="flex items-start gap-2 text-sm touch:min-h-11">
        <input
          type="checkbox"
          checked={settings.auto_motion}
          onChange={(e) => set({ auto_motion: e.target.checked })}
          className="mt-0.5 h-4 w-4"
        />
        <span>
          Automatic motion
          <span className="block text-xs text-muted-foreground">
            A slow zoom on photos, a turn on 360° photos, where an entry has no camera path of its own.
          </span>
        </span>
      </label>
      <fieldset className="space-y-1">
        <legend className="text-sm font-medium">Default video sound</legend>
        {(
          [
            [true, "With sound"],
            [false, "Muted"],
          ] as const
        ).map(([value, label]) => (
          <label key={String(value)} className="flex items-center gap-2 text-sm touch:min-h-11">
            <input
              type="radio"
              name={sound}
              checked={settings.video_sound === value}
              onChange={() => set({ video_sound: value })}
              className="h-4 w-4"
            />
            {label}
          </label>
        ))}
      </fieldset>
      <label className="flex items-start gap-2 text-sm touch:min-h-11">
        <input
          type="checkbox"
          checked={settings.trail}
          onChange={(e) => set({ trail: e.target.checked })}
          className="mt-0.5 h-4 w-4"
        />
        <span>
          The map's line
          <span className="block text-xs text-muted-foreground">A line on the corner map through the places shown so far.</span>
        </span>
      </label>
    </section>
  );
}
