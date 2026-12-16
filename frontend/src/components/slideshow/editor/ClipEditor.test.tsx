import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useReducer, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { editorReducer, initialEditor } from "@/lib/slideshowEdit";
import type { SavedSlideshow } from "@/types";
import type { Clip } from "./clip";
import { ClipEditor, type ClipEditorProps } from "./ClipEditor";
import { CONTROL_BUTTON } from "./controls";

function setup(overrides: Partial<ClipEditorProps> = {}) {
  const props: ClipEditorProps = {
    clip: { start: null, end: null },
    length: 20,
    time: 0,
    playing: false,
    onSeek: vi.fn(),
    onTogglePlay: vi.fn(),
    onPlayClip: vi.fn(),
    onSetStart: vi.fn(),
    onSetEnd: vi.fn(),
    onChange: vi.fn(),
    ...overrides,
  };
  const view = render(<ClipEditor {...props} />);
  const track = layOut(view.container);
  return { ...view, props, track };
}

// jsdom has no layout: the timeline is 200 px wide from x = 100, so 10 px is a second of a 20 s
// video.
function layOut(container: HTMLElement): HTMLElement | null {
  const track = container.querySelector<HTMLElement>("[data-clip-track]");
  if (track) {
    track.getBoundingClientRect = () => ({ left: 100, width: 200, top: 0, height: 32, right: 300, bottom: 32, x: 100, y: 0, toJSON: () => ({}) });
  }
  return track;
}

// A handle pressed, moved to each clientX in turn, and let go.
function drag(handle: HTMLElement, from: number, ...to: number[]) {
  fireEvent.pointerDown(handle, { pointerId: 1, pointerType: "mouse", button: 0, clientX: from });
  for (const x of to) fireEvent.pointerMove(handle, { pointerId: 1, pointerType: "mouse", clientX: x });
  fireEvent.pointerUp(handle, { pointerId: 1, pointerType: "mouse", clientX: to[to.length - 1] ?? from });
}

// The clip editor with its clip kept, as the editor keeps it.
function Stateful({
  initial,
  onChange,
  length = 20,
}: {
  initial: Clip;
  onChange: ClipEditorProps["onChange"];
  length?: number;
}) {
  const [clip, setClip] = useState(initial);
  return (
    <ClipEditor
      clip={clip}
      length={length}
      time={0}
      playing={false}
      onSeek={() => {}}
      onTogglePlay={() => {}}
      onPlayClip={() => {}}
      onSetStart={() => {}}
      onSetEnd={() => {}}
      onChange={(next, coalesce) => {
        setClip(next);
        onChange(next, coalesce);
      }}
    />
  );
}

// A slideshow of one 20 s video, edited through the editor's own reducer: the clip editor shown or
// not (the editor's stage unmounts it while the player is open), and an Undo button.
const videoShow: SavedSlideshow = {
  id: "s1",
  album_id: "a1",
  name: "Summer",
  owner_id: "u1",
  owner_name: "Alice",
  is_author: true,
  can_delete: true,
  entry_count: 1,
  length_s: 20,
  created_at: "2026-12-01T10:00:00Z",
  updated_at: "2026-12-01T10:00:00Z",
  photo_s: 5,
  transition: "fade",
  auto_motion: true,
  video_sound: true,
  trail: true,
  album_name: "Album",
  version: 1,
  entries: [
    {
      media_id: "v1",
      duration_s: null,
      clip_start_s: null,
      clip_end_s: null,
      sound: null,
      motion: null,
      item: {
        id: "v1",
        filename: "v1.mp4",
        media_type: "video",
        lat: 47.5,
        lng: 19.05,
        taken_at: "2024-01-01T00:00:00Z",
        owner_id: "u1",
        owner_name: "Alice",
        gps_confidence: 1,
        initial_yaw: null,
        initial_pitch: null,
        initial_fov: null,
        duration_sec: 20,
        width_px: 1920,
        height_px: 1080,
        tile: null,
      },
    },
  ],
};

function EditedClip({ shown }: { shown: boolean }) {
  const [state, dispatch] = useReducer(editorReducer, videoShow, initialEditor);
  const entry = state.doc.entries[0];
  return (
    <>
      <button type="button" onClick={() => dispatch({ type: "undo" })}>
        Undo
      </button>
      {shown && (
        <ClipEditor
          clip={{ start: entry.clip_start_s, end: entry.clip_end_s }}
          length={20}
          time={0}
          playing={false}
          onSeek={() => {}}
          onTogglePlay={() => {}}
          onPlayClip={() => {}}
          onSetStart={() => {}}
          onSetEnd={() => {}}
          onChange={(clip, coalesce) => dispatch({ type: "setClip", key: entry.key, start: clip.start, end: clip.end, coalesce })}
        />
      )}
    </>
  );
}

describe("ClipEditor", () => {
  it("is a group named Clip, without a heading, holding the timeline, the buttons and the fields", () => {
    const { container, props, rerender } = setup();
    const group = screen.getByRole("group", { name: "Clip" });
    expect(group).toBe(container.firstElementChild);
    // Its Set start and Set end are told from the camera path's by the group's name.
    expect(within(group).getByRole("button", { name: "Set start" })).toBeInTheDocument();
    expect(within(group).getByRole("button", { name: "Set end" })).toBeInTheDocument();
    expect(within(group).getAllByRole("slider").map((s) => s.getAttribute("aria-label"))).toEqual(["Playhead", "Clip start", "Clip end"]);
    expect(within(group).getByLabelText("End (seconds)")).toBeInTheDocument();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(screen.queryByText("Clip")).toBeNull();
    // Before the video's length is known too.
    rerender(<ClipEditor {...props} length={null} />);
    expect(screen.getByRole("group", { name: "Clip" })).toHaveTextContent("The video's length is not known yet");
  });

  it("shows the whole video as the clip without one", () => {
    setup();
    const start = screen.getByRole("slider", { name: "Clip start" });
    const end = screen.getByRole("slider", { name: "Clip end" });
    expect(start).toHaveAttribute("aria-valuenow", "0");
    expect(end).toHaveAttribute("aria-valuenow", "20");
    expect(end).toHaveAttribute("aria-valuemax", "20");
    expect(end).toHaveAttribute("aria-valuetext", "0:20.0");
    expect(screen.getByText("The slideshow plays the whole video.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear clip" })).toHaveAttribute("aria-disabled", "true");
  });

  it("shows a clip's range and says what plays", () => {
    const { container } = setup({ clip: { start: 4, end: 10 }, time: 5 });
    expect(screen.getByRole("slider", { name: "Clip start" })).toHaveAttribute("aria-valuenow", "4");
    expect(screen.getByRole("slider", { name: "Clip end" })).toHaveAttribute("aria-valuenow", "10");
    expect(container.querySelector<HTMLElement>("[data-clip-range]")!.style.left).toBe("20%");
    expect(container.querySelector<HTMLElement>("[data-playhead]")!.style.left).toBe("25%");
    expect(screen.getByText("The slideshow plays 0:04.0 to 0:10.0.")).toBeInTheDocument();
    expect(container.querySelector("[data-clip-time]")).toHaveTextContent("0:05.0 / 0:20.0");
  });

  it("nudges a handle by a tenth with the arrows and a second with Shift, as one undo step", () => {
    const { props } = setup({ clip: { start: 4, end: 10 } });
    const start = screen.getByRole("slider", { name: "Clip start" });
    fireEvent.keyDown(start, { key: "ArrowRight" });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 4.1, end: 10 }, "clip-start-keys");
    fireEvent.keyDown(start, { key: "ArrowLeft", shiftKey: true });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 3, end: 10 }, "clip-start-keys");
    fireEvent.keyDown(screen.getByRole("slider", { name: "Clip end" }), { key: "ArrowUp" });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 4, end: 10.1 }, "clip-end-keys");
    // The picture follows the handle.
    expect(props.onSeek).toHaveBeenLastCalledWith(10.1);
  });

  it("takes a handle to the ends with Home and End, storing no clip there", () => {
    const { props } = setup({ clip: { start: 4, end: 10 } });
    fireEvent.keyDown(screen.getByRole("slider", { name: "Clip start" }), { key: "Home" });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: null, end: 10 }, "clip-start-keys");
    fireEvent.keyDown(screen.getByRole("slider", { name: "Clip end" }), { key: "End" });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 4, end: null }, "clip-end-keys");
  });

  it("never lets a handle pass the other", () => {
    const onChange = vi.fn();
    render(<Stateful initial={{ start: 4, end: 4.6 }} onChange={onChange} />);
    const start = screen.getByRole("slider", { name: "Clip start" });
    fireEvent.keyDown(start, { key: "ArrowRight", shiftKey: true });
    const [clip] = onChange.mock.lastCall!;
    expect(clip.end).toBe(4.6);
    expect(clip.end - clip.start).toBeGreaterThanOrEqual(0.5);
  });

  it("leaves keys with modifiers and other keys alone", () => {
    const { props } = setup({ clip: { start: 4, end: 10 } });
    const start = screen.getByRole("slider", { name: "Clip start" });
    fireEvent.keyDown(start, { key: "ArrowRight", ctrlKey: true });
    fireEvent.keyDown(start, { key: "ArrowRight", altKey: true });
    fireEvent.keyDown(start, { key: "a" });
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("drags a handle with a pointer, each drag one undo step of its own", () => {
    const { props } = setup({ clip: { start: 4, end: 10 } });
    const end = screen.getByRole("slider", { name: "Clip end" });
    fireEvent.pointerDown(end, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 200 });
    expect(end).toHaveFocus();
    fireEvent.pointerMove(end, { pointerId: 1, pointerType: "mouse", clientX: 250 });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 4, end: 15 }, expect.stringMatching(/^clip-end-drag-\d+$/));
    const firstDrag = vi.mocked(props.onChange).mock.lastCall![1];
    expect(props.onSeek).toHaveBeenLastCalledWith(15);
    fireEvent.pointerMove(end, { pointerId: 1, pointerType: "mouse", clientX: 252 });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 4, end: 15.2 }, firstDrag);
    fireEvent.pointerUp(end, { pointerId: 1, pointerType: "mouse", clientX: 252 });
    // After the pointer is up, a move changes nothing.
    const calls = vi.mocked(props.onChange).mock.calls.length;
    fireEvent.pointerMove(end, { pointerId: 1, pointerType: "mouse", clientX: 280 });
    expect(props.onChange).toHaveBeenCalledTimes(calls);
    // A pressed handle is no seek of the track under it.
    expect(props.onSeek).not.toHaveBeenCalledWith(10);

    const start = screen.getByRole("slider", { name: "Clip start" });
    fireEvent.pointerDown(start, { pointerId: 2, pointerType: "touch", button: 0, clientX: 140 });
    fireEvent.pointerMove(start, { pointerId: 2, pointerType: "touch", clientX: 120 });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 2, end: 10 }, expect.stringMatching(/^clip-start-drag-\d+$/));
    fireEvent.pointerUp(start, { pointerId: 2, pointerType: "touch", clientX: 120 });

    // A second drag of the same handle has a string of its own.
    drag(end, 200, 220);
    const secondDrag = vi.mocked(props.onChange).mock.lastCall![1];
    expect(secondDrag).toMatch(/^clip-end-drag-\d+$/);
    expect(secondDrag).not.toBe(firstDrag);
  });

  it("never gives two drags one undo step, though the clip editor was mounted again between them", () => {
    // The editor's stage unmounts the clip editor while the player is open, and the editor's
    // state keeps the last edit's coalesce string meanwhile.
    const view = render(<EditedClip shown />);
    layOut(view.container);
    drag(screen.getByRole("slider", { name: "Clip start" }), 100, 120);
    expect(screen.getByLabelText("Start (seconds)")).toHaveValue("2");

    view.rerender(<EditedClip shown={false} />);
    view.rerender(<EditedClip shown />);
    layOut(view.container);
    drag(screen.getByRole("slider", { name: "Clip start" }), 120, 160);
    expect(screen.getByLabelText("Start (seconds)")).toHaveValue("6");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByLabelText("Start (seconds)")).toHaveValue("2");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.getByLabelText("Start (seconds)")).toHaveValue("");
  });

  describe("on a video whose length has hundredths (12.345 s, whose tenth rounds down)", () => {
    const length = 12.345;

    it("stores no end for the end handle dragged to the far right", () => {
      const onChange = vi.fn();
      const view = render(<Stateful initial={{ start: null, end: null }} onChange={onChange} length={length} />);
      layOut(view.container);
      const end = screen.getByRole("slider", { name: "Clip end" });
      // 150 px of the 200 is 9.26 s, which lands on 9.3.
      drag(end, 300, 250);
      expect(onChange).toHaveBeenLastCalledWith({ start: null, end: 9.3 }, expect.any(String));
      drag(end, 250, 400);
      expect(onChange).toHaveBeenLastCalledWith({ start: null, end: null }, expect.any(String));
      expect(screen.getByText("The slideshow plays the whole video.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Clear clip" })).toHaveAttribute("aria-disabled", "true");
      // Right up to the edge too.
      drag(end, 300, 250, 300);
      expect(onChange).toHaveBeenLastCalledWith({ start: null, end: null }, expect.any(String));
    });

    it("stores no end for the end handle nudged up to the last tenth, or taken there with End", () => {
      const onChange = vi.fn();
      render(<Stateful initial={{ start: 2, end: null }} onChange={onChange} length={length} />);
      const end = screen.getByRole("slider", { name: "Clip end" });
      fireEvent.keyDown(end, { key: "ArrowLeft" });
      expect(onChange).toHaveBeenLastCalledWith({ start: 2, end: 12.2 }, "clip-end-keys");
      fireEvent.keyDown(end, { key: "ArrowRight" });
      expect(onChange).toHaveBeenLastCalledWith({ start: 2, end: null }, "clip-end-keys");
      fireEvent.keyDown(end, { key: "ArrowLeft", shiftKey: true });
      expect(onChange).toHaveBeenLastCalledWith({ start: 2, end: 11.3 }, "clip-end-keys");
      fireEvent.keyDown(end, { key: "End" });
      expect(onChange).toHaveBeenLastCalledWith({ start: 2, end: null }, "clip-end-keys");
      expect(screen.getByText("The slideshow plays 0:02.0 to 0:12.3.")).toBeInTheDocument();
    });

    it("stores no end for the End field's own placeholder typed in", () => {
      const onChange = vi.fn();
      render(<Stateful initial={{ start: 2, end: 10 }} onChange={onChange} length={length} />);
      const field = screen.getByLabelText("End (seconds)");
      fireEvent.change(field, { target: { value: field.getAttribute("placeholder") } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(onChange).toHaveBeenLastCalledWith({ start: 2, end: null }, undefined);
      expect(field).toHaveValue("");
    });

    it("leaves the start handle where it is dragged", () => {
      const onChange = vi.fn();
      const view = render(<Stateful initial={{ start: null, end: null }} onChange={onChange} length={length} />);
      layOut(view.container);
      // 9.4 s of 12.345 s is 152.3 px into the timeline's 200.
      drag(screen.getByRole("slider", { name: "Clip start" }), 100, 100 + (9.4 / length) * 200);
      expect(onChange).toHaveBeenLastCalledWith({ start: 9.4, end: null }, expect.any(String));
      // As far as it goes: half a second before the end, which stays open.
      drag(screen.getByRole("slider", { name: "Clip start" }), 252, 400);
      const [clip] = onChange.mock.lastCall!;
      expect(clip.end).toBeNull();
      expect(clip.start).toBeCloseTo(length - 0.5, 9);
    });
  });

  it("ignores another mouse button on a handle and on the timeline", () => {
    const { props, track } = setup({ clip: { start: 4, end: 10 } });
    const end = screen.getByRole("slider", { name: "Clip end" });
    fireEvent.pointerDown(end, { pointerId: 1, pointerType: "mouse", button: 2, clientX: 200 });
    fireEvent.pointerMove(end, { pointerId: 1, pointerType: "mouse", clientX: 250 });
    fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 2, clientX: 150 });
    expect(props.onChange).not.toHaveBeenCalled();
    expect(props.onSeek).not.toHaveBeenCalled();
  });

  it("seeks where the timeline is pressed", () => {
    const { props, track } = setup();
    fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 150 });
    expect(props.onSeek).toHaveBeenCalledWith(5);
    fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 0, clientX: 900 });
    expect(props.onSeek).toHaveBeenLastCalledWith(20);
  });

  it("hands the buttons to the editor", () => {
    const { props, rerender } = setup({ clip: { start: 2, end: null } });
    fireEvent.click(screen.getByRole("button", { name: "Play video" }));
    expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Set start" }));
    expect(props.onSetStart).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Set end" }));
    expect(props.onSetEnd).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Play clip" }));
    expect(props.onPlayClip).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Clear clip" }));
    expect(props.onChange).toHaveBeenCalledWith({ start: null, end: null });
    expect(screen.getByRole("button", { name: "Set start" })).toHaveAttribute("aria-keyshortcuts", "I");
    expect(screen.getByRole("button", { name: "Set end" })).toHaveAttribute("aria-keyshortcuts", "O");

    rerender(<ClipEditor {...props} playing />);
    expect(screen.getByRole("button", { name: "Pause video" })).toBeInTheDocument();
  });

  it("does nothing on Clear clip without a clip", () => {
    const { props } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Clear clip" }));
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("sets the clip from the Start and End fields on Enter and when they lose the focus", () => {
    const { props } = setup({ clip: { start: 2, end: null } });
    const start = screen.getByLabelText("Start (seconds)");
    const end = screen.getByLabelText("End (seconds)");
    expect(start).toHaveValue("2");
    expect(end).toHaveValue("");
    expect(end).toHaveAttribute("placeholder", "20");
    fireEvent.change(start, { target: { value: "3.5" } });
    fireEvent.keyDown(start, { key: "Enter" });
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 3.5, end: null });
    fireEvent.change(end, { target: { value: "0:12" } });
    fireEvent.blur(end);
    expect(props.onChange).toHaveBeenLastCalledWith({ start: 2, end: 12 });
  });

  it("changes nothing when a field is left as it was", () => {
    const { props } = setup({ clip: { start: 2, end: null } });
    const start = screen.getByLabelText("Start (seconds)");
    fireEvent.focus(start);
    fireEvent.blur(start);
    fireEvent.keyDown(start, { key: "Enter" });
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("says why a field's time is refused, keeps it, and puts the stored one back on Escape", () => {
    const { props } = setup({ clip: { start: 2, end: 10 } });
    const start = screen.getByLabelText("Start (seconds)");
    fireEvent.change(start, { target: { value: "9.8" } });
    fireEvent.keyDown(start, { key: "Enter" });
    expect(props.onChange).not.toHaveBeenCalled();
    expect(start).toHaveAttribute("aria-invalid", "true");
    expect(start).toHaveValue("9.8");
    expect(start).toHaveAccessibleDescription("The start must be at least 0.5 s before the end (0:10.0).");
    const escape = fireEvent.keyDown(start, { key: "Escape" });
    expect(escape).toBe(false);
    expect(start).toHaveValue("2");
    expect(start).not.toHaveAttribute("aria-invalid");
    // Nothing typed: Escape is left for the editor.
    expect(fireEvent.keyDown(start, { key: "Escape" })).toBe(true);
  });

  it("waits for the video's length before it shows the timeline", () => {
    setup({ length: null });
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
    expect(screen.getByText(/length is not known yet/)).toBeInTheDocument();
    expect(screen.getByLabelText("End (seconds)")).toHaveAttribute("placeholder", "The end");
  });

  it("gives its controls 44 px targets on touch", () => {
    const { track } = setup();
    for (const name of ["Play video", "Set start", "Set end", "Play clip", "Clear clip"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("touch:min-h-11", "touch:min-w-11");
    }
    expect(screen.getByRole("slider", { name: "Clip start" })).toHaveClass("touch:w-11");
    expect(screen.getByLabelText("Start (seconds)")).toHaveClass("touch:min-h-11");
    // The playhead takes no pointer: a finger scrubs on the timeline, 44 px high.
    expect(track).toHaveClass("touch:h-11");
  });

  it("draws its buttons as the editor's other small controls", () => {
    setup();
    for (const name of ["Play video", "Set start", "Set end", "Play clip", "Clear clip"]) {
      expect(screen.getByRole("button", { name })).toHaveClass(...CONTROL_BUTTON.split(" "));
    }
  });

  describe("the playhead", () => {
    const playhead = () => screen.getByRole("slider", { name: "Playhead" });

    it("is a slider of the video's time, the line itself, before the two handles", () => {
      const { container } = setup({ clip: { start: 4, end: 10 }, time: 5 });
      expect(playhead()).toHaveAttribute("aria-valuemin", "0");
      expect(playhead()).toHaveAttribute("aria-valuemax", "20");
      expect(playhead()).toHaveAttribute("aria-valuenow", "5");
      expect(playhead()).toHaveAttribute("aria-valuetext", "0:05.0");
      expect(playhead()).toHaveAttribute("aria-orientation", "horizontal");
      // One tab stop of its own, which Tab reaches before the handles.
      expect(playhead()).toHaveAttribute("tabindex", "0");
      expect(screen.getAllByRole("slider").map((s) => s.getAttribute("aria-label"))).toEqual(["Playhead", "Clip start", "Clip end"]);
      playhead().focus();
      expect(playhead()).toHaveFocus();
      // The line, where the video is, in a box wider than it for the focus ring; the pointer goes
      // through both to the timeline.
      expect(container.querySelector("[data-playhead]")).toBe(playhead());
      expect(playhead().style.left).toBe("25%");
      expect(playhead()).toHaveClass("pointer-events-none", "w-3", "focus-visible:ring-2");
      expect(playhead().querySelector("span")).toHaveClass("w-0.5", "bg-foreground");
      expect(playhead().querySelector("span")).toHaveAttribute("aria-hidden", "true");
    });

    it("gives its values to a tenth, within the video", () => {
      const { props, rerender } = setup({ length: 12.345, time: 3.37 });
      expect(playhead()).toHaveAttribute("aria-valuemax", "12.3");
      expect(playhead()).toHaveAttribute("aria-valuenow", "3.4");
      expect(playhead()).toHaveAttribute("aria-valuetext", "0:03.4");
      rerender(<ClipEditor {...props} length={20} time={25} />);
      expect(playhead()).toHaveAttribute("aria-valuenow", "20");
      expect(playhead()).toHaveAttribute("aria-valuetext", "0:20.0");
    });

    it.each([
      { key: "ArrowLeft", shiftKey: false, to: 4.9 },
      { key: "ArrowDown", shiftKey: false, to: 4.9 },
      { key: "ArrowRight", shiftKey: false, to: 5.1 },
      { key: "ArrowUp", shiftKey: false, to: 5.1 },
      { key: "ArrowLeft", shiftKey: true, to: 4 },
      { key: "ArrowDown", shiftKey: true, to: 4 },
      { key: "ArrowRight", shiftKey: true, to: 6 },
      { key: "ArrowUp", shiftKey: true, to: 6 },
    ])("seeks to $to with $key (Shift: $shiftKey), changing no clip", ({ key, shiftKey, to }) => {
      const { props } = setup({ clip: { start: 4, end: 10 }, time: 5 });
      expect(fireEvent.keyDown(playhead(), { key, shiftKey })).toBe(false);
      expect(vi.mocked(props.onSeek).mock.calls).toEqual([[to]]);
      expect(props.onChange).not.toHaveBeenCalled();
      expect(props.onTogglePlay).not.toHaveBeenCalled();
    });

    it("lands on a tenth from a time between two, as a handle does", () => {
      const { props } = setup({ time: 3.37 });
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(3.5);
      fireEvent.keyDown(playhead(), { key: "ArrowLeft" });
      expect(props.onSeek).toHaveBeenLastCalledWith(3.3);
    });

    it("steps from where a playing video is at the press, not from the render's older time", () => {
      // A playing video's last timeupdate can be a quarter of a second old: the render says 3 while
      // the video is at 3.24.
      let live = 3.24;
      const { props } = setup({ time: 3, playing: true, currentTime: () => live });
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(3.3);
      live = 7.06;
      fireEvent.keyDown(playhead(), { key: "ArrowLeft", shiftKey: true });
      expect(props.onSeek).toHaveBeenLastCalledWith(6.1);
      // Within the video, as from the render's time.
      live = 19.98;
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(20);
      // A time the video cannot give: the render's.
      live = Number.NaN;
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(3.1);
    });

    it("goes to the clip's start and end with Home and End, the video's own ends without a clip", () => {
      const { props, rerender } = setup({ clip: { start: 4, end: 10 }, time: 5 });
      const press = (key: string) => {
        expect(fireEvent.keyDown(playhead(), { key })).toBe(false);
        return vi.mocked(props.onSeek).mock.lastCall?.[0];
      };
      expect(press("Home")).toBe(4);
      expect(press("End")).toBe(10);
      // A start alone: the clip runs to the end of the video.
      rerender(<ClipEditor {...props} clip={{ start: 3, end: null }} />);
      expect(press("Home")).toBe(3);
      expect(press("End")).toBe(20);
      // An end past the video's length: the clip plays to the video's end.
      rerender(<ClipEditor {...props} clip={{ start: null, end: 30 }} />);
      expect(press("Home")).toBe(0);
      expect(press("End")).toBe(20);
      rerender(<ClipEditor {...props} clip={{ start: null, end: null }} />);
      expect(press("Home")).toBe(0);
      expect(press("End")).toBe(20);
      expect(props.onChange).not.toHaveBeenCalled();
    });

    it("stays within the video", () => {
      const { props, rerender } = setup({ time: 0.05 });
      fireEvent.keyDown(playhead(), { key: "ArrowLeft" });
      expect(props.onSeek).toHaveBeenLastCalledWith(0);
      fireEvent.keyDown(playhead(), { key: "ArrowDown", shiftKey: true });
      expect(props.onSeek).toHaveBeenLastCalledWith(0);
      rerender(<ClipEditor {...props} time={19.95} />);
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(20);
      rerender(<ClipEditor {...props} time={19.5} />);
      fireEvent.keyDown(playhead(), { key: "ArrowUp", shiftKey: true });
      expect(props.onSeek).toHaveBeenLastCalledWith(20);
      // To the very end of a video whose length has hundredths, not past it.
      rerender(<ClipEditor {...props} length={12.345} time={12.3} />);
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(12.345);
    });

    it("plays and pauses with Space, once for a held key", () => {
      const { props } = setup({ time: 5 });
      expect(fireEvent.keyDown(playhead(), { key: " ", code: "Space" })).toBe(false);
      expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
      // A held key repeats: the repeats are taken, and toggle nothing.
      expect(fireEvent.keyDown(playhead(), { key: " ", code: "Space", repeat: true })).toBe(false);
      expect(fireEvent.keyDown(playhead(), { key: " ", code: "Space", repeat: true })).toBe(false);
      expect(props.onTogglePlay).toHaveBeenCalledTimes(1);
      expect(fireEvent.keyDown(playhead(), { key: " ", code: "Space" })).toBe(false);
      expect(props.onTogglePlay).toHaveBeenCalledTimes(2);
      // Shift is no modifier here: the editor leaves Space on a slider to the slider, so Shift+Space
      // left alone would do nothing at all.
      expect(fireEvent.keyDown(playhead(), { key: " ", code: "Space", shiftKey: true })).toBe(false);
      expect(props.onTogglePlay).toHaveBeenCalledTimes(3);
      expect(props.onSeek).not.toHaveBeenCalled();
    });

    it("keeps its value while the video plays, but for a seek of its own and as it takes the focus", () => {
      const { props, rerender } = setup({ time: 2 });
      const says = () => [playhead().getAttribute("aria-valuenow"), playhead().getAttribute("aria-valuetext")];
      expect(says()).toEqual(["2", "0:02.0"]);
      // Playing, the video reports its time about four times a second: the line follows it, and the
      // value a screen reader would read out at each change stays.
      for (const time of [2, 2.25, 2.5]) rerender(<ClipEditor {...props} time={time} playing />);
      expect(says()).toEqual(["2", "0:02.0"]);
      expect(playhead().style.left).toBe("12.5%");

      // Its own key seeks: it says where it went, and stays there as the video plays on.
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(2.6);
      rerender(<ClipEditor {...props} time={2.6} playing />);
      rerender(<ClipEditor {...props} time={2.85} playing />);
      expect(says()).toEqual(["2.6", "0:02.6"]);
      // A press on the timeline too: 5 s, 50 px into the 200 px timeline of a 20 s video.
      fireEvent.pointerDown(screen.getByRole("group", { name: "Clip" }).querySelector("[data-clip-track]")!, {
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        clientX: 150,
      });
      expect(props.onSeek).toHaveBeenLastCalledWith(5);
      rerender(<ClipEditor {...props} time={5.25} playing />);
      expect(says()).toEqual(["5", "0:05.0"]);

      // Tabbed to while the video plays, it says where the video is then, once.
      act(() => playhead().focus());
      expect(says()).toEqual(["5.3", "0:05.3"]);
      rerender(<ClipEditor {...props} time={5.5} playing />);
      expect(says()).toEqual(["5.3", "0:05.3"]);
      // Paused, it says the video's time again.
      rerender(<ClipEditor {...props} time={5.6} playing={false} />);
      expect(says()).toEqual(["5.6", "0:05.6"]);
    });

    it("reads a time that is not finite as 0, as the time beside the buttons does, and never seeks to it", () => {
      const { container, props, rerender } = setup({ time: Number.NaN });
      expect(playhead()).toHaveAttribute("aria-valuenow", "0");
      expect(playhead()).toHaveAttribute("aria-valuetext", "0:00.0");
      expect(playhead().style.left).toBe("0%");
      expect(container.querySelector("[data-clip-time]")).toHaveTextContent("0:00.0 / 0:20.0");
      fireEvent.keyDown(playhead(), { key: "ArrowRight" });
      expect(props.onSeek).toHaveBeenLastCalledWith(0.1);
      rerender(<ClipEditor {...props} time={Number.POSITIVE_INFINITY} />);
      expect(playhead()).toHaveAttribute("aria-valuenow", "0");
      fireEvent.keyDown(playhead(), { key: "ArrowLeft", shiftKey: true });
      expect(props.onSeek).toHaveBeenLastCalledWith(0);
      expect(vi.mocked(props.onSeek).mock.calls.flat().every(Number.isFinite)).toBe(true);
    });

    it("leaves keys with Ctrl, Meta or Alt, and every other key, to the editor", () => {
      const { props } = setup({ clip: { start: 4, end: 10 }, time: 5 });
      for (const modifier of ["ctrlKey", "metaKey", "altKey"]) {
        for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", " "]) {
          expect(fireEvent.keyDown(playhead(), { key, [modifier]: true })).toBe(true);
        }
      }
      // I and O among them, which the editor's own listener takes for the clip.
      for (const key of ["i", "o", "m", "Enter", "Escape", "PageUp", "PageDown", "a"]) {
        expect(fireEvent.keyDown(playhead(), { key })).toBe(true);
      }
      expect(props.onSeek).not.toHaveBeenCalled();
      expect(props.onTogglePlay).not.toHaveBeenCalled();
      expect(props.onChange).not.toHaveBeenCalled();
    });
  });

  describe("scrubbing the timeline", () => {
    it("seeks where a mouse goes down, moves and lets go, holding the pointer meanwhile", () => {
      const { props, track } = setup();
      const capture = vi.fn();
      track!.setPointerCapture = capture;
      fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 150 });
      expect(vi.mocked(props.onSeek).mock.calls).toEqual([[5]]);
      expect(capture).toHaveBeenCalledWith(1);
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 170 });
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 175 });
      // Past either end of the timeline: that end.
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 400 });
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 20 });
      fireEvent.pointerUp(track!, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 0, clientX: 180 });
      expect(vi.mocked(props.onSeek).mock.calls).toEqual([[5], [7], [7.5], [20], [0], [8]]);
      // Once it is up, a move over the timeline is only a move, a button held or not.
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 120 });
      fireEvent.pointerUp(track!, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 0, clientX: 120 });
      expect(props.onSeek).toHaveBeenCalledTimes(6);
      expect(props.onChange).not.toHaveBeenCalled();
    });

    it("follows a finger, and no other pointer", () => {
      const { props, track } = setup();
      fireEvent.pointerDown(track!, { pointerId: 7, pointerType: "touch", button: 0, clientX: 120 });
      fireEvent.pointerMove(track!, { pointerId: 8, pointerType: "touch", clientX: 250 });
      fireEvent.pointerMove(track!, { pointerId: 7, pointerType: "touch", clientX: 140 });
      // Another finger let go: this one still scrubs.
      fireEvent.pointerUp(track!, { pointerId: 8, pointerType: "touch", clientX: 250 });
      fireEvent.pointerMove(track!, { pointerId: 7, pointerType: "touch", clientX: 160 });
      fireEvent.pointerUp(track!, { pointerId: 7, pointerType: "touch", clientX: 160 });
      fireEvent.pointerMove(track!, { pointerId: 7, pointerType: "touch", clientX: 190 });
      expect(vi.mocked(props.onSeek).mock.calls).toEqual([[2], [4], [6], [6]]);
    });

    it("ends where a cancelled pointer left the video", () => {
      const { props, track } = setup();
      fireEvent.pointerDown(track!, { pointerId: 3, pointerType: "pen", button: 0, buttons: 1, clientX: 150 });
      fireEvent.pointerMove(track!, { pointerId: 3, pointerType: "pen", buttons: 1, clientX: 160 });
      fireEvent.pointerCancel(track!, { pointerId: 3, pointerType: "pen", clientX: 0 });
      fireEvent.pointerMove(track!, { pointerId: 3, pointerType: "pen", buttons: 1, clientX: 190 });
      fireEvent.pointerUp(track!, { pointerId: 3, pointerType: "pen", clientX: 190 });
      expect(vi.mocked(props.onSeek).mock.calls).toEqual([[5], [6]]);
    });

    it("takes no other mouse button", () => {
      const { props, track } = setup();
      const capture = vi.fn();
      track!.setPointerCapture = capture;
      fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 2, buttons: 2, clientX: 150 });
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 2, clientX: 170 });
      fireEvent.pointerUp(track!, { pointerId: 1, pointerType: "mouse", button: 2, buttons: 0, clientX: 170 });
      expect(props.onSeek).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });

    it("ends when the mouse moves with no button held, its release unheard", () => {
      const { props, track } = setup();
      fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 150 });
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 0, clientX: 170 });
      fireEvent.pointerMove(track!, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 190 });
      expect(vi.mocked(props.onSeek).mock.calls).toEqual([[5]]);
    });

    it("leaves a handle's drag to the handle, though the timeline never heard its last release", () => {
      const { props, track } = setup({ clip: { start: 4, end: 10 } });
      fireEvent.pointerDown(track!, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 250 });
      expect(props.onSeek).toHaveBeenLastCalledWith(15);
      // The end handle dragged to 3 s stops half a second after the start, and the video is shown
      // there, not where the mouse is.
      const end = screen.getByRole("slider", { name: "Clip end" });
      fireEvent.pointerDown(end, { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 200 });
      fireEvent.pointerMove(end, { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 130 });
      expect(props.onChange).toHaveBeenLastCalledWith({ start: 4, end: 4.5 }, expect.stringMatching(/^clip-end-drag-\d+$/));
      expect(props.onSeek).toHaveBeenLastCalledWith(4.5);
    });
  });
});
