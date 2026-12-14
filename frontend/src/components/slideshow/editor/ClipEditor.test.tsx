import { fireEvent, render, screen } from "@testing-library/react";
import { useReducer, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { editorReducer, initialEditor } from "@/lib/slideshowEdit";
import type { SavedSlideshow } from "@/types";
import type { Clip } from "./clip";
import { ClipEditor, type ClipEditorProps } from "./ClipEditor";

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
    setup();
    for (const name of ["Play video", "Set start", "Set end", "Play clip", "Clear clip"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("touch:min-h-11", "touch:min-w-11");
    }
    expect(screen.getByRole("slider", { name: "Clip start" })).toHaveClass("touch:w-11");
    expect(screen.getByLabelText("Start (seconds)")).toHaveClass("touch:min-h-11");
  });
});
