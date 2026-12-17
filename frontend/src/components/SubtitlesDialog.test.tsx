import { useEffect, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { api, ApiError } from "@/api/client";
import { SubtitlesDialog } from "@/components/SubtitlesDialog";
import { keyBelongsToDialog } from "@/lib/dialogKeys";
import { BACK_DEPTH_KEY, useCloseOnBack } from "@/lib/history";
import { chooseSubtitles, MAX_SUBTITLE_BYTES, useSubtitles } from "@/lib/subtitles";
import type { SubtitleTrack } from "@/types";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ApiError: actual.ApiError,
    api: { listSubtitles: vi.fn(), putSubtitles: vi.fn(), deleteSubtitles: vi.fn() },
  };
});

const mockApi = api as unknown as Record<"listSubtitles" | "putSubtitles" | "deleteSubtitles", Mock>;

const track = (language: string, cues = 2): SubtitleTrack => ({ language, cues, updated_at: "2026-12-17T08:00:00Z" });
const file = (name: string, size?: number) => {
  const f = new File(["1\n00:00:01,000 --> 00:00:02,000\nHello\n"], name);
  if (size !== undefined) Object.defineProperty(f, "size", { value: size });
  return f;
};

const clip = { id: "m1", filename: "P1033627.MP4" };

// How many fullscreen views hold a history entry (useCloseOnBack).
const depth = () => ((window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] as number) ?? 0;

// jsdom traverses history in setTimeout(0) steps; this lets every pending step land.
async function settle() {
  await act(async () => {
    for (let round = 0; round < 12; round++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function open(tracks: SubtitleTrack[] = [], item = clip) {
  mockApi.listSubtitles.mockResolvedValue(tracks);
  const onClose = vi.fn();
  const view = render(<SubtitlesDialog open item={item} onClose={onClose} />);
  await screen.findByLabelText("Subtitle file");
  // jsdom's own check of the required fields does not see a file that userEvent picked, and would
  // hold back every submit.
  addButton().closest("form")!.noValidate = true;
  return { ...view, onClose };
}

const dialog = () => screen.getByRole("dialog", { name: "Subtitles" });
const fileField = () => screen.getByLabelText<HTMLInputElement>("Subtitle file");
const languageField = () => screen.getByLabelText<HTMLSelectElement>("Language");
const addButton = () => screen.getByRole("button", { name: /^(Add|Adding|Replace)/ });
const pick = (...args: Parameters<typeof file>) => userEvent.upload(fileField(), file(...args), { applyAccept: false });
const rows = () => screen.queryAllByRole("listitem").map((li) => li.textContent);

// What a player behind the dialog shows.
let player: ReturnType<typeof useSubtitles>;
function Player() {
  player = useSubtitles("m1");
  return null;
}

describe("SubtitlesDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["hu", "en-US"]);
    mockApi.putSubtitles.mockImplementation((_id: string, language: string) => Promise.resolve(track(language, 512)));
    mockApi.deleteSubtitles.mockResolvedValue(undefined);
  });

  // A dialog left open would pop its history entry after the next test began.
  afterEach(async () => {
    cleanup();
    await settle();
    act(() => chooseSubtitles(undefined));
    vi.restoreAllMocks();
  });

  describe("the video's subtitles", () => {
    it("are listed by language, with who sees them", async () => {
      await open([track("en", 1), track("pt-BR", 1500)]);
      expect(within(dialog()).getByText("P1033627.MP4")).toBeInTheDocument();
      expect(dialog()).toHaveAccessibleDescription(/Everyone who can open this video sees them\./);
      expect(rows()).toEqual([
        "English · 1 subtitleDelete",
        `Portuguese (Brazil) · ${new Intl.NumberFormat().format(1500)} subtitlesDelete`,
      ]);
    });

    it("are none yet", async () => {
      await open();
      expect(screen.getByText("This video has no subtitles yet.")).toBeInTheDocument();
    });

    it("say when they cannot be loaded, and load again on request", async () => {
      mockApi.listSubtitles.mockRejectedValueOnce(new ApiError("GET failed: 500", 500));
      render(<SubtitlesDialog open item={clip} onClose={() => {}} />);
      expect(screen.getByText("Loading…")).toBeInTheDocument();
      expect(await screen.findByText("Could not load the subtitles.")).toBeInTheDocument();
      // Adding one now could replace a track the owner cannot see.
      expect(screen.queryByLabelText("Subtitle file")).not.toBeInTheDocument();

      mockApi.listSubtitles.mockResolvedValue([track("en")]);
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByLabelText("Subtitle file");
      expect(rows()).toEqual(["English · 2 subtitlesDelete"]);
      expect(screen.queryByText("Could not load the subtitles.")).not.toBeInTheDocument();
    });

    it("are asked for only while the dialog is open, and the request ends with it", () => {
      mockApi.listSubtitles.mockReturnValue(new Promise(() => {}));
      const { rerender } = render(<SubtitlesDialog open={false} item={clip} onClose={() => {}} />);
      expect(mockApi.listSubtitles).not.toHaveBeenCalled();
      expect(depth()).toBe(0);
      rerender(<SubtitlesDialog open item={clip} onClose={() => {}} />);
      const signal = mockApi.listSubtitles.mock.calls[0][1] as AbortSignal;
      rerender(<SubtitlesDialog open={false} item={clip} onClose={() => {}} />);
      expect(signal.aborted).toBe(true);
    });
  });

  describe("adding a file", () => {
    it("takes the language from its name, sends it, and shows the subtitles at once", async () => {
      await open([track("en")]);
      render(<Player />);
      const input = fileField();
      expect(input).toHaveAttribute("accept", ".srt,.vtt");
      expect(input).toHaveAccessibleDescription("SubRip (.srt) or WebVTT (.vtt), at most 2 MB.");
      await pick("clip.hu.srt");
      expect(languageField()).toHaveValue("hu");

      mockApi.listSubtitles.mockResolvedValue([track("en"), track("hu", 512)]);
      await userEvent.click(screen.getByRole("button", { name: "Add subtitles" }));
      expect(mockApi.putSubtitles).toHaveBeenCalledExactlyOnceWith("m1", "hu", expect.any(File));
      expect((mockApi.putSubtitles.mock.calls[0][2] as File).name).toBe("clip.hu.srt");
      expect(await screen.findByText("Added the Hungarian subtitles: 512 subtitles.")).toBeInTheDocument();
      expect(rows()).toEqual(["English · 2 subtitlesDelete", "Hungarian · 512 subtitlesDelete"]);
      // Ready for the next one.
      expect(input.value).toBe("");
      expect(languageField()).toHaveValue("");
      // The player behind the dialog read its tracks again, with the new one on.
      await waitFor(() => expect(player).toMatchObject({ language: "hu", choice: "hu" }));
    });

    it("shows them to an owner who had turned subtitles off", async () => {
      act(() => chooseSubtitles(null));
      await open();
      render(<Player />);
      mockApi.listSubtitles.mockResolvedValue([track("hu")]);
      await pick("clip.hu.srt");
      await userEvent.click(addButton());
      await waitFor(() => expect(player.language).toBe("hu"));
    });

    it("offers the browser's languages first, then all of them by name", async () => {
      await open();
      const groups = within(languageField()).getAllByRole("group");
      expect(groups.map((g) => g.getAttribute("label"))).toEqual(["Your languages", "All languages"]);
      expect(within(groups[0]).getAllByRole("option").map((o) => o.textContent)).toEqual(["Hungarian", "English"]);
      const all = within(groups[1]).getAllByRole("option").map((o) => o.textContent);
      expect(all.slice(0, 2)).toEqual(["Abkhazian", "Afar"]);
      expect(all).not.toContain("Hungarian");
    });

    it("keeps the language chosen by hand whatever the file's name says", async () => {
      await open();
      await userEvent.selectOptions(languageField(), "de");
      await pick("clip.hu.srt");
      expect(languageField()).toHaveValue("de");
      await userEvent.click(addButton());
      expect(mockApi.putSubtitles).toHaveBeenCalledWith("m1", "de", expect.any(File));
    });

    it("needs a file and a language", async () => {
      await open();
      expect(fileField()).toBeRequired();
      expect(languageField()).toBeRequired();
      await userEvent.selectOptions(languageField(), "hu");
      await userEvent.click(addButton());
      await userEvent.selectOptions(languageField(), "");
      await pick("clip.srt");
      await userEvent.click(addButton());
      expect(mockApi.putSubtitles).not.toHaveBeenCalled();
    });

    it("says that it replaces the track there is in this language", async () => {
      await open([track("en"), track("hu")]);
      expect(screen.queryByText(/^This replaces/)).not.toBeInTheDocument();
      await pick("clip.en.vtt");
      expect(languageField()).toHaveAccessibleDescription("This replaces the video's English subtitles.");
      await userEvent.click(screen.getByRole("button", { name: "Replace subtitles" }));
      expect(await screen.findByText("Replaced the English subtitles: 512 subtitles.")).toBeInTheDocument();
      expect(rows()).toEqual(["English · 512 subtitlesDelete", "Hungarian · 2 subtitlesDelete"]);
    });

    it("suggests the last language for the next video, unless that has it", async () => {
      const first = await open();
      await pick("clip.de.srt");
      await userEvent.click(addButton());
      await screen.findByText(/^Added the German/);
      first.unmount();
      await settle();

      const second = await open([], { id: "m2", filename: "P1033628.MP4" });
      expect(languageField()).toHaveValue("de");
      // Only a suggestion: the next file's name still counts.
      await pick("clip.hu.srt");
      expect(languageField()).toHaveValue("hu");
      second.unmount();
      await settle();

      await open([track("de")], { id: "m3", filename: "P1033629.MP4" });
      expect(languageField()).toHaveValue("");
    });

    it("sends it once, however often the button is pressed", async () => {
      let answer: (t: SubtitleTrack) => void = () => {};
      mockApi.putSubtitles.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      await open();
      await pick("clip.hu.srt");
      await userEvent.click(addButton());
      const button = screen.getByRole("button", { name: "Adding…" });
      // Focusable, so the focus does not fall out of the dialog.
      expect(button).toHaveAttribute("aria-disabled", "true");
      expect(button).toHaveFocus();
      await userEvent.click(button);
      expect(mockApi.putSubtitles).toHaveBeenCalledOnce();
      await act(async () => answer(track("hu")));
      expect(screen.getByRole("button", { name: "Add subtitles" })).not.toHaveAttribute("aria-disabled", "true");
    });

    it("refuses a file over 2 MB without sending it", async () => {
      await open();
      await pick("film.hu.srt", MAX_SUBTITLE_BYTES + 1);
      await userEvent.click(addButton());
      expect(screen.getByRole("alert")).toHaveTextContent("A subtitle file can be at most 2 MB.");
      expect(mockApi.putSubtitles).not.toHaveBeenCalled();
      // Another file takes the message with it.
      await pick("film.hu.srt", MAX_SUBTITLE_BYTES);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      await userEvent.click(addButton());
      expect(mockApi.putSubtitles).toHaveBeenCalledOnce();
    });

    it.each([
      [400, "This file holds no subtitles.", "This file holds no subtitles."],
      [413, "A subtitle file can be at most 2 MB.", "A subtitle file can be at most 2 MB."],
      [400, null, "Could not add the subtitles. Try again."],
      [404, null, "This video is no longer available."],
      [500, null, "Could not add the subtitles. Try again."],
    ])("says why a %i refused it (reason: %j), and keeps what was entered", async (status, reason, message) => {
      mockApi.putSubtitles.mockRejectedValue(new ApiError("PUT failed", status, reason));
      await open();
      const input = fileField();
      await pick("clip.hu.srt");
      await userEvent.click(addButton());
      expect(await screen.findByRole("alert")).toHaveTextContent(message);
      expect(input.files).toHaveLength(1);
      expect(languageField()).toHaveValue("hu");
      expect(screen.getByText("This video has no subtitles yet.")).toBeInTheDocument();
    });

    it("still reaches the player when the dialog closed meanwhile", async () => {
      let answer: (t: SubtitleTrack) => void = () => {};
      mockApi.putSubtitles.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const { unmount } = await open();
      render(<Player />);
      await pick("clip.hu.srt");
      await userEvent.click(addButton());
      unmount();
      mockApi.listSubtitles.mockResolvedValue([track("hu")]);
      await act(async () => answer(track("hu")));
      await waitFor(() => expect(player.language).toBe("hu"));
    });
  });

  describe("deleting a track", () => {
    let confirm: Mock<typeof window.confirm>;
    beforeEach(() => {
      confirm = vi.fn(() => true);
      vi.stubGlobal("confirm", confirm);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("asks first, then takes it off the list and the player", async () => {
      await open([track("en"), track("hu")]);
      render(<Player />);
      await waitFor(() => expect(player.language).toBe("hu"));

      confirm.mockReturnValueOnce(false);
      await userEvent.click(screen.getByRole("button", { name: "Delete Hungarian subtitles" }));
      expect(confirm).toHaveBeenCalledWith('Delete the Hungarian subtitles of "P1033627.MP4"?');
      expect(mockApi.deleteSubtitles).not.toHaveBeenCalled();

      mockApi.listSubtitles.mockResolvedValue([track("en")]);
      await userEvent.click(screen.getByRole("button", { name: "Delete Hungarian subtitles" }));
      expect(mockApi.deleteSubtitles).toHaveBeenCalledExactlyOnceWith("m1", "hu");
      expect(rows()).toEqual(["English · 2 subtitlesDelete"]);
      await waitFor(() => expect(player.language).toBe("en"));
    });

    it("takes one that was already gone off the list", async () => {
      mockApi.deleteSubtitles.mockRejectedValue(new ApiError("DELETE failed: 404", 404));
      await open([track("en")]);
      await userEvent.click(screen.getByRole("button", { name: "Delete English subtitles" }));
      expect(await screen.findByText("This video has no subtitles yet.")).toBeInTheDocument();
    });

    it("keeps it, and says so, when the delete fails", async () => {
      mockApi.deleteSubtitles.mockRejectedValueOnce(new ApiError("DELETE failed: 500", 500));
      await open([track("en")]);
      const button = screen.getByRole("button", { name: "Delete English subtitles" });
      await userEvent.click(button);
      expect(await screen.findByText("Could not delete the English subtitles.")).toBeInTheDocument();
      expect(rows()).toHaveLength(1);
      await userEvent.click(button);
      expect(await screen.findByText("This video has no subtitles yet.")).toBeInTheDocument();
    });

    it.each(["the add", "the delete"])("keeps up with an add and a delete at once, %s answered first", async (first) => {
      let added: (t: SubtitleTrack) => void = () => {};
      let deleted: () => void = () => {};
      mockApi.putSubtitles.mockReturnValue(new Promise((resolve) => (added = resolve)));
      mockApi.deleteSubtitles.mockReturnValue(new Promise<void>((resolve) => (deleted = resolve)));
      await open([track("de"), track("en")]);
      await userEvent.click(screen.getByRole("button", { name: "Delete English subtitles" }));
      await pick("clip.hu.srt");
      await userEvent.click(addButton());
      const answers = [async () => added(track("hu")), async () => deleted()];
      if (first === "the delete") answers.reverse();
      for (const answer of answers) await act(answer);
      expect(rows()).toEqual(["German · 2 subtitlesDelete", "Hungarian · 2 subtitlesDelete"]);
    });

    it("deletes one at a time", async () => {
      mockApi.deleteSubtitles.mockReturnValue(new Promise(() => {}));
      await open([track("en"), track("hu")]);
      await userEvent.click(screen.getByRole("button", { name: "Delete English subtitles" }));
      expect(screen.getByRole("button", { name: "Delete English subtitles" })).toHaveTextContent("Deleting…");
      await userEvent.click(screen.getByRole("button", { name: "Delete Hungarian subtitles" }));
      expect(mockApi.deleteSubtitles).toHaveBeenCalledOnce();
    });
  });

  describe("over a fullscreen view", () => {
    const onViewClose = vi.fn();
    const onViewKey = vi.fn();

    // A gallery's essentials: a history entry of its own, and keys on window that leave a dialog's
    // alone. The dialog opens from a button, after the gallery holds its entry.
    function View() {
      const [editing, setEditing] = useState(false);
      useCloseOnBack(onViewClose);
      useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
          if (!keyBelongsToDialog(e)) onViewKey(e.key);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, []);
      return (
        <>
          <button onClick={() => setEditing(true)}>Edit subtitles</button>
          <SubtitlesDialog open={editing} item={clip} onClose={() => setEditing(false)} />
        </>
      );
    }

    beforeEach(async () => {
      mockApi.listSubtitles.mockResolvedValue([track("en")]);
      render(<View />);
      await settle();
      expect(depth()).toBe(1);
      await userEvent.click(screen.getByRole("button", { name: "Edit subtitles" }));
      await screen.findByLabelText("Subtitle file");
      await settle();
      expect(depth()).toBe(2);
    });

    it("keeps the view's keys off it, and closes alone on Escape", async () => {
      fireEvent.keyDown(document.body, { key: "c" });
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      await settle();
      expect(depth()).toBe(1);
      expect(onViewKey).not.toHaveBeenCalled();
      expect(onViewClose).not.toHaveBeenCalled();
    });

    it("closes alone on the phone's back gesture", async () => {
      window.history.back();
      await settle();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(depth()).toBe(1);
      expect(onViewClose).not.toHaveBeenCalled();
    });
  });

  it("has 44 px controls on touch", async () => {
    await open([track("en")]);
    expect(screen.getByRole("button", { name: "Delete English subtitles" })).toHaveClass("touch:min-h-11", "touch:min-w-11");
    expect(languageField()).toHaveClass("touch:min-h-11");
    expect(fileField()).toHaveClass("touch:file:min-h-11");
  });
});
