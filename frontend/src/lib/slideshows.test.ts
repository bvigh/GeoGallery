import { describe, expect, it } from "vitest";
import { ApiError } from "@/api/client";
import type { SavedSlideshow, SlideshowSummary } from "@/types";
import {
  createSlideshowError,
  deleteSlideshowConfirmMessage,
  deleteSlideshowError,
  entriesLabel,
  formatLength,
  leaveConfirmMessage,
  madeSlideshowMessage,
  madeTripSlideshowMessage,
  makingTripSlideshowMessage,
  playerEntries,
  playerSettings,
  removeMemberConfirmMessage,
  SLIDESHOW_SOURCE_GONE,
  slideshowFacts,
  slideshowsButtonLabel,
  tripSlideshowError,
  tripSlideshowName,
  tripSlideshowRefusal,
} from "./slideshows";

const summary = (fields: Partial<SlideshowSummary> = {}): SlideshowSummary => ({
  id: "s1",
  album_id: "a1",
  name: "Summer",
  owner_id: "u-me",
  owner_name: "Me",
  is_author: true,
  can_delete: true,
  entry_count: 12,
  length_s: 270,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...fields,
});

describe("formatLength", () => {
  it.each([
    [0, "0 s"],
    [0.4, "under 1 s"],
    [5, "5 s"],
    [45.4, "45 s"],
    [270, "4 min 30 s"],
    [3900, "1 h 5 min"],
    [-3, "0 s"],
  ])("%s s reads %s", (seconds, text) => {
    expect(formatLength(seconds)).toBe(text);
  });
});

describe("the list's words", () => {
  it("counts entries", () => {
    expect(entriesLabel(1)).toBe("1 entry");
    expect(entriesLabel(0)).toBe("0 entries");
    expect(entriesLabel(1000)).toBe("1,000 entries");
  });

  it("says whose a slideshow is, its entries and its length", () => {
    expect(slideshowFacts(summary())).toBe("Yours · 12 entries · 4 min 30 s");
    expect(slideshowFacts(summary({ is_author: false, owner_name: "Bob" }))).toBe("by Bob · 12 entries · 4 min 30 s");
    expect(slideshowFacts(summary({ is_author: false, owner_name: null }))).toBe(
      "by another member · 12 entries · 4 min 30 s",
    );
  });

  it("says when a slideshow is empty or its length is not known", () => {
    expect(slideshowFacts(summary({ entry_count: 0, length_s: 0 }))).toBe("Yours · No entries");
    expect(slideshowFacts(summary({ entry_count: 2, length_s: 0 }))).toBe("Yours · 2 entries · length not known yet");
  });

  it("labels the album card's button, 0 when an older backend sends no count", () => {
    expect(slideshowsButtonLabel(2)).toBe("Slideshows (2)");
    expect(slideshowsButtonLabel(0)).toBe("Slideshows (0)");
    expect(slideshowsButtonLabel(undefined)).toBe("Slideshows (0)");
  });
});

describe("the confirmations", () => {
  it.each([
    [23, 2, 'Leave "X"? Your 23 items and 2 slideshows will be removed from the album, and you will lose access to it.'],
    [1, 1, 'Leave "X"? Your 1 item and 1 slideshow will be removed from the album, and you will lose access to it.'],
    [1000, 0, 'Leave "X"? Your 1,000 items will be removed from the album, and you will lose access to it.'],
    [0, 3, 'Leave "X"? Your 3 slideshows will be removed from the album, and you will lose access to it.'],
    [0, 0, 'Leave "X"? You will lose access to its items.'],
    [null, null, 'Leave "X"? Your items and slideshows will be removed from the album, and you will lose access to it.'],
    [5, null, 'Leave "X"? Your 5 items and slideshows will be removed from the album, and you will lose access to it.'],
    [null, 0, 'Leave "X"? Your items will be removed from the album, and you will lose access to it.'],
  ])("asks before leaving with %s items and %s slideshows", (items, slideshows, text) => {
    expect(leaveConfirmMessage("X", items, slideshows)).toBe(text);
  });

  it.each([
    [23, 2, 'Remove Bob from "X"? Bob\'s 23 items and 2 slideshows leave the album, and Bob loses access to it.'],
    [0, 1, 'Remove Bob from "X"? Bob\'s 1 slideshow leaves the album, and Bob loses access to it.'],
    [1, 0, 'Remove Bob from "X"? Bob\'s 1 item leaves the album, and Bob loses access to it.'],
    [1, 1, 'Remove Bob from "X"? Bob\'s 1 item and 1 slideshow leave the album, and Bob loses access to it.'],
    [0, 0, 'Remove Bob from "X"? Bob loses access to it.'],
    [null, null, 'Remove Bob from "X"? Bob\'s items and slideshows leave the album, and Bob loses access to it.'],
  ])("asks before removing a member with %s items and %s slideshows", (items, slideshows, text) => {
    expect(removeMemberConfirmMessage("Bob", "X", items, slideshows)).toBe(text);
  });

  it("names whose slideshow is deleted", () => {
    expect(deleteSlideshowConfirmMessage(summary())).toBe('Delete the slideshow "Summer"? Its items stay in the album.');
    expect(deleteSlideshowConfirmMessage(summary({ is_author: false, owner_name: "Bob" }))).toBe(
      'Delete Bob\'s slideshow "Summer"? Its items stay in the album.',
    );
    expect(deleteSlideshowConfirmMessage(summary({ is_author: false, owner_name: null }))).toBe(
      'Delete another member\'s slideshow "Summer"? Its items stay in the album.',
    );
  });
});

describe("the refusals", () => {
  it("shows a 400's and a 409's reason as it is", () => {
    const reason = "This selection has 1,450 items. A slideshow holds at most 1,000.";
    expect(createSlideshowError(new ApiError("POST failed: 409", 409, reason))).toBe(reason);
    expect(createSlideshowError(new ApiError("POST failed: 400", 400, "bad from_date"))).toBe("bad from_date");
  });

  it("says the album or the trip is gone on a 404, and something general otherwise", () => {
    expect(createSlideshowError(new ApiError("POST failed: 404", 404))).toBe(SLIDESHOW_SOURCE_GONE);
    expect(createSlideshowError(new ApiError("POST failed: 409", 409))).toBe("Could not make the slideshow.");
    expect(createSlideshowError(new ApiError("POST failed: 500", 500))).toBe("Could not make the slideshow.");
    expect(createSlideshowError(new Error("offline"))).toBe("Could not make the slideshow.");
  });

  it("says who may delete a slideshow on a 403", () => {
    expect(deleteSlideshowError("Summer", new ApiError("DELETE failed: 403", 403))).toBe(
      'Could not delete "Summer": only its author or the album\'s owner can delete it.',
    );
    expect(deleteSlideshowError("Summer", new Error("offline"))).toBe('Could not delete "Summer".');
  });
});

describe("a slideshow made from a trip", () => {
  it("names the trip and the album while it is made, and where to find it after", () => {
    expect(makingTripSlideshowMessage("Iceland", "Family")).toBe('Making a slideshow of "Iceland" in "Family"…');
    expect(madeTripSlideshowMessage("Iceland", "Family")).toBe(
      'Made the slideshow "Iceland" in "Family". Find it under the album\'s Slideshows on the Albums page.',
    );
  });

  it("says where a slideshow made after its list was closed is", () => {
    expect(madeSlideshowMessage("Summer", "Family")).toBe(
      'Made the slideshow "Summer" in "Family". Find it under the album\'s Slideshows.',
    );
  });

  it("says nothing was made when the trip could not be added", () => {
    expect(tripSlideshowError("Iceland", "Family", "add", new ApiError("POST failed: 404", 404))).toBe(
      'Could not add "Iceland" to "Family", so no slideshow was made: the album or the trip is no longer available.',
    );
    expect(tripSlideshowError("Iceland", "Family", "add", new ApiError("POST failed: 500", 500))).toBe(
      'Could not add "Iceland" to "Family", so no slideshow was made.',
    );
  });

  it("says the items are in the album when the slideshow was refused, with a 400's or a 409's reason as it is", () => {
    const reason = "This selection has 1,450 items. A slideshow holds at most 1,000.";
    expect(tripSlideshowError("Iceland", "Family", "make", new ApiError("POST failed: 409", 409, reason))).toBe(
      `"Iceland" is in "Family", but the slideshow was not made: ${reason}`,
    );
    expect(tripSlideshowError("Iceland", "Family", "make", new ApiError("POST failed: 400", 400, "bad name"))).toBe(
      '"Iceland" is in "Family", but the slideshow was not made: bad name',
    );
    expect(tripSlideshowError("Iceland", "Family", "make", new ApiError("POST failed: 404", 404))).toBe(
      '"Iceland" is in "Family", but the slideshow was not made: the album or the trip is no longer available.',
    );
    expect(tripSlideshowError("Iceland", "Family", "make", new ApiError("POST failed: 409", 409))).toBe(
      '"Iceland" is in "Family", but the slideshow was not made.',
    );
    expect(tripSlideshowError("Iceland", "Family", "make", new Error("offline"))).toBe(
      '"Iceland" is in "Family", but the slideshow was not made.',
    );
  });
});

describe("a trip's slideshow before anything is asked", () => {
  it("refuses a trip without items, and one with more than a slideshow holds, naming the trip", () => {
    expect(tripSlideshowRefusal("Iceland", 0)).toBe('"Iceland" has no items to show in a slideshow.');
    expect(tripSlideshowRefusal("Iceland", 1450)).toBe('"Iceland" has 1,450 items. A slideshow holds at most 1,000.');
    expect(tripSlideshowRefusal("Iceland", 1001)).toBe('"Iceland" has 1,001 items. A slideshow holds at most 1,000.');
  });

  it("lets one through from a single item to as many as a slideshow holds", () => {
    expect(tripSlideshowRefusal("Iceland", 1)).toBeNull();
    expect(tripSlideshowRefusal("Iceland", 1000)).toBeNull();
  });

  it("names the slideshow after the trip, trimmed", () => {
    expect(tripSlideshowName("Iceland 2024", "Family")).toBe("Iceland 2024");
    expect(tripSlideshowName("  Iceland 2024 \n", "Family")).toBe("Iceland 2024");
  });

  it("cuts a long name to 200 characters, counted in code points as the server counts them", () => {
    expect(tripSlideshowName("a".repeat(250), "Family")).toBe("a".repeat(200));
    // 200 volcanoes are 400 UTF-16 code units; none is split in half.
    expect(tripSlideshowName("\u{1F30B}".repeat(250), "Family")).toBe("\u{1F30B}".repeat(200));
    expect(tripSlideshowName(`${"a".repeat(200)}b`, "Family")).toBe("a".repeat(200));
    // A cut that ends in spaces is trimmed again, as the server stores the name.
    expect(tripSlideshowName(`${"a".repeat(199)} b`, "Family")).toBe("a".repeat(199));
  });

  it("falls back to the album's name for a trip named with spaces only", () => {
    expect(tripSlideshowName("   ", "Family")).toBe("Family");
    expect(tripSlideshowName("", "Family")).toBe("Family");
  });
});

describe("a stored slideshow in the player", () => {
  const item = {
    id: "m1",
    filename: "a.jpg",
    media_type: "photo" as const,
    lat: 1,
    lng: 2,
    gps_confidence: 0.9,
    taken_at: null,
    owner_id: "u-me",
    owner_name: "Me",
    initial_yaw: null,
    initial_pitch: null,
    initial_fov: null,
    duration_sec: null,
    width_px: 4000,
    height_px: 3000,
  };
  const show: SavedSlideshow = {
    ...summary(),
    album_name: "Family",
    version: 3,
    photo_s: 4,
    transition: "cut",
    auto_motion: false,
    video_sound: false,
    trail: true,
    entries: [
      {
        media_id: "m1",
        duration_s: 7,
        clip_start_s: null,
        clip_end_s: null,
        sound: null,
        motion: [{ t: 0, x: 0.5, y: 0.5, zoom: 1 }],
        item,
      },
    ],
  };

  it("keeps each entry's own settings and its item", () => {
    expect(playerEntries(show)).toEqual([
      {
        item,
        duration_s: 7,
        clip_start_s: null,
        clip_end_s: null,
        sound: null,
        motion: [{ t: 0, x: 0.5, y: 0.5, zoom: 1 }],
      },
    ]);
  });

  it("takes the slideshow's settings", () => {
    expect(playerSettings(show)).toEqual({ photo_s: 4, transition: "cut", auto_motion: false, video_sound: false, trail: true });
  });
});
