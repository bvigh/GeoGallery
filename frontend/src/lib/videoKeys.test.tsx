import { useRef, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from "vitest";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { stubMediaPlayback } from "@/components/viewer/viewerTestUtils";
import { listenVideoKeys, useVideoKeys, type VideoKeyActions } from "@/lib/videoKeys";

function Player({
  enabled,
  showVideo = true,
  children,
}: {
  enabled?: boolean;
  showVideo?: boolean;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const keys = useVideoKeys(ref, enabled);
  return (
    <>
      {showVideo && <video data-testid="video" ref={ref} tabIndex={0} {...keys} />}
      {children}
    </>
  );
}

const SPACE = { code: "Space", key: " " };
const M = { code: "KeyM", key: "m" };

function video() {
  return screen.getByTestId<HTMLVideoElement>("video");
}

describe("useVideoKeys", () => {
  let play: MockInstance;
  let pause: MockInstance;

  beforeEach(() => {
    ({ play, pause } = stubMediaPlayback());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("toggles playback once per Space", () => {
    render(<Player />);
    fireEvent.keyDown(video(), SPACE);
    expect(play).toHaveBeenCalledOnce();
    expect(video().paused).toBe(false);

    fireEvent.keyDown(video(), SPACE);
    expect(pause).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
    expect(video().paused).toBe(true);
  });

  it("gets to a key on the video before the native controls do", () => {
    render(<Player />);
    const nativeControls = vi.fn();
    video().addEventListener("keydown", nativeControls);

    // fireEvent returns false when the event was cancelled.
    expect(fireEvent.keyDown(video(), SPACE)).toBe(false);
    expect(fireEvent.keyDown(video(), M)).toBe(false);
    expect(nativeControls).not.toHaveBeenCalled();
    expect(play).toHaveBeenCalledOnce();
  });

  it.each(["m", "M"])("toggles mute on %s", (key) => {
    render(<Player />);
    fireEvent.keyDown(video(), { key });
    expect(video().muted).toBe(true);
    fireEvent.keyDown(video(), { key });
    expect(video().muted).toBe(false);
  });

  describe("focus", () => {
    it.each([
      ["a button", <button key="c">Next</button>],
      ["a range slider", <input key="c" type="range" aria-label="target" />],
    ])("keeps both keys with focus on %s", (_name, control) => {
      const { container } = render(<Player>{control}</Player>);
      const target = container.querySelector("button, input")!;
      expect(fireEvent.keyDown(target, SPACE)).toBe(false);
      expect(play).toHaveBeenCalledOnce();
      fireEvent.keyDown(target, M);
      expect(video().muted).toBe(true);
    });

    it("keeps both keys with focus nowhere", () => {
      render(<Player />);
      fireEvent.keyDown(document.body, SPACE);
      fireEvent.keyDown(document.body, M);
      expect(play).toHaveBeenCalledOnce();
      expect(video().muted).toBe(true);
    });

    it.each([
      ["a text field", <input key="c" />],
      ["a checkbox", <input key="c" type="checkbox" />],
      ["a textarea", <textarea key="c" />],
      ["a select", <select key="c" />],
    ])("leaves both keys to %s", (_name, control) => {
      const { container } = render(<Player>{control}</Player>);
      const target = container.querySelector("input, textarea, select")!;
      expect(fireEvent.keyDown(target, SPACE)).toBe(true);
      expect(fireEvent.keyDown(target, M)).toBe(true);
      expect(play).not.toHaveBeenCalled();
      expect(video().muted).toBe(false);
    });

    it("leaves both keys to editable text", () => {
      render(
        <Player>
          <div data-testid="editable" />
        </Player>
      );
      const target = screen.getByTestId("editable");
      // jsdom does not implement isContentEditable.
      Object.defineProperty(target, "isContentEditable", { value: true });
      expect(fireEvent.keyDown(target, SPACE)).toBe(true);
      expect(fireEvent.keyDown(target, M)).toBe(true);
      expect(play).not.toHaveBeenCalled();
    });
  });

  it("toggles once while a key is held", () => {
    render(<Player />);
    fireEvent.keyDown(video(), SPACE);
    // Still cancelled, or the native controls would take the repeats.
    expect(fireEvent.keyDown(video(), { ...SPACE, repeat: true })).toBe(false);
    expect(play).toHaveBeenCalledOnce();
    expect(pause).not.toHaveBeenCalled();
    fireEvent.keyDown(video(), M);
    fireEvent.keyDown(video(), { ...M, repeat: true });
    expect(video().muted).toBe(true);
  });

  it.each(["ctrlKey", "metaKey", "altKey"])("leaves the key to the browser with %s", (modifier) => {
    render(<Player />);
    expect(fireEvent.keyDown(video(), { ...M, [modifier]: true })).toBe(true);
    expect(fireEvent.keyDown(video(), { ...SPACE, [modifier]: true })).toBe(true);
    expect(video().muted).toBe(false);
    expect(play).not.toHaveBeenCalled();
  });

  it("ignores other keys", () => {
    render(<Player />);
    expect(fireEvent.keyDown(video(), { code: "KeyK", key: "k" })).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  it("leaves both keys to a dialog over the video, even with focus outside it", () => {
    render(
      <Player>
        <Dialog open>
          <DialogContent>
            <DialogTitle>Albums</DialogTitle>
            <DialogDescription>Pick some</DialogDescription>
          </DialogContent>
        </Dialog>
      </Player>
    );
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(true);
    expect(fireEvent.keyDown(document.body, M)).toBe(true);
    expect(play).not.toHaveBeenCalled();
    expect(video().muted).toBe(false);
  });

  it("does not touch the keys without a video", () => {
    render(<Player showVideo={false} />);
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(true);
    expect(fireEvent.keyDown(document.body, M)).toBe(true);
  });

  it("does nothing while disabled, and works again when enabled", () => {
    const { rerender } = render(<Player enabled={false} />);
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(true);
    expect(play).not.toHaveBeenCalled();

    rerender(<Player enabled />);
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(false);
    expect(play).toHaveBeenCalledOnce();
  });

  it("stops listening when unmounted", () => {
    const { unmount } = render(<Player />);
    unmount();
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  describe("focus left in the native controls", () => {
    const CHANGES = ["play", "pause", "seeked", "volumeChange"] as const;

    it.each(CHANGES)("moves off the video after a mouse caused %s", (change) => {
      render(<Player />);
      video().focus();
      fireEvent[change](video());
      expect(document.activeElement).toBe(document.body);
    });

    it.each(CHANGES)("stays on a control reached with Tab through %s", (change) => {
      render(<Player />);
      fireEvent.keyDown(document.body, { key: "Tab" });
      video().focus();
      fireEvent[change](video());
      expect(document.activeElement).toBe(video());
    });

    it("moves off again once the mouse is back after a Tab", () => {
      render(<Player />);
      fireEvent.keyDown(document.body, { key: "Tab" });
      video().focus();
      fireEvent.pointerMove(document.body);
      fireEvent.pause(video());
      expect(document.activeElement).toBe(document.body);
    });

    it("does not take focus from anything else", () => {
      render(
        <Player>
          <button>Next</button>
        </Player>
      );
      const next = screen.getByRole("button", { name: "Next" });
      next.focus();
      fireEvent.pause(video());
      expect(document.activeElement).toBe(next);
    });
  });
});

// Firefox clicks a focused button on the Space keyup unless that keyup is cancelled, whatever
// happened to the keydown. jsdom clicks nothing on a key, so these look at the keyup itself.
describe("listenVideoKeys", () => {
  let togglePlayback: Mock<() => void>;
  let toggleMute: Mock<() => void>;
  // What the listener is given: null while there is no video on screen.
  let actions: VideoKeyActions | null;
  let stop: () => void;

  beforeEach(() => {
    togglePlayback = vi.fn();
    toggleMute = vi.fn();
    actions = { togglePlayback, toggleMute };
    stop = listenVideoKeys(() => actions);
  });

  afterEach(() => {
    stop();
    cleanup();
    vi.restoreAllMocks();
  });

  // A key event as a browser sends it, to the element with the focus (window with none).
  function send(type: "keydown" | "keyup", init: KeyboardEventInit, target: EventTarget = window): KeyboardEvent {
    const e = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  }

  it("prevents the default of the Space keyup after a keydown it handled", () => {
    render(<button>Pause</button>);
    const button = screen.getByRole("button", { name: "Pause" });
    // Whether the keyup was already cancelled when it got to the button, where a browser clicks.
    const cancelledAtButton: boolean[] = [];
    button.addEventListener("keyup", (e) => cancelledAtButton.push(e.defaultPrevented));

    expect(send("keydown", SPACE, button).defaultPrevented).toBe(true);
    expect(send("keyup", SPACE, button).defaultPrevented).toBe(true);
    expect(cancelledAtButton).toEqual([true]);
    expect(togglePlayback).toHaveBeenCalledOnce();

    // With the focus nowhere, too.
    expect(send("keydown", SPACE).defaultPrevented).toBe(true);
    expect(send("keyup", SPACE).defaultPrevented).toBe(true);
    expect(togglePlayback).toHaveBeenCalledTimes(2);
  });

  describe("a keydown that stays with the page", () => {
    it("leaves a Space keyup alone when the keydown went to a text field", () => {
      render(<input aria-label="name" />);
      const field = screen.getByRole("textbox", { name: "name" });
      expect(send("keydown", SPACE, field).defaultPrevented).toBe(false);
      expect(send("keyup", SPACE, field).defaultPrevented).toBe(false);
      expect(togglePlayback).not.toHaveBeenCalled();
    });

    it("leaves a Space keyup alone when the keydown went to a dialog", () => {
      render(
        <Dialog open>
          <DialogContent>
            <DialogTitle>Albums</DialogTitle>
            <DialogDescription>Pick some</DialogDescription>
            <button>Add</button>
          </DialogContent>
        </Dialog>
      );
      const add = screen.getByRole("button", { name: "Add" });
      expect(send("keydown", SPACE, add).defaultPrevented).toBe(false);
      expect(send("keyup", SPACE, add).defaultPrevented).toBe(false);
      // With the focus fallen back to the page behind it, too.
      expect(send("keydown", SPACE).defaultPrevented).toBe(false);
      expect(send("keyup", SPACE).defaultPrevented).toBe(false);
      expect(togglePlayback).not.toHaveBeenCalled();
    });

    it("leaves a Space keyup alone when the keydown went to no actions", () => {
      actions = null;
      expect(send("keydown", SPACE).defaultPrevented).toBe(false);
      expect(send("keyup", SPACE).defaultPrevented).toBe(false);
    });

    it("leaves a Space keyup alone when the keydown came with a modifier", () => {
      expect(send("keydown", { ...SPACE, ctrlKey: true }).defaultPrevented).toBe(false);
      expect(send("keyup", { ...SPACE, ctrlKey: true }).defaultPrevented).toBe(false);
      expect(togglePlayback).not.toHaveBeenCalled();
    });

    it("leaves a Space keyup alone when no keydown came before it", () => {
      expect(send("keyup", SPACE).defaultPrevented).toBe(false);
    });
  });

  it("prevents one keyup per keydown, a held key included", () => {
    send("keydown", SPACE);
    expect(send("keyup", SPACE).defaultPrevented).toBe(true);
    expect(send("keyup", SPACE).defaultPrevented).toBe(false);

    send("keydown", SPACE);
    expect(send("keydown", { ...SPACE, repeat: true }).defaultPrevented).toBe(true);
    expect(send("keydown", { ...SPACE, repeat: true }).defaultPrevented).toBe(true);
    expect(send("keyup", SPACE).defaultPrevented).toBe(true);
    expect(send("keyup", SPACE).defaultPrevented).toBe(false);

    // One toggle per press, and none from a keyup.
    expect(togglePlayback).toHaveBeenCalledTimes(2);
  });

  it("prevents the keyup when only a repeat of the keydown was handled", () => {
    // The video came on screen while the key was down.
    actions = null;
    expect(send("keydown", SPACE).defaultPrevented).toBe(false);
    actions = { togglePlayback, toggleMute };
    expect(send("keydown", { ...SPACE, repeat: true }).defaultPrevented).toBe(true);
    expect(send("keyup", SPACE).defaultPrevented).toBe(true);
    expect(togglePlayback).not.toHaveBeenCalled();
  });

  it("still prevents the keyup of a held Space whose later repeats stay with the page", () => {
    send("keydown", SPACE);
    // Ctrl pressed while Space is down: the repeats carry it, and the press is still the one taken.
    expect(send("keydown", { ...SPACE, repeat: true, ctrlKey: true }).defaultPrevented).toBe(false);
    expect(send("keyup", { ...SPACE, ctrlKey: true }).defaultPrevented).toBe(true);
    expect(togglePlayback).toHaveBeenCalledOnce();
  });

  it("forgets a keyup that never came once a new press stays with the page", () => {
    render(<input type="checkbox" aria-label="pick" />);
    const checkbox = screen.getByRole("checkbox", { name: "pick" });
    // The window lost the focus with Space down, so its keyup went elsewhere.
    send("keydown", SPACE);
    expect(send("keydown", SPACE, checkbox).defaultPrevented).toBe(false);
    // A browser ticks the checkbox on this keyup.
    expect(send("keyup", SPACE, checkbox).defaultPrevented).toBe(false);
  });

  it("leaves the keyup of M alone", () => {
    expect(send("keydown", M).defaultPrevented).toBe(true);
    expect(send("keyup", M).defaultPrevented).toBe(false);
    expect(toggleMute).toHaveBeenCalledOnce();

    // Pressed and let go while Space is down: Space's own keyup is still the one prevented.
    send("keydown", SPACE);
    send("keydown", M);
    expect(send("keyup", M).defaultPrevented).toBe(false);
    expect(send("keyup", SPACE).defaultPrevented).toBe(true);
  });

  describe("with some of the actions only", () => {
    const C = { code: "KeyC", key: "c" };

    it.each(["c", "C"])("changes the subtitles on %s, once while it is held", (key) => {
      const cycleSubtitles = vi.fn();
      actions = { cycleSubtitles };
      expect(send("keydown", { code: "KeyC", key }).defaultPrevented).toBe(true);
      expect(send("keydown", { code: "KeyC", key, repeat: true }).defaultPrevented).toBe(true);
      expect(cycleSubtitles).toHaveBeenCalledOnce();
      // Copying stays the browser's.
      expect(send("keydown", { ...C, ctrlKey: true }).defaultPrevented).toBe(false);
      expect(cycleSubtitles).toHaveBeenCalledOnce();
    });

    it("leaves a key without an action to the page, and to the other listeners", () => {
      // Two at once, as over a flat video: the player's own Space and M, and the subtitles' C.
      const cycleSubtitles = vi.fn();
      const stopSubtitles = listenVideoKeys(() => ({ cycleSubtitles }));
      expect(send("keydown", C).defaultPrevented).toBe(true);
      expect(cycleSubtitles).toHaveBeenCalledOnce();
      send("keydown", SPACE);
      send("keydown", M);
      expect(togglePlayback).toHaveBeenCalledOnce();
      expect(toggleMute).toHaveBeenCalledOnce();
      stopSubtitles();
      expect(send("keydown", C).defaultPrevented).toBe(false);

      actions = {};
      expect(send("keydown", SPACE).defaultPrevented).toBe(false);
      expect(send("keyup", SPACE).defaultPrevented).toBe(false);
      expect(send("keydown", M).defaultPrevented).toBe(false);
    });
  });

  it("removes both listeners on cleanup", () => {
    // A keydown is handled, so its keyup would be prevented by a listener left behind.
    send("keydown", SPACE);
    stop();
    expect(send("keyup", SPACE).defaultPrevented).toBe(false);
    expect(send("keydown", SPACE).defaultPrevented).toBe(false);
    expect(send("keydown", M).defaultPrevented).toBe(false);
    expect(togglePlayback).toHaveBeenCalledOnce();
    expect(toggleMute).not.toHaveBeenCalled();
  });
});

describe("useVideoKeys and the Space keyup", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("prevents the keyup of a Space that toggled the video, with the focus on a button", () => {
    const { play } = stubMediaPlayback();
    render(
      <Player>
        <button>Next</button>
      </Player>
    );
    const next = screen.getByRole("button", { name: "Next" });
    // fireEvent returns false when the event was cancelled.
    expect(fireEvent.keyDown(next, SPACE)).toBe(false);
    expect(fireEvent.keyUp(next, SPACE)).toBe(false);
    expect(fireEvent.keyUp(next, SPACE)).toBe(true);
    expect(play).toHaveBeenCalledOnce();
  });

  it("leaves the keyup alone without a video, and once unmounted", () => {
    stubMediaPlayback();
    const { rerender, unmount } = render(<Player showVideo={false} />);
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(true);
    expect(fireEvent.keyUp(document.body, SPACE)).toBe(true);

    rerender(<Player />);
    expect(fireEvent.keyDown(document.body, SPACE)).toBe(false);
    unmount();
    expect(fireEvent.keyUp(document.body, SPACE)).toBe(true);
  });
});
