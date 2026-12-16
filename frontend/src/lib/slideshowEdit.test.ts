import { describe, expect, it } from "vitest";
import {
  MAX_CLIP_S,
  MAX_ENTRIES,
  MAX_KEYFRAMES,
  MAX_NAME_CHARS,
  MAX_PATH_FOV,
  MAX_PHOTO_S,
  MAX_UNDO,
  MIN_CLIP_S,
  MIN_PATH_FOV,
  MIN_PHOTO_S,
  activeEntry,
  activeIndex,
  canAdd,
  canDuplicate,
  canMove,
  canRedo,
  canUndo,
  clipProblem,
  docOfShow,
  droppedMediaIds,
  earliestClipEnd,
  editorReducer,
  entrySeconds,
  formatSeconds,
  initialEditor,
  is360Entry,
  isInTimeOrder,
  isPhotoEntry,
  isVideoEntry,
  itemDetailsOf,
  latestClipStart,
  mediaCounts,
  nameProblem,
  parsePhotoDuration,
  parseSeconds,
  pathProblem,
  sameContent,
  selectedEntries,
  showSeconds,
  toPlayerEntries,
  toSaveInput,
  withoutMedia,
} from "@/lib/slideshowEdit";
import type { EditorAction, EditorEntry, EditorState } from "@/lib/slideshowEdit";
import { withKeyframeView } from "@/lib/pathEdit";
import type {
  CameraPath,
  FlatKeyframe,
  MediaItem,
  SavedSlideshow,
  SavedSlideshowEntry,
  SlideshowItemDetails,
  SphereKeyframe,
} from "@/types";

type MediaType = SlideshowItemDetails["media_type"];

function item(id: string, opts: { type?: MediaType; at?: string | null; length?: number | null } = {}): SlideshowItemDetails {
  return {
    id,
    filename: `${id}.jpg`,
    media_type: opts.type ?? "photo",
    lat: 47.5,
    lng: 19.05,
    taken_at: opts.at === undefined ? null : opts.at,
    owner_id: "u1",
    owner_name: "Alice",
    gps_confidence: 1,
    initial_yaw: null,
    initial_pitch: null,
    initial_fov: null,
    duration_sec: opts.length ?? null,
    width_px: 4000,
    height_px: 3000,
    tile: null,
  };
}

function entry(it: SlideshowItemDetails, fields: Partial<SavedSlideshowEntry> = {}): SavedSlideshowEntry {
  return {
    media_id: it.id,
    duration_s: null,
    clip_start_s: null,
    clip_end_s: null,
    sound: null,
    motion: null,
    item: it,
    ...fields,
  };
}

function show(entries: SavedSlideshowEntry[], fields: Partial<SavedSlideshow> = {}): SavedSlideshow {
  return {
    id: "s1",
    album_id: "a1",
    name: "Summer",
    owner_id: "u1",
    owner_name: "Alice",
    is_author: true,
    can_delete: true,
    entry_count: entries.length,
    length_s: 0,
    created_at: "2026-12-01T10:00:00Z",
    updated_at: "2026-12-01T10:00:00Z",
    photo_s: 5,
    transition: "fade",
    auto_motion: true,
    video_sound: true,
    trail: true,
    album_name: "Album",
    version: 3,
    entries,
    ...fields,
  };
}

// An editor over photos named by the letters given, in that order.
function editorOf(ids: string, fields: Partial<SavedSlideshow> = {}): EditorState {
  return initialEditor(show([...ids].map((id) => entry(item(id))), fields));
}

// The show's order as a string of media IDs: "abcd".
function order(state: EditorState): string {
  return state.doc.entries.map((e) => e.media_id).join("");
}

function keyOf(state: EditorState, mediaId: string, nth = 0): string {
  return state.doc.entries.filter((e) => e.media_id === mediaId)[nth].key;
}

// The media IDs of the selected entries, in strip order.
function selection(state: EditorState): string {
  return selectedEntries(state).map((e) => e.media_id).join("");
}

function run(state: EditorState, ...actions: EditorAction[]): EditorState {
  return actions.reduce(editorReducer, state);
}

// Selects the entries of these media IDs (one entry each), the first of them active.
function selecting(state: EditorState, ids: string): EditorState {
  const [first, ...rest] = [...ids];
  return run(
    state,
    { type: "select", key: keyOf(state, first), mode: "only" },
    ...rest.map((id): EditorAction => ({ type: "select", key: keyOf(state, id), mode: "toggle" })),
    { type: "setActive", key: keyOf(state, first) },
  );
}

describe("initialEditor", () => {
  it("takes the name, the five settings and the entries in order, with keys of its own", () => {
    const s = initialEditor(
      show(
        [
          entry(item("a"), { duration_s: 7 }),
          entry(item("v", { type: "video" }), { clip_start_s: 1, clip_end_s: 4, sound: false }),
          entry(item("a")),
        ],
        { photo_s: 3, transition: "cut", auto_motion: false, video_sound: false, trail: false },
      ),
    );
    expect(s.doc.name).toBe("Summer");
    expect(s.doc.settings).toEqual({ photo_s: 3, transition: "cut", auto_motion: false, video_sound: false, trail: false });
    expect(order(s)).toBe("ava");
    expect(s.doc.entries.map((e) => e.key)).toEqual(["e0", "e1", "e2"]);
    expect(s.doc.entries[0].duration_s).toBe(7);
    expect(s.doc.entries[1]).toMatchObject({ clip_start_s: 1, clip_end_s: 4, sound: false, motion: null });
    expect(s.nextKey).toBe(3);
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.coalesce).toBeNull();
  });

  it("makes the first entry active and selected", () => {
    const s = editorOf("abc");
    expect(s.active).toBe("e0");
    expect(s.anchor).toBe("e0");
    expect(s.selected).toEqual(["e0"]);
    expect(activeIndex(s)).toBe(0);
    expect(activeEntry(s)?.media_id).toBe("a");
  });

  it("selects nothing in an empty show", () => {
    const s = editorOf("");
    expect(s.selected).toEqual([]);
    expect(s.active).toBeNull();
    expect(s.anchor).toBeNull();
    expect(activeIndex(s)).toBe(-1);
    expect(activeEntry(s)).toBeNull();
  });

  it("docOfShow is the doc initialEditor starts from", () => {
    const sh = show([entry(item("a")), entry(item("b"))]);
    expect(docOfShow(sh)).toEqual(initialEditor(sh).doc);
  });
});

describe("itemDetailsOf", () => {
  it("makes an entry's item of a listed media item", () => {
    const media: MediaItem = {
      id: "m1",
      filename: "IMG_1.jpg",
      media_type: "video_360",
      lat: 1,
      lng: 2,
      gps_confidence: 0.5,
      gps_source: "exif",
      taken_at: "2024-05-12T10:00:00Z",
      storage_key: "media/x",
      trip_id: null,
      owner_id: "u2",
      owner_name: "Bob",
      initial_yaw: 0.1,
      initial_pitch: 0.2,
      initial_fov: 80,
      duration_sec: 12,
      tile: { url: "https://t/1", width: 480, height: 240 },
    };
    expect(itemDetailsOf(media)).toEqual({
      id: "m1",
      filename: "IMG_1.jpg",
      media_type: "video_360",
      lat: 1,
      lng: 2,
      taken_at: "2024-05-12T10:00:00Z",
      owner_id: "u2",
      owner_name: "Bob",
      gps_confidence: 0.5,
      initial_yaw: 0.1,
      initial_pitch: 0.2,
      initial_fov: 80,
      duration_sec: 12,
      width_px: null,
      height_px: null,
      tile: { url: "https://t/1", width: 480, height: 240 },
    });
  });

  it("gives null for what an older list leaves out", () => {
    const media = { id: "m", filename: "f", media_type: "photo", lat: null, lng: null, gps_confidence: null, gps_source: null, taken_at: null, storage_key: "k", trip_id: null, owner_id: "u", owner_name: null } satisfies MediaItem;
    expect(itemDetailsOf(media)).toMatchObject({ initial_yaw: null, initial_pitch: null, initial_fov: null, duration_sec: null, tile: null });
  });
});

describe("kinds of entry", () => {
  it.each([
    ["photo", true, false, false],
    ["photo_360", true, false, true],
    ["video", false, true, false],
    ["video_360", false, true, true],
  ] as const)("%s", (type, photo, video, sphere) => {
    const e = { item: { media_type: type } };
    expect(isPhotoEntry(e)).toBe(photo);
    expect(isVideoEntry(e)).toBe(video);
    expect(is360Entry(e)).toBe(sphere);
  });
});

describe("selection", () => {
  it("only: the entry alone, active and the anchor", () => {
    const s0 = editorOf("abcd");
    const s = run(s0, { type: "select", key: keyOf(s0, "c"), mode: "only" });
    expect(selection(s)).toBe("c");
    expect(s.active).toBe(keyOf(s0, "c"));
    expect(s.anchor).toBe(keyOf(s0, "c"));
    expect(s.doc).toBe(s0.doc);
    expect(s.past).toBe(s0.past);
  });

  it("toggle: adds and removes, keeping strip order, the toggled entry active", () => {
    const s0 = editorOf("abcd");
    const s1 = run(s0, { type: "select", key: keyOf(s0, "d"), mode: "toggle" }, { type: "select", key: keyOf(s0, "b"), mode: "toggle" });
    expect(s1.selected).toEqual([keyOf(s0, "a"), keyOf(s0, "b"), keyOf(s0, "d")]);
    expect(s1.active).toBe(keyOf(s0, "b"));
    const s2 = run(s1, { type: "select", key: keyOf(s0, "a"), mode: "toggle" });
    expect(selection(s2)).toBe("bd");
    // Ctrl-click can untick the entry it makes active.
    expect(s2.active).toBe(keyOf(s0, "a"));
  });

  it("range: from the anchor to the key, either way, the anchor kept", () => {
    const s0 = editorOf("abcdef");
    const s1 = run(s0, { type: "select", key: keyOf(s0, "c"), mode: "only" }, { type: "select", key: keyOf(s0, "e"), mode: "range" });
    expect(selection(s1)).toBe("cde");
    expect(s1.anchor).toBe(keyOf(s0, "c"));
    expect(s1.active).toBe(keyOf(s0, "e"));
    const s2 = run(s1, { type: "select", key: keyOf(s0, "a"), mode: "range" });
    expect(selection(s2)).toBe("abc");
    expect(s2.anchor).toBe(keyOf(s0, "c"));
  });

  it("range: from the active entry without an anchor, and from the key without either", () => {
    const s0 = editorOf("abcd");
    const s1 = run({ ...s0, anchor: null, active: keyOf(s0, "b") }, { type: "select", key: keyOf(s0, "d"), mode: "range" });
    expect(selection(s1)).toBe("bcd");
    const s2 = run({ ...s0, anchor: null, active: null, selected: [] }, { type: "select", key: keyOf(s0, "c"), mode: "range" });
    expect(selection(s2)).toBe("c");
  });

  it("selectAll, then selectNone, which keeps the active entry", () => {
    const s0 = editorOf("abc");
    const s1 = run(s0, { type: "selectAll" });
    expect(selection(s1)).toBe("abc");
    expect(s1.active).toBe(s0.active);
    const s2 = run(s1, { type: "selectNone" });
    expect(s2.selected).toEqual([]);
    expect(s2.anchor).toBeNull();
    expect(s2.active).toBe(s0.active);
  });

  it("setActive moves the focus alone", () => {
    const s0 = editorOf("abc");
    const s = run(s0, { type: "setActive", key: keyOf(s0, "c") });
    expect(s.active).toBe(keyOf(s0, "c"));
    expect(selection(s)).toBe("a");
  });

  it("changes nothing for an unknown key or the same selection", () => {
    const s0 = editorOf("abc");
    expect(run(s0, { type: "select", key: "nope", mode: "only" })).toBe(s0);
    expect(run(s0, { type: "setActive", key: "nope" })).toBe(s0);
    expect(run(s0, { type: "select", key: keyOf(s0, "a"), mode: "only" })).toBe(s0);
    expect(run(editorOf(""), { type: "selectAll" })).toEqual(editorOf(""));
  });

  it("is never an undo step", () => {
    const s = run(editorOf("abc"), { type: "selectAll" }, { type: "selectNone" });
    expect(canUndo(s)).toBe(false);
  });
});

describe("move", () => {
  it("moves one entry a place earlier or later, and nothing past the ends", () => {
    const s0 = selecting(editorOf("abcd"), "b");
    expect(order(run(s0, { type: "move", delta: -1 }))).toBe("bacd");
    expect(order(run(s0, { type: "move", delta: 1 }))).toBe("acbd");
    const first = selecting(s0, "a");
    expect(canMove(first, -1)).toBe(false);
    expect(run(first, { type: "move", delta: -1 })).toBe(first);
    const last = selecting(s0, "d");
    expect(canMove(last, 1)).toBe(false);
    expect(run(last, { type: "move", delta: 1 })).toBe(last);
  });

  it("moves a block, keeping the selection", () => {
    const s0 = selecting(editorOf("abcde"), "bc");
    const s = run(s0, { type: "move", delta: 1 });
    expect(order(s)).toBe("adbce");
    expect(selection(s)).toBe("bc");
    expect(s.active).toBe(s0.active);
    expect(order(run(s, { type: "move", delta: 1 }, { type: "move", delta: 1 }))).toBe("adebc");
  });

  it("closes up a selection with gaps behind its leading entry", () => {
    const s0 = selecting(editorOf("abcde"), "bd");
    expect(order(run(s0, { type: "move", delta: -1 }))).toBe("bdace");
    expect(order(run(s0, { type: "move", delta: 1 }))).toBe("acebd");
    // At the strip's start it still closes up.
    const atStart = selecting(editorOf("abcd"), "ac");
    expect(canMove(atStart, -1)).toBe(true);
    expect(order(run(atStart, { type: "move", delta: -1 }))).toBe("acbd");
  });

  it("is an undo step", () => {
    const s = run(selecting(editorOf("abc"), "c"), { type: "move", delta: -1 });
    expect(order(run(s, { type: "undo" }))).toBe("abc");
  });

  it("does nothing without a selection", () => {
    const s0 = run(editorOf("abc"), { type: "selectNone" });
    expect(canMove(s0, 1)).toBe(false);
    expect(run(s0, { type: "move", delta: 1 })).toBe(s0);
  });
});

describe("moveTo", () => {
  it("puts the dragged entries before the entry that was at the index, in strip order", () => {
    const s0 = editorOf("abcdef");
    const s = run(s0, { type: "moveTo", keys: [keyOf(s0, "e"), keyOf(s0, "b")], index: 3 });
    expect(order(s)).toBe("acbedf");
    expect(selection(s)).toBe("be");
  });

  it("puts them at the end for the list's length, and at the start for 0", () => {
    const s0 = editorOf("abcd");
    expect(order(run(s0, { type: "moveTo", keys: [keyOf(s0, "a"), keyOf(s0, "b")], index: 4 }))).toBe("cdab");
    expect(order(run(s0, { type: "moveTo", keys: [keyOf(s0, "d")], index: 0 }))).toBe("dabc");
    // Out of range: clamped.
    expect(order(run(s0, { type: "moveTo", keys: [keyOf(s0, "a")], index: 99 }))).toBe("bcda");
    expect(order(run(s0, { type: "moveTo", keys: [keyOf(s0, "d")], index: -3 }))).toBe("dabc");
  });

  it("leaves the order as it is for a drop onto the dragged entries themselves", () => {
    const s0 = editorOf("abcd");
    const keys = [keyOf(s0, "b"), keyOf(s0, "c")];
    expect(run(s0, { type: "moveTo", keys, index: 1 })).toBe(s0);
    expect(run(s0, { type: "moveTo", keys, index: 2 })).toBe(s0);
    expect(run(s0, { type: "moveTo", keys, index: 3 })).toBe(s0);
    expect(order(run(s0, { type: "moveTo", keys, index: 4 }))).toBe("adbc");
  });

  it("keeps the active entry when it was dragged, else makes the first dragged one active", () => {
    const s0 = selecting(editorOf("abcd"), "c");
    const kept = run(s0, { type: "moveTo", keys: [keyOf(s0, "b"), keyOf(s0, "c")], index: 4 });
    expect(kept.active).toBe(keyOf(s0, "c"));
    const other = run(s0, { type: "moveTo", keys: [keyOf(s0, "a")], index: 4 });
    expect(other.active).toBe(keyOf(s0, "a"));
    expect(selection(other)).toBe("a");
  });

  it("ignores keys that are not in the show", () => {
    const s0 = editorOf("abc");
    expect(run(s0, { type: "moveTo", keys: ["nope"], index: 0 })).toBe(s0);
    expect(run(s0, { type: "moveTo", keys: [keyOf(s0, "c")], index: Number.NaN })).toBe(s0);
  });
});

describe("remove", () => {
  it("removes the selection and makes the next entry active and selected", () => {
    const s0 = selecting(editorOf("abcd"), "b");
    const s = run(s0, { type: "remove" });
    expect(order(s)).toBe("acd");
    expect(s.active).toBe(keyOf(s0, "c"));
    expect(selection(s)).toBe("c");
    expect(s.anchor).toBe(keyOf(s0, "c"));
  });

  it("takes the entry after the last one removed, else the last left", () => {
    const s0 = selecting(editorOf("abcde"), "bd");
    expect(run(s0, { type: "remove" }).active).toBe(keyOf(s0, "e"));
    const atEnd = selecting(editorOf("abcd"), "cd");
    const s = run(atEnd, { type: "remove" });
    expect(order(s)).toBe("ab");
    expect(s.active).toBe(keyOf(atEnd, "b"));
  });

  it("leaves an empty show with nothing active", () => {
    const s = run(editorOf("ab"), { type: "selectAll" }, { type: "remove" });
    expect(order(s)).toBe("");
    expect(s.active).toBeNull();
    expect(s.selected).toEqual([]);
    expect(order(run(s, { type: "undo" }))).toBe("ab");
  });

  it("does nothing without a selection", () => {
    const s0 = run(editorOf("ab"), { type: "selectNone" });
    expect(run(s0, { type: "remove" })).toBe(s0);
  });
});

describe("duplicate", () => {
  it("puts a copy right after each selected entry, with its settings, and selects the copies", () => {
    const sh = show([
      entry(item("a")),
      entry(item("v", { type: "video" }), { clip_start_s: 2, clip_end_s: 5, sound: false }),
      entry(item("c")),
    ]);
    const s0 = selecting(initialEditor(sh), "av");
    const s = run(s0, { type: "duplicate" });
    expect(order(s)).toBe("aavvc");
    const copy = s.doc.entries[3];
    expect(copy).toMatchObject({ media_id: "v", clip_start_s: 2, clip_end_s: 5, sound: false });
    expect(copy.key).not.toBe(s.doc.entries[2].key);
    expect(new Set(s.doc.entries.map((e) => e.key)).size).toBe(5);
    expect(s.selected).toEqual([s.doc.entries[1].key, s.doc.entries[3].key]);
    // The copy of the active entry is active.
    expect(s.active).toBe(s.doc.entries[1].key);
    expect(s.nextKey).toBe(5);
  });

  it("does nothing past MAX_ENTRIES, or without a selection", () => {
    const full = initialEditor(show(Array.from({ length: MAX_ENTRIES }, (_, i) => entry(item(`m${i}`)))));
    expect(canDuplicate(full)).toBe(false);
    expect(run(full, { type: "duplicate" })).toBe(full);
    const none = run(editorOf("ab"), { type: "selectNone" });
    expect(canDuplicate(none)).toBe(false);
    expect(run(none, { type: "duplicate" })).toBe(none);
    expect(canDuplicate(editorOf("ab"))).toBe(true);
  });
});

describe("add", () => {
  it("puts the items after the last selected entry, selected, the first one active", () => {
    const s0 = selecting(editorOf("abcd"), "ab");
    const s = run(s0, { type: "add", items: [item("x"), item("y")], placement: "after-selection" });
    expect(order(s)).toBe("abxycd");
    expect(selection(s)).toBe("xy");
    expect(activeEntry(s)?.media_id).toBe("x");
    expect(s.doc.entries[2]).toMatchObject({ duration_s: null, clip_start_s: null, clip_end_s: null, sound: null, motion: null });
    expect(s.doc.entries[2].item).toEqual(item("x"));
  });

  it("puts them at the end without a selection", () => {
    const s0 = run(editorOf("ab"), { type: "selectNone" });
    expect(order(run(s0, { type: "add", items: [item("x")], placement: "after-selection" }))).toBe("abx");
  });

  it("an item already in the show is added again", () => {
    const s = run(editorOf("ab"), { type: "add", items: [item("a")], placement: "after-selection" });
    expect(order(s)).toBe("aab");
    expect(mediaCounts(s.doc).get("a")).toBe(2);
    expect(mediaCounts(s.doc).get("b")).toBe(1);
  });

  it("by time: each before the first entry captured later, undated ones at the end", () => {
    const s0 = initialEditor(
      show([
        entry(item("a", { at: "2024-01-01T10:00:00Z" })),
        entry(item("c", { at: "2024-01-03T10:00:00Z" })),
        entry(item("u")),
      ]),
    );
    const s = run(s0, {
      type: "add",
      items: [
        item("n"),
        item("d", { at: "2024-01-04T10:00:00Z" }),
        item("b", { at: "2024-01-02T10:00:00Z" }),
        item("a2", { at: "2024-01-01T10:00:00Z" }),
        item("z", { at: "2023-12-31T10:00:00Z" }),
      ],
      placement: "by-time",
    });
    // d goes before the undated u, which counts as later than any time; a2 after a, of the same
    // time; n, undated, at the very end.
    expect(s.doc.entries.map((e) => e.media_id)).toEqual(["z", "a", "a2", "b", "c", "d", "u", "n"]);
    expect(selectedEntries(s).map((e) => e.media_id)).toEqual(["z", "a2", "b", "d", "n"]);
    // The first of them in the strip is active, whatever order they were given in.
    expect(activeEntry(s)?.media_id).toBe("z");
    expect(s.anchor).toBe(activeEntry(s)?.key);
  });

  it("by time: items of one time keep the order they were given in", () => {
    const s0 = editorOf("");
    const t = "2024-01-01T10:00:00Z";
    const s = run(s0, { type: "add", items: [item("q", { at: t }), item("p", { at: t })], placement: "by-time" });
    expect(order(s)).toBe("qp");
  });

  it("by time: reads microseconds, which Date.parse drops", () => {
    const s0 = initialEditor(show([entry(item("b", { at: "2024-01-01T10:00:00.000200Z" }))]));
    const s = run(s0, { type: "add", items: [item("a", { at: "2024-01-01T10:00:00.0001Z" })], placement: "by-time" });
    expect(order(s)).toBe("ab");
  });

  it("does nothing past MAX_ENTRIES, or with no item", () => {
    const s0 = initialEditor(show(Array.from({ length: MAX_ENTRIES - 1 }, (_, i) => entry(item(`m${i}`)))));
    expect(canAdd(s0, 1)).toBe(true);
    expect(canAdd(s0, 2)).toBe(false);
    expect(run(s0, { type: "add", items: [item("x"), item("y")], placement: "after-selection" })).toBe(s0);
    expect(run(s0, { type: "add", items: [], placement: "by-time" })).toBe(s0);
    expect(run(s0, { type: "add", items: [item("x")], placement: "by-time" }).doc.entries).toHaveLength(MAX_ENTRIES);
  });
});

describe("sortByTime", () => {
  it("orders by capture time, undated last, then by media ID", () => {
    const s0 = initialEditor(
      show([
        entry(item("u2")),
        entry(item("c", { at: "2024-01-03T00:00:00Z" })),
        entry(item("u1")),
        entry(item("b2", { at: "2024-01-02T00:00:00Z" })),
        entry(item("b1", { at: "2024-01-02T01:00:00+01:00" })),
        entry(item("a", { at: "2024-01-01T00:00:00Z" })),
      ]),
    );
    expect(isInTimeOrder(s0.doc)).toBe(false);
    const s = run(s0, { type: "sortByTime" });
    expect(s.doc.entries.map((e) => e.media_id)).toEqual(["a", "b1", "b2", "c", "u1", "u2"]);
    expect(isInTimeOrder(s.doc)).toBe(true);
    expect(canUndo(s)).toBe(true);
  });

  it("keeps the order of an item's entries, and changes nothing when already in order", () => {
    const sh = show([
      entry(item("a", { at: "2024-01-01T00:00:00Z" }), { duration_s: 9 }),
      entry(item("a", { at: "2024-01-01T00:00:00Z" }), { duration_s: 1 }),
    ]);
    const s0 = initialEditor(sh);
    expect(run(s0, { type: "sortByTime" })).toBe(s0);
    const swapped = run(s0, { type: "moveTo", keys: [s0.doc.entries[1].key], index: 0 });
    expect(isInTimeOrder(swapped.doc)).toBe(true);
    expect(run(swapped, { type: "sortByTime" })).toBe(swapped);
  });

  it("tells microseconds apart", () => {
    const s0 = initialEditor(
      show([
        entry(item("a", { at: "2024-01-01T00:00:00.000900Z" })),
        entry(item("b", { at: "2024-01-01T00:00:00.0005Z" })),
      ]),
    );
    expect(order(run(s0, { type: "sortByTime" }))).toBe("ba");
  });

  it("keeps the selection in the new strip order, with the active entry and the anchor", () => {
    // Newest first, so the sort turns the strip round.
    const s0 = initialEditor(
      show(
        ["a", "b", "c", "d", "e"].map((id, i) => entry(item(id, { at: `2024-01-0${5 - i}T00:00:00Z` }))),
      ),
    );
    const picked = selecting(s0, "bd");
    expect(picked.selected).toEqual([keyOf(s0, "b"), keyOf(s0, "d")]);
    const s = run(picked, { type: "sortByTime" });
    expect(order(s)).toBe("edcba");
    expect(s.selected).toEqual([keyOf(s0, "d"), keyOf(s0, "b")]);
    expect(s.active).toBe(picked.active);
    expect(s.anchor).toBe(picked.anchor);
    // Undo puts the old order and the selection in it back.
    const back = run(s, { type: "undo" });
    expect(order(back)).toBe("abcde");
    expect(back.selected).toEqual([keyOf(s0, "b"), keyOf(s0, "d")]);
  });
});

describe("entry settings", () => {
  const sh = show([
    entry(item("p")),
    entry(item("q", { type: "photo_360" })),
    entry(item("v", { type: "video" })),
    entry(item("w", { type: "video_360" })),
  ]);

  it("setDuration: photos among the keys only, null for the default", () => {
    const s0 = initialEditor(sh);
    const all = s0.doc.entries.map((e) => e.key);
    const s = run(s0, { type: "setDuration", keys: all, value: 8 });
    expect(s.doc.entries.map((e) => e.duration_s)).toEqual([8, 8, null, null]);
    // The video entries keep their objects.
    expect(s.doc.entries[2]).toBe(s0.doc.entries[2]);
    const back = run(s, { type: "setDuration", keys: all, value: null });
    expect(back.doc.entries.map((e) => e.duration_s)).toEqual([null, null, null, null]);
  });

  it("setDuration: refuses a time out of bounds, and the same time is no edit", () => {
    const s0 = initialEditor(sh);
    const keys = [s0.doc.entries[0].key];
    for (const value of [MIN_PHOTO_S - 0.01, MAX_PHOTO_S + 1, Number.NaN, Infinity, 0, -1]) {
      expect(run(s0, { type: "setDuration", keys, value })).toBe(s0);
    }
    expect(run(s0, { type: "setDuration", keys, value: MIN_PHOTO_S }).doc.entries[0].duration_s).toBe(MIN_PHOTO_S);
    expect(run(s0, { type: "setDuration", keys, value: MAX_PHOTO_S }).doc.entries[0].duration_s).toBe(MAX_PHOTO_S);
    const s1 = run(s0, { type: "setDuration", keys, value: 4 });
    expect(run(s1, { type: "setDuration", keys, value: 4 })).toBe(s1);
    // Only on videos: nothing to change.
    expect(run(s0, { type: "setDuration", keys: [s0.doc.entries[2].key], value: 4 })).toBe(s0);
  });

  it("setClip: videos only, within the server's bounds", () => {
    const s0 = initialEditor(sh);
    const [p, , v, w] = s0.doc.entries.map((e) => e.key);
    const s = run(s0, { type: "setClip", key: v, start: 1, end: 3.5 });
    expect(s.doc.entries[2]).toMatchObject({ clip_start_s: 1, clip_end_s: 3.5 });
    expect(run(s0, { type: "setClip", key: w, start: null, end: 2 }).doc.entries[3]).toMatchObject({ clip_start_s: null, clip_end_s: 2 });
    expect(run(s0, { type: "setClip", key: p, start: 1, end: 3 })).toBe(s0);
    expect(run(s0, { type: "setClip", key: v, start: 1, end: 1.4 })).toBe(s0);
    expect(run(s0, { type: "setClip", key: v, start: -1, end: null })).toBe(s0);
    expect(run(s0, { type: "setClip", key: v, start: null, end: 0 })).toBe(s0);
    expect(run(s0, { type: "setClip", key: v, start: null, end: MAX_CLIP_S + 1 })).toBe(s0);
    // An end alone is measured from 0, as the server measures it.
    expect(run(s0, { type: "setClip", key: v, start: null, end: 0.3 })).toBe(s0);
    expect(run(s0, { type: "setClip", key: v, start: null, end: MIN_CLIP_S }).doc.entries[2].clip_end_s).toBe(MIN_CLIP_S);
    // Floating point: 2.3 − 1.8 is 0.4999…, which the server refuses too.
    expect(run(s0, { type: "setClip", key: v, start: 1.8, end: 2.3 })).toBe(s0);
    expect(run(s0, { type: "setClip", key: v, start: 1.8, end: earliestClipEnd(1.8) }).doc.entries[2].clip_end_s).toBe(earliestClipEnd(1.8));
    // Clear clip.
    const cleared = run(s, { type: "setClip", key: v, start: null, end: null });
    expect(cleared.doc.entries[2]).toMatchObject({ clip_start_s: null, clip_end_s: null });
    expect(run(cleared, { type: "setClip", key: v, start: null, end: null })).toBe(cleared);
  });

  it("setClip with a coalesce string: a handle's drag is one undo step", () => {
    const s0 = initialEditor(sh);
    const v = s0.doc.entries[2].key;
    const s = run(
      s0,
      { type: "setClip", key: v, start: 0, end: 2, coalesce: "clip-end" },
      { type: "setClip", key: v, start: 0, end: 2.5, coalesce: "clip-end" },
      { type: "setClip", key: v, start: 0, end: 3, coalesce: "clip-end" },
    );
    expect(s.past).toHaveLength(1);
    expect(run(s, { type: "undo" }).doc.entries[2].clip_end_s).toBeNull();
  });

  it("setSound: videos among the keys only", () => {
    const s0 = initialEditor(sh);
    const all = s0.doc.entries.map((e) => e.key);
    const s = run(s0, { type: "setSound", keys: all, value: false });
    expect(s.doc.entries.map((e) => e.sound)).toEqual([null, null, false, false]);
    expect(run(s, { type: "setSound", keys: all, value: false })).toBe(s);
    expect(run(s, { type: "setSound", keys: all, value: null }).doc.entries.map((e) => e.sound)).toEqual([null, null, null, null]);
    expect(run(s0, { type: "setSound", keys: [all[0]], value: true })).toBe(s0);
  });
});

describe("setSettings and rename", () => {
  it("changes the settings given, within bounds", () => {
    const s0 = editorOf("a");
    const s = run(s0, { type: "setSettings", patch: { photo_s: 2.5, transition: "cut", trail: false } });
    expect(s.doc.settings).toEqual({ photo_s: 2.5, transition: "cut", auto_motion: true, video_sound: true, trail: false });
    expect(s.doc.entries).toBe(s0.doc.entries);
    expect(run(s0, { type: "setSettings", patch: { photo_s: 0.4 } })).toBe(s0);
    expect(run(s0, { type: "setSettings", patch: { photo_s: 601 } })).toBe(s0);
    expect(run(s0, { type: "setSettings", patch: { transition: "wipe" as "cut" } })).toBe(s0);
    expect(run(s0, { type: "setSettings", patch: { auto_motion: "yes" as unknown as boolean } })).toBe(s0);
    expect(run(s0, { type: "setSettings", patch: { auto_motion: true, video_sound: true } })).toBe(s0);
    expect(run(s0, { type: "setSettings", patch: {} })).toBe(s0);
  });

  it("typing the name with a coalesce string is one undo step", () => {
    const s0 = editorOf("a");
    const typed = run(
      s0,
      { type: "rename", name: "S", coalesce: "name" },
      { type: "rename", name: "Su", coalesce: "name" },
      { type: "rename", name: "Sun", coalesce: "name" },
    );
    expect(typed.doc.name).toBe("Sun");
    expect(typed.past).toHaveLength(1);
    expect(run(typed, { type: "undo" }).doc.name).toBe("Summer");
    // Without one, each change is a step.
    const steps = run(s0, { type: "rename", name: "S" }, { type: "rename", name: "Su" });
    expect(steps.past).toHaveLength(2);
    // The same name is no edit.
    expect(run(s0, { type: "rename", name: "Summer", coalesce: "name" })).toBe(s0);
  });

  it("another edit or a selection ends the coalescing", () => {
    const s0 = editorOf("ab");
    const s = run(
      s0,
      { type: "rename", name: "A", coalesce: "name" },
      { type: "select", key: keyOf(s0, "b"), mode: "only" },
      { type: "rename", name: "AB", coalesce: "name" },
      { type: "setSettings", patch: { trail: false } },
      { type: "rename", name: "ABC", coalesce: "name" },
    );
    expect(s.past.map((d) => d.name)).toEqual(["Summer", "A", "AB", "AB"]);
  });

  it("settings typed with a coalesce string are one step, as the name", () => {
    const s = run(
      editorOf("a"),
      { type: "setSettings", patch: { photo_s: 1 }, coalesce: "photo_s" },
      { type: "setSettings", patch: { photo_s: 12 }, coalesce: "photo_s" },
    );
    expect(s.past).toHaveLength(1);
    expect(s.doc.settings.photo_s).toBe(12);
  });
});

describe("undo and redo", () => {
  it("go back and forth through the edits, and a new edit forgets redo", () => {
    const s0 = selecting(editorOf("abc"), "a");
    const s1 = run(s0, { type: "move", delta: 1 }, { type: "rename", name: "X" });
    expect(order(s1)).toBe("bac");
    const u2 = run(s1, { type: "undo" }, { type: "undo" });
    expect(u2.doc).toBe(s0.doc);
    expect(canUndo(u2)).toBe(false);
    expect(canRedo(u2)).toBe(true);
    const r1 = run(u2, { type: "redo" });
    expect(order(r1)).toBe("bac");
    expect(r1.doc.name).toBe("Summer");
    expect(run(r1, { type: "redo" }).doc).toBe(s1.doc);
    const edited = run(r1, { type: "rename", name: "Y" });
    expect(canRedo(edited)).toBe(false);
    expect(run(edited, { type: "redo" })).toBe(edited);
  });

  it("does nothing at either end", () => {
    const s0 = editorOf("ab");
    expect(run(s0, { type: "undo" })).toBe(s0);
    expect(run(s0, { type: "redo" })).toBe(s0);
  });

  it("keeps the selected entries that are still there, in strip order", () => {
    const s0 = selecting(editorOf("abcd"), "bd");
    const s1 = run(s0, { type: "move", delta: -1 }); // b d a c
    const u = run(s1, { type: "undo" });
    expect(order(u)).toBe("abcd");
    expect(u.selected).toEqual([keyOf(s0, "b"), keyOf(s0, "d")]);
    expect(u.active).toBe(keyOf(s0, "b"));
  });

  it("puts the focus where the active entry was when undo takes it away", () => {
    const s0 = selecting(editorOf("abcd"), "b");
    const added = run(s0, { type: "add", items: [item("x")], placement: "after-selection" }); // a b x c d
    const u = run(added, { type: "undo" });
    expect(order(u)).toBe("abcd");
    // x was at position 2: c is there now.
    expect(activeEntry(u)?.media_id).toBe("c");
    expect(selection(u)).toBe("c");
    const redone = run(u, { type: "redo" });
    expect(order(redone)).toBe("abxcd");
    expect(activeEntry(redone)?.media_id).toBe("c");
  });

  it("remembers MAX_UNDO edits, forgetting the oldest", () => {
    let s = editorOf("a");
    for (let i = 1; i <= MAX_UNDO + 5; i++) s = run(s, { type: "rename", name: `N${i}` });
    expect(s.past).toHaveLength(MAX_UNDO);
    expect(s.past[0].name).toBe("N5");
    for (let i = 0; i < MAX_UNDO; i++) s = run(s, { type: "undo" });
    expect(s.doc.name).toBe("N5");
    expect(canUndo(s)).toBe(false);
    expect(s.future).toHaveLength(MAX_UNDO);
  });
});

describe("dropMedia", () => {
  it("takes the items' entries out of the doc and the history, and is no undo step", () => {
    const s0 = selecting(editorOf("abcdd"), "c");
    const s1 = run(s0, { type: "rename", name: "X" }, { type: "move", delta: -1 }); // a c b d d
    const s2 = run(s1, { type: "undo" }); // a b c d d, name X
    const s = run(s2, { type: "dropMedia", mediaIds: ["d"] });
    expect(order(s)).toBe("abc");
    expect(s.doc.name).toBe("X");
    expect(s.past.map((d) => d.entries.map((e) => e.media_id).join(""))).toEqual(["abc"]);
    expect(s.past[0].name).toBe("Summer");
    expect(s.future.map((d) => d.entries.map((e) => e.media_id).join(""))).toEqual(["acb"]);
    expect(s.past).toHaveLength(s2.past.length);
    expect(order(run(s, { type: "redo" }))).toBe("acb");
  });

  it("drops a step of the history that no longer changes anything", () => {
    const s0 = selecting(editorOf("abc"), "b");
    const removed = run(s0, { type: "remove" }); // a c; past: a b c
    const s = run(removed, { type: "dropMedia", mediaIds: ["b"] });
    expect(order(s)).toBe("ac");
    expect(canUndo(s)).toBe(false);

    const undone = run(removed, { type: "undo" }); // a b c; future: a c
    const t = run(undone, { type: "dropMedia", mediaIds: ["b"] });
    expect(order(t)).toBe("ac");
    expect(canRedo(t)).toBe(false);
  });

  it("moves the focus off an entry that went", () => {
    const s0 = selecting(editorOf("abcd"), "b");
    const s = run(s0, { type: "dropMedia", mediaIds: ["b"] });
    expect(activeEntry(s)?.media_id).toBe("c");
    expect(selection(s)).toBe("c");
    const keep = run(selecting(editorOf("abc"), "ac"), { type: "dropMedia", mediaIds: ["c"] });
    expect(selection(keep)).toBe("a");
    expect(activeEntry(keep)?.media_id).toBe("a");
    const last = run(selecting(editorOf("ab"), "b"), { type: "dropMedia", mediaIds: ["b"] });
    expect(activeEntry(last)?.media_id).toBe("a");
    const empty = run(editorOf("a"), { type: "dropMedia", mediaIds: ["a"] });
    expect(empty.active).toBeNull();
    expect(empty.selected).toEqual([]);
  });

  it("changes nothing for items not in the show", () => {
    const s0 = editorOf("ab");
    expect(run(s0, { type: "dropMedia", mediaIds: ["z"] })).toBe(s0);
    expect(run(s0, { type: "dropMedia", mediaIds: [] })).toBe(s0);
  });
});

describe("setTiles", () => {
  it("gives the items new tile URLs in the doc and the history, saving nothing", () => {
    const s0 = selecting(editorOf("abc"), "c");
    const s1 = run(s0, { type: "move", delta: -1 }); // a c b
    const tile = { url: "https://t/b2", width: 480, height: 320 };
    const s = run(s1, { type: "setTiles", tiles: { b: tile, z: null } });
    expect(s.doc.entries[2].item.tile).toEqual(tile);
    expect(s.past[0].entries[1].item.tile).toEqual(tile);
    // An entry both docs share is still one object.
    expect(s.past[0].entries[1]).toBe(s.doc.entries[2]);
    expect(s.doc.entries[0]).toBe(s1.doc.entries[0]);
    expect(sameContent(s.doc, s1.doc)).toBe(true);
    expect(s.past).toHaveLength(1);
    expect(run(s, { type: "setTiles", tiles: { b: { ...tile } } })).toBe(s);
    expect(run(s, { type: "setTiles", tiles: {} })).toBe(s);
  });
});

describe("reset", () => {
  it("starts again from the slideshow loaded again, with keys that are new", () => {
    const s0 = run(editorOf("ab"), { type: "rename", name: "X" });
    const s = run(s0, { type: "reset", show: show([entry(item("c")), entry(item("d"))], { name: "Loaded" }) });
    expect(order(s)).toBe("cd");
    expect(s.doc.name).toBe("Loaded");
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.doc.entries.map((e) => e.key)).toEqual(["e2", "e3"]);
    expect(s.active).toBe("e2");
    expect(s.selected).toEqual(["e2"]);
    expect(s.nextKey).toBe(4);
  });
});

describe("toSaveInput", () => {
  it("sends every entry's stored fields in order, the settings and the name trimmed", () => {
    const flat: FlatKeyframe[] = [
      { t: 0, x: 0.5, y: 0.5, zoom: 1 },
      { t: 1, x: 0.4, y: 0.6, zoom: 2 },
    ];
    const sh = show(
      [
        entry(item("p"), { duration_s: 3, motion: flat }),
        entry(item("v", { type: "video" }), { clip_start_s: 1, clip_end_s: 2, sound: true }),
        entry(item("q", { type: "photo_360" })),
      ],
      { name: "  Trip  ", photo_s: 4, transition: "cut", auto_motion: false, video_sound: false, trail: true },
    );
    expect(toSaveInput(initialEditor(sh).doc, 7)).toEqual({
      version: 7,
      name: "Trip",
      photo_s: 4,
      transition: "cut",
      auto_motion: false,
      video_sound: false,
      trail: true,
      entries: [
        { media_id: "p", duration_s: 3, clip_start_s: null, clip_end_s: null, sound: null, motion: flat },
        { media_id: "v", duration_s: null, clip_start_s: 1, clip_end_s: 2, sound: true, motion: null },
        { media_id: "q", duration_s: null, clip_start_s: null, clip_end_s: null, sound: null, motion: null },
      ],
    });
  });

  it("never sends a field the item's kind does not take", () => {
    const s = initialEditor(show([entry(item("p")), entry(item("v", { type: "video_360" }))]));
    const wrong = {
      ...s.doc,
      entries: [
        { ...s.doc.entries[0], clip_start_s: 1, clip_end_s: 2, sound: true },
        { ...s.doc.entries[1], duration_s: 4 },
      ],
    };
    const body = toSaveInput(wrong, 1);
    expect(body.entries[0]).toMatchObject({ clip_start_s: null, clip_end_s: null, sound: null });
    expect(body.entries[1]).toMatchObject({ duration_s: null });
  });
});

describe("toPlayerEntries", () => {
  it("gives the player each entry's item and settings in order", () => {
    const v = item("v", { type: "video" });
    const s = initialEditor(show([entry(item("p"), { duration_s: 2 }), entry(v, { clip_end_s: 3, sound: false })]));
    expect(toPlayerEntries(s.doc)).toEqual([
      { item: item("p"), duration_s: 2, clip_start_s: null, clip_end_s: null, sound: null, motion: null },
      { item: v, duration_s: null, clip_start_s: null, clip_end_s: 3, sound: false, motion: null },
    ]);
    expect(toPlayerEntries(s.doc)[1].item).toBe(s.doc.entries[1].item);
  });
});

describe("lengths", () => {
  const settings = { photo_s: 5 };
  function e(type: MediaType, length: number | null, fields: Partial<EditorEntry> = {}) {
    return { item: item("x", { type, length }), duration_s: null, clip_start_s: null, clip_end_s: null, ...fields };
  }

  it.each([
    ["a photo, the show's time", e("photo", null), 5],
    ["a photo, its own", e("photo_360", null, { duration_s: 2.5 }), 2.5],
    ["a whole video of known length", e("video", 12), 12],
    ["a whole video of unknown length", e("video", null), null],
    ["a clip", e("video", 12, { clip_start_s: 2, clip_end_s: 5 }), 3],
    ["a clip from the start", e("video_360", 12, { clip_end_s: 4 }), 4],
    ["a clip to the end", e("video", 12, { clip_start_s: 10 }), 2],
    ["a clip to the end of unknown length", e("video", null, { clip_start_s: 10 }), null],
    ["a clip of unknown length", e("video", null, { clip_start_s: 1, clip_end_s: 3 }), 2],
    ["a clip cut at the length", e("video", 4, { clip_start_s: 2, clip_end_s: 9 }), 2],
    ["a clip past the length", e("video", 4, { clip_start_s: 6, clip_end_s: 9 }), 0],
  ])("entrySeconds: %s", (_name, entryFields, want) => {
    expect(entrySeconds(entryFields, settings)).toBe(want);
  });

  it("showSeconds adds the known ones and counts the videos left out", () => {
    const s = initialEditor(
      show(
        [
          entry(item("p")),
          entry(item("q"), { duration_s: 1.5 }),
          entry(item("v", { type: "video", length: 10 }), { clip_start_s: 4 }),
          entry(item("w", { type: "video" })),
          entry(item("w", { type: "video" }), { clip_end_s: 2 }),
        ],
        { photo_s: 3 },
      ),
    );
    expect(showSeconds(s.doc)).toEqual({ seconds: 3 + 1.5 + 6 + 2, unknown: 1 });
    expect(showSeconds(editorOf("").doc)).toEqual({ seconds: 0, unknown: 0 });
  });

  it.each([
    [0, "0 s"],
    [5, "5 s"],
    [2.5, "2.5 s"],
    [2.25, "2.3 s"],
    [0.04, "0 s"],
    [59.9, "59.9 s"],
    [59.96, "1:00"],
    [65, "1:05"],
    [65.4, "1:05"],
    [600, "10:00"],
    [3599.6, "1:00:00"],
    [3723, "1:02:03"],
    [36000, "10:00:00"],
    [-3, "0 s"],
    [Number.NaN, "0 s"],
    [Infinity, "0 s"],
  ])("formatSeconds(%s) is %s", (s, want) => {
    expect(formatSeconds(s)).toBe(want);
  });

  it.each([
    ["", null],
    ["   ", null],
    ["5", 5],
    [" 5 ", 5],
    ["2.5", 2.5],
    ["2,5", 2.5],
    [".5", 0.5],
    ["5.", 5],
    ["5 s", 5],
    ["5s", 5],
    ["5 S", 5],
    ["0", 0],
    ["1:05", 65],
    ["1:5", 65],
    ["90:00", 5400],
    ["1:05.5", 65.5],
    ["1:02:03", 3723],
    ["1:02:03,5", 3723.5],
    ["-5", "invalid"],
    ["abc", "invalid"],
    ["5 min", "invalid"],
    ["1e3", "invalid"],
    ["1:60", "invalid"],
    ["1:60:00", "invalid"],
    ["1::05", "invalid"],
    ["5.5.5", "invalid"],
    ["Infinity", "invalid"],
  ])("parseSeconds(%j) is %j", (text, want) => {
    expect(parseSeconds(text)).toBe(want);
  });

  it("parsePhotoDuration takes 0.5 to 600 seconds and an empty field, and says why not", () => {
    expect(parsePhotoDuration("")).toEqual({ value: null });
    expect(parsePhotoDuration("0.5")).toEqual({ value: 0.5 });
    expect(parsePhotoDuration("10:00")).toEqual({ value: 600 });
    expect(parsePhotoDuration("0.4")).toEqual({ problem: "A photo stays 0.5 to 600 seconds." });
    expect(parsePhotoDuration("600.1")).toEqual({ problem: "A photo stays 0.5 to 600 seconds." });
    expect(parsePhotoDuration("soon")).toEqual({ problem: "Enter a number of seconds, such as 5 or 2.5." });
  });
});

describe("clips", () => {
  it.each([
    [null, null, null],
    [0, null, null],
    [null, MIN_CLIP_S, null],
    [null, 2, null],
    [1, 1.5, null],
    [0, MAX_CLIP_S, null],
    [-0.1, null, "The clip's start must be within the video."],
    [MAX_CLIP_S + 1, null, "The clip's start must be within the video."],
    [Number.NaN, null, "The clip's start must be within the video."],
    [null, 0, "The clip's end must be within the video."],
    [null, MAX_CLIP_S + 0.5, "The clip's end must be within the video."],
    [null, Infinity, "The clip's end must be within the video."],
    [1, 1.49, "A clip is at least 0.5 seconds long."],
    [3, 2, "A clip is at least 0.5 seconds long."],
    [1.8, 2.3, "A clip is at least 0.5 seconds long."],
    // Without a start the clip starts at 0, as the server and the player count it.
    [null, 0.1, "A clip is at least 0.5 seconds long."],
    [null, 0.49, "A clip is at least 0.5 seconds long."],
    [0, 0.49, "A clip is at least 0.5 seconds long."],
  ])("clipProblem(%s, %s)", (start, end, want) => {
    expect(clipProblem(start, end)).toBe(want);
  });

  it("earliestClipEnd and latestClipStart always leave a clip the server takes", () => {
    for (let i = 0; i <= 50_000; i++) {
      const t = i / 10;
      const end = earliestClipEnd(t);
      expect(end - t).toBeGreaterThanOrEqual(MIN_CLIP_S);
      expect(end - t).toBeLessThan(MIN_CLIP_S + 1e-9);
      const start = latestClipStart(t + 1);
      expect(t + 1 - start).toBeGreaterThanOrEqual(MIN_CLIP_S);
      expect(t + 1 - start).toBeLessThan(MIN_CLIP_S + 1e-9);
    }
    expect(earliestClipEnd(1.8)).toBeGreaterThan(2.3);
    expect(latestClipStart(0.2)).toBe(0);
  });

  it("measures an end without a start from 0, as earliestClipEnd and latestClipStart do", () => {
    // The earliest end of a clip from the video's start is one clipProblem takes without a start too.
    expect(earliestClipEnd(0)).toBe(MIN_CLIP_S);
    expect(clipProblem(null, earliestClipEnd(0))).toBeNull();
    // An end that leaves no room after 0 has no start to give: latestClipStart says 0, and the
    // clip from 0 is refused with or without that start.
    for (const end of [0.1, 0.3, 0.49]) {
      expect(latestClipStart(end)).toBe(0);
      expect(clipProblem(latestClipStart(end), end)).toBe("A clip is at least 0.5 seconds long.");
      expect(clipProblem(null, end)).toBe("A clip is at least 0.5 seconds long.");
    }
    // From MIN_CLIP_S on, the latest start of every end is one clipProblem takes, as is no start.
    for (let i = 0; i <= 1000; i++) {
      const end = MIN_CLIP_S + i / 100;
      expect(clipProblem(latestClipStart(end), end)).toBeNull();
      expect(clipProblem(null, end)).toBeNull();
    }
  });
});

describe("nameProblem", () => {
  it("takes 1 to 200 characters after trimming", () => {
    expect(nameProblem("A")).toBeNull();
    expect(nameProblem("  A  ")).toBeNull();
    expect(nameProblem("x".repeat(MAX_NAME_CHARS))).toBeNull();
    // Characters, not UTF-16 units.
    expect(nameProblem("🌄".repeat(MAX_NAME_CHARS))).toBeNull();
    expect(nameProblem("")).toBe("A slideshow needs a name.");
    expect(nameProblem("   ")).toBe("A slideshow needs a name.");
    expect(nameProblem("x".repeat(MAX_NAME_CHARS + 1))).toBe("A slideshow's name is at most 200 characters.");
  });
});

describe("comparing docs", () => {
  const sphere: SphereKeyframe[] = [{ t: 0, yaw: 1, pitch: 0, fov: 75 }];

  it("sameContent: what would be saved, keys and items aside", () => {
    const sh = show([entry(item("w", { type: "video_360" }), { motion: sphere }), entry(item("p"))]);
    const a = initialEditor(sh);
    const b = run(a, { type: "reset", show: structuredClone(sh) });
    expect(b.doc.entries[0].key).not.toBe(a.doc.entries[0].key);
    expect(sameContent(a.doc, b.doc)).toBe(true);
    expect(sameContent(a.doc, { ...a.doc, name: " Summer " })).toBe(true);
    expect(sameContent(a.doc, { ...a.doc, name: "Winter" })).toBe(false);
    expect(sameContent(a.doc, run(a, { type: "setSettings", patch: { trail: false } }).doc)).toBe(false);
    expect(sameContent(a.doc, run(a, { type: "setSound", keys: [a.doc.entries[0].key], value: true }).doc)).toBe(false);
    expect(sameContent(a.doc, run(a, { type: "remove" }).doc)).toBe(false);
    const turned = { ...a.doc, entries: [{ ...a.doc.entries[0], motion: [{ ...sphere[0], yaw: 2 }] }, a.doc.entries[1]] };
    expect(sameContent(a.doc, turned)).toBe(false);
    const still = { ...a.doc, entries: [{ ...a.doc.entries[0], motion: null }, a.doc.entries[1]] };
    expect(sameContent(a.doc, still)).toBe(false);
    const reordered = run(selecting(a, "p"), { type: "move", delta: -1 });
    expect(sameContent(a.doc, reordered.doc)).toBe(false);
    expect(sameContent(a.doc, run(reordered, { type: "undo" }).doc)).toBe(true);
  });

  it("withoutMedia keeps the other entries' objects, and the doc when nothing goes", () => {
    const s = editorOf("abca");
    const d = withoutMedia(s.doc, ["a"]);
    expect(d.entries.map((e) => e.media_id)).toEqual(["b", "c"]);
    expect(d.entries[0]).toBe(s.doc.entries[1]);
    expect(withoutMedia(s.doc, ["z"])).toBe(s.doc);
    expect(withoutMedia(s.doc, [])).toBe(s.doc);
  });

  it("droppedMediaIds: the items sent and not stored, once each, only when the save dropped some", () => {
    const sent = editorOf("abcb").doc;
    const stored = show([entry(item("a")), entry(item("c"))]);
    expect(droppedMediaIds(sent, { ...stored, dropped: 2 })).toEqual(["b"]);
    expect(droppedMediaIds(sent, { ...stored, dropped: 0 })).toEqual([]);
    expect(droppedMediaIds(sent, stored)).toEqual([]);
  });
});

describe("pathProblem", () => {
  const flat = (t: number, x = 0.5, y = 0.5, zoom = 1): FlatKeyframe => ({ t, x, y, zoom });
  const sphere = (t: number, yaw = 0, pitch = 0, fov = 75): SphereKeyframe => ({ t, yaw, pitch, fov });
  const ONE = "A camera path has at least one keyframe.";
  const KINDS = "A camera path's keyframes are all of one kind, with four numbers each.";
  const OTHER = "This camera path is for another kind of item.";
  const TIMES = "A camera path's times run forward, from 0.";
  const PHOTO = "A photo's camera path runs from 0 to 1.";
  const BOUNDS = "A keyframe's view is out of bounds.";
  const bad = (motion: unknown) => motion as CameraPath;

  it("takes no path, and every path the server takes", () => {
    expect(pathProblem("photo", null)).toBeNull();
    expect(pathProblem("photo", [flat(0), flat(1, 1, 0, 16)])).toBeNull();
    expect(pathProblem("video", [flat(0), flat(86_400, 0, 1, 1)])).toBeNull();
    expect(pathProblem("photo_360", [sphere(0, -4 * Math.PI, -Math.PI / 2, MIN_PATH_FOV), sphere(1)])).toBeNull();
    expect(pathProblem("video_360", [sphere(0, 4 * Math.PI, Math.PI / 2, MAX_PATH_FOV), sphere(12.5)])).toBeNull();
    // One keyframe is a path; the whole range of keyframes too.
    expect(pathProblem("photo", [flat(0.3)])).toBeNull();
    const full = Array.from({ length: MAX_KEYFRAMES }, (_, i) => sphere(i));
    expect(pathProblem("video_360", full)).toBeNull();
  });

  it("refuses an empty path, a path that is no array, and one past MAX_KEYFRAMES", () => {
    expect(pathProblem("photo", [])).toBe(ONE);
    expect(pathProblem("photo", bad({ t: 0, x: 0.5, y: 0.5, zoom: 1 }))).toBe(ONE);
    const over = Array.from({ length: MAX_KEYFRAMES + 1 }, (_, i) => sphere(i));
    expect(pathProblem("video_360", over)).toBe(`A camera path holds at most ${MAX_KEYFRAMES} keyframes.`);
  });

  it("refuses keyframes that are not four numbers of one kind", () => {
    expect(pathProblem("photo", bad([{ t: 0, x: 0.5, y: 0.5 }]))).toBe(KINDS);
    expect(pathProblem("photo", bad([{ t: 0, x: 0.5, y: 0.5, zoom: 1, yaw: 0 }]))).toBe(KINDS);
    expect(pathProblem("photo", bad([{ t: 0, x: 0.5, y: 0.5, scale: 1 }]))).toBe(KINDS);
    expect(pathProblem("photo", bad([{ t: 0, x: "0.5", y: 0.5, zoom: 1 }]))).toBe(KINDS);
    expect(pathProblem("photo", bad([{ t: 0, x: NaN, y: 0.5, zoom: 1 }]))).toBe(KINDS);
    expect(pathProblem("photo", bad([{ t: 0, x: Infinity, y: 0.5, zoom: 1 }]))).toBe(KINDS);
    expect(pathProblem("photo", bad([null]))).toBe(KINDS);
    expect(pathProblem("photo", bad([[0, 0.5, 0.5, 1]]))).toBe(KINDS);
    // An object of another prototype is not what JSON makes.
    class Keyframe {
      constructor(
        public t: number,
        public x: number,
        public y: number,
        public zoom: number,
      ) {}
    }
    expect(pathProblem("photo", bad([new Keyframe(0, 0.5, 0.5, 1)]))).toBe(KINDS);
    // A path of two kinds, and a later keyframe that lacks a number.
    expect(pathProblem("photo", bad([flat(0), sphere(1)]))).toBe(KINDS);
    expect(pathProblem("photo", bad([flat(0), { t: 1, x: 0.5, y: 0.5 }]))).toBe(KINDS);
    // A hole, which JSON sends as null: every and map would pass over it.
    const holed: unknown[] = [flat(0)];
    holed[2] = flat(1);
    expect(pathProblem("photo", bad(holed))).toBe(KINDS);
    const trailing: unknown[] = [flat(0), flat(1)];
    trailing.length = 3;
    expect(pathProblem("photo", bad(trailing))).toBe(KINDS);
    // A keyframe with no prototype is a plain object.
    const bare = Object.assign(Object.create(null) as object, flat(0));
    expect(pathProblem("photo", bad([bare]))).toBeNull();
  });

  it("refuses a path of the other kind than the item", () => {
    expect(pathProblem("photo", [sphere(0)])).toBe(OTHER);
    expect(pathProblem("video", [sphere(0)])).toBe(OTHER);
    expect(pathProblem("photo_360", [flat(0)])).toBe(OTHER);
    expect(pathProblem("video_360", [flat(0)])).toBe(OTHER);
  });

  it("refuses times that do not run forward from 0 within a day", () => {
    expect(pathProblem("video", [flat(-0.001)])).toBe(TIMES);
    expect(pathProblem("video", [flat(86_400.001)])).toBe(TIMES);
    expect(pathProblem("video", [flat(1), flat(1)])).toBe(TIMES);
    expect(pathProblem("video", [flat(2), flat(1)])).toBe(TIMES);
    expect(pathProblem("video_360", [sphere(0), sphere(3), sphere(2)])).toBe(TIMES);
  });

  it("refuses a photo's time past 1, on flat and 360° photos alike, but not a video's", () => {
    expect(pathProblem("photo", [flat(0), flat(1.0001)])).toBe(PHOTO);
    expect(pathProblem("photo_360", [sphere(1.5)])).toBe(PHOTO);
    expect(pathProblem("video", [flat(1.5)])).toBeNull();
    expect(pathProblem("video_360", [sphere(1.5)])).toBeNull();
  });

  // Each bound of each number, just inside (taken) and just outside (refused), on the second of
  // two keyframes, so a check that reads only the first fails.
  it.each([
    { name: "x below 0", type: "photo", inside: flat(1, 0), outside: flat(1, -0.0001) },
    { name: "x above 1", type: "photo", inside: flat(1, 1), outside: flat(1, 1.0001) },
    { name: "y below 0", type: "video", inside: flat(1, 0.5, 0), outside: flat(1, 0.5, -0.0001) },
    { name: "y above 1", type: "video", inside: flat(1, 0.5, 1), outside: flat(1, 0.5, 1.0001) },
    { name: "zoom below 1", type: "photo", inside: flat(1, 0.5, 0.5, 1), outside: flat(1, 0.5, 0.5, 0.999) },
    { name: "zoom above 16", type: "photo", inside: flat(1, 0.5, 0.5, 16), outside: flat(1, 0.5, 0.5, 16.001) },
    { name: "yaw below -4π", type: "photo_360", inside: sphere(1, -4 * Math.PI), outside: sphere(1, -4 * Math.PI - 0.001) },
    { name: "yaw above 4π", type: "video_360", inside: sphere(1, 4 * Math.PI), outside: sphere(1, 4 * Math.PI + 0.001) },
    { name: "pitch below -π/2", type: "photo_360", inside: sphere(1, 0, -Math.PI / 2), outside: sphere(1, 0, -Math.PI / 2 - 0.001) },
    { name: "pitch above π/2", type: "video_360", inside: sphere(1, 0, Math.PI / 2), outside: sphere(1, 0, Math.PI / 2 + 0.001) },
    { name: "fov below 30", type: "photo_360", inside: sphere(1, 0, 0, MIN_PATH_FOV), outside: sphere(1, 0, 0, MIN_PATH_FOV - 0.01) },
    { name: "fov above 110", type: "video_360", inside: sphere(1, 0, 0, MAX_PATH_FOV), outside: sphere(1, 0, 0, MAX_PATH_FOV + 0.01) },
  ] as const)("refuses $name, and takes the bound itself", ({ type, inside, outside }) => {
    const first = "yaw" in inside ? sphere(0) : flat(0);
    expect(pathProblem(type, bad([first, inside]))).toBeNull();
    expect(pathProblem(type, bad([first, outside]))).toBe(BOUNDS);
  });

  // Not quite the server's order (it checks the item last), which only changes the reason given
  // for a path that breaks two rules: each pair of neighbours here gives the earlier one's.
  it("checks in one order: the count, the kinds, the item, the times, a photo's end, the bounds", () => {
    // Too many, and one of them not a keyframe: the count first.
    const over: unknown[] = Array.from({ length: MAX_KEYFRAMES + 1 }, (_, i) => sphere(i));
    over[3] = { t: 3 };
    expect(pathProblem("video_360", bad(over))).toBe(`A camera path holds at most ${MAX_KEYFRAMES} keyframes.`);
    // Of two kinds, the first of them not the item's: the kinds first.
    expect(pathProblem("photo_360", bad([flat(0), sphere(1)]))).toBe(KINDS);
    // The other kind and out of order: the kind first.
    expect(pathProblem("photo", [sphere(0.5), sphere(0.2)])).toBe(OTHER);
    // Out of order, and past a photo's end: the times first.
    expect(pathProblem("photo", [flat(3), flat(2)])).toBe(TIMES);
    // Out of bounds and out of order: the times first.
    expect(pathProblem("photo", [flat(0.5, 2), flat(0.2)])).toBe(TIMES);
    // Past a photo's end and out of bounds: the end first.
    expect(pathProblem("photo", [flat(2, 2)])).toBe(PHOTO);
  });
});

describe("setMotion", () => {
  // Frozen, as a stored path is shared by duplicated entries and by the undo steps: a write to one
  // throws, so no test passes by changing a path in place.
  function frozenPath<K extends object>(keyframes: K[]): K[] {
    keyframes.forEach((k) => Object.freeze(k));
    return Object.freeze(keyframes) as K[];
  }
  const flatPath = frozenPath<FlatKeyframe>([
    { t: 0, x: 0.5, y: 0.5, zoom: 1 },
    { t: 1, x: 0.3, y: 0.4, zoom: 2 },
  ]);
  const spherePath = frozenPath<SphereKeyframe>([
    { t: 0, yaw: 0.2, pitch: 0, fov: 75 },
    { t: 4, yaw: 1, pitch: 0.1, fov: 60 },
  ]);
  const mixedShow = () =>
    initialEditor(
      show([
        entry(item("p")),
        entry(item("v", { type: "video", length: 20 })),
        entry(item("q", { type: "photo_360" })),
        entry(item("w", { type: "video_360", length: 20 })),
      ]),
    );

  it("stores the path itself on the entry, as one undo step that undo and redo take back and forth", () => {
    const s0 = mixedShow();
    const key = keyOf(s0, "p");
    const s1 = run(s0, { type: "setMotion", key, motion: flatPath });
    expect(s1.doc.entries[0].motion).toBe(flatPath);
    expect(s1.past).toHaveLength(1);
    expect(s1.doc.entries.slice(1).map((e) => e.motion)).toEqual([null, null, null]);
    const u = run(s1, { type: "undo" });
    expect(u.doc).toBe(s0.doc);
    expect(run(u, { type: "redo" }).doc.entries[0].motion).toBe(flatPath);
    // Back to the default motion is a step of its own.
    const cleared = run(s1, { type: "setMotion", key, motion: null });
    expect(cleared.doc.entries[0].motion).toBeNull();
    expect(cleared.past).toHaveLength(2);
  });

  it("is never coalesced with the edit before it", () => {
    const s0 = mixedShow();
    const key = keyOf(s0, "p");
    const typed = run(s0, { type: "rename", name: "Sum", coalesce: "name" });
    const s1 = run(typed, { type: "setMotion", key, motion: flatPath }, { type: "rename", name: "Summ", coalesce: "name" });
    expect(s1.past).toHaveLength(3);
    const second: FlatKeyframe[] = [flatPath[0], { ...flatPath[1], x: 0.2 }];
    const s2 = run(s1, { type: "setMotion", key, motion: second });
    expect(s2.past).toHaveLength(4);
  });

  it("makes two stores in a row two undo steps, taken back one at a time", () => {
    const s0 = mixedShow();
    const key = keyOf(s0, "p");
    const second = frozenPath<FlatKeyframe>([flatPath[0], { ...flatPath[1], x: 0.2 }]);
    const s2 = run(s0, { type: "setMotion", key, motion: flatPath }, { type: "setMotion", key, motion: second });
    expect(s2.past).toHaveLength(2);
    expect(s2.doc.entries[0].motion).toBe(second);
    const once = run(s2, { type: "undo" });
    expect(once.doc.entries[0].motion).toBe(flatPath);
    const twice = run(once, { type: "undo" });
    expect(twice.doc).toBe(s0.doc);
    expect(run(twice, { type: "redo" }).doc.entries[0].motion).toBe(flatPath);
    expect(run(twice, { type: "redo" }, { type: "redo" }).doc.entries[0].motion).toBe(second);
  });

  it("takes a path of each kind on its own kind of item", () => {
    const s0 = mixedShow();
    const v = run(s0, { type: "setMotion", key: keyOf(s0, "v"), motion: [flatPath[0], { ...flatPath[1], t: 12 }] });
    expect(v.doc.entries[1].motion).toHaveLength(2);
    const q = run(s0, { type: "setMotion", key: keyOf(s0, "q"), motion: [spherePath[0], { ...spherePath[1], t: 1 }] });
    expect(q.doc.entries[2].motion).toHaveLength(2);
    const w = run(s0, { type: "setMotion", key: keyOf(s0, "w"), motion: spherePath });
    expect(w.doc.entries[3].motion).toBe(spherePath);
  });

  it("changes nothing for a path the server would refuse, or the same path by value", () => {
    const s0 = mixedShow();
    const p = keyOf(s0, "p");
    const w = keyOf(s0, "w");
    const refused: CameraPath[] = [
      [],
      spherePath, // the other kind
      [flatPath[0], { ...flatPath[1], t: 1.5 }], // a photo's time past 1
      [flatPath[1], flatPath[0]], // backwards
      Array.from({ length: MAX_KEYFRAMES + 1 }, (_, i) => ({ t: i / (MAX_KEYFRAMES + 1), x: 0.5, y: 0.5, zoom: 1 })),
      [{ t: 0, x: 0.5, y: 0.5, zoom: 1, extra: 1 } as unknown as FlatKeyframe],
    ];
    for (const motion of refused) expect(run(s0, { type: "setMotion", key: p, motion })).toBe(s0);
    expect(run(s0, { type: "setMotion", key: w, motion: flatPath })).toBe(s0);
    // null on an entry without a path, and a key no entry has.
    expect(run(s0, { type: "setMotion", key: p, motion: null })).toBe(s0);
    expect(run(s0, { type: "setMotion", key: "no such key", motion: flatPath })).toBe(s0);
    // The same path again, as a copy.
    const s1 = run(s0, { type: "setMotion", key: p, motion: flatPath });
    expect(run(s1, { type: "setMotion", key: p, motion: flatPath.map((k) => ({ ...k })) })).toBe(s1);
  });

  it("changes one of two duplicated entries with Update's path, and leaves the other and the undone doc as they were", () => {
    const s0 = selecting(mixedShow(), "p");
    const withPath = run(s0, { type: "setMotion", key: keyOf(s0, "p"), motion: flatPath });
    const dup = run(withPath, { type: "duplicate" });
    const [first, copy] = dup.doc.entries.filter((e) => e.media_id === "p");
    // The copy shares the path, as a duplicate does; the path is frozen, so Update cannot write
    // into it.
    expect(copy.motion).toBe(first.motion);
    expect(Object.isFrozen(flatPath) && Object.isFrozen(flatPath[1])).toBe(true);
    const updated = withKeyframeView(copy.motion!, 1, { kind: "flat", view: { x: 0.7, y: 0.6, zoom: 3 } })!;
    const s1 = run(dup, { type: "setMotion", key: copy.key, motion: updated });
    expect(s1.past).toHaveLength(dup.past.length + 1);
    const [firstAfter, copyAfter] = s1.doc.entries.filter((e) => e.media_id === "p");
    expect(copyAfter.motion).toEqual([flatPath[0], { t: 1, x: 0.7, y: 0.6, zoom: 3 }]);
    expect(firstAfter.motion).toBe(flatPath);
    expect(flatPath[1]).toEqual({ t: 1, x: 0.3, y: 0.4, zoom: 2 });
    const undone = run(s1, { type: "undo" });
    expect(undone.doc).toBe(dup.doc);
    expect(undone.doc.entries.filter((e) => e.media_id === "p").map((e) => e.motion)).toEqual([flatPath, flatPath]);
  });

  it("leaves what is saved and compared to the path: toSaveInput sends it, sameContent sees it", () => {
    const s0 = mixedShow();
    const s1 = run(s0, { type: "setMotion", key: keyOf(s0, "p"), motion: flatPath });
    expect(toSaveInput(s1.doc, 4).entries[0].motion).toBe(flatPath);
    expect(sameContent(s0.doc, s1.doc)).toBe(false);
    const moved: FlatKeyframe[] = [flatPath[0], { ...flatPath[1], zoom: 2.5 }];
    const s2 = run(s1, { type: "setMotion", key: keyOf(s0, "p"), motion: moved });
    expect(sameContent(s1.doc, s2.doc)).toBe(false);
  });
});
