import { fireEvent, render, screen, within } from "@testing-library/react";
import { useReducer } from "react";
import { describe, expect, it, vi } from "vitest";
import { activeEntry, editorReducer, initialEditor, type EditorEntry } from "@/lib/slideshowEdit";
import type {
  CameraPath,
  FlatKeyframe,
  OrientationKeyframe,
  SavedSlideshow,
  SavedSlideshowEntry,
  SphereKeyframe,
} from "@/types";
import { CameraPathSection } from "./CameraPathSection";
import { CONTROL_BUTTON } from "./controls";
import { fakeStage, makeItem, makeSavedEntry, makeShow, type FakeStage } from "./editorTestUtils";
import {
  NO_OWN_PATH,
  OUTSIDE_CLIP,
  OWN_NONE,
  OWN_PATH_HINT,
  ownTooMany,
  PATH_HOWTO,
  PATH_LOADING,
  PATH_NO_VIEW,
} from "./editorText";
import type { ItemKeyframes, PathStage, PathStageBlock } from "./pathStage";

const NONE: ItemKeyframes = { status: "none" };

const fk = (t: number): FlatKeyframe => ({ t, x: 0.5, y: 0.5, zoom: 1 });
const sk = (t: number): SphereKeyframe => ({ t, yaw: 0, pitch: 0, fov: 75 });
const ok = (time: number, yaw = 0): OrientationKeyframe => ({ time, yaw, pitch: 0, fov: 75 });

const photo = (fields: Partial<SavedSlideshowEntry> = {}, id = "p1") => makeSavedEntry(makeItem(id), fields);
const video = (fields: Partial<SavedSlideshowEntry> = {}) => makeSavedEntry(makeItem("v1", { type: "video", length: 12 }), fields);
const photo360 = (fields: Partial<SavedSlideshowEntry> = {}) => makeSavedEntry(makeItem("s1", { type: "photo_360" }), fields);
const video360 = (fields: Partial<SavedSlideshowEntry> = {}) =>
  makeSavedEntry(makeItem("v360", { type: "video_360", length: 20 }), fields);

const ready = (keyframes: readonly OrientationKeyframe[]): ItemKeyframes => ({ status: "ready", mediaId: "v360", keyframes });
const loading: ItemKeyframes = { status: "loading", mediaId: "v360" };

interface StageOptions {
  ready?: boolean;
  blocked?: PathStageBlock | null;
  videoLength?: number | null;
  // Shows another entry than the one asked for.
  otherEntry?: boolean;
}

// One stage per entry, kept, so a test reads what was asked of the one on screen.
function stageMap({ otherEntry, ...opts }: StageOptions = {}) {
  const made = new Map<string, FakeStage>();
  return {
    of(entry: EditorEntry): FakeStage {
      let stage = made.get(entry.key);
      if (!stage) {
        stage = fakeStage(entry, { ...opts, entryKey: otherEntry ? "elsewhere" : undefined });
        made.set(entry.key, stage);
      }
      return stage;
    },
    get(key: string): FakeStage {
      const stage = made.get(key);
      if (!stage) throw new Error(`no stage for ${key}`);
      return stage;
    },
  };
}

interface HostProps {
  show: SavedSlideshow;
  stageOf: (entry: EditorEntry) => PathStage | null;
  itemKeyframes: ItemKeyframes;
  showsNote: boolean;
  onMotion: (key: string, motion: CameraPath | null) => void;
  announce: (text: string) => void;
}

// The section on the editor's own reducer, as the panel shows it: the active entry's, its changes
// through setMotion. Undo, Redo and a button per entry stand for the editor's keys and the strip;
// they are outside the section.
function Host({ show, stageOf, itemKeyframes, showsNote, onMotion, announce }: HostProps) {
  const [state, dispatch] = useReducer(editorReducer, show, initialEditor);
  const entry = activeEntry(state);
  return (
    <>
      <button type="button" onClick={() => dispatch({ type: "undo" })}>
        Undo
      </button>
      <button type="button" onClick={() => dispatch({ type: "redo" })}>
        Redo
      </button>
      {state.doc.entries.map((e, i) => (
        <button key={e.key} type="button" onClick={() => dispatch({ type: "select", key: e.key, mode: "only" })}>
          Entry {i + 1}
        </button>
      ))}
      {entry && (
        <CameraPathSection
          entry={entry}
          position={state.doc.entries.indexOf(entry) + 1}
          showsNote={showsNote}
          settings={state.doc.settings}
          stage={stageOf(entry)}
          itemKeyframes={itemKeyframes}
          onMotion={(key, motion) => {
            onMotion(key, motion);
            dispatch({ type: "setMotion", key, motion });
          }}
          announce={announce}
        />
      )}
    </>
  );
}

interface SetupOptions {
  show?: Partial<SavedSlideshow>;
  stage?: StageOptions | "none";
  itemKeyframes?: ItemKeyframes;
  showsNote?: boolean;
}

function setup(entries: SavedSlideshowEntry[], opts: SetupOptions = {}) {
  const stages = stageMap(opts.stage === "none" ? {} : opts.stage);
  const onMotion = vi.fn<(key: string, motion: CameraPath | null) => void>();
  const announce = vi.fn<(text: string) => void>();
  const view = render(
    <Host
      show={makeShow(entries, opts.show)}
      stageOf={opts.stage === "none" ? () => null : (e) => stages.of(e)}
      itemKeyframes={opts.itemKeyframes ?? NONE}
      showsNote={opts.showsNote ?? false}
      onMotion={onMotion}
      announce={announce}
    />,
  );
  // The first entry's key, which initialEditor makes active.
  return { ...view, stage: () => stages.get("e0"), stages, onMotion, announce };
}

const section = () => screen.getByRole("region", { name: "Keyframes" });
const heading = () => screen.getByRole("heading", { level: 4, name: "Keyframes" });
const keyframeRows = () => within(screen.getByRole("list", { name: "Keyframes" })).getAllByRole("listitem");
const videoRows = () => within(screen.getByRole("list", { name: "The video's keyframes" })).getAllByRole("listitem");
const button = (name: string) => screen.getByRole("button", { name });
const goToNames = () =>
  within(screen.getByRole("list", { name: "Keyframes" }))
    .getAllByRole("button")
    .map((b) => b.getAttribute("aria-label"))
    .filter((name) => name?.startsWith("Go to"));

// A press on a control that has the focus, as a key or a click gives it.
function press(name: string) {
  const el = button(name);
  el.focus();
  fireEvent.click(el);
}

describe("CameraPathSection", () => {
  it("is a section named by its heading, which takes the focus only from the section", () => {
    setup([photo()]);
    expect(section()).toContainElement(heading());
    expect(heading()).toHaveAttribute("tabindex", "-1");
  });

  describe("says what the entry plays", () => {
    it.each<[string, SavedSlideshowEntry, Partial<SavedSlideshow>, ItemKeyframes, string, boolean]>([
      ["a photo's path of one keyframe", photo({ motion: [fk(0.5)] }), {}, NONE, "This entry's path: one keyframe, a still view.", false],
      ["a photo's path", photo({ motion: [fk(0), fk(0.5), fk(1)] }), {}, NONE, "This entry's path: 3 keyframes.", false],
      [
        "a photo without, in a show with automatic motion",
        photo(),
        {},
        NONE,
        "No path of its own: in the show, it plays the slow automatic zoom.",
        true,
      ],
      ["a photo without, in a still show", photo(), { auto_motion: false }, NONE, "No path of its own: it shows the whole picture, still.", true],
      ["a video without", video(), {}, NONE, "No path of its own: it shows the whole picture.", true],
      [
        "a 360° photo without, in a show with automatic motion",
        photo360(),
        {},
        NONE,
        "No path of its own: in the show, it turns slowly from the item's default view.",
        true,
      ],
      ["a 360° photo without, in a still show", photo360(), { auto_motion: false }, NONE, "No path of its own: it stays in the item's default view.", true],
      [
        "a 360° video whose keyframes are loading",
        video360(),
        {},
        loading,
        "No path of its own: it follows the video's keyframes, which are still loading.",
        false,
      ],
      [
        "a 360° video whose keyframes failed",
        video360(),
        {},
        { status: "failed", mediaId: "v360", retry: () => {} },
        "No path of its own. The video's keyframes could not be loaded.",
        false,
      ],
      ["a 360° video that follows its keyframes", video360(), {}, ready([ok(0), ok(5)]), "No path of its own: it follows the video's 2 keyframes.", false],
      ["a 360° video that follows its one keyframe", video360(), {}, ready([ok(3)]), "No path of its own: it follows the video's 1 keyframe.", false],
      ["a 360° video without keyframes", video360(), {}, ready([]), "No path of its own: it stays in the item's default view.", true],
      [
        "a 360° video given another item's keyframes",
        video360(),
        {},
        { status: "ready", mediaId: "someone-else", keyframes: [ok(0)] },
        "No path of its own: it follows the video's keyframes, which are still loading.",
        false,
      ],
      ["a 360° video's own path", video360({ motion: [sk(0), sk(4)] }), {}, loading, "This entry's path: 2 keyframes.", false],
    ])("%s", (_, entry, show, itemKeyframes, sentence, howTo) => {
      setup([entry], { show, itemKeyframes, stage: { videoLength: 20 } });
      expect(within(section()).getByText(sentence)).toBeVisible();
      if (howTo) expect(within(section()).getByText(PATH_HOWTO)).toBeVisible();
      else expect(within(section()).queryByText(PATH_HOWTO)).not.toBeInTheDocument();
    });

    it("offers to load the video's keyframes again when they failed", () => {
      const retry = vi.fn();
      setup([video360()], { itemKeyframes: { status: "failed", mediaId: "v360", retry } });
      fireEvent.click(button("Try again"));
      expect(retry).toHaveBeenCalledTimes(1);
    });

    it.each<[string, SavedSlideshowEntry, ItemKeyframes]>([
      ["while they load", video360(), loading],
      ["once they are in", video360(), ready([ok(0)])],
      ["to an entry with a path of its own", video360({ motion: [sk(0)] }), { status: "failed", mediaId: "v360", retry: () => {} }],
    ])("offers no Try again %s", (_, entry, itemKeyframes) => {
      setup([entry], { itemKeyframes });
      expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    });

    it("names the entry on the stage when the selection is not just that entry", () => {
      setup([photo({}, "a"), photo({}, "b"), photo({}, "c")], { showsNote: true });
      expect(within(section()).getByText("Entry 1, on the stage.")).toBeVisible();
      fireEvent.click(button("Entry 3"));
      expect(within(section()).getByText("Entry 3, on the stage.")).toBeVisible();
    });

    it("says nothing of which entry it is while just that one is selected", () => {
      setup([photo({}, "a"), photo({}, "b")], { showsNote: false });
      expect(within(section()).queryByText(/on the stage/)).not.toBeInTheDocument();
    });
  });

  describe("the keyframe list", () => {
    it.each<[string, SavedSlideshowEntry, Partial<SavedSlideshow>, string[]]>([
      ["a photo's in seconds of its slide", photo({ motion: [fk(0), fk(0.5), fk(1)] }), {}, ["0 s", "2.5 s", "5 s"]],
      ["a photo's in its own time", photo({ duration_s: 8, motion: [fk(0), fk(0.25)] }), {}, ["0 s", "2 s"]],
      ["a photo's in the show's time", photo({ motion: [fk(0), fk(1)] }), { photo_s: 2 }, ["0 s", "2 s"]],
      ["a video's in its own seconds", video({ motion: [fk(0), fk(2.5), fk(6)] }), {}, ["0:00.0", "0:02.5", "0:06.0"]],
      ["a video's neighbours that read alike", video({ motion: [fk(2.46), fk(2.54), fk(6)] }), {}, ["0:02.46", "0:02.54", "0:06.0"]],
      ["a photo's neighbours that read alike", photo({ motion: [fk(0.492), fk(0.508)] }), {}, ["2.46 s", "2.54 s"]],
    ])("shows %s", (_, entry, show, times) => {
      setup([entry], { show, stage: { videoLength: 12 } });
      const rows = keyframeRows();
      expect(rows).toHaveLength(times.length);
      times.forEach((time, i) => {
        expect(within(rows[i]).getByText(time)).toBeVisible();
        const n = times.length;
        expect(within(rows[i]).getByRole("button", { name: `Go to keyframe ${i + 1} of ${n}, at ${time}` })).toBeVisible();
        expect(within(rows[i]).getByRole("button", { name: `Update keyframe ${i + 1} of ${n} to the view on the stage` })).toBeVisible();
        expect(within(rows[i]).getByRole("button", { name: `Delete keyframe ${i + 1} of ${n}, at ${time}` })).toBeVisible();
      });
    });

    it("marks a video's keyframes outside the clip", () => {
      setup([video({ clip_start_s: 2, clip_end_s: 8, motion: [fk(1), fk(5), fk(9)] })], { stage: { videoLength: 12 } });
      const marks = keyframeRows().map((row) => within(row).queryByText(OUTSIDE_CLIP) !== null);
      expect(marks).toEqual([true, false, true]);
      // The buttons' names say it too: a screen reader going from button to button skips the mark.
      expect(keyframeRows().map((row) => within(row).getAllByRole("button").map((b) => b.getAttribute("aria-label")))).toEqual([
        [
          "Go to keyframe 1 of 3, at 0:01.0, outside the clip",
          "Update keyframe 1 of 3, outside the clip, to the view on the stage",
          "Delete keyframe 1 of 3, at 0:01.0, outside the clip",
        ],
        ["Go to keyframe 2 of 3, at 0:05.0", "Update keyframe 2 of 3 to the view on the stage", "Delete keyframe 2 of 3, at 0:05.0"],
        [
          "Go to keyframe 3 of 3, at 0:09.0, outside the clip",
          "Update keyframe 3 of 3, outside the clip, to the view on the stage",
          "Delete keyframe 3 of 3, at 0:09.0, outside the clip",
        ],
      ]);
    });

    it("never marks a keyframe at the clip's start or end, which the clip plays", () => {
      // Where the copy of the video's keyframes puts its first and last.
      setup([video({ clip_start_s: 2, clip_end_s: 8, motion: [fk(2), fk(5), fk(8)] })], { stage: { videoLength: 12 } });
      expect(keyframeRows().map((row) => within(row).queryByText(OUTSIDE_CLIP) !== null)).toEqual([false, false, false]);
    });

    it("marks a keyframe past the video's end only once its length is known", () => {
      const entry = video({ clip_start_s: 2, motion: [fk(1), fk(5), fk(13)] });
      setup([entry], { stage: "none" });
      expect(keyframeRows().map((row) => within(row).queryByText(OUTSIDE_CLIP) !== null)).toEqual([true, false, false]);
    });

    it("never marks a photo's keyframes, which span its slide", () => {
      setup([photo({ motion: [fk(0), fk(1)] })]);
      expect(within(section()).queryByText(OUTSIDE_CLIP)).not.toBeInTheDocument();
    });

    it("goes to a keyframe on the path the stage follows, and shows the stage", () => {
      const { stage, onMotion } = setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      fireEvent.click(button("Go to keyframe 2 of 3, at 2.5 s"));
      expect(stage().goTo.mock.calls).toEqual([[0.5]]);
      expect(stage().reveal).toHaveBeenCalledTimes(1);
      expect(onMotion).not.toHaveBeenCalled();
    });

    it("updates a keyframe to the view on the stage, keeping its time", () => {
      const { stage, onMotion, announce } = setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      fireEvent.click(button("Update keyframe 2 of 3 to the view on the stage"));
      const path = [fk(0), { t: 0.5, x: 0.3, y: 0.6, zoom: 2 }, fk(1)];
      expect(onMotion).toHaveBeenCalledWith("e0", path);
      expect(stage().goTo).toHaveBeenCalledWith(0.5, onMotion.mock.calls[0][1]);
      expect(stage().reveal).toHaveBeenCalledTimes(1);
      expect(announce).toHaveBeenCalledWith("Keyframe at 2.5 s updated.");
      expect(goToNames()).toEqual(["Go to keyframe 1 of 3, at 0 s", "Go to keyframe 2 of 3, at 2.5 s", "Go to keyframe 3 of 3, at 5 s"]);
    });

    it("deletes a keyframe, and says how many are left", () => {
      const { stage, onMotion, announce } = setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      fireEvent.click(button("Delete keyframe 2 of 3, at 2.5 s"));
      expect(onMotion).toHaveBeenCalledWith("e0", [fk(0), fk(1)]);
      expect(stage().goTo).toHaveBeenCalledWith(0, onMotion.mock.calls[0][1]);
      expect(announce).toHaveBeenCalledWith("Keyframe at 2.5 s deleted. 2 left.");
      expect(goToNames()).toEqual(["Go to keyframe 1 of 2, at 0 s", "Go to keyframe 2 of 2, at 5 s"]);
    });

    it("deletes the only keyframe, after which the entry plays the default motion", () => {
      const { announce } = setup([photo({ motion: [fk(0.5)] })]);
      fireEvent.click(button("Delete keyframe 1 of 1, at 2.5 s"));
      expect(announce).toHaveBeenCalledWith("Keyframe deleted. The entry plays the default motion again.");
      expect(screen.queryByRole("list", { name: "Keyframes" })).not.toBeInTheDocument();
      expect(within(section()).getByText("No path of its own: in the show, it plays the slow automatic zoom.")).toBeVisible();
      expect(within(section()).getByText(PATH_HOWTO)).toBeVisible();
    });

    it.each<[string, SavedSlideshowEntry, SetupOptions["stage"], string]>([
      ["without a stage", photo({ motion: [fk(0), fk(1)] }), "none", PATH_LOADING],
      ["while the picture loads", photo({ motion: [fk(0), fk(1)] }), { ready: false }, PATH_LOADING],
      ["while the stage shows another entry", photo({ motion: [fk(0), fk(1)] }), { otherEntry: true }, PATH_LOADING],
      ["without a 360° view", photo360({ motion: [sk(0), sk(1)] }), { ready: false, blocked: "no-view" }, PATH_NO_VIEW],
    ])("refuses Go to and Update %s, with why under each row", (_, entry, stageOpts, reason) => {
      const { stages, onMotion } = setup([entry], { stage: stageOpts });
      const rows = keyframeRows();
      for (const [i, row] of rows.entries()) {
        const goTo = within(row).getByRole("button", { name: new RegExp(`^Go to keyframe ${i + 1} of 2`) });
        const update = within(row).getByRole("button", { name: `Update keyframe ${i + 1} of 2 to the view on the stage` });
        for (const el of [goTo, update]) {
          expect(el).toHaveAttribute("aria-disabled", "true");
          expect(el).not.toBeDisabled();
          expect(el).toHaveAccessibleDescription(reason);
          el.focus();
          fireEvent.click(el);
          expect(el).toHaveFocus();
        }
        expect(within(row).getByText(reason)).toBeVisible();
        const remove = within(row).getByRole("button", { name: /^Delete keyframe/ });
        expect(remove).not.toHaveAttribute("aria-disabled");
        expect(remove).not.toHaveAttribute("aria-describedby");
      }
      expect(onMotion).not.toHaveBeenCalled();
      if (stageOpts !== "none") expect(stages.get("e0").goTo).not.toHaveBeenCalled();
    });

    it("deletes while the stage is not ready, which needs no view", () => {
      const { stage, announce } = setup([photo({ motion: [fk(0), fk(1)] })], { stage: { ready: false } });
      fireEvent.click(button("Delete keyframe 1 of 2, at 0 s"));
      expect(announce).toHaveBeenCalledWith("Keyframe at 0 s deleted. 1 left.");
      expect(goToNames()).toEqual(["Go to keyframe 1 of 1, at 5 s"]);
      expect(stage().goTo).not.toHaveBeenCalled();
    });
  });

  describe("Clear path", () => {
    it("leaves the default motion", () => {
      const { stage, onMotion, announce } = setup([photo({ motion: [fk(0), fk(1)] })]);
      const clear = button("Clear path");
      expect(clear).not.toHaveAttribute("aria-disabled");
      expect(screen.queryByText(NO_OWN_PATH)).not.toBeInTheDocument();
      fireEvent.click(clear);
      expect(onMotion).toHaveBeenCalledWith("e0", null);
      expect(stage().goTo).toHaveBeenCalledWith(0, null);
      expect(announce).toHaveBeenCalledWith("Path cleared. The entry plays the default motion again.");
      expect(screen.queryByRole("list", { name: "Keyframes" })).not.toBeInTheDocument();
      expect(within(section()).getByText("No path of its own: in the show, it plays the slow automatic zoom.")).toBeVisible();
    });

    it("is refused, with why, without a path of the entry's own", () => {
      const { onMotion, announce } = setup([photo()]);
      const clear = button("Clear path");
      expect(clear).toHaveAttribute("aria-disabled", "true");
      expect(clear).toHaveAccessibleDescription(NO_OWN_PATH);
      expect(within(section()).getByText(NO_OWN_PATH)).toBeVisible();
      clear.focus();
      fireEvent.click(clear);
      expect(clear).toHaveFocus();
      expect(onMotion).not.toHaveBeenCalled();
      expect(announce).not.toHaveBeenCalled();
    });

    it("is refused for a path of the other kind, which the entry does not play", () => {
      setup([photo({ motion: [sk(0)] })]);
      expect(button("Clear path")).toHaveAttribute("aria-disabled", "true");
      expect(screen.queryByRole("list", { name: "Keyframes" })).not.toBeInTheDocument();
    });
  });

  describe("a 360° video that follows the video's keyframes", () => {
    const keyframes = [ok(10, 2), ok(0, 0), ok(5, 1)];

    it("lists them read-only, in time order, marked outside the clip", () => {
      const { stage, onMotion } = setup([video360({ clip_start_s: 2, clip_end_s: 8 })], {
        itemKeyframes: ready(keyframes),
        stage: { videoLength: 20 },
      });
      const rows = videoRows();
      expect(rows.map((row) => within(row).getAllByRole("button").map((b) => b.getAttribute("aria-label")))).toEqual([
        ["Go to the video's keyframe 1 of 3, at 0:00.0, outside the clip"],
        ["Go to the video's keyframe 2 of 3, at 0:05.0"],
        ["Go to the video's keyframe 3 of 3, at 0:10.0, outside the clip"],
      ]);
      expect(rows.map((row) => within(row).queryByText(OUTSIDE_CLIP) !== null)).toEqual([true, false, true]);
      expect(screen.queryByRole("list", { name: "Keyframes" })).not.toBeInTheDocument();
      fireEvent.click(button("Go to the video's keyframe 2 of 3, at 0:05.0"));
      expect(stage().goTo.mock.calls).toEqual([[5]]);
      expect(stage().reveal).toHaveBeenCalledTimes(1);
      expect(onMotion).not.toHaveBeenCalled();
    });

    it("refuses Go to while the stage is not ready, with why", () => {
      setup([video360()], { itemKeyframes: ready(keyframes), stage: { ready: false } });
      for (const row of videoRows()) {
        expect(within(row).getByRole("button")).toHaveAttribute("aria-disabled", "true");
        expect(within(row).getByRole("button")).toHaveAccessibleDescription(PATH_LOADING);
        expect(within(row).getByText(PATH_LOADING)).toBeVisible();
      }
    });

    it("copies those within the clip into the entry, as a path of its own", () => {
      const { stage, onMotion, announce } = setup([video360({ clip_start_s: 2, clip_end_s: 8 })], {
        itemKeyframes: ready(keyframes),
        stage: { videoLength: 20 },
      });
      const own = button("Own path for this entry");
      expect(own).not.toHaveAttribute("aria-disabled");
      expect(own).toHaveAccessibleDescription(OWN_PATH_HINT);
      expect(within(section()).getByText(OWN_PATH_HINT)).toBeVisible();
      fireEvent.click(own);
      const path = onMotion.mock.calls[0][1] as SphereKeyframe[];
      expect(path.map((k) => k.t)).toEqual([2, 5, 8]);
      expect(stage().goTo).toHaveBeenCalledWith(2, path);
      expect(announce).toHaveBeenCalledWith("Copied the video's keyframes: 3 keyframes.");
      expect(goToNames()).toEqual([
        "Go to keyframe 1 of 3, at 0:02.0",
        "Go to keyframe 2 of 3, at 0:05.0",
        "Go to keyframe 3 of 3, at 0:08.0",
      ]);
      expect(screen.queryByRole("list", { name: "The video's keyframes" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Own path for this entry" })).not.toBeInTheDocument();
      expect(within(section()).getByText("This entry's path: 3 keyframes.")).toBeVisible();
    });

    it("copies without a stage, over the clip as far as it is known", () => {
      const { onMotion } = setup([video360()], { itemKeyframes: ready(keyframes), stage: "none" });
      fireEvent.click(button("Own path for this entry"));
      expect((onMotion.mock.calls[0][1] as SphereKeyframe[]).map((k) => k.t)).toEqual([0, 5, 10]);
    });

    it.each<[string, OrientationKeyframe[], string]>([
      ["more than a path holds", Array.from({ length: 40 }, (_, i) => ok(i)), ownTooMany(40)],
      ["none it can use", [ok(3, NaN)], OWN_NONE],
    ])("refuses to copy %s, with why", (_, list, reason) => {
      const { onMotion, announce } = setup([video360()], { itemKeyframes: ready(list), stage: { videoLength: 40 } });
      const own = button("Own path for this entry");
      expect(own).toHaveAttribute("aria-disabled", "true");
      expect(own).toHaveAccessibleDescription(`${OWN_PATH_HINT} ${reason}`);
      expect(within(section()).getByText(reason)).toBeVisible();
      own.focus();
      fireEvent.click(own);
      expect(own).toHaveFocus();
      expect(onMotion).not.toHaveBeenCalled();
      expect(announce).not.toHaveBeenCalled();
    });

    it.each<[string, SavedSlideshowEntry, ItemKeyframes]>([
      ["with a path of its own", video360({ motion: [sk(0)] }), ready(keyframes)],
      ["while they load", video360(), loading],
      ["without any", video360(), ready([])],
    ])("lists none %s", (_, entry, itemKeyframes) => {
      setup([entry], { itemKeyframes });
      expect(screen.queryByRole("list", { name: "The video's keyframes" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Own path for this entry" })).not.toBeInTheDocument();
    });
  });

  describe("the focus", () => {
    it("goes to the next row's Delete after a Delete", () => {
      setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      press("Delete keyframe 2 of 3, at 2.5 s");
      expect(button("Delete keyframe 2 of 2, at 5 s")).toHaveFocus();
    });

    it("goes to the row before after the last row's Delete", () => {
      setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      press("Delete keyframe 3 of 3, at 5 s");
      expect(button("Delete keyframe 2 of 2, at 2.5 s")).toHaveFocus();
    });

    it("goes to the heading after the only keyframe's Delete", () => {
      setup([photo({ motion: [fk(0.5)] })]);
      press("Delete keyframe 1 of 1, at 2.5 s");
      expect(heading()).toHaveFocus();
    });

    it("goes to the heading after Clear path", () => {
      setup([photo({ motion: [fk(0), fk(1)] })]);
      press("Clear path");
      expect(heading()).toHaveFocus();
    });

    it("goes to the copy's first Go to after Own path for this entry", () => {
      setup([video360({ clip_start_s: 2, clip_end_s: 8 })], { itemKeyframes: ready([ok(0), ok(5), ok(10)]), stage: { videoLength: 20 } });
      press("Own path for this entry");
      expect(button("Go to keyframe 1 of 3, at 0:02.0")).toHaveFocus();
    });

    it("goes to the heading when a redo takes the focused control away", () => {
      setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      fireEvent.click(button("Delete keyframe 3 of 3, at 5 s"));
      fireEvent.click(button("Undo"));
      button("Update keyframe 3 of 3 to the view on the stage").focus();
      // Ctrl+Y: the editor's key, with the focus where it is.
      fireEvent.click(button("Redo"));
      expect(goToNames()).toHaveLength(2);
      expect(heading()).toHaveFocus();
    });

    it("goes to the heading when an undo takes the focused control away", () => {
      setup([video360()], { itemKeyframes: ready([ok(0), ok(5), ok(10)]), stage: { videoLength: 20 } });
      press("Own path for this entry");
      expect(button("Go to keyframe 1 of 3, at 0:00.0")).toHaveFocus();
      fireEvent.click(button("Undo"));
      expect(screen.getByRole("list", { name: "The video's keyframes" })).toBeInTheDocument();
      expect(heading()).toHaveFocus();
    });

    it("goes to the heading when another entry takes the focused control away", () => {
      setup([photo({ motion: [fk(0), fk(0.5), fk(1)] }, "a"), photo({ motion: [fk(0)] }, "b")]);
      button("Update keyframe 3 of 3 to the view on the stage").focus();
      fireEvent.click(button("Entry 2"));
      expect(goToNames()).toEqual(["Go to keyframe 1 of 1, at 0 s"]);
      expect(heading()).toHaveFocus();
    });

    it("stays on a control another entry has too", () => {
      setup([photo({ motion: [fk(0), fk(1)] }, "a"), photo({}, "b")]);
      button("Clear path").focus();
      fireEvent.click(button("Entry 2"));
      expect(button("Clear path")).toHaveFocus();
    });

    it("is not pulled into the section from outside it", () => {
      setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      fireEvent.click(button("Delete keyframe 3 of 3, at 5 s"));
      fireEvent.click(button("Undo"));
      button("Undo").focus();
      fireEvent.click(button("Redo"));
      expect(goToNames()).toHaveLength(2);
      expect(button("Undo")).toHaveFocus();
    });

    it("is not pulled back once it has left the section", () => {
      setup([photo({ motion: [fk(0), fk(0.5), fk(1)] })]);
      fireEvent.click(button("Delete keyframe 3 of 3, at 5 s"));
      fireEvent.click(button("Undo"));
      button("Update keyframe 3 of 3 to the view on the stage").focus();
      button("Undo").focus();
      fireEvent.click(button("Redo"));
      expect(button("Undo")).toHaveFocus();
    });

    it("is left where it is by an action pressed while it was elsewhere", () => {
      setup([photo({ motion: [fk(0.5)] })]);
      button("Undo").focus();
      fireEvent.click(button("Delete keyframe 1 of 1, at 2.5 s"));
      expect(button("Undo")).toHaveFocus();
    });
  });

  it("gives every control a 44 px target on touch, drawn as the editor's small controls", () => {
    const { unmount } = setup([photo({ motion: [fk(0), fk(1)] })]);
    const check = () => {
      for (const el of within(section()).getAllByRole("button")) {
        expect(el).toHaveClass(...CONTROL_BUTTON.split(" "));
        expect(el).toHaveClass("touch:min-h-11", "touch:min-w-11");
      }
    };
    check();
    unmount();
    setup([video360()], { itemKeyframes: ready([ok(0), ok(5)]) });
    check();
    expect(within(section()).getAllByRole("button").length).toBeGreaterThan(2);
  });

  it("gives Try again a 44 px target on touch", () => {
    setup([video360()], { itemKeyframes: { status: "failed", mediaId: "v360", retry: () => {} } });
    expect(button("Try again")).toHaveClass("touch:min-h-11", "touch:min-w-11");
  });
});
