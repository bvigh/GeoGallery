import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi, type Mock } from "vitest";
import type { EditorEntry } from "@/lib/slideshowEdit";
import type {
  FlatKeyframe,
  OrientationKeyframe,
  SavedSlideshowEntry,
  SlideshowItemDetails,
  SlideshowSettings,
  SphereKeyframe,
} from "@/types";
import { CONTROL_BUTTON } from "./controls";
import { fakeStage, makeItem, makeSavedEntry } from "./editorTestUtils";
import {
  END_UNKNOWN,
  FLAT_FRAME_HINT,
  OWN_KEYFRAMES_FAILED,
  OWN_KEYFRAMES_LOADING,
  PATH_FULL,
  PATH_LOADING,
  PATH_NO_VIEW,
  PAUSE_TO_FRAME,
  SPHERE_FRAME_HINT,
} from "./editorText";
import { PathControls, type PathControlsProps } from "./PathControls";
import type { ItemKeyframes } from "./pathStage";

const SETTINGS: SlideshowSettings = { photo_s: 5, transition: "fade", auto_motion: true, video_sound: true, trail: true };
const HINT_ID = "path-hint";
const STORE_NAMES = ["Set start view", "Add keyframe", "Set end view"];

const fk = (t: number): FlatKeyframe => ({ t, x: 0.5, y: 0.5, zoom: 1 });
const ok = (time: number): OrientationKeyframe => ({ time, yaw: 0, pitch: 0, fov: 75 });

function entryOf(item: SlideshowItemDetails, fields: Partial<SavedSlideshowEntry> = {}): EditorEntry {
  return { key: "e1", ...makeSavedEntry(item, fields) };
}

const photo = (fields: Partial<SavedSlideshowEntry> = {}) => entryOf(makeItem("p1"), fields);
const video = (fields: Partial<SavedSlideshowEntry> = {}) => entryOf(makeItem("v1", { type: "video", length: 12 }), fields);
const photo360 = () => entryOf(makeItem("s1", { type: "photo_360" }));
const video360 = (fields: Partial<SavedSlideshowEntry> = {}) =>
  entryOf(makeItem("v360", { type: "video_360", length: 20 }), fields);

function setup(overrides: Partial<PathControlsProps> = {}) {
  const entry = overrides.entry ?? photo();
  const props: PathControlsProps = {
    entry,
    settings: SETTINGS,
    stage: fakeStage(entry),
    playing: false,
    playhead: 0,
    itemKeyframes: { status: "none" },
    shape: "screen",
    onShape: vi.fn(),
    hintId: HINT_ID,
    onMotion: vi.fn(),
    announce: vi.fn(),
    ...overrides,
  };
  const view = render(<PathControls {...props} />);
  return { ...view, props };
}

const group = () => screen.getByRole("group", { name: "Camera path" });
// The three stores, in their order: the row's only buttons.
const stores = () => within(group()).getAllByRole("button");

describe("PathControls", () => {
  it("is a group named by its heading, the hint under it", () => {
    const { container } = setup();
    expect(within(group()).getByRole("heading", { level: 3, name: "Camera path" })).toBeInTheDocument();
    const hint = container.querySelector(`#${HINT_ID}`);
    expect(hint).toHaveTextContent(FLAT_FRAME_HINT);
    expect(group()).toContainElement(hint as HTMLElement);
  });

  it.each<[string, EditorEntry, boolean, string]>([
    ["a photo", photo(), false, FLAT_FRAME_HINT],
    ["a paused video", video(), false, FLAT_FRAME_HINT],
    ["a playing video", video(), true, PAUSE_TO_FRAME],
    ["a 360° photo", photo360(), false, SPHERE_FRAME_HINT],
    ["a playing 360° video, whose view holds", video360(), true, SPHERE_FRAME_HINT],
  ])("hints how to frame %s", (_, entry, playing, hint) => {
    const { container } = setup({ entry, playing });
    expect(container.querySelector(`#${HINT_ID}`)).toHaveTextContent(hint);
  });

  it("offers the three stores in order", () => {
    setup();
    expect(stores().map((b) => b.textContent)).toEqual(STORE_NAMES);
    for (const button of stores()) expect(button).not.toHaveAttribute("aria-disabled");
    expect(screen.queryByText(PATH_LOADING)).not.toBeInTheDocument();
  });

  it("names the middle store Replace keyframe while the playhead is on a keyframe", () => {
    const entry = photo({ motion: [fk(0), fk(0.5)] });
    const { rerender, props } = setup({ entry, playhead: 0.5 });
    const middle = () => stores()[1];
    expect(middle()).toHaveTextContent("Replace keyframe");
    // 0.025 s from it, of a 5 s photo: within the 0.05 s a keyframe spans.
    rerender(<PathControls {...props} playhead={0.505} />);
    expect(middle()).toHaveTextContent("Replace keyframe");
    rerender(<PathControls {...props} playhead={0.52} />);
    expect(middle()).toHaveTextContent("Add keyframe");
  });

  it("holds the middle store's name and the refusals while a video plays, and follows the playhead again once it stands still", () => {
    // A full path of 32 keyframes a second apart: on one, the middle store replaces it; between two,
    // it would add a 33rd and is refused.
    const entry = video({ motion: Array.from({ length: 32 }, (_, i) => fk(i)) });
    const { rerender, props } = setup({ entry, stage: fakeStage(entry, { videoLength: 40 }), playing: true, playhead: 5 });
    const middle = () => stores()[1];
    expect(middle()).toHaveTextContent("Replace keyframe");
    expect(middle()).not.toHaveAttribute("aria-disabled");
    for (const playhead of [5.3, 5.5, 6, 6.7]) {
      rerender(<PathControls {...props} playhead={playhead} />);
      expect(middle(), `${playhead} s`).toHaveTextContent("Replace keyframe");
      expect(middle(), `${playhead} s`).not.toHaveAttribute("aria-disabled");
      // Set end view, at 40 s, would add a 33rd: it is refused all along, the middle store never.
      expect(middle(), `${playhead} s`).toHaveAccessibleDescription("");
    }
    rerender(<PathControls {...props} playing={false} playhead={6.7} />);
    expect(middle()).toHaveTextContent("Add keyframe");
    expect(middle()).toHaveAttribute("aria-disabled", "true");
    expect(middle()).toHaveAccessibleDescription(PATH_FULL);
    // Played again from there, the name holds what it says now.
    rerender(<PathControls {...props} playing playhead={7} />);
    expect(middle()).toHaveTextContent("Add keyframe");
    rerender(<PathControls {...props} playing={false} playhead={7} />);
    expect(middle()).toHaveTextContent("Replace keyframe");
  });

  it("names it Replace keyframe on a 360° video's keyframe the path would start from", () => {
    const entry = video360();
    const itemKeyframes: ItemKeyframes = { status: "ready", mediaId: "v360", keyframes: [ok(0), ok(5), ok(10)] };
    const { rerender, props } = setup({ entry, stage: fakeStage(entry, { videoLength: 20 }), itemKeyframes, playhead: 5 });
    expect(stores()[1]).toHaveTextContent("Replace keyframe");
    rerender(<PathControls {...props} playhead={7} />);
    expect(stores()[1]).toHaveTextContent("Add keyframe");
  });

  it("stores the view on the stage, says so, and the stage follows the new path", () => {
    const entry = photo();
    const stage = fakeStage(entry);
    const { props } = setup({ entry, stage });
    fireEvent.click(screen.getByRole("button", { name: "Set start view" }));
    const path = [{ t: 0, x: 0.3, y: 0.6, zoom: 2 }];
    expect(props.onMotion).toHaveBeenCalledWith("e1", path);
    expect(stage.goTo).toHaveBeenCalledWith(0, (props.onMotion as Mock).mock.calls[0][1]);
    expect(props.announce).toHaveBeenCalledWith("Keyframe added at 0 s. 1 keyframe.");
  });

  it("stores at the stage's time at the press, which a playing video moves between renders", () => {
    const entry = video();
    const stage = fakeStage(entry, { videoLength: 12, time: 2 });
    const { props } = setup({ entry, stage, playhead: 2 });
    stage.timeNow = 6.5;
    fireEvent.click(screen.getByRole("button", { name: "Add keyframe" }));
    expect(props.onMotion).toHaveBeenCalledWith("e1", [{ t: 6.5, x: 0.3, y: 0.6, zoom: 2 }]);
    expect(props.announce).toHaveBeenCalledWith("Keyframe added at 0:06.5. 1 keyframe.");
  });

  it("does nothing on a refused store, which keeps the focus", () => {
    const entry = photo();
    const stage = fakeStage(entry, { ready: false });
    const { props } = setup({ entry, stage });
    for (const button of stores()) {
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).not.toBeDisabled();
      button.focus();
      fireEvent.click(button);
      expect(button).toHaveFocus();
    }
    expect(props.onMotion).not.toHaveBeenCalled();
    expect(stage.goTo).not.toHaveBeenCalled();
    expect(props.announce).not.toHaveBeenCalled();
  });

  describe("says why a store is refused, under the buttons", () => {
    const full = Array.from({ length: 32 }, (_, i) => fk(i / 31));

    it.each<[string, Partial<PathControlsProps>, [string | null, string | null, string | null]]>([
      ["no stage", { stage: null }, [PATH_LOADING, PATH_LOADING, PATH_LOADING]],
      ["the picture still loading", { stage: fakeStage(photo(), { ready: false }) }, [PATH_LOADING, PATH_LOADING, PATH_LOADING]],
      ["another entry's stage", { stage: fakeStage(photo(), { entryKey: "e9" }) }, [PATH_LOADING, PATH_LOADING, PATH_LOADING]],
      [
        "no 360° view",
        { entry: photo360(), stage: fakeStage(photo360(), { ready: false, blocked: "no-view" }) },
        [PATH_NO_VIEW, PATH_NO_VIEW, PATH_NO_VIEW],
      ],
      [
        "the video's keyframes loading",
        {
          entry: video360(),
          stage: fakeStage(video360(), { videoLength: 20 }),
          itemKeyframes: { status: "loading", mediaId: "v360" },
        },
        [OWN_KEYFRAMES_LOADING, OWN_KEYFRAMES_LOADING, OWN_KEYFRAMES_LOADING],
      ],
      [
        // The stage of a 360° video without a path of its own draws nothing until they are in.
        "the video's keyframes loading, the picture waiting for them",
        {
          entry: video360(),
          stage: fakeStage(video360(), { ready: false, blocked: "loading" }),
          itemKeyframes: { status: "loading", mediaId: "v360" },
        },
        [OWN_KEYFRAMES_LOADING, OWN_KEYFRAMES_LOADING, OWN_KEYFRAMES_LOADING],
      ],
      [
        "the video's keyframes failed",
        {
          entry: video360(),
          stage: fakeStage(video360(), { videoLength: 20 }),
          itemKeyframes: { status: "failed", mediaId: "v360", retry: () => {} },
        },
        [OWN_KEYFRAMES_FAILED, OWN_KEYFRAMES_FAILED, OWN_KEYFRAMES_FAILED],
      ],
      ["a video's end not known: Set end view alone", { entry: video(), stage: fakeStage(video()) }, [null, null, END_UNKNOWN]],
      // Keyframes 0.16 s apart on a 5 s photo: 0.5 is on none, the start and the end are.
      ["a full path: a store that adds alone", { entry: photo({ motion: full }), playhead: 0.5 }, [null, PATH_FULL, null]],
    ])("%s", (_, overrides, want) => {
      setup(overrides);
      const buttons = stores();
      want.forEach((reason, i) => {
        if (reason === null) {
          expect(buttons[i]).not.toHaveAttribute("aria-disabled");
          expect(buttons[i]).not.toHaveAttribute("aria-describedby");
        } else {
          expect(buttons[i]).toHaveAttribute("aria-disabled", "true");
          expect(buttons[i]).toHaveAccessibleDescription(reason);
        }
      });
      // One line, each reason once, shown.
      const reasons = [...new Set(want.filter((r) => r !== null))];
      expect(reasons).toHaveLength(1);
      expect(screen.getByText(reasons[0] as string)).toBeVisible();
    });

    it("says nothing while every store can be made", () => {
      setup({ entry: photo({ motion: full }), playhead: 10 / 31 });
      for (const button of stores()) expect(button).not.toHaveAttribute("aria-disabled");
      expect(screen.queryByText(PATH_FULL)).not.toBeInTheDocument();
    });

    it("gives each refused store its own reason when they differ", () => {
      // A full video path whose end is not known: Add keyframe is refused for the one, Set end view
      // for the other.
      const entry = video({ motion: Array.from({ length: 32 }, (_, i) => fk(i)) });
      setup({ entry, stage: fakeStage(entry), playhead: 10.5 });
      const [start, middle, end] = stores();
      expect(start).not.toHaveAttribute("aria-disabled");
      expect(middle).toHaveAccessibleDescription(PATH_FULL);
      expect(end).toHaveAccessibleDescription(END_UNKNOWN);
      expect(middle.getAttribute("aria-describedby")).not.toBe(end.getAttribute("aria-describedby"));
      // In the one line, in the order of the buttons.
      const line = screen.getByText(PATH_FULL).parentElement as HTMLElement;
      expect(line).toHaveTextContent(`${PATH_FULL} ${END_UNKNOWN}`);
    });

    it("follows the stage as it becomes ready", () => {
      const entry = photo();
      const { rerender, props } = setup({ entry, stage: fakeStage(entry, { ready: false }) });
      expect(screen.getByText(PATH_LOADING)).toBeInTheDocument();
      rerender(<PathControls {...props} stage={fakeStage(entry)} />);
      expect(screen.queryByText(PATH_LOADING)).not.toBeInTheDocument();
      for (const button of stores()) expect(button).not.toHaveAttribute("aria-disabled");
    });
  });

  it("starts a 360° video's path from the video's keyframes, and says so", () => {
    const entry = video360({ clip_start_s: 2, clip_end_s: 8 });
    const itemKeyframes: ItemKeyframes = { status: "ready", mediaId: "v360", keyframes: [ok(0), ok(5), ok(10)] };
    const stage = fakeStage(entry, { videoLength: 20, time: 4 });
    const { props } = setup({ entry, stage, itemKeyframes, playhead: 4 });
    fireEvent.click(screen.getByRole("button", { name: "Add keyframe" }));
    const path = (props.onMotion as Mock).mock.calls[0][1] as SphereKeyframe[];
    expect(path.map((k) => k.t)).toEqual([2, 4, 5, 8]);
    expect(props.announce).toHaveBeenCalledWith(
      "Keyframe added at 0:04.0. The path starts from the video's keyframes: 4 keyframes.",
    );
  });

  describe("the preview's shape", () => {
    const radios = () => within(screen.getByRole("group", { name: "Preview on" })).getAllByRole("radio");

    it("offers the four shapes, the one on show checked", () => {
      const { rerender, props } = setup();
      expect(radios().map((r) => r.closest("label")?.textContent)).toEqual(["Your screen", "16:9", "4:3", "9:16"]);
      expect(screen.getByRole("radio", { name: "Your screen" })).toBeChecked();
      rerender(<PathControls {...props} shape="4:3" />);
      expect(screen.getByRole("radio", { name: "4:3" })).toBeChecked();
      expect(screen.getByRole("radio", { name: "Your screen" })).not.toBeChecked();
      const names = new Set(radios().map((r) => r.getAttribute("name")));
      expect(names.size).toBe(1);
      expect([...names][0]).toBeTruthy();
    });

    it("hands a shape picked to the stage", () => {
      const { props } = setup();
      fireEvent.click(screen.getByRole("radio", { name: "9:16" }));
      expect(props.onShape).toHaveBeenCalledWith("9:16");
    });

    it("keeps two rows' radios apart", () => {
      setup();
      setup();
      const names = screen.getAllByRole("radio", { name: "16:9" }).map((r) => r.getAttribute("name"));
      expect(names[0]).not.toBe(names[1]);
    });
  });

  it("draws its buttons as the editor's other small controls, with 44 px targets on touch", () => {
    setup();
    for (const button of stores()) {
      expect(button).toHaveClass(...CONTROL_BUTTON.split(" "));
      expect(button).toHaveClass("touch:min-h-11", "touch:min-w-11");
    }
    for (const radio of screen.getAllByRole("radio")) expect(radio.closest("label")).toHaveClass("touch:min-h-11", "touch:min-w-11");
  });
});
