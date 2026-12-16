import { describe, expect, it } from "vitest";
import type { Seeded, StoreProblem } from "@/lib/pathEdit";
import type { MediaType } from "@/lib/slideshow";
import { docOfShow } from "@/lib/slideshowEdit";
import type { CameraPath, OrientationKeyframe } from "@/types";
import { makeItem, makeSavedEntry, makeShow, VIEWER } from "./editorTestUtils";
import {
  aboutLength,
  activeEntryNote,
  ADD_KEYFRAME,
  addLabel,
  addRefusal,
  CLEAR_PATH,
  deleteLabel,
  droppedNotice,
  END_UNKNOWN,
  entryLabel,
  entryLength,
  FLAT_FRAME_HINT,
  goToLabel,
  hasClip,
  inShowMark,
  inShowSpoken,
  keyframeAdded,
  keyframeCount,
  keyframeDeleted,
  keyframeReplaced,
  KEYFRAMES_HEADING,
  keyframeTimes,
  keyframeUpdated,
  NO_OWN_PATH,
  OUTSIDE_CLIP,
  OWN_KEYFRAMES_FAILED,
  OWN_KEYFRAMES_LOADING,
  OWN_NONE,
  OWN_PATH,
  OWN_PATH_HINT,
  ownCopied,
  ownGoToLabel,
  ownTooMany,
  PATH_DEFAULT_AGAIN,
  PATH_FULL,
  PATH_FULL_SEEDED,
  PATH_HEADING,
  PATH_HOWTO,
  PATH_LOADING,
  PATH_NO_VIEW,
  pathCleared,
  pathSummary,
  pathUndone,
  PAUSE_TO_FRAME,
  photoPlayheadText,
  PICTURE_FAILED,
  PREVIEW_ON,
  REPLACE_KEYFRAME,
  SET_END_VIEW,
  SET_START_VIEW,
  showSummary,
  SPHERE_FRAME_HINT,
  storeRefusal,
  updateLabel,
} from "./editorText";
import type { ItemKeyframes, PathStageBlock } from "./pathStage";

const settings = { photo_s: 5 };
const context = { viewerId: VIEWER, timeZone: "UTC" };

function entryOf(fields: Parameters<typeof makeSavedEntry>[1], item = makeItem("m1")) {
  return makeSavedEntry(item, fields);
}

describe("entryLength", () => {
  it("is a photo's own time, else the show's", () => {
    expect(entryLength(entryOf({}), settings)).toBe("5 s");
    expect(entryLength(entryOf({ duration_s: 2.5 }), settings)).toBe("2.5 s");
  });

  it("is a video's clip, or null when its end is not known", () => {
    const video = makeItem("v1", { type: "video", length: 65 });
    expect(entryLength(entryOf({}, video), settings)).toBe("1:05");
    expect(entryLength(entryOf({ clip_start_s: 5, clip_end_s: 15 }, video), settings)).toBe("10 s");
    expect(entryLength(entryOf({}, makeItem("v2", { type: "video" })), settings)).toBeNull();
  });
});

describe("hasClip", () => {
  it("is true only for a video with an end of its clip set", () => {
    const video = makeItem("v1", { type: "video" });
    expect(hasClip(entryOf({ clip_start_s: 2 }, video))).toBe(true);
    expect(hasClip(entryOf({ clip_end_s: 2 }, video))).toBe(true);
    expect(hasClip(entryOf({}, video))).toBe(false);
    expect(hasClip(entryOf({ clip_start_s: 2 }))).toBe(false);
  });
});

describe("entryLabel", () => {
  it("names an own photo", () => {
    expect(entryLabel(entryOf({}), 3, settings, context)).toBe("3: photo, May 12, 2024, 5 s");
  });

  it("names whose item it is when it is not the viewer's", () => {
    const item = makeItem("m2", { owner: "u-bob", ownerName: "Bob" });
    expect(entryLabel(entryOf({}, item), 3, settings, context)).toBe("3: photo, May 12, 2024, 5 s, shared by Bob");
    const nameless = makeItem("m3", { owner: "u-bob", ownerName: null });
    expect(entryLabel(entryOf({}, nameless), 1, settings, context)).toContain("shared by another user");
  });

  it("names an undated video of unknown length with a clip and a path", () => {
    const item = makeItem("v1", { type: "video_360", at: null });
    const motion: CameraPath = [
      { t: 2, yaw: 0.5, pitch: 0, fov: 75 },
      { t: 6, yaw: -0.5, pitch: 0.2, fov: 60 },
    ];
    const label = entryLabel(entryOf({ clip_start_s: 2, motion }, item), 4, settings, context);
    expect(label).toBe("4: 360° video, no date, length not known, clip, own camera path");
  });

  // A path of the other kind than the item's never plays, and neither setMotion nor the server
  // stores one, so it is not the entry's path; nor is an empty one, which both refuse.
  const flatPath: CameraPath = [
    { t: 0, x: 0.3, y: 0.4, zoom: 2 },
    { t: 1, x: 0.5, y: 0.5, zoom: 1 },
  ];
  const spherePath: CameraPath = [{ t: 0, yaw: 0.5, pitch: 0, fov: 75 }];
  it.each<[MediaType, string, CameraPath | null, string]>([
    ["photo", "a flat path", flatPath, "1: photo, May 12, 2024, 5 s, own camera path"],
    ["photo", "a 360° path", spherePath, "1: photo, May 12, 2024, 5 s"],
    ["video", "a flat path", flatPath, "1: video, May 12, 2024, 1:05, own camera path"],
    ["video", "a 360° path", spherePath, "1: video, May 12, 2024, 1:05"],
    ["photo_360", "a 360° path", spherePath, "1: 360° photo, May 12, 2024, 5 s, own camera path"],
    ["photo_360", "a flat path", flatPath, "1: 360° photo, May 12, 2024, 5 s"],
    ["video_360", "a 360° path", spherePath, "1: 360° video, May 12, 2024, 1:05, own camera path"],
    ["video_360", "a flat path", flatPath, "1: 360° video, May 12, 2024, 1:05"],
    ["photo", "an empty path", [], "1: photo, May 12, 2024, 5 s"],
    ["photo", "no path", null, "1: photo, May 12, 2024, 5 s"],
  ])("marks a %s with %s only when its kind plays it", (type, _what, motion, label) => {
    const item = makeItem("i1", { type, length: 65 });
    expect(entryLabel(entryOf({ motion }, item), 1, settings, context)).toBe(label);
  });

  it("gives the day in the zone it is given", () => {
    const item = makeItem("m4", { at: "2024-05-12T23:30:00Z" });
    expect(entryLabel(entryOf({}, item), 1, settings, { viewerId: VIEWER, timeZone: "Europe/Warsaw" })).toContain(
      "May 13, 2024",
    );
  });
});

describe("aboutLength", () => {
  it("rounds to seconds below a minute, then to minutes", () => {
    expect(aboutLength(0)).toBe("1 s");
    expect(aboutLength(45.2)).toBe("45 s");
    expect(aboutLength(59.6)).toBe("1 min");
    expect(aboutLength(4 * 60 + 20)).toBe("4 min");
    expect(aboutLength(80 * 60)).toBe("1 h 20 min");
  });
});

describe("showSummary", () => {
  it("counts the entries and their length", () => {
    const show = makeShow(Array.from({ length: 12 }, (_, i) => makeSavedEntry(makeItem(`p${i}`), { duration_s: 20 })));
    expect(showSummary(docOfShow(show))).toBe("12 entries · about 4 min");
  });

  it("says when there is none, and one in the singular", () => {
    expect(showSummary(docOfShow(makeShow([])))).toBe("No entries");
    expect(showSummary(docOfShow(makeShow([makeSavedEntry(makeItem("p1"))])))).toBe("1 entry · about 5 s");
  });

  it("names the videos whose length is not known", () => {
    const video = (id: string) => makeSavedEntry(makeItem(id, { type: "video" }));
    const mixed = makeShow([makeSavedEntry(makeItem("p1")), video("v1"), video("v2")]);
    expect(showSummary(docOfShow(mixed))).toBe("3 entries · about 5 s, plus 2 videos of unknown length");
    expect(showSummary(docOfShow(makeShow([video("v1")])))).toBe("1 entry · 1 video of unknown length");
  });
});

describe("the notices and the Add items dialog's words", () => {
  it("say how many entries a save dropped", () => {
    expect(droppedNotice(1)).toBe("1 entry was removed: its item left the album.");
    expect(droppedNotice(2)).toBe("2 entries were removed: their items left the album.");
  });

  it("say why Add is off", () => {
    expect(addRefusal(3, 3)).toBeNull();
    expect(addRefusal(4, 3)).toBe("A slideshow holds at most 1,000 entries: there is room for 3 more items.");
    expect(addRefusal(2, 1)).toBe("A slideshow holds at most 1,000 entries: there is room for 1 more item.");
    expect(addRefusal(1, 0)).toBe("This slideshow is full: it holds at most 1,000 entries.");
  });

  it("count the picks on the button", () => {
    expect(addLabel(0)).toBe("Add items");
    expect(addLabel(1)).toBe("Add 1 item");
    expect(addLabel(1200)).toBe("Add 1,200 items");
  });

  it("mark items the show has", () => {
    expect(inShowMark(0)).toBeNull();
    expect(inShowMark(1)).toBe("In show");
    expect(inShowMark(2)).toBe("×2");
    expect(inShowSpoken(0)).toBeNull();
    expect(inShowSpoken(1)).toBe("in the show");
    expect(inShowSpoken(3)).toBe("in the show 3 times");
  });
});

describe("the camera path's fixed words", () => {
  it.each([
    ["PATH_HEADING", PATH_HEADING, "Camera path"],
    [
      "FLAT_FRAME_HINT",
      FLAT_FRAME_HINT,
      "Zoom with the wheel, a pinch or + and −, then drag or use the arrow keys to frame the picture.",
    ],
    [
      "SPHERE_FRAME_HINT",
      SPHERE_FRAME_HINT,
      "Drag or use the arrow keys to look around, and zoom with the wheel, a pinch or + and −.",
    ],
    ["PAUSE_TO_FRAME", PAUSE_TO_FRAME, "Pause the video to frame it."],
    ["SET_START_VIEW", SET_START_VIEW, "Set start view"],
    ["ADD_KEYFRAME", ADD_KEYFRAME, "Add keyframe"],
    ["REPLACE_KEYFRAME", REPLACE_KEYFRAME, "Replace keyframe"],
    ["SET_END_VIEW", SET_END_VIEW, "Set end view"],
    ["PREVIEW_ON", PREVIEW_ON, "Preview on"],
    ["PATH_LOADING", PATH_LOADING, "The picture is still loading."],
    ["PATH_NO_VIEW", PATH_NO_VIEW, "There is no 360° view here to store: this browser cannot show it."],
    ["PICTURE_FAILED", PICTURE_FAILED, "Could not load this picture."],
    ["OWN_KEYFRAMES_LOADING", OWN_KEYFRAMES_LOADING, "The video's keyframes are still loading."],
    ["OWN_KEYFRAMES_FAILED", OWN_KEYFRAMES_FAILED, "The video's keyframes could not be loaded."],
    ["END_UNKNOWN", END_UNKNOWN, "The video's length is not known yet."],
    ["PATH_FULL", PATH_FULL, "A path holds at most 32 keyframes. Update or delete one."],
    [
      "PATH_FULL_SEEDED",
      PATH_FULL_SEEDED,
      "The video's keyframes within the clip make a full path of 32. Press Own path for this entry, then update or delete one.",
    ],
    ["KEYFRAMES_HEADING", KEYFRAMES_HEADING, "Keyframes"],
    ["CLEAR_PATH", CLEAR_PATH, "Clear path"],
    ["NO_OWN_PATH", NO_OWN_PATH, "This entry has no path of its own."],
    ["OWN_PATH", OWN_PATH, "Own path for this entry"],
    [
      "OWN_PATH_HINT",
      OWN_PATH_HINT,
      "Copies the video's keyframes within the clip into this entry, to change them here. The video's keyframes stay as they are.",
    ],
    ["OWN_NONE", OWN_NONE, "The video has no keyframes."],
    ["PATH_DEFAULT_AGAIN", PATH_DEFAULT_AGAIN, "The entry plays the default motion again."],
    [
      "PATH_HOWTO",
      PATH_HOWTO,
      "To make a path, frame the picture and press Set start view, then frame the end and press Set end view. The show moves from one view to the other.",
    ],
    ["OUTSIDE_CLIP", OUTSIDE_CLIP, "outside the clip"],
  ])("%s", (_name, words, text) => {
    expect(words).toBe(text);
  });

  it("write the zoom-out key as the minus sign, never a hyphen", () => {
    for (const hint of [FLAT_FRAME_HINT, SPHERE_FRAME_HINT]) {
      expect(hint).toContain("+ and −");
      expect(hint).not.toContain("-");
    }
  });

  it("call the entry's path its own and the item's keyframes the video's", () => {
    for (const words of [OWN_KEYFRAMES_LOADING, OWN_KEYFRAMES_FAILED, OWN_PATH_HINT, OWN_NONE]) {
      expect(words).toMatch(/the video/i);
      expect(words).not.toMatch(/\bown\b/i);
    }
  });
});

describe("storeRefusal", () => {
  it.each<[StoreProblem | PathStageBlock, string]>([
    ["loading", "The picture is still loading."],
    ["no-view", "There is no 360° view here to store: this browser cannot show it."],
    ["failed", "Could not load this picture."],
    ["own-loading", "The video's keyframes are still loading."],
    ["own-failed", "The video's keyframes could not be loaded."],
    ["end-unknown", "The video's length is not known yet."],
    ["full", "A path holds at most 32 keyframes. Update or delete one."],
    ["seeded-full", "The video's keyframes within the clip make a full path of 32. Press Own path for this entry, then update or delete one."],
  ])("says why for %s", (problem, words) => {
    expect(storeRefusal(problem)).toBe(words);
  });
});

describe("the camera path's counts", () => {
  it("count keyframes, one in the singular", () => {
    expect(keyframeCount(1)).toBe("1 keyframe");
    expect(keyframeCount(0)).toBe("0 keyframes");
    expect(keyframeCount(2)).toBe("2 keyframes");
    expect(keyframeCount(1500)).toBe("1,500 keyframes");
  });

  it("say how many keyframes a clip would need", () => {
    expect(ownTooMany(33)).toBe("A path for this clip needs 33 keyframes; a path holds at most 32.");
    expect(ownTooMany(1200)).toBe("A path for this clip needs 1,200 keyframes; a path holds at most 32.");
  });
});

describe("keyframeTimes", () => {
  it("gives a video's times as the clip editor does", () => {
    expect(keyframeTimes([0, 2.5, 65.25, 3723.4], true, 5)).toEqual(["0:00.0", "0:02.5", "1:05.3", "1:02:03.4"]);
  });

  it("gives a photo's times in seconds of its slide", () => {
    expect(keyframeTimes([0, 0.5, 1], false, 5)).toEqual(["0 s", "2.5 s", "5 s"]);
    expect(keyframeTimes([0.5], false, 3)).toEqual(["1.5 s"]);
    expect(keyframeTimes([0, 0.1, 1], false, 600)).toEqual(["0 s", "1:00", "10:00"]);
  });

  it("gives two neighbours that would read the same hundredths", () => {
    expect(keyframeTimes([2.46, 2.54], true, 5)).toEqual(["0:02.46", "0:02.54"]);
    expect(keyframeTimes([0.246, 0.254], false, 10)).toEqual(["2.46 s", "2.54 s"]);
  });

  it("gives all of three in a row hundredths", () => {
    expect(keyframeTimes([2.46, 2.5, 2.54], true, 5)).toEqual(["0:02.46", "0:02.50", "0:02.54"]);
    expect(keyframeTimes([0.246, 0.25, 0.254], false, 10)).toEqual(["2.46 s", "2.50 s", "2.54 s"]);
  });

  it("gives hundredths only to the pair that needs them", () => {
    expect(keyframeTimes([0, 2.46, 2.54, 5], true, 5)).toEqual(["0:00.0", "0:02.46", "0:02.54", "0:05.0"]);
    expect(keyframeTimes([0, 0.246, 0.254, 0.5], false, 10)).toEqual(["0 s", "2.46 s", "2.54 s", "5 s"]);
  });

  it("writes both digits of the hundredths, so a whole second still reads as one given them", () => {
    expect(keyframeTimes([0.5, 0.504], false, 10)).toEqual(["5.00 s", "5.04 s"]);
  });

  it("adds hundredths to the clock past a minute and an hour", () => {
    // A photo's time past a minute is in whole seconds, so 60.18 s and 60.24 s read alike there.
    expect(keyframeTimes([0.1003, 0.1004], false, 600)).toEqual(["1:00.18", "1:00.24"]);
    expect(keyframeTimes([3723.4, 3723.44], true, 5)).toEqual(["1:02:03.40", "1:02:03.44"]);
  });

  // The hundredths round as clipTime and formatSeconds round their tenths: 59.996 s, which clipTime
  // reads as "1:00.0", is "1:00.00" given hundredths, never "0:59.99".
  it("rounds to the nearest hundredth, carrying into the next second and minute", () => {
    expect(keyframeTimes([2.456, 2.544], true, 5)).toEqual(["0:02.46", "0:02.54"]);
    expect(keyframeTimes([59.996, 60.04], true, 5)).toEqual(["1:00.00", "1:00.04"]);
    expect(keyframeTimes([0.2456, 0.2544], false, 10)).toEqual(["2.46 s", "2.54 s"]);
    expect(keyframeTimes([60.996 / 600, 61.4 / 600], false, 600)).toEqual(["1:01.00", "1:01.40"]);
  });

  it("gives a time alone, as an announcement says it, in the plain form", () => {
    expect(keyframeTimes([2.46], true, 5)).toEqual(["0:02.5"]);
    expect(keyframeTimes([0.246], false, 10)).toEqual(["2.5 s"]);
    expect(keyframeTimes([], true, 5)).toEqual([]);
  });

  it("reads a time below 0 or not a number as 0", () => {
    expect(keyframeTimes([-1, Number.NaN], true, 5)).toEqual(["0:00.00", "0:00.00"]);
    expect(keyframeTimes([-1, 0.5], false, Number.NaN)).toEqual(["0.00 s", "0.00 s"]);
  });
});

describe("pathSummary", () => {
  const KINDS: MediaType[] = ["photo", "video", "photo_360", "video_360"];
  const none: ItemKeyframes = { status: "none" };
  const loading: ItemKeyframes = { status: "loading", mediaId: "i1" };
  const failed: ItemKeyframes = { status: "failed", mediaId: "i1", retry: () => {} };
  const ready = (n: number): ItemKeyframes => ({
    status: "ready",
    mediaId: "i1",
    keyframes: Array.from({ length: n }, (_, i): OrientationKeyframe => ({ time: i, yaw: 0, pitch: 0, fov: 75 })),
  });
  const entryOfKind = (type: MediaType) => entryOf({}, makeItem("i1", { type }));

  it.each(KINDS)("counts the keyframes of a %s entry's own path", (type) => {
    for (const autoMotion of [true, false]) {
      const s = { auto_motion: autoMotion };
      expect(pathSummary(entryOfKind(type), 1, s, ready(3))).toBe("This entry's path: one keyframe, a still view.");
      expect(pathSummary(entryOfKind(type), 2, s, loading)).toBe("This entry's path: 2 keyframes.");
      expect(pathSummary(entryOfKind(type), 32, s, failed)).toBe("This entry's path: 32 keyframes.");
    }
  });

  it.each<[MediaType, boolean, string]>([
    ["photo", true, "No path of its own: in the show, it plays the slow automatic zoom."],
    ["photo", false, "No path of its own: it shows the whole picture, still."],
    ["video", true, "No path of its own: it shows the whole picture."],
    ["video", false, "No path of its own: it shows the whole picture."],
    ["photo_360", true, "No path of its own: in the show, it turns slowly from the item's default view."],
    ["photo_360", false, "No path of its own: it stays in the item's default view."],
  ])("says what a %s without a path plays (automatic motion: %s)", (type, autoMotion, words) => {
    // Only a 360° video follows its item's keyframes: whatever state they are in, the others say
    // the same.
    for (const itemKeyframes of [none, loading, failed, ready(3), ready(0)]) {
      expect(pathSummary(entryOfKind(type), null, { auto_motion: autoMotion }, itemKeyframes)).toBe(words);
    }
  });

  it.each<[string, ItemKeyframes, string]>([
    ["loading", loading, "No path of its own: it follows the video's keyframes, which are still loading."],
    ["failed", failed, "No path of its own. The video's keyframes could not be loaded."],
    ["ready with 3", ready(3), "No path of its own: it follows the video's 3 keyframes."],
    ["ready with 1", ready(1), "No path of its own: it follows the video's 1 keyframe."],
    ["ready with none", ready(0), "No path of its own: it stays in the item's default view."],
    ["none", none, "No path of its own: it stays in the item's default view."],
  ])("says what a 360° video without a path follows, its keyframes %s", (_state, itemKeyframes, words) => {
    for (const autoMotion of [true, false]) {
      expect(pathSummary(entryOfKind("video_360"), null, { auto_motion: autoMotion }, itemKeyframes)).toBe(words);
    }
  });

  it("takes a path of no keyframes as none", () => {
    expect(pathSummary(entryOfKind("photo"), 0, { auto_motion: false }, none)).toBe(
      "No path of its own: it shows the whole picture, still.",
    );
    expect(pathSummary(entryOfKind("video_360"), 0, { auto_motion: true }, ready(2))).toBe(
      "No path of its own: it follows the video's 2 keyframes.",
    );
  });
});

describe("the camera path's announcements", () => {
  it("say where a keyframe was added and how many the path holds", () => {
    expect(keyframeAdded("2.5 s", 3, null)).toBe("Keyframe added at 2.5 s. 3 keyframes.");
    expect(keyframeAdded("0 s", 1, null)).toBe("Keyframe added at 0 s. 1 keyframe.");
  });

  it("say what the path started from: the video's keyframes, or too many of them to copy", () => {
    const copied: Seeded = { copied: 3 };
    expect(keyframeAdded("0:02.5", 4, copied)).toBe(
      "Keyframe added at 0:02.5. The path starts from the video's keyframes: 4 keyframes.",
    );
    const tooMany: Seeded = { tooMany: 40 };
    expect(keyframeAdded("0:02.5", 1, tooMany)).toBe(
      "Keyframe added at 0:02.5. The video's keyframes are too many to copy, so the path starts with this one.",
    );
  });

  it("say when a replaced keyframe's path started from the video's keyframes", () => {
    // The first store on a 360° video often lands on one of the video's keyframes it copied.
    expect(keyframeReplaced("0:00.0", 3, { copied: 3 })).toBe(
      "Keyframe at 0:00.0 replaced. The path starts from the video's keyframes: 3 keyframes.",
    );
    expect(keyframeReplaced("0:00.0", 1, { copied: 1 })).toBe(
      "Keyframe at 0:00.0 replaced. The path starts from the video's keyframes: 1 keyframe.",
    );
    // Cannot come with a replace (the path then starts empty); said as a plain replace.
    expect(keyframeReplaced("0:00.0", 1, { tooMany: 40 })).toBe("Keyframe at 0:00.0 replaced.");
  });

  it("say which keyframe was replaced, updated or deleted, and how many are left", () => {
    expect(keyframeReplaced("0:02.46", 3, null)).toBe("Keyframe at 0:02.46 replaced.");
    expect(keyframeUpdated("5 s")).toBe("Keyframe at 5 s updated.");
    expect(keyframeDeleted("0:02.5", 2)).toBe("Keyframe at 0:02.5 deleted. 2 left.");
    expect(keyframeDeleted("1:00", 1)).toBe("Keyframe at 1:00 deleted. 1 left.");
    // Written as every count is (formatCount), though a path holds at most 32.
    expect(keyframeDeleted("0:02.5", 1000)).toBe("Keyframe at 0:02.5 deleted. 1,000 left.");
  });

  it("say that the entry plays the default motion again once its path is gone", () => {
    expect(keyframeDeleted("0:02.5", 0)).toBe("Keyframe deleted. The entry plays the default motion again.");
    expect(pathCleared()).toBe("Path cleared. The entry plays the default motion again.");
  });

  // The wording rule: "own" is the entry's ("of its own"); the item's keyframes are the video's.
  it("call the item's keyframes the video's, never own", () => {
    const failed: ItemKeyframes = { status: "failed", mediaId: "i1", retry: () => {} };
    const video360 = entryOf({}, makeItem("i1", { type: "video_360" }));
    for (const words of [
      ownCopied(3),
      ownGoToLabel(1, 3, "0:02.5"),
      keyframeAdded("0:02.5", 4, { copied: 3 }),
      keyframeAdded("0:02.5", 1, { tooMany: 40 }),
      keyframeReplaced("0:00.0", 3, { copied: 3 }),
      pathSummary(video360, null, { auto_motion: true }, { status: "loading", mediaId: "i1" }),
      pathSummary(video360, null, { auto_motion: true }, failed),
    ]) {
      expect(words).toMatch(/the video's/i);
      expect(words.replace(/of its own/g, "")).not.toMatch(/\bown\b/i);
    }
  });

  it("count the video's keyframes copied into the entry", () => {
    expect(ownCopied(5)).toBe("Copied the video's keyframes: 5 keyframes.");
    expect(ownCopied(1)).toBe("Copied the video's keyframes: 1 keyframe.");
  });

  it("say what an undo or a redo of a path change left on the entry", () => {
    const after = pathSummary(entryOf({}), 2, { auto_motion: true }, { status: "none" });
    expect(pathUndone(false, after)).toBe("Undone: a camera path change. This entry's path: 2 keyframes.");
    expect(pathUndone(true, "No path of its own: it shows the whole picture.")).toBe(
      "Redone: a camera path change. No path of its own: it shows the whole picture.",
    );
  });
});

describe("the keyframe list's names", () => {
  it("name each button by its keyframe's position and time", () => {
    expect(goToLabel(3, 7, "2.5 s")).toBe("Go to keyframe 3 of 7, at 2.5 s");
    expect(updateLabel(3, 7)).toBe("Update keyframe 3 of 7 to the view on the stage");
    expect(deleteLabel(3, 7, "2.5 s")).toBe("Delete keyframe 3 of 7, at 2.5 s");
    expect(ownGoToLabel(1, 12, "0:02.46")).toBe("Go to the video's keyframe 1 of 12, at 0:02.46");
    // A keyframe outside the clip says so in each name, as its row does beside its time.
    expect(goToLabel(3, 7, "0:02.5", true)).toBe("Go to keyframe 3 of 7, at 0:02.5, outside the clip");
    expect(updateLabel(3, 7, true)).toBe("Update keyframe 3 of 7, outside the clip, to the view on the stage");
    expect(deleteLabel(3, 7, "0:02.5", true)).toBe("Delete keyframe 3 of 7, at 0:02.5, outside the clip");
    expect(ownGoToLabel(1, 12, "0:02.46", true)).toBe("Go to the video's keyframe 1 of 12, at 0:02.46, outside the clip");
  });

  it("give neighbours that would read alike different names", () => {
    const [a, b] = keyframeTimes([2.46, 2.54], true, 5);
    expect(goToLabel(1, 2, a)).toBe("Go to keyframe 1 of 2, at 0:02.46");
    expect(goToLabel(2, 2, b)).toBe("Go to keyframe 2 of 2, at 0:02.54");
  });
});

describe("the panel's note and the photo's playhead", () => {
  it("say which entry the Keyframes section is about", () => {
    expect(activeEntryNote(4)).toBe("Entry 4, on the stage.");
  });

  it("say where a photo's playhead is in its slide", () => {
    expect(photoPlayheadText(0.5, 5)).toBe("2.5 s of 5 s");
    expect(photoPlayheadText(0, 5)).toBe("0 s of 5 s");
    expect(photoPlayheadText(0.25, 600)).toBe("2:30 of 10:00");
    expect(photoPlayheadText(1, 600)).toBe("10:00 of 10:00");
  });
});
