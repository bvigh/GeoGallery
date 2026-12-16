import { act, fireEvent, render, screen } from "@testing-library/react";
import { useReducer } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { editorReducer, initialEditor, type EditorState } from "@/lib/slideshowEdit";
import type { SavedSlideshow } from "@/types";
import { makeItem, makeSavedEntry, makeShow, photoShow, restoreLayout, stubStripLayout, VIEWER } from "./editorTestUtils";
import { EntryStrip } from "./EntryStrip";
import { LONG_PRESS_MS, PAD_PX, TILE_PX, tileLeft } from "./strip";

// jsdom has no layout: the strip is this wide on screen, from x = 0.
const STRIP_WIDTH = 400;

let current: EditorState;

function Harness({
  show,
  failedTiles = new Set<string>(),
  onTileFailed = () => {},
}: {
  show: SavedSlideshow;
  failedTiles?: ReadonlySet<string>;
  onTileFailed?: (url: string, mediaId: string) => void;
}) {
  const [state, dispatch] = useReducer(editorReducer, show, initialEditor);
  current = state;
  return (
    <>
      <button type="button">Before</button>
      <EntryStrip
        state={state}
        settings={state.doc.settings}
        viewerId={VIEWER}
        timeZone="UTC"
        dispatch={dispatch}
        failedTiles={failedTiles}
        onTileFailed={onTileFailed}
        emptyText="This slideshow has no entries yet."
      />
    </>
  );
}

function renderStrip(show: SavedSlideshow, props: Partial<Parameters<typeof Harness>[0]> = {}) {
  const view = render(<Harness show={show} {...props} />);
  const scroller = view.container.querySelector<HTMLElement>("[data-entry-strip]")!;
  scroller.getBoundingClientRect = () =>
    ({ left: 0, width: STRIP_WIDTH, top: 0, height: 104, right: STRIP_WIDTH, bottom: 104, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return { ...view, scroller };
}

const listbox = () => screen.getByRole("listbox", { name: "Entries" });
const option = (n: number) => listbox().querySelector<HTMLElement>(`[data-index="${n - 1}"]`)!;
const order = () => current.doc.entries.map((e) => e.media_id);
const selectedIds = () => current.doc.entries.filter((e) => current.selected.includes(e.key)).map((e) => e.media_id);
const activeId = () => current.doc.entries.find((e) => e.key === current.active)?.media_id;
const rendered = () => screen.queryAllByRole("option").map((o) => Number(o.getAttribute("data-index")));

function press(key: string, init: Partial<KeyboardEventInit> = {}) {
  fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
}

// Where a pointer over the middle of tile n (from 1) is.
const overTile = (n: number) => tileLeft(n - 1) + TILE_PX / 2;

beforeEach(() => {
  stubStripLayout(STRIP_WIDTH);
});

afterEach(() => {
  vi.useRealTimers();
  restoreLayout();
});

describe("EntryStrip", () => {
  it("is a listbox of tiles, one tab stop, named for each entry", () => {
    const show = makeShow([
      makeSavedEntry(makeItem("p1")),
      makeSavedEntry(makeItem("v1", { type: "video_360", length: 65, owner: "u-bob", ownerName: "Bob" }), { clip_start_s: 5 }),
    ]);
    renderStrip(show);
    expect(listbox()).toHaveAttribute("aria-multiselectable", "true");
    expect(listbox()).toHaveAttribute("aria-orientation", "horizontal");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.getAttribute("aria-label"))).toEqual([
      "1: photo, May 12, 2024, 5 s",
      "2: 360° video, May 12, 2024, 1:00, clip, shared by Bob",
    ]);
    expect(options.map((o) => o.tabIndex)).toEqual([0, -1]);
    expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(options[1]).toHaveAttribute("aria-posinset", "2");
    expect(options[1]).toHaveAttribute("aria-setsize", "2");
    // The marks are for the eye: the name says the same.
    expect(options[1].querySelector("[aria-hidden=true]")).toHaveTextContent("360°");
  });

  it("keeps a tile's length on one line, the marks beside it giving way", () => {
    // jsdom has no layout, so the classes that keep "19.7 s" whole are what can be checked: the
    // length neither shrinks nor wraps, and the marks wrap upwards in a box that may shrink.
    const show = makeShow([
      makeSavedEntry(makeItem("v1", { type: "video_360", length: 30 }), { clip_start_s: 0.3, clip_end_s: 20 }),
      makeSavedEntry(makeItem("v2", { type: "video", length: null })),
    ]);
    renderStrip(show);
    const [clip, unknown] = screen.getAllByRole("option");
    const length = clip.querySelector("[data-length]");
    expect(length).toHaveTextContent("19.7 s");
    expect(length).toHaveClass("shrink-0", "whitespace-nowrap");
    const marks = clip.querySelector("[aria-hidden=true] .flex-wrap-reverse");
    expect(marks).toHaveClass("min-w-0");
    expect(marks).toHaveTextContent("360°");
    // A video whose length is not known still shows its play mark, with no text.
    expect(unknown.querySelector("[data-length] svg")).not.toBeNull();
    expect(unknown.querySelector("[data-length]")).toHaveTextContent(/^$/);
  });

  it("marks an entry's own camera path only when its kind of item takes it", () => {
    const flat = [
      { t: 0, x: 0.5, y: 0.5, zoom: 1 },
      { t: 1, x: 0.4, y: 0.4, zoom: 2 },
    ];
    const show = makeShow([
      makeSavedEntry(makeItem("p1"), { motion: flat }),
      makeSavedEntry(makeItem("s1", { type: "photo_360" }), { motion: [{ t: 0, yaw: 0, pitch: 0, fov: 75 }] }),
      // A flat path on a 360° photo is never played and never sent: no mark.
      makeSavedEntry(makeItem("s2", { type: "photo_360" }), { motion: flat }),
      makeSavedEntry(makeItem("p2")),
    ]);
    renderStrip(show);
    const marked = screen.getAllByRole("option").map((o) => o.querySelector('[title="Own camera path"]') !== null);
    expect(marked).toEqual([true, true, false, false]);
  });

  it("renders only the tiles near the viewport of a thousand entries", () => {
    renderStrip(photoShow(1000));
    const indexes = rendered();
    expect(indexes[0]).toBe(0);
    expect(indexes.length).toBeLessThan(20);
    expect(listbox().style.width).toBe(`${tileLeft(1000) - 6 + PAD_PX}px`);
  });

  it("keeps the active tile rendered wherever the strip is scrolled", async () => {
    const { scroller } = renderStrip(photoShow(1000));
    await act(async () => {
      scroller.scrollLeft = tileLeft(500);
      fireEvent.scroll(scroller);
    });
    const indexes = rendered();
    expect(indexes).toContain(0);
    expect(indexes).toContain(500);
    expect(indexes).not.toContain(100);
  });

  describe("selecting", () => {
    it("selects one entry with a click, a range with Shift and one more with Ctrl or Cmd", () => {
      renderStrip(photoShow(6));
      fireEvent.click(option(3));
      expect(selectedIds()).toEqual(["p3"]);
      expect(activeId()).toBe("p3");
      fireEvent.click(option(5), { shiftKey: true });
      expect(selectedIds()).toEqual(["p3", "p4", "p5"]);
      fireEvent.click(option(1), { ctrlKey: true });
      expect(selectedIds()).toEqual(["p1", "p3", "p4", "p5"]);
      fireEvent.click(option(4), { metaKey: true });
      expect(selectedIds()).toEqual(["p1", "p3", "p5"]);
      expect(option(4)).toHaveAttribute("aria-selected", "false");
      fireEvent.click(option(2));
      expect(selectedIds()).toEqual(["p2"]);
    });

    it("moves the selection with the arrows, extends it with Shift and moves only the focus with Ctrl", () => {
      renderStrip(photoShow(6));
      option(1).focus();
      press("ArrowRight");
      expect(selectedIds()).toEqual(["p2"]);
      expect(option(2)).toHaveFocus();
      expect(option(2).tabIndex).toBe(0);
      expect(option(1).tabIndex).toBe(-1);
      press("ArrowRight", { shiftKey: true });
      press("ArrowRight", { shiftKey: true });
      expect(selectedIds()).toEqual(["p2", "p3", "p4"]);
      press("ArrowRight", { ctrlKey: true });
      expect(activeId()).toBe("p5");
      expect(option(5)).toHaveFocus();
      expect(selectedIds()).toEqual(["p2", "p3", "p4"]);
      // Space adds the focused entry, and takes it away again.
      press(" ");
      expect(selectedIds()).toEqual(["p2", "p3", "p4", "p5"]);
      press(" ");
      expect(selectedIds()).toEqual(["p2", "p3", "p4"]);
      press("ArrowLeft");
      expect(selectedIds()).toEqual(["p4"]);
    });

    it("stays within the strip at the ends", () => {
      renderStrip(photoShow(3));
      option(1).focus();
      press("ArrowLeft");
      expect(selectedIds()).toEqual(["p1"]);
      press("End");
      expect(selectedIds()).toEqual(["p3"]);
      press("ArrowRight");
      expect(selectedIds()).toEqual(["p3"]);
      press("Home", { shiftKey: true });
      expect(selectedIds()).toEqual(["p1", "p2", "p3"]);
    });

    it("leaves the focus where it went after a key that changed nothing", () => {
      const show = photoShow(3);
      const { rerender } = renderStrip(show);
      const before = screen.getByRole("button", { name: "Before" });
      // The focus goes elsewhere, and the strip renders again for something else (a letter of the
      // name, a save's status): it stays there.
      const leaveAndRender = () => {
        before.focus();
        rerender(<Harness show={show} />);
        expect(before).toHaveFocus();
      };
      option(1).focus();
      press("ArrowLeft");
      press("Home");
      leaveAndRender();
      option(1).focus();
      press("End");
      expect(option(3)).toHaveFocus();
      press("ArrowRight");
      press("ArrowRight", { altKey: true });
      leaveAndRender();
      // Nothing selected: Delete removes nothing.
      fireEvent.click(option(3), { ctrlKey: true });
      expect(selectedIds()).toEqual([]);
      option(3).focus();
      press("Delete");
      expect(order()).toEqual(["p1", "p2", "p3"]);
      leaveAndRender();
      // A key that does change something still takes the focus to the active tile.
      option(3).focus();
      press("ArrowLeft");
      expect(option(2)).toHaveFocus();
    });

    it("selects every entry with Ctrl+A", () => {
      renderStrip(photoShow(4));
      option(1).focus();
      press("a", { ctrlKey: true });
      expect(selectedIds()).toEqual(["p1", "p2", "p3", "p4"]);
    });

    it("scrolls to the last of a thousand entries with End and focuses it", () => {
      const { scroller } = renderStrip(photoShow(1000));
      option(1).focus();
      press("End");
      expect(scroller.scrollLeft).toBeGreaterThan(tileLeft(990));
      expect(option(1000)).toHaveFocus();
      expect(rendered()).not.toContain(0);
    });
  });

  describe("changing the order with keys", () => {
    it("moves the selected entries with Alt and the arrows, keeping the focus on them", () => {
      renderStrip(photoShow(5));
      fireEvent.click(option(2));
      option(2).focus();
      press("ArrowRight", { altKey: true });
      expect(order()).toEqual(["p1", "p3", "p2", "p4", "p5"]);
      expect(option(3)).toHaveFocus();
      expect(option(3)).toHaveAttribute("aria-label", expect.stringMatching(/^3: /));
      press("ArrowLeft", { altKey: true });
      press("ArrowLeft", { altKey: true });
      expect(order()).toEqual(["p2", "p1", "p3", "p4", "p5"]);
      expect(option(1)).toHaveFocus();
    });

    it("removes the selected entries with Delete or Backspace and keeps the focus in the strip", () => {
      renderStrip(photoShow(5));
      fireEvent.click(option(2));
      fireEvent.click(option(3), { shiftKey: true });
      option(3).focus();
      press("Delete");
      expect(order()).toEqual(["p1", "p4", "p5"]);
      expect(document.activeElement).toHaveAttribute("role", "option");
      expect(document.activeElement).toHaveAttribute("data-index", "1");
      press("Backspace");
      expect(order()).toEqual(["p1", "p5"]);
    });

    it("leaves Ctrl+Delete and other keys alone", () => {
      renderStrip(photoShow(3));
      option(1).focus();
      press("Delete", { ctrlKey: true });
      press("x");
      expect(order()).toEqual(["p1", "p2", "p3"]);
    });
  });

  describe("dragging", () => {
    it("moves an entry dragged with the mouse, showing where it lands", () => {
      const { scroller } = renderStrip(photoShow(6));
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, clientX: overTile(1), clientY: 50 });
      // A wobble is still a click.
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(1) + 3, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      // Past the right half of tile 4: before tile 5.
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(4) + 20, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toHaveAttribute("data-drop-marker", "4");
      expect(option(1)).toHaveClass("opacity-40");
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(4) + 20, clientY: 50 });
      // The click that ends a drag selects nothing.
      fireEvent.click(option(4));
      expect(order()).toEqual(["p2", "p3", "p4", "p1", "p5", "p6"]);
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      expect(selectedIds()).toEqual(["p1"]);
      // The next click does.
      fireEvent.click(option(2));
      expect(selectedIds()).toEqual(["p3"]);
    });

    it("moves the whole selection when a selected entry is dragged", () => {
      const { scroller } = renderStrip(photoShow(6));
      fireEvent.click(option(1));
      fireEvent.click(option(3), { ctrlKey: true });
      fireEvent.pointerDown(option(3), { pointerId: 1, pointerType: "mouse", button: 0, clientX: overTile(3), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(6) + 40, clientY: 50 });
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(6) + 40, clientY: 50 });
      expect(order()).toEqual(["p2", "p4", "p5", "p6", "p1", "p3"]);
    });

    it("selects nothing and moves nothing for a right button", () => {
      const { scroller } = renderStrip(photoShow(3));
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 2, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 2, clientX: overTile(3), clientY: 50 });
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(3), clientY: 50 });
      expect(order()).toEqual(["p1", "p2", "p3"]);
    });

    it("drags with a finger only after a long press", () => {
      vi.useFakeTimers();
      const { scroller } = renderStrip(photoShow(6));
      fireEvent.pointerDown(option(5), { pointerId: 7, pointerType: "touch", button: 0, clientX: overTile(3), clientY: 50 });
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS - 1));
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      act(() => vi.advanceTimersByTime(1));
      expect(scroller.querySelector("[data-drop-marker]")).not.toBeNull();
      // Its touch moves are the drag's, not the strip's scrolling.
      expect(fireEvent.touchMove(scroller)).toBe(false);
      fireEvent.pointerMove(scroller, { pointerId: 7, pointerType: "touch", clientX: overTile(1) - 30, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toHaveAttribute("data-drop-marker", "0");
      fireEvent.pointerUp(scroller, { pointerId: 7, pointerType: "touch", clientX: overTile(1) - 30, clientY: 50 });
      expect(order()).toEqual(["p5", "p1", "p2", "p3", "p4", "p6"]);
      expect(fireEvent.touchMove(scroller)).toBe(true);
    });

    it("lets a finger that moves before the long press scroll the strip", () => {
      vi.useFakeTimers();
      const { scroller } = renderStrip(photoShow(6));
      fireEvent.pointerDown(option(2), { pointerId: 7, pointerType: "touch", button: 0, clientX: overTile(2), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 7, pointerType: "touch", clientX: overTile(2) - 20, clientY: 50 });
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      expect(fireEvent.touchMove(scroller)).toBe(true);
      fireEvent.pointerUp(scroller, { pointerId: 7, pointerType: "touch", clientX: overTile(1), clientY: 50 });
      expect(order()).toEqual(["p1", "p2", "p3", "p4", "p5", "p6"]);
    });

    it("lets a finger lifted before the long press tap", () => {
      vi.useFakeTimers();
      const { scroller } = renderStrip(photoShow(3));
      fireEvent.pointerDown(option(2), { pointerId: 7, pointerType: "touch", button: 0, clientX: overTile(2), clientY: 50 });
      fireEvent.pointerUp(scroller, { pointerId: 7, pointerType: "touch", clientX: overTile(2), clientY: 50 });
      act(() => vi.advanceTimersByTime(LONG_PRESS_MS * 2));
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      fireEvent.click(option(2));
      expect(selectedIds()).toEqual(["p2"]);
    });

    it("forgets a mouse press released off the strip", () => {
      const { scroller } = renderStrip(photoShow(4));
      // Pressed on tile 1 and flicked off the strip before a move it heard went far enough to drag;
      // the button is let go over something else.
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerUp(screen.getByRole("button", { name: "Before" }), { pointerId: 1, pointerType: "mouse", clientX: overTile(1), clientY: -20 });
      // Later the mouse passes over the strip with no button held: no drag follows it.
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 0, clientX: overTile(3), clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      // A click on tile 4 selects it and moves nothing.
      fireEvent.pointerDown(option(4), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(4), clientY: 50 });
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(4), clientY: 50 });
      fireEvent.click(option(4));
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);
      expect(selectedIds()).toEqual(["p4"]);
    });

    it("takes a mouse's next press as a new one when its last release went unheard", () => {
      const { scroller } = renderStrip(photoShow(4));
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerUp(screen.getByRole("button", { name: "Before" }), { pointerId: 1, pointerType: "mouse", clientX: overTile(1), clientY: -20 });
      // Pressed again on tile 4 with no move between, and dragged to the front: tile 4 moves.
      fireEvent.pointerDown(option(4), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(4), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(1) - 30, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toHaveAttribute("data-drop-marker", "0");
      expect(option(4)).toHaveClass("opacity-40");
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(1) - 30, clientY: 50 });
      expect(order()).toEqual(["p4", "p1", "p2", "p3"]);
    });

    it("ends a mouse drag where it began when the mouse moves on with no button held", () => {
      const { scroller } = renderStrip(photoShow(4));
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).not.toBeNull();
      // The button was let go where the strip did not hear it (the window had lost the focus).
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 0, clientX: overTile(4), clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      expect(option(1)).not.toHaveClass("opacity-40");
      // The next click selects, and drops nothing.
      fireEvent.pointerDown(option(4), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(4), clientY: 50 });
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(4), clientY: 50 });
      fireEvent.click(option(4));
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);
      expect(selectedIds()).toEqual(["p4"]);
    });

    it("forgets a mouse press released off the strip, though the next press drags into it", () => {
      const { scroller } = renderStrip(photoShow(4));
      const before = screen.getByRole("button", { name: "Before" });
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerUp(before, { pointerId: 1, pointerType: "mouse", clientX: overTile(1), clientY: -20 });
      // The next press starts off the strip and is dragged over it: every move the strip hears has
      // the button held, and none of them is tile 1's.
      fireEvent.pointerDown(before, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: -20 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(3) + 30, clientY: 50 });
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);
    });

    it("forgets a mouse press whose release the page never heard once the mouse presses elsewhere", () => {
      const { scroller } = renderStrip(photoShow(4));
      const before = screen.getByRole("button", { name: "Before" });
      // Pressed on tile 1 and let go outside the browser's window: no pointerup at all.
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerDown(before, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: -20 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(3) + 30, clientY: 50 });
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);
    });

    it("ends a drag where it began when the window loses the focus", () => {
      const { scroller } = renderStrip(photoShow(4));
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      expect(scroller.querySelector("[data-drop-marker]")).not.toBeNull();
      // Another window comes to the front while the button is held.
      fireEvent.blur(window);
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      expect(option(1)).not.toHaveClass("opacity-40");
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(3) + 30, clientY: 50 });
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);
      // An element's blur is not the window's: a drag goes on through it.
      fireEvent.pointerDown(option(1), { pointerId: 2, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 2, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      fireEvent.blur(option(1));
      expect(scroller.querySelector("[data-drop-marker]")).not.toBeNull();
      fireEvent.pointerUp(scroller, { pointerId: 2, pointerType: "mouse", clientX: overTile(3) + 30, clientY: 50 });
      expect(order()).toEqual(["p2", "p3", "p1", "p4"]);
    });

    it("keeps a drag whose release lands off the strip to the strip's own pointerup", () => {
      const { scroller } = renderStrip(photoShow(4));
      // Under pointer capture the release comes to the strip wherever the mouse is; a press that
      // another part of the page hears first changes nothing of it.
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(3) + 30, clientY: 200 });
      expect(order()).toEqual(["p2", "p3", "p1", "p4"]);
      // A finger's press elsewhere leaves a mouse's drag alone. p1 is the third tile now.
      fireEvent.pointerDown(option(3), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: overTile(3), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(4) + 30, clientY: 50 });
      fireEvent.pointerDown(screen.getByRole("button", { name: "Before" }), { pointerId: 9, pointerType: "touch", button: 0 });
      fireEvent.pointerUp(screen.getByRole("button", { name: "Before" }), { pointerId: 9, pointerType: "touch" });
      expect(scroller.querySelector("[data-drop-marker]")).not.toBeNull();
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(4) + 30, clientY: 50 });
      expect(order()).toEqual(["p2", "p3", "p4", "p1"]);
    });

    it("prevents the browser's menu on a long press", () => {
      renderStrip(photoShow(2));
      expect(fireEvent.contextMenu(option(1))).toBe(false);
    });

    it("ends a drag where it began on Escape or a cancelled pointer", () => {
      const { scroller } = renderStrip(photoShow(4));
      option(1).focus();
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      const escape = fireEvent.keyDown(option(1), { key: "Escape" });
      expect(escape).toBe(false);
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: overTile(3) + 30, clientY: 50 });
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);

      fireEvent.pointerDown(option(1), { pointerId: 2, pointerType: "mouse", button: 0, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 2, pointerType: "mouse", buttons: 1, clientX: overTile(3) + 30, clientY: 50 });
      fireEvent.pointerCancel(scroller, { pointerId: 2, pointerType: "mouse" });
      expect(scroller.querySelector("[data-drop-marker]")).toBeNull();
      expect(order()).toEqual(["p1", "p2", "p3", "p4"]);
      // Without a drag, Escape is the editor's.
      expect(fireEvent.keyDown(option(1), { key: "Escape" })).toBe(true);
    });

    it("scrolls the strip under a drag near its end, and drops where the pointer is then", () => {
      vi.useFakeTimers();
      const { scroller } = renderStrip(photoShow(40));
      fireEvent.pointerDown(option(1), { pointerId: 1, pointerType: "mouse", button: 0, clientX: overTile(1), clientY: 50 });
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: STRIP_WIDTH - 2, clientY: 50 });
      act(() => vi.advanceTimersByTime(800));
      expect(scroller.scrollLeft).toBeGreaterThan(500);
      const marker = Number(scroller.querySelector("[data-drop-marker]")!.getAttribute("data-drop-marker"));
      expect(marker).toBeGreaterThan(5);
      // Back in the middle, the strip stops.
      fireEvent.pointerMove(scroller, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: STRIP_WIDTH / 2, clientY: 50 });
      act(() => vi.advanceTimersByTime(100));
      const stopped = scroller.scrollLeft;
      act(() => vi.advanceTimersByTime(500));
      expect(scroller.scrollLeft).toBe(stopped);
      fireEvent.pointerUp(scroller, { pointerId: 1, pointerType: "mouse", clientX: STRIP_WIDTH / 2, clientY: 50 });
      const at = order().indexOf("p1");
      expect(at).toBeGreaterThan(3);
      expect(order().length).toBe(40);
    });
  });

  describe("tiles", () => {
    it("shows the tile, or the kind's icon while there is none or it failed", () => {
      const show = makeShow([
        makeSavedEntry(makeItem("p1")),
        makeSavedEntry(makeItem("p2", { tile: null })),
        makeSavedEntry(makeItem("v1", { type: "video" })),
      ]);
      const onTileFailed = vi.fn();
      renderStrip(show, { failedTiles: new Set(["https://s3.test/tile/v1.webp"]), onTileFailed });
      const img = option(1).querySelector("img")!;
      expect(img).toHaveAttribute("src", "https://s3.test/tile/p1.webp");
      expect(img).toHaveAttribute("alt", "");
      expect(img).toHaveAttribute("loading", "lazy");
      expect(option(2).querySelector("[data-placeholder]")).not.toBeNull();
      expect(option(3).querySelector("[data-placeholder]")).not.toBeNull();
      fireEvent.error(img);
      expect(onTileFailed).toHaveBeenCalledWith("https://s3.test/tile/p1.webp", "p1");
    });

    it("says when the show has no entries", () => {
      renderStrip(makeShow([]));
      expect(screen.getByText("This slideshow has no entries yet.")).toBeInTheDocument();
      expect(screen.queryByRole("option")).toBeNull();
      // Keys on an empty strip do nothing.
      fireEvent.keyDown(listbox(), { key: "ArrowRight" });
      fireEvent.keyDown(listbox(), { key: "Delete" });
    });
  });
});
