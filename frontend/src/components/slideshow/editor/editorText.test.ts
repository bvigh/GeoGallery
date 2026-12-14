import { describe, expect, it } from "vitest";
import { docOfShow } from "@/lib/slideshowEdit";
import { makeItem, makeSavedEntry, makeShow, VIEWER } from "./editorTestUtils";
import {
  aboutLength,
  addLabel,
  addRefusal,
  droppedNotice,
  entryLabel,
  entryLength,
  hasClip,
  inShowMark,
  inShowSpoken,
  showSummary,
} from "./editorText";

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
    const label = entryLabel(
      entryOf({ clip_start_s: 2, motion: { kind: "sphere", keyframes: [] } as never }, item),
      4,
      settings,
      context,
    );
    expect(label).toBe("4: 360° video, no date, length not known, clip, own camera path");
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
