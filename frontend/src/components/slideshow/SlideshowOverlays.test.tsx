import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Flash } from "@/components/viewer/usePlaybackFlash";
import { initialShow, LOADING, PRESS_PLAY, type ShowState, type SlideFailure } from "@/lib/slideshow";
import { VIDEO_HELP_URL } from "@/lib/video";
import type { SlideshowItem } from "@/types";
import { makeEntry } from "./slideshowTestUtils";
import { SlideshowOverlays, type SlideshowOverlaysProps } from "./SlideshowOverlays";

// A show of three entries playing its second, with what a test changes.
function showState(over: Partial<ShowState> = {}): ShowState {
  return { ...initialShow(3, 1, false), phase: "running", ...over };
}

const photo = makeEntry("photo").item;
const video = makeEntry("clip", { media_type: "video" }).item;
const sphere = makeEntry("sphere", { media_type: "photo_360" }).item;
const sphereVideo = makeEntry("sphere-clip", { media_type: "video_360" }).item;

function renderOverlays(over: Partial<SlideshowOverlaysProps> = {}) {
  const onPlay = vi.fn();
  const onClose = vi.fn();
  const props: SlideshowOverlaysProps = { state: showState(), item: photo, flash: null, onPlay, onClose, ...over };
  const result = render(<SlideshowOverlays {...props} />);
  return {
    onPlay,
    onClose,
    root: result.container.firstElementChild as HTMLElement,
    update: (next: Partial<SlideshowOverlaysProps>) => result.rerender(<SlideshowOverlays {...props} {...next} />),
  };
}

const failed = (failure: SlideFailure) => showState({ phase: "failed", failure });
const WEBGL_SENTENCE = "This device cannot show 360° views (WebGL unavailable).";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SlideshowOverlays", () => {
  describe("over a running slide", () => {
    it("shows nothing", () => {
      const { root } = renderOverlays();
      expect(root).toBeEmptyDOMElement();
    });

    it("shows nothing while the user has it paused", () => {
      const { root } = renderOverlays({ state: showState({ paused: "user" }) });
      expect(root).toBeEmptyDOMElement();
    });

    it("lies over the whole stage and lets pointers through to it", () => {
      const { root } = renderOverlays();
      expect(root).toHaveClass("absolute", "inset-0", "z-10", "pointer-events-none");
    });
  });

  describe("while a slide loads", () => {
    it("says Loading… as a status", () => {
      renderOverlays({ state: showState({ phase: "loading" }) });
      expect(screen.getByRole("status")).toHaveTextContent(LOADING);
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    });

    it("says it while a running video waits for data too", () => {
      renderOverlays({ state: showState({ buffering: true }), item: video });
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    });

    it("says it while paused on a slide that is still loading", () => {
      renderOverlays({ state: showState({ phase: "loading", paused: "user" }) });
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    });

    it("has the words in the page at once and on screen only after a moment", () => {
      renderOverlays({ state: showState({ phase: "loading" }) });
      // 0.2 s of fading in after 0.4 s, invisible until then: a slide that is ready sooner never
      // flashes it.
      expect(screen.getByRole("status")).toHaveClass("animate-[slideshow-appear_0.2s_0.4s_both]");
    });

    it("turns its spinner only for someone who has not asked for less motion", () => {
      renderOverlays({ state: showState({ phase: "loading" }) });
      const spinner = screen.getByRole("status").querySelector("svg")!;
      expect(spinner).toHaveClass("motion-safe:animate-spin");
      expect(spinner).not.toHaveClass("animate-spin");
      expect(spinner).toHaveAttribute("aria-hidden", "true");
    });

    it("says nothing more once the slide runs", () => {
      const { root, update } = renderOverlays({ state: showState({ phase: "loading" }) });
      update({ state: showState() });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(root).toBeEmptyDOMElement();
    });
  });

  describe("on a slide that cannot be shown", () => {
    it.each<[SlideFailure, SlideshowItem, string]>([
      ["gone", photo, "You no longer have access to this item."],
      ["load", photo, "This photo could not be loaded."],
      ["load", sphere, "This photo could not be loaded."],
      ["load", video, "This video could not be loaded."],
      ["load", sphereVideo, "This video could not be loaded."],
      ["format", photo, "This browser cannot show HEIC photos."],
      ["context-lost", sphere, "The 360° view stopped: the browser lost its graphics context."],
    ])("says why as an alert: %s", (failure, item, sentence) => {
      renderOverlays({ state: failed(failure), item });
      expect(screen.getByRole("alert")).toHaveTextContent(sentence);
      expect(screen.getByRole("alert").textContent).toBe(sentence);
    });

    it("does not tell someone whose view stopped to close and open it: the show moves on", () => {
      renderOverlays({ state: failed("context-lost"), item: sphere });
      expect(screen.getByRole("alert")).not.toHaveTextContent(/close/i);
    });

    it("links to the playback guide for a video the browser cannot decode", () => {
      renderOverlays({ state: failed("decode"), item: video });
      expect(screen.getByRole("alert")).toHaveTextContent("This browser can't decode this video's picture.");
      const link = screen.getByRole("link", { name: "How to enable HEVC playback" });
      expect(link).toHaveAttribute("href", VIDEO_HELP_URL);
      expect(link).toHaveAttribute("target", "_blank");
    });

    it("says that the device has no WebGL", () => {
      renderOverlays({ state: failed("webgl"), item: sphere });
      expect(screen.getByRole("alert")).toHaveTextContent(WEBGL_SENTENCE);
    });

    it("says one thing only", () => {
      for (const failure of ["gone", "load", "format", "decode", "webgl", "context-lost"] as const) {
        renderOverlays({ state: failed(failure), item: video });
        expect(screen.getAllByRole("alert")).toHaveLength(1);
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
        expect(screen.queryByRole("button")).not.toBeInTheDocument();
        cleanup();
      }
    });

    it("keeps the notice while the show is paused on it", () => {
      renderOverlays({ state: showState({ phase: "failed", failure: "gone", paused: "user" }) });
      expect(screen.getByRole("alert")).toHaveTextContent("You no longer have access to this item.");
    });

    it("drops the notice when the next slide loads", () => {
      const { update } = renderOverlays({ state: failed("load") });
      update({ state: showState({ index: 2, seq: 3, phase: "loading" }) });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    });

    it.each<[SlideFailure]>([["decode"], ["webgl"]])(
      "puts the viewers' own notice for %s into the column, not over the whole stage",
      (failure) => {
        const { root } = renderOverlays({ state: failed(failure), item: sphereVideo });
        // The notice's outer box is made to cover a viewer; here what follows it must sit under it.
        const box = screen.getByRole("alert").closest(".absolute");
        expect(box?.parentElement).toHaveClass("[&>div]:static", "[&>div]:p-0");
        expect(box?.parentElement?.parentElement).toBe(root);
      },
    );
  });

  describe("when the browser will not play without a click", () => {
    it("shows a large Play button with the reason under it", () => {
      renderOverlays({ state: showState({ paused: "blocked" }), item: video });
      const play = screen.getByRole("button", { name: "Play" });
      expect(play).toHaveAttribute("type", "button");
      // Well over the 44 px a finger needs.
      expect(play).toHaveClass("h-20", "w-20", "pointer-events-auto");

      const sentence = screen.getByText(PRESS_PLAY);
      expect(sentence).toHaveTextContent("Your browser needs a click before it plays this. Press Play.");
      expect(play.compareDocumentPosition(sentence) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(play).toHaveAccessibleDescription(PRESS_PLAY);
    });

    it("plays on a click", () => {
      const { onPlay, onClose } = renderOverlays({ state: showState({ paused: "blocked" }), item: video });
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
      expect(onPlay).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    });

    it("has no such button for a pause the user or a hidden tab made", () => {
      const { update } = renderOverlays({ state: showState({ paused: "user" }), item: video });
      expect(screen.queryByRole("button")).not.toBeInTheDocument();

      update({ state: showState({ paused: "hidden" }) });
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.queryByText(PRESS_PLAY)).not.toBeInTheDocument();
    });

    it("keeps the button beside Loading… on a slide stepped to meanwhile", () => {
      renderOverlays({ state: showState({ phase: "loading", paused: "blocked" }), item: video });
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
      expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    });

    it("goes once the show plays", () => {
      const { root, update } = renderOverlays({ state: showState({ paused: "blocked" }), item: video });
      update({ state: showState() });
      expect(root).toBeEmptyDOMElement();
    });
  });

  describe("at the end of the show", () => {
    const ended = (over: Partial<ShowState> = {}) => showState({ index: 2, phase: "ended", ...over });

    it("offers Play again and Close", () => {
      renderOverlays({ state: ended() });
      const buttons = screen.getAllByRole("button");
      expect(buttons.map((el) => el.textContent)).toEqual(["Play again", "Close"]);
      for (const el of buttons) expect(el).toHaveAttribute("type", "button");
    });

    it("plays again and closes", () => {
      const { onPlay, onClose } = renderOverlays({ state: ended() });

      fireEvent.click(screen.getByRole("button", { name: "Play again" }));
      expect(onPlay).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onPlay).toHaveBeenCalledTimes(1);
    });

    it("makes both buttons 44 px on a touch screen", () => {
      renderOverlays({ state: ended() });
      for (const el of screen.getAllByRole("button")) expect(el).toHaveClass("touch:min-h-11", "touch:min-w-11");
    });

    it("takes pointers on its card, so a click beside a button is no tap on the picture", () => {
      renderOverlays({ state: ended() });
      const card = screen.getByRole("button", { name: "Close" }).parentElement!;
      expect(card).toHaveClass("pointer-events-auto");
      expect(card).toContainElement(screen.getByRole("button", { name: "Play again" }));
    });

    it("says nothing else after a last slide that was shown", () => {
      renderOverlays({ state: ended() });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it.each<[SlideFailure, SlideshowItem, string]>([
      ["gone", photo, "You no longer have access to this item."],
      ["load", video, "This video could not be loaded."],
      ["decode", video, "This browser can't decode this video's picture."],
      ["webgl", sphere, WEBGL_SENTENCE],
    ])("keeps the notice of a last entry that failed: %s", (failure, item, sentence) => {
      renderOverlays({ state: ended({ failure }), item });
      const notice = screen.getByRole("alert");
      expect(notice).toHaveTextContent(sentence);

      // The card comes after the notice, under it.
      const playAgain = screen.getByRole("button", { name: "Play again" });
      expect(notice.compareDocumentPosition(playAgain) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    });

    it("drops the card and the notice when the show plays again", () => {
      const { update } = renderOverlays({ state: ended({ failure: "load" }) });
      update({ state: showState({ index: 0, seq: 9, phase: "loading" }) });
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("Loading…");
    });
  });

  describe("the flash of a tap or Space", () => {
    const flash = (kind: Flash["kind"], n = 1): Flash => ({ kind, n });

    it.each<[Flash["kind"]]>([["play"], ["pause"]])("shows which it was: %s", (kind) => {
      const { root } = renderOverlays({ flash: flash(kind) });
      const icon = screen.getByTestId("playback-flash");
      expect(icon).toHaveAttribute("data-kind", kind);
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(root).toContainElement(icon);
    });

    it("shows none without one", () => {
      renderOverlays({ flash: null });
      expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
    });

    it("follows the flash it is given", () => {
      const { update } = renderOverlays({ flash: flash("pause", 1) });
      update({ flash: flash("play", 2) });
      expect(screen.getByTestId("playback-flash")).toHaveAttribute("data-kind", "play");

      update({ flash: null });
      expect(screen.queryByTestId("playback-flash")).not.toBeInTheDocument();
    });

    it("shows over whatever else is said", () => {
      renderOverlays({ state: showState({ index: 2, phase: "ended" }), flash: flash("play") });
      expect(screen.getByTestId("playback-flash")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Play again" })).toBeInTheDocument();
    });
  });
});
