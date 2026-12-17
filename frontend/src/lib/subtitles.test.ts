import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { api } from "@/api/client";
import {
  buttonLabel,
  choiceNotice,
  chooseSubtitles,
  cuesLabel,
  cycleSubtitles,
  guessLanguage,
  languageName,
  languageOptions,
  nextLanguage,
  pickLanguage,
  subtitlesChanged,
  useSubtitles,
} from "@/lib/subtitles";
import type { SubtitleTrack } from "@/types";

vi.mock("@/api/client", () => ({ api: { listSubtitles: vi.fn() } }));

const listSubtitles = api.listSubtitles as unknown as Mock;

const track = (language: string): SubtitleTrack => ({ language, cues: 2, updated_at: "2026-12-17T08:00:00Z" });
const tracks = (...languages: string[]) => languages.map(track);

describe("languageName", () => {
  it.each([
    ["hu", "Hungarian"],
    ["pt-BR", "Portuguese (Brazil)"],
    ["zh-Hant", "Chinese (Traditional)"],
    // Chrome has no name for this one.
    ["bo", "Tibetan"],
  ])("names the offered %s without the browser's help", (tag, name) => {
    vi.spyOn(Intl, "DisplayNames").mockImplementation(() => {
      throw new Error("not asked");
    });
    expect(languageName(tag)).toBe(name);
    vi.restoreAllMocks();
  });

  it("asks the browser for another one, and keeps a tag nothing has a name for", () => {
    expect(languageName("fr-CA")).toBe("French (Canada)");
    expect(languageName("qaa")).toBe("qaa");
    expect(languageName("not a tag")).toBe("not a tag");
  });
});

describe("languageOptions", () => {
  it("puts the browser's own languages first, in its order and once each", () => {
    const { own } = languageOptions(["en-US", "en", "pt-BR", "zh-TW", "hu"]);
    expect(own).toEqual([
      { tag: "en", name: "English" },
      { tag: "pt-BR", name: "Portuguese (Brazil)" },
      { tag: "zh-Hant", name: "Chinese (Traditional)" },
      { tag: "hu", name: "Hungarian" },
    ]);
  });

  it("lists every other one by name, each with a name and a tag browsers and the server write alike", () => {
    const { own, others } = languageOptions(["en-US"]);
    expect(others.map((o) => o.tag)).not.toContain("en");
    const names = others.map((o) => o.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en")));
    expect(names.slice(0, 3)).toEqual(["Abkhazian", "Afar", "Afrikaans"]);

    const all = [...own, ...others];
    expect(new Set(all.map((o) => o.tag)).size).toBe(all.length);
    expect(new Set(all.map((o) => o.name)).size).toBe(all.length);
    for (const { tag, name } of all) {
      expect(Intl.getCanonicalLocales(tag)).toEqual([tag]);
      expect(name).not.toBe(tag);
    }
  });

  it("skips what is no language it offers", () => {
    expect(languageOptions(["undefined", "", "x-klingon", "tlh"]).own).toEqual([]);
  });
});

describe("guessLanguage", () => {
  it.each([
    ["clip.en.srt", "en"],
    ["P1033627.hu.srt", "hu"],
    ["My.Holiday.2024.de.vtt", "de"],
    ["clip.pt-BR.srt", "pt-BR"],
    ["clip.pt_br.srt", "pt-BR"],
    ["clip.en-US.srt", "en"],
    ["clip.eng.srt", "en"],
    ["clip.EN.SRT", "en"],
    ["clip.zh-TW.srt", "zh-Hant"],
    ["clip.zh-Hans.srt", "zh-Hans"],
    ["clip.es-419.srt", "es-419"],
    ["clip.en.forced.srt", "en"],
    ["clip.en.sdh.cc.srt", "en"],
  ])("reads %s as %s", (name, language) => {
    expect(guessLanguage(name)).toBe(language);
  });

  it.each(["clip.srt", "en.srt", "clip.final.srt", "clip.2024.srt", "clip.qq.srt", "clip.hungarian.srt", "forced.srt", ""])(
    "reads none in %j",
    (name) => {
      expect(guessLanguage(name)).toBeNull();
    }
  );
});

describe("the words", () => {
  it("counts a track's subtitles", () => {
    expect(cuesLabel(1)).toBe("1 subtitle");
    expect(cuesLabel(2)).toBe("2 subtitles");
    expect(cuesLabel(1500)).toBe(`${new Intl.NumberFormat().format(1500)} subtitles`);
  });

  it("says what the subtitles were changed to", () => {
    expect(choiceNotice("hu")).toBe("Subtitles: Hungarian");
    expect(choiceNotice(null)).toBe("Subtitles off");
  });

  it("labels a captions button by what is on", () => {
    expect(buttonLabel({ tracks: tracks("en"), language: "en" })).toBe("Subtitles: English");
    expect(buttonLabel({ tracks: tracks("en"), language: null })).toBe("Subtitles: off");
    expect(buttonLabel({ tracks: [], language: null })).toBe("No subtitles");
  });
});

describe("pickLanguage", () => {
  const all = tracks("ar", "en", "hu", "pt-BR");

  it.each([
    ["the first of the browser's languages it has", undefined, ["fr", "hu", "en"], "hu"],
    ["one of them in another region", undefined, ["pt-PT", "en"], "pt-BR"],
    ["one of them without the region", undefined, ["en-GB"], "en"],
    ["the first track without any of them", undefined, ["fr"], "ar"],
    ["the first track of a browser that names none", undefined, [], "ar"],
    ["the viewer's choice before the browser's languages", "ar", ["en"], "ar"],
    ["the viewer's choice in another region", "pt", ["en"], "pt-BR"],
    ["the browser's language when the video lacks the chosen one", "de", ["en"], "en"],
    ["none once the viewer turned them off", null, ["en"], null],
  ])("shows %s", (_what, choice, preferred, want) => {
    expect(pickLanguage(all, choice, preferred)).toBe(want);
  });

  it("takes the exact language before another region's", () => {
    expect(pickLanguage(tracks("pt-BR", "pt"), undefined, ["pt"])).toBe("pt");
    expect(pickLanguage(tracks("zh-Hans", "zh-Hant"), "zh-Hant", [])).toBe("zh-Hant");
  });

  it("shows none on a video without subtitles", () => {
    expect(pickLanguage([], "en", ["en"])).toBeNull();
  });
});

describe("nextLanguage", () => {
  it("goes through every language, then off, then round again", () => {
    const all = tracks("ar", "en");
    expect(nextLanguage(all, "ar")).toBe("en");
    expect(nextLanguage(all, "en")).toBeNull();
    expect(nextLanguage(all, null)).toBe("ar");
  });
});

describe("useSubtitles", () => {
  beforeEach(() => {
    listSubtitles.mockReset().mockResolvedValue(tracks("ar", "en", "hu"));
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-US", "en"]);
  });

  afterEach(() => {
    act(() => chooseSubtitles(undefined));
    vi.restoreAllMocks();
  });

  const render = (mediaId: string | null) =>
    renderHook(({ id }: { id: string | null }) => useSubtitles(id), { initialProps: { id: mediaId } });

  it("loads the video's tracks and shows the viewer's language", async () => {
    const { result } = render("m1");
    expect(result.current).toEqual({ mediaId: "m1", tracks: [], language: null, choice: undefined });
    await waitFor(() => expect(result.current.tracks).toHaveLength(3));
    expect(result.current.language).toBe("en");
    expect(listSubtitles).toHaveBeenCalledExactlyOnceWith("m1", expect.any(AbortSignal));
  });

  it("asks nothing for an item that shows none", () => {
    const { result } = render(null);
    expect(result.current).toEqual({ mediaId: null, tracks: [], language: null, choice: undefined });
    expect(listSubtitles).not.toHaveBeenCalled();
  });

  it("never gives one video the tracks of another, and cancels the request it leaves", async () => {
    const answers: Record<string, (t: SubtitleTrack[]) => void> = {};
    listSubtitles.mockImplementation((id: string) => new Promise((resolve) => (answers[id] = resolve)));
    const { result, rerender } = render("m1");
    rerender({ id: "m2" });
    expect((listSubtitles.mock.calls[0][1] as AbortSignal).aborted).toBe(true);

    await act(async () => answers.m2(tracks("hu")));
    expect(result.current.tracks).toEqual(tracks("hu"));
    await act(async () => answers.m1(tracks("ar")));
    expect(result.current.tracks).toEqual(tracks("hu"));

    // Not for one render either.
    rerender({ id: "m3" });
    expect(result.current).toMatchObject({ mediaId: "m3", tracks: [], language: null });
    rerender({ id: null });
    expect(result.current.tracks).toEqual([]);
  });

  it("plays a video whose tracks cannot be read without them", async () => {
    listSubtitles.mockRejectedValue(new Error("500"));
    const { result } = render("m1");
    await act(async () => {});
    expect(result.current.tracks).toEqual([]);
  });

  it("keeps the viewer's choice for the next video, and for every player on the page", async () => {
    const first = render("m1");
    const second = render("m2");
    await waitFor(() => expect(second.result.current.language).toBe("en"));

    act(() => cycleSubtitles(first.result.current));
    expect(first.result.current).toMatchObject({ language: "hu", choice: "hu" });
    expect(second.result.current.language).toBe("hu");

    act(() => cycleSubtitles(first.result.current));
    expect(second.result.current).toMatchObject({ language: null, choice: null });
    first.rerender({ id: "m3" });
    await waitFor(() => expect(first.result.current.tracks).toHaveLength(3));
    expect(first.result.current.language).toBeNull();
  });

  it("changes nothing on a video without subtitles", async () => {
    listSubtitles.mockResolvedValue([]);
    const { result } = render("m1");
    await act(async () => {});
    act(() => cycleSubtitles(result.current));
    expect(result.current.choice).toBeUndefined();
  });

  it("reads the tracks again once they changed, with the ones it has on screen meanwhile", async () => {
    const { result } = render("m1");
    await waitFor(() => expect(result.current.tracks).toHaveLength(3));

    let answer: (t: SubtitleTrack[]) => void = () => {};
    listSubtitles.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    act(() => subtitlesChanged());
    expect(listSubtitles).toHaveBeenCalledTimes(2);
    expect(result.current.tracks).toHaveLength(3);
    await act(async () => answer(tracks("de")));
    expect(result.current).toMatchObject({ tracks: tracks("de"), language: "de" });
  });
});
