import { describe, expect, it } from "vitest";
import { clipProblem } from "@/lib/slideshowEdit";
import {
  clipFieldText,
  clipFromField,
  clipTime,
  clipWithEnd,
  clipWithStart,
  playedClip,
  roundTenth,
  setEndAt,
  setStartAt,
  tidyClip,
  videoLength,
} from "./clip";

const whole = { start: null, end: null };

describe("videoLength", () => {
  it("prefers what the browser read from the file", () => {
    expect(videoLength(12.5, 10)).toBe(12.5);
  });

  it("falls back to the server's measurement", () => {
    expect(videoLength(null, 10)).toBe(10);
    expect(videoLength(Number.NaN, 10)).toBe(10);
    expect(videoLength(Infinity, 10)).toBe(10);
    expect(videoLength(0, 10)).toBe(10);
  });

  it("is null when neither is known", () => {
    expect(videoLength(null, null)).toBeNull();
    expect(videoLength(null, 0)).toBeNull();
  });
});

describe("playedClip", () => {
  it("plays the whole video without a clip", () => {
    expect(playedClip(whole, 20)).toEqual({ start: 0, end: 20 });
    expect(playedClip(whole, null)).toEqual({ start: 0, end: null });
  });

  it("cuts an end past the video's length to it", () => {
    expect(playedClip({ start: 2, end: 30 }, 20)).toEqual({ start: 2, end: 20 });
    expect(playedClip({ start: 2, end: 30 }, null)).toEqual({ start: 2, end: 30 });
  });
});

describe("tidyClip", () => {
  it("stores a start at 0 and an end at the video's end as open", () => {
    expect(tidyClip(0, 20, 20)).toEqual(whole);
    expect(tidyClip(0, 25, 20)).toEqual(whole);
    expect(tidyClip(1, 19, 20)).toEqual({ start: 1, end: 19 });
  });

  it("keeps an end while the video's length is not known", () => {
    expect(tidyClip(null, 19, null)).toEqual({ start: null, end: 19 });
  });

  it("stores an end within a twentieth of a second of the video's end as open", () => {
    // A length with hundredths: its tenth rounds down, a twentieth or less before it.
    expect(tidyClip(null, 12.3, 12.345)).toEqual(whole);
    expect(tidyClip(2, 12.3, 12.345)).toEqual({ start: 2, end: null });
    // The most a tenth rounds down.
    expect(tidyClip(null, roundTenth(12.3499), 12.3499)).toEqual(whole);
    // Half a tenth before the end, though floating point makes 20 − 19.95 0.0500…07.
    expect(tidyClip(null, 19.95, 20)).toEqual(whole);
    // Further from the end, the end stays.
    expect(tidyClip(null, 12.2, 12.345)).toEqual({ start: null, end: 12.2 });
    expect(tidyClip(null, 19.9, 20)).toEqual({ start: null, end: 19.9 });
    expect(tidyClip(null, 19.94, 20)).toEqual({ start: null, end: 19.94 });
  });

  it("never moves a start near the video's end", () => {
    expect(tidyClip(19.97, null, 20)).toEqual({ start: 19.97, end: null });
    expect(tidyClip(12.3, null, 12.345)).toEqual({ start: 12.3, end: null });
  });

  it("stores no end for a handle at the far right of any length, which lands on its tenth", () => {
    for (let i = 5; i <= 6000; i++) {
      const length = i / 100;
      expect(tidyClip(null, roundTenth(length), length).end).toBeNull();
    }
  });
});

describe("clipWithStart", () => {
  it("moves the start", () => {
    expect(clipWithStart(3, { start: null, end: 10 }, 20)).toEqual({ start: 3, end: 10 });
  });

  it("holds the start half a second before the end", () => {
    const clip = clipWithStart(9.9, { start: null, end: 10 }, 20);
    expect(clip?.end).toBe(10);
    expect(clip!.start!).toBeCloseTo(9.5, 9);
    expect(clipProblem(clip!.start, clip!.end)).toBeNull();
  });

  it("holds the start before the video's end when the clip runs to it", () => {
    const clip = clipWithStart(25, whole, 20);
    expect(clip!.start!).toBeCloseTo(19.5, 9);
    expect(clip!.end).toBeNull();
  });

  it("stores a start dragged to 0 or before as none", () => {
    expect(clipWithStart(-3, { start: 4, end: 10 }, 20)).toEqual({ start: null, end: 10 });
  });

  it("gives every start the server takes, whatever floating point does", () => {
    for (let i = 0; i < 2000; i++) {
      const end = 0.5 + i * 0.1;
      const clip = clipWithStart(end, { start: null, end }, null);
      expect(clip).not.toBeNull();
      expect(clipProblem(clip!.start, clip!.end)).toBeNull();
    }
  });

  it("is null when the end leaves no room", () => {
    expect(clipWithStart(1, { start: null, end: 0.3 }, 20)).toBeNull();
  });
});

describe("clipWithEnd", () => {
  it("moves the end", () => {
    expect(clipWithEnd(8, { start: 2, end: null }, 20)).toEqual({ start: 2, end: 8 });
  });

  it("holds the end half a second after the start", () => {
    const clip = clipWithEnd(1.9, { start: 1.8, end: null }, 20);
    expect(clip!.end! - clip!.start!).toBeGreaterThanOrEqual(0.5);
    expect(clipProblem(clip!.start, clip!.end)).toBeNull();
  });

  it("stores an end dragged to the video's end or past it as none", () => {
    expect(clipWithEnd(20, { start: 2, end: 10 }, 20)).toEqual({ start: 2, end: null });
    expect(clipWithEnd(40, { start: 2, end: 10 }, 20)).toEqual({ start: 2, end: null });
  });

  it("keeps an end while the length is not known", () => {
    expect(clipWithEnd(40, whole, null)).toEqual({ start: null, end: 40 });
  });

  it("is null when the start leaves no room before the video's end", () => {
    expect(clipWithEnd(20, { start: 19.8, end: null }, 20)).toBeNull();
  });

  it("stores an end rounded to the tenth below the video's end as none", () => {
    // 12.345 rounds to 12.3, which is short of the end by less than a twentieth.
    expect(clipWithEnd(12.3, { start: 2, end: 10 }, 12.345)).toEqual({ start: 2, end: null });
    expect(clipWithEnd(12.2, { start: 2, end: 10 }, 12.345)).toEqual({ start: 2, end: 12.2 });
  });

  it("holds an end without a start half a second after 0", () => {
    const clip = clipWithEnd(0.2, whole, 20);
    expect(clip).toEqual({ start: null, end: 0.5 });
    expect(clipProblem(clip!.start, clip!.end)).toBeNull();
  });

  it("gives a video too short for a clip from 0 none", () => {
    expect(clipWithEnd(0.2, whole, 0.4)).toBeNull();
  });
});

describe("setStartAt and setEndAt", () => {
  it("set the clip's ends at the playhead", () => {
    expect(setStartAt(4, { start: null, end: 10 }, 20)).toEqual({ start: 4, end: 10 });
    expect(setEndAt(12, { start: 4, end: null }, 20)).toEqual({ start: 4, end: 12 });
  });

  it("let the other end go when the playhead is past it", () => {
    expect(setStartAt(12, { start: 2, end: 10 }, 20)).toEqual({ start: 12, end: null });
    expect(setEndAt(3, { start: 6, end: 15 }, 20)).toEqual({ start: null, end: 3 });
  });

  it("let the other end go when it is less than half a second away", () => {
    expect(setStartAt(9.8, { start: 2, end: 10 }, 20)).toEqual({ start: 9.8, end: null });
  });
});

describe("clipTime", () => {
  it("shows tenths", () => {
    expect(clipTime(0)).toBe("0:00.0");
    expect(clipTime(65.34)).toBe("1:05.3");
    expect(clipTime(3723.4)).toBe("1:02:03.4");
    expect(clipTime(59.96)).toBe("1:00.0");
  });

  it("reads nothing as 0", () => {
    expect(clipTime(-2)).toBe("0:00.0");
    expect(clipTime(Number.NaN)).toBe("0:00.0");
  });
});

describe("clipFieldText and roundTenth", () => {
  it("give one decimal at most", () => {
    expect(clipFieldText(null)).toBe("");
    expect(clipFieldText(12.34)).toBe("12.3");
    expect(clipFieldText(65)).toBe("65");
    expect(roundTenth(9.4999)).toBe(9.5);
  });
});

describe("clipFromField", () => {
  it("reads seconds and clock times", () => {
    expect(clipFromField("start", "2.5", whole, 20)).toEqual({ clip: { start: 2.5, end: null } });
    expect(clipFromField("end", "0:12", { start: 2.5, end: null }, 20)).toEqual({ clip: { start: 2.5, end: 12 } });
  });

  it("opens an end that is emptied", () => {
    expect(clipFromField("start", "", { start: 3, end: 9 }, 20)).toEqual({ clip: { start: null, end: 9 } });
    expect(clipFromField("end", " ", { start: 3, end: 9 }, 20)).toEqual({ clip: { start: 3, end: null } });
  });

  it("stores an end typed at the video's end as none", () => {
    expect(clipFromField("end", "20", { start: 3, end: 9 }, 20)).toEqual({ clip: { start: 3, end: null } });
  });

  it("stores an end typed within a twentieth of a second of the video's end as none", () => {
    // The End field's placeholder for a video of 12.345 s is "12.3".
    expect(clipFromField("end", clipFieldText(12.345), { start: 3, end: 9 }, 12.345)).toEqual({ clip: { start: 3, end: null } });
    expect(clipFromField("end", "12.2", { start: 3, end: 9 }, 12.345)).toEqual({ clip: { start: 3, end: 12.2 } });
  });

  it("refuses to open the start of a clip whose end is too early for one from 0", () => {
    // A stored end that leaves no room after 0 (from a client before the server refused it).
    expect(clipFromField("start", "", { start: 0.1, end: 0.4 }, 20)).toEqual({ problem: "A clip is at least 0.5 seconds long." });
  });

  it("takes a typed half second, which floating point makes 0.4999…", () => {
    const result = clipFromField("end", "2.3", { start: 1.8, end: null }, 20);
    expect("clip" in result).toBe(true);
    if ("clip" in result) expect(clipProblem(result.clip.start, result.clip.end)).toBeNull();
    const back = clipFromField("start", "1.8", { start: null, end: 2.3 }, 20);
    expect("clip" in back).toBe(true);
    if ("clip" in back) expect(clipProblem(back.clip.start, back.clip.end)).toBeNull();
  });

  it("says why it refuses a time", () => {
    expect(clipFromField("start", "abc", whole, 20)).toEqual({ problem: "Enter a time in seconds, such as 12.5 or 1:05." });
    expect(clipFromField("start", "-2", whole, 20)).toEqual({ problem: "Enter a time in seconds, such as 12.5 or 1:05." });
    expect(clipFromField("start", "25", whole, 20)).toEqual({ problem: "The video is only 0:20.0 long." });
    expect(clipFromField("end", "25", whole, 20)).toEqual({ problem: "The video is only 0:20.0 long." });
    expect(clipFromField("start", "9.8", { start: null, end: 10 }, 20)).toEqual({
      problem: "The start must be at least 0.5 s before the end (0:10.0).",
    });
    expect(clipFromField("end", "4.2", { start: 4, end: null }, 20)).toEqual({
      problem: "The end must be at least 0.5 s after the start (0:04.0).",
    });
    expect(clipFromField("end", "0.2", whole, 20)).toEqual({
      problem: "The end must be at least 0.5 s after the start (0:00.0).",
    });
  });

  it("takes any end while the video's length is not known", () => {
    expect(clipFromField("end", "100", whole, null)).toEqual({ clip: { start: null, end: 100 } });
    expect(clipFromField("start", "99", { start: null, end: 100 }, null)).toEqual({ clip: { start: 99, end: 100 } });
  });

  it("refuses what the server refuses", () => {
    expect(clipFromField("end", "100000", whole, null)).toEqual({ problem: "The clip's end must be within the video." });
  });
});
