import { createRef } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialShow, SEGMENT_GAPS_MAX, segmentAt, type ShowState } from "@/lib/slideshow";
import { SlideshowBar, type SlideshowBarProps } from "./SlideshowBar";

// A show of five entries playing its third, with what a test changes.
function showState(over: Partial<ShowState> = {}): ShowState {
  return { ...initialShow(5, 2, false), phase: "running", ...over };
}

function handlers() {
  return {
    onTogglePause: vi.fn(),
    onStep: vi.fn(),
    onJump: vi.fn(),
    onToggleMute: vi.fn(),
    onCycleSubtitles: vi.fn(),
    onToggleInfo: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onClose: vi.fn(),
    onHover: vi.fn(),
  };
}

function barProps(over: Partial<SlideshowBarProps> = {}): SlideshowBarProps {
  return {
    state: showState(),
    hidden: false,
    infoShown: true,
    fullscreen: false,
    subtitles: null,
    valueText: "3 of 5",
    fillRef: createRef<HTMLDivElement>(),
    ...handlers(),
    ...over,
  };
}

function renderBar(over: Partial<SlideshowBarProps> = {}) {
  const spies = handlers();
  const fillRef = createRef<HTMLDivElement>();
  const props = barProps({ ...spies, fillRef, ...over });
  const result = render(<SlideshowBar {...props} />);
  return {
    ...spies,
    fillRef,
    bar: screen.getByRole("group", { name: "Slideshow controls" }),
    update: (next: Partial<SlideshowBarProps>) => result.rerender(<SlideshowBar {...props} {...next} />),
  };
}

// Everything the keyboard reaches, in DOM order, which is the tab order.
function controls(bar: HTMLElement): HTMLElement[] {
  return Array.from(bar.querySelectorAll<HTMLElement>("button, [role='slider']"));
}

const names = (bar: HTMLElement) => controls(bar).map((el) => el.getAttribute("aria-label"));
const button = (name: string) => screen.getByRole("button", { name });
const slider = () => screen.getByRole("slider", { name: "Slide" });
const firstButton = (bar: HTMLElement) => controls(bar)[0];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SlideshowBar", () => {
  describe("its controls", () => {
    it("come in this order, Pause first", () => {
      const { bar } = renderBar();
      expect(names(bar)).toEqual([
        "Pause",
        "Previous slide",
        "Next slide",
        "Slide",
        "Hide info",
        "Mute",
        "Full screen",
        "Close slideshow",
      ]);
    });

    it("are buttons that submit nothing, each with its name as a tooltip", () => {
      const { bar } = renderBar();
      for (const el of within(bar).getAllByRole("button")) {
        expect(el).toHaveAttribute("type", "button");
        expect(el).toHaveAttribute("title", el.getAttribute("aria-label"));
      }
    });

    it.each<[string, Partial<ShowState>, string]>([
      ["a running slide", {}, "Pause"],
      ["a slide that is loading", { phase: "loading" }, "Pause"],
      ["a failure notice counting down", { phase: "failed", failure: "load" }, "Pause"],
      ["a show the user paused", { paused: "user" }, "Play"],
      ["a show paused by a hidden tab", { paused: "hidden" }, "Play"],
      ["a show the browser would not start", { paused: "blocked" }, "Play"],
      ["a show that has ended", { phase: "ended", index: 4 }, "Play again"],
    ])("names the first button for %s", (_what, over, name) => {
      const { bar } = renderBar({ state: showState(over) });
      expect(firstButton(bar)).toHaveAccessibleName(name);
    });

    it("says Mute with sound and Unmute without", () => {
      const { update } = renderBar();
      expect(button("Mute")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Unmute" })).not.toBeInTheDocument();

      update({ state: showState({ muted: true }) });
      expect(button("Unmute")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Mute" })).not.toBeInTheDocument();
    });

    it("says Hide info while the info is shown and Show info while it is not, as a pressed state", () => {
      const { update } = renderBar({ infoShown: true });
      expect(button("Hide info")).toHaveAttribute("aria-pressed", "true");

      update({ infoShown: false });
      expect(button("Show info")).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByRole("button", { name: "Hide info" })).not.toBeInTheDocument();
    });

    it("marks no other button as pressed", () => {
      const { bar } = renderBar();
      const pressed = within(bar)
        .getAllByRole("button")
        .filter((el) => el.hasAttribute("aria-pressed"));
      expect(pressed).toEqual([button("Hide info")]);
    });

    it("says Full screen outside full screen and Exit full screen inside", () => {
      const { update } = renderBar({ fullscreen: false });
      expect(button("Full screen")).toBeInTheDocument();

      update({ fullscreen: true });
      expect(button("Exit full screen")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Full screen" })).not.toBeInTheDocument();
    });

    it("has a captions button after Mute once a video with subtitles was shown", () => {
      const { bar, onCycleSubtitles, update } = renderBar();
      expect(names(bar)).not.toContain("Subtitles: English");

      update({ subtitles: { label: "Subtitles: English", on: true, available: true } });
      expect(names(bar).slice(5)).toEqual(["Mute", "Subtitles: English", "Full screen", "Close slideshow"]);
      expect(bar.querySelector(".lucide-captions")).toBeInTheDocument();
      fireEvent.click(button("Subtitles: English"));
      expect(onCycleSubtitles).toHaveBeenCalledTimes(1);

      update({ subtitles: { label: "Subtitles: off", on: false, available: true } });
      expect(button("Subtitles: off")).toHaveAttribute("title", "Subtitles: off");
      expect(bar.querySelector(".lucide-captions-off")).toBeInTheDocument();
    });

    it("turns the captions button off on an entry without subtitles, where a click on it does nothing", () => {
      const { onCycleSubtitles } = renderBar({ subtitles: { label: "No subtitles", on: false, available: false } });
      expect(button("No subtitles")).toHaveAttribute("aria-disabled", "true");
      // Still focusable: a disabled button under the focus would drop it to <body>.
      expect(button("No subtitles")).not.toBeDisabled();
      fireEvent.click(button("No subtitles"));
      expect(onCycleSubtitles).not.toHaveBeenCalled();
    });

    it("has no full-screen button where the browser has no full screen", () => {
      const { bar } = renderBar({ fullscreen: null });
      expect(names(bar)).toEqual([
        "Pause",
        "Previous slide",
        "Next slide",
        "Slide",
        "Hide info",
        "Mute",
        "Close slideshow",
      ]);
    });

    it("call their handlers, once per click", () => {
      const bar = renderBar();

      fireEvent.click(button("Pause"));
      expect(bar.onTogglePause).toHaveBeenCalledTimes(1);

      fireEvent.click(button("Previous slide"));
      expect(bar.onStep).toHaveBeenLastCalledWith(-1);
      fireEvent.click(button("Next slide"));
      expect(bar.onStep).toHaveBeenLastCalledWith(1);
      expect(bar.onStep).toHaveBeenCalledTimes(2);

      fireEvent.click(button("Hide info"));
      expect(bar.onToggleInfo).toHaveBeenCalledTimes(1);
      fireEvent.click(button("Mute"));
      expect(bar.onToggleMute).toHaveBeenCalledTimes(1);
      fireEvent.click(button("Full screen"));
      expect(bar.onToggleFullscreen).toHaveBeenCalledTimes(1);
      fireEvent.click(button("Close slideshow"));
      expect(bar.onClose).toHaveBeenCalledTimes(1);

      // Nothing but its own handler each.
      expect(bar.onJump).not.toHaveBeenCalled();
      expect(bar.onTogglePause).toHaveBeenCalledTimes(1);
    });

    it("plays again from the first button once the show has ended", () => {
      const bar = renderBar({ state: showState({ phase: "ended", index: 4 }) });
      fireEvent.click(button("Play again"));
      expect(bar.onTogglePause).toHaveBeenCalledTimes(1);
    });
  });

  describe("at either end of the show", () => {
    it("turns Previous off on the first entry, where a click on it does nothing", () => {
      const bar = renderBar({ state: showState({ index: 0 }) });
      const previous = button("Previous slide");
      expect(previous).toHaveAttribute("aria-disabled", "true");
      // Still focusable: a disabled button under the focus would drop it to <body>.
      expect(previous).not.toBeDisabled();

      fireEvent.click(previous);
      expect(bar.onStep).not.toHaveBeenCalled();

      expect(button("Next slide")).not.toHaveAttribute("aria-disabled");
      fireEvent.click(button("Next slide"));
      expect(bar.onStep).toHaveBeenCalledWith(1);
    });

    it("turns Next off on the last entry, where a click on it does nothing", () => {
      const bar = renderBar({ state: showState({ index: 4 }) });
      const next = button("Next slide");
      expect(next).toHaveAttribute("aria-disabled", "true");
      expect(next).not.toBeDisabled();

      fireEvent.click(next);
      expect(bar.onStep).not.toHaveBeenCalled();

      expect(button("Previous slide")).not.toHaveAttribute("aria-disabled");
      fireEvent.click(button("Previous slide"));
      expect(bar.onStep).toHaveBeenCalledWith(-1);
    });

    it("leaves both on in between", () => {
      renderBar({ state: showState({ index: 2 }) });
      expect(button("Previous slide")).not.toHaveAttribute("aria-disabled");
      expect(button("Next slide")).not.toHaveAttribute("aria-disabled");
    });

    it("turns both off in a show of one entry", () => {
      renderBar({ state: { ...initialShow(1, 0, false), phase: "running" } });
      expect(button("Previous slide")).toHaveAttribute("aria-disabled", "true");
      expect(button("Next slide")).toHaveAttribute("aria-disabled", "true");
    });
  });

  describe("the position", () => {
    it("is counted from one", () => {
      const { bar, update } = renderBar();
      expect(within(bar).getByText("3 / 5")).toBeInTheDocument();

      update({ state: showState({ index: 4 }) });
      expect(within(bar).getByText("5 / 5")).toBeInTheDocument();
    });

    it("is a slider that says where the show is", () => {
      renderBar({ valueText: "3 of 5: photo, shared by Bob" });
      const el = slider();
      expect(el).toHaveAttribute("aria-valuemin", "1");
      expect(el).toHaveAttribute("aria-valuemax", "5");
      expect(el).toHaveAttribute("aria-valuenow", "3");
      expect(el).toHaveAttribute("aria-valuetext", "3 of 5: photo, shared by Bob");
      expect(el).toHaveAttribute("tabindex", "0");
    });

    it("follows the entry on show", () => {
      const { update } = renderBar();
      update({ state: showState({ index: 0 }), valueText: "1 of 5" });
      expect(slider()).toHaveAttribute("aria-valuenow", "1");
      expect(slider()).toHaveAttribute("aria-valuetext", "1 of 5");
    });

    it("jumps to the first entry on Home and to the last on End", () => {
      const bar = renderBar();

      // fireEvent returns false when the default was prevented.
      expect(fireEvent.keyDown(slider(), { key: "Home" })).toBe(false);
      expect(bar.onJump).toHaveBeenLastCalledWith(0);

      expect(fireEvent.keyDown(slider(), { key: "End" })).toBe(false);
      expect(bar.onJump).toHaveBeenLastCalledWith(4);
      expect(bar.onJump).toHaveBeenCalledTimes(2);
    });

    it("leaves the arrow keys to the show's own listener", () => {
      const bar = renderBar();
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "PageUp", "PageDown", " ", "Enter"]) {
        expect(fireEvent.keyDown(slider(), { key })).toBe(true);
      }
      expect(bar.onJump).not.toHaveBeenCalled();
      expect(bar.onStep).not.toHaveBeenCalled();
    });

    it("leaves Home and End with a modifier to the browser", () => {
      const bar = renderBar();
      expect(fireEvent.keyDown(slider(), { key: "Home", altKey: true })).toBe(true);
      expect(fireEvent.keyDown(slider(), { key: "End", ctrlKey: true })).toBe(true);
      expect(fireEvent.keyDown(slider(), { key: "End", metaKey: true })).toBe(true);
      expect(bar.onJump).not.toHaveBeenCalled();
    });

    it("jumps to the entry under a click", () => {
      const bar = renderBar();
      const el = slider();
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 700, 400, 16));

      // 90 % of the way along a track that starts 100 px into the screen.
      fireEvent.click(el, { clientX: 100 + 360 });
      expect(bar.onJump).toHaveBeenLastCalledWith(segmentAt(360, 400, 5));
      expect(bar.onJump).toHaveBeenLastCalledWith(4);

      fireEvent.click(el, { clientX: 100 + 170 });
      expect(bar.onJump).toHaveBeenLastCalledWith(2);

      // The track's two ends are its first and last entry.
      fireEvent.click(el, { clientX: 100 });
      expect(bar.onJump).toHaveBeenLastCalledWith(0);
      fireEvent.click(el, { clientX: 500 });
      expect(bar.onJump).toHaveBeenLastCalledWith(4);
      expect(bar.onJump).toHaveBeenCalledTimes(4);
    });

    it("jumps by a click on the track or the fill inside the slider too", () => {
      const bar = renderBar();
      const el = slider();
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 400, 16));

      fireEvent.click(bar.fillRef.current!, { clientX: 10 });
      expect(bar.onJump).toHaveBeenLastCalledWith(0);
      fireEvent.click(screen.getByTestId("slide-separators"), { clientX: 390 });
      expect(bar.onJump).toHaveBeenLastCalledWith(4);
    });
  });

  describe("the progress", () => {
    it("gives the player the fill, which grows from the left", () => {
      const { fillRef } = renderBar();
      const fill = fillRef.current!;
      expect(slider()).toContainElement(fill);
      expect(fill).toHaveClass("origin-left");
    });

    it("starts the fill at the share of the show before the entry it opened on", () => {
      const { fillRef } = renderBar({ state: showState({ index: 2 }) });
      expect(fillRef.current!.style.transform).toBe("scaleX(0.4)");
    });

    it("starts the fill empty for a show opened on its first entry, and for an empty show", () => {
      const first = renderBar({ state: showState({ index: 0 }) });
      expect(first.fillRef.current!.style.transform).toBe("scaleX(0)");
      cleanup();

      const empty = renderBar({ state: initialShow(0, 0, false) });
      expect(empty.fillRef.current!.style.transform).toBe("scaleX(0)");
    });

    it("never writes the fill again: from the first frame on it is the player's", () => {
      const { fillRef, update } = renderBar({ state: showState({ index: 2 }) });
      const fill = fillRef.current!;

      // Not even when the entry changes before the player has written.
      update({ state: showState({ index: 3 }) });
      expect(fill.style.transform).toBe("scaleX(0.4)");

      fill.style.transform = "scaleX(0.45)";
      update({ state: showState({ index: 4 }), hidden: true });
      update({ state: showState({ index: 4, muted: true, paused: "user" }), infoShown: false });
      expect(fillRef.current).toBe(fill);
      expect(fill.style.transform).toBe("scaleX(0.45)");
    });

    it("is three elements however many entries the show has", () => {
      renderBar({ state: { ...initialShow(SEGMENT_GAPS_MAX, 0, false), phase: "running" } });
      expect(slider().querySelectorAll("*")).toHaveLength(3);
    });

    it("draws the lines between the entries of a show of 100", () => {
      renderBar({ state: { ...initialShow(100, 0, false), phase: "running" } });
      expect(slider()).toContainElement(screen.getByTestId("slide-separators"));
    });

    it("draws a dark line one pixel wide at the end of each entry's share of the track", () => {
      // jsdom's style object drops a gradient it cannot parse, so the style is read from the markup.
      const html = renderToStaticMarkup(
        <SlideshowBar {...barProps({ state: { ...initialShow(7, 0, false), phase: "running" } })} />,
      );
      expect(html).toContain(
        "background-image:repeating-linear-gradient(to right, transparent 0 calc(100% / 7 - 1px), rgb(0 0 0 / 0.7) calc(100% / 7 - 1px) calc(100% / 7))",
      );
    });

    it("draws none for a show of one entry, which has nothing to separate", () => {
      renderBar({ state: { ...initialShow(1, 0, false), phase: "running" } });
      expect(screen.queryByTestId("slide-separators")).not.toBeInTheDocument();
    });

    it("draws them from two entries on", () => {
      renderBar({ state: { ...initialShow(2, 0, false), phase: "running" } });
      expect(screen.getByTestId("slide-separators")).toBeInTheDocument();
    });

    it("draws none for a show of 101", () => {
      renderBar({ state: { ...initialShow(101, 0, false), phase: "running" } });
      expect(screen.queryByTestId("slide-separators")).not.toBeInTheDocument();
      // The track and the fill are still there, and a click still lands on an entry.
      expect(slider().querySelectorAll("*")).toHaveLength(2);
    });

    it("still jumps to the entry under a click in a show too long for lines", () => {
      const bar = renderBar({ state: { ...initialShow(2000, 0, false), phase: "running" } });
      const el = slider();
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 700, 400, 16));
      fireEvent.click(el, { clientX: 200 });
      expect(bar.onJump).toHaveBeenCalledWith(1000);
    });
  });

  describe("hidden", () => {
    const HIDDEN = [
      "opacity-0",
      "pointer-events-none",
      "has-[:focus-visible]:opacity-100",
      "has-[:focus-visible]:pointer-events-auto",
    ];

    it("is see-through and lets pointers through, until the keyboard's focus is inside it", () => {
      const { bar } = renderBar({ hidden: true });
      expect(bar).toHaveClass(...HIDDEN);
    });

    it("has none of those classes while shown", () => {
      const { bar, update } = renderBar({ hidden: false });
      for (const name of HIDDEN) expect(bar).not.toHaveClass(name);

      update({ hidden: true });
      expect(bar).toHaveClass(...HIDDEN);
      update({ hidden: false });
      for (const name of HIDDEN) expect(bar).not.toHaveClass(name);
    });

    it("keeps every control in the tab order and the accessibility tree", () => {
      const { bar } = renderBar({ hidden: true });
      expect(names(bar)).toEqual([
        "Pause",
        "Previous slide",
        "Next slide",
        "Slide",
        "Hide info",
        "Mute",
        "Full screen",
        "Close slideshow",
      ]);
      for (const el of [bar, ...controls(bar)]) {
        expect(el).not.toHaveAttribute("hidden");
        expect(el).not.toHaveAttribute("inert");
        expect(el).not.toHaveAttribute("aria-hidden");
        expect(el).not.toHaveAttribute("disabled");
        expect(el.closest("[hidden], [inert], [aria-hidden='true']")).toBeNull();
      }
      for (const el of controls(bar)) expect(el.tabIndex).toBe(0);
    });

    it("still takes the focus and a key press", () => {
      const bar = renderBar({ hidden: true });
      button("Pause").focus();
      expect(button("Pause")).toHaveFocus();

      fireEvent.click(button("Pause"));
      expect(bar.onTogglePause).toHaveBeenCalledTimes(1);
    });
  });

  describe("on a touch screen", () => {
    it("makes every button 44 px", () => {
      const { bar } = renderBar();
      const buttons = within(bar).getAllByRole("button");
      expect(buttons).toHaveLength(7);
      for (const el of buttons) expect(el).toHaveClass("h-9", "w-9", "touch:h-11", "touch:w-11");
    });

    it("gives the thin track a hit box 44 px high", () => {
      renderBar();
      expect(slider()).toHaveClass("h-4", "touch:h-11", "cursor-pointer");
      // The track itself is 4 px.
      expect(slider().firstElementChild).toHaveClass("h-1");
    });
  });

  describe("its layout", () => {
    it("lies along the bottom of the player, above the slides", () => {
      const { bar } = renderBar();
      expect(bar).toHaveClass("absolute", "inset-x-0", "bottom-0", "z-[900]", "flex", "flex-wrap", "items-center");
    });

    it("puts the counter and the progress on a row of their own on a phone, and in the row from sm and on a phone held sideways", () => {
      const { bar } = renderBar();
      const row = slider().parentElement!;
      expect(row).toContainElement(within(bar).getByText("3 / 5"));
      expect(row).toHaveClass("order-first", "w-full");
      expect(row).toHaveClass("sm:order-none", "sm:w-auto", "sm:flex-1");
      expect(row).toHaveClass("short:order-none", "short:w-auto", "short:flex-1");
    });

    it("uses no max-* screen variant, which this project's Tailwind does not generate", () => {
      const { bar } = renderBar({ hidden: true });
      for (const el of [bar, ...Array.from(bar.querySelectorAll("*"))]) {
        expect(el.getAttribute("class") ?? "").not.toMatch(/(^|\s)max-(sm|md|lg|xl|2xl|\[)[^\s]*:/);
      }
    });

    it("keeps its dark background out of the way of pointers and of assistive technology", () => {
      const { bar } = renderBar();
      const shade = bar.firstElementChild!;
      expect(shade).toHaveAttribute("aria-hidden", "true");
      expect(shade).toHaveClass("pointer-events-none", "bg-gradient-to-t");
    });
  });

  describe("a pointer resting on it", () => {
    it("is reported for a mouse that enters and leaves", () => {
      const bar = renderBar();

      fireEvent.pointerEnter(bar.bar, { pointerType: "mouse" });
      expect(bar.onHover).toHaveBeenLastCalledWith(true);

      fireEvent.pointerLeave(bar.bar, { pointerType: "mouse" });
      expect(bar.onHover).toHaveBeenLastCalledWith(false);
      expect(bar.onHover).toHaveBeenCalledTimes(2);
    });

    it.each(["touch", "pen"])("is not reported for a %s, which cannot hover", (pointerType) => {
      const bar = renderBar();
      fireEvent.pointerEnter(bar.bar, { pointerType });
      fireEvent.pointerLeave(bar.bar, { pointerType });
      expect(bar.onHover).not.toHaveBeenCalled();
    });
  });
});
