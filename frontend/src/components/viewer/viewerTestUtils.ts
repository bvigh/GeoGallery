// Shared by the 360° viewer tests. jsdom has no WebGL, no layout and no pointer capture.
import { createElement, type ReactNode } from "react";
import { act } from "@testing-library/react";
import { vi } from "vitest";
import type * as THREE from "three";
import { VideoSoundContext } from "@/lib/videoSound";
import { toTransform } from "@/lib/zoom";

// jsdom has no media playback. Like a real element, `paused` follows play and pause; load does
// nothing (jsdom's own only logs that it is not implemented). Undo with vi.restoreAllMocks() or
// mockRestore().
export function stubMediaPlayback() {
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: false, configurable: true });
    return Promise.resolve();
  });
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { value: true, configurable: true });
  });
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  return { play, pause, load };
}

// A render wrapper: a full-size player's videos start as `startMuted` says, as they do once
// VideoSoundProvider has the user's setting. Without it they start muted, as the app's do until then.
export function withVideoSound(startMuted: boolean) {
  return function VideoSoundWrapper({ children }: { children: ReactNode }) {
    return createElement(VideoSoundContext.Provider, { value: { startMuted, report: () => {} } }, children);
  };
}

// A cue as the browser hands it over: its markup comes as a new fragment each time.
export function fakeCue(html: string): VTTCue {
  const template = document.createElement("template");
  template.innerHTML = html;
  return { getCueAsHTML: () => template.content.cloneNode(true) as DocumentFragment } as VTTCue;
}

// What stubTextTracks gives a <track>.
export interface FakeTextTrack extends EventTarget {
  mode: TextTrackMode;
  // The cues due from now on, as a playing video brings them.
  due: (...cues: VTTCue[]) => void;
}

// jsdom has no text tracks. These keep to what browsers do where the app relies on it: a new track is
// disabled, a change of mode fires one "change" on the video's list once the script is done, and a
// disabled track has no active cues. With the Fullscreen API, which jsdom lacks too, so a video's
// subtitles are the app's to draw; setFullscreen(element) goes there and back. Returns the cleanup.
export function stubTextTracks() {
  const lists = new WeakMap<Element, EventTarget>();
  const tracks = new WeakMap<Element, FakeTextTrack>();
  const pending = new WeakSet<EventTarget>();

  function listOf(video: Element): EventTarget {
    let list = lists.get(video);
    if (!list) lists.set(video, (list = new EventTarget()));
    return list;
  }

  function changed(video: Element | null) {
    const list = video && listOf(video);
    if (!list || pending.has(list)) return;
    pending.add(list);
    queueMicrotask(() => {
      pending.delete(list);
      list.dispatchEvent(new Event("change"));
    });
  }

  class Track extends EventTarget implements FakeTextTrack {
    private on: TextTrackMode = "disabled";
    private cues: VTTCue[] = [];
    constructor(private el: HTMLTrackElement) {
      super();
    }
    get mode() {
      return this.on;
    }
    set mode(mode: TextTrackMode) {
      if (mode === this.on) return;
      this.on = mode;
      changed(this.el.parentElement);
    }
    get activeCues() {
      return this.on === "disabled" ? null : this.cues;
    }
    due(...cues: VTTCue[]) {
      this.cues = cues;
      if (this.on !== "disabled") this.dispatchEvent(new Event("cuechange"));
    }
  }

  let fullscreen: Element | null = null;
  const undo = [
    define(HTMLMediaElement.prototype, "textTracks", function (this: HTMLMediaElement) {
      return listOf(this);
    }),
    define(HTMLTrackElement.prototype, "track", function (this: HTMLTrackElement) {
      let track = tracks.get(this);
      if (!track) tracks.set(this, (track = new Track(this)));
      return track;
    }),
    define(document, "fullscreenEnabled", () => true),
    define(document, "fullscreenElement", () => fullscreen),
  ];

  return {
    restore: () => undo.forEach((fn) => fn()),
    setFullscreen(element: Element | null) {
      fullscreen = element;
      act(() => {
        document.dispatchEvent(new Event("fullscreenchange"));
      });
    },
  };
}

// The video's tracks by language, as stubTextTracks made them.
export function textTrack(video: HTMLVideoElement, language: string): FakeTextTrack {
  const el = [...video.querySelectorAll("track")].find((t) => t.srclang === language);
  if (!el) throw new Error(`no ${language} track`);
  return el.track as unknown as FakeTextTrack;
}

// "ar:disabled en:showing": every track's language and mode, in order.
export function trackModes(video: HTMLVideoElement): string {
  return [...video.querySelectorAll("track")].map((t) => `${t.srclang}:${t.track.mode}`).join(" ");
}

// A getter in place of a property, and back.
function define(target: object, name: string, get: () => unknown): () => void {
  const own = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { get, configurable: true });
  return () => {
    if (own) Object.defineProperty(target, name, own);
    else delete (target as Record<string, unknown>)[name];
  };
}

// Where a zoomed or moved picture is drawn, as the transform it would have at its box's own size. A
// zoomed photo is laid out larger and scaled back down (zoom.ts's placement), so its own transform
// does not say. The factors are powers of two, so the numbers come back exactly.
export function drawnTransform(el: HTMLElement): string {
  const { width, height, transform } = el.style;
  const m = /^translate\((\S+)px, (\S+)px\) scale\((\S+)\)$/.exec(transform);
  if (!m || width !== height || !/^\d+%$/.test(width)) throw new Error(`not a placed picture: "${el.style.cssText}"`);
  const factor = parseFloat(width) / 100;
  return toTransform({ x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) * factor });
}

// What the fake renderer last drew with, and the renderer's lifecycle calls in order. live: the
// renderers made and not yet given up (forceContextLoss), each of which is a WebGL context in a
// browser; peak: the most there were at once since resetRendered().
export const rendered: {
  count: number;
  camera: THREE.PerspectiveCamera | null;
  scene: THREE.Scene | null;
  log: string[];
  live: number;
  peak: number;
} = { count: 0, camera: null, scene: null, log: [], live: 0, peak: 0 };

// Set to make the next renderers throw like three.js does without a WebGL context.
export const fakeGL = { fail: false };

export function resetRendered() {
  rendered.count = 0;
  rendered.camera = null;
  rendered.scene = null;
  rendered.log = [];
  rendered.live = 0;
  rendered.peak = 0;
  fakeGL.fail = false;
}

// For vi.mock("three"): the real three.js with a WebGLRenderer that only records.
export function withFakeRenderer(actual: typeof THREE) {
  class FakeRenderer {
    domElement = document.createElement("canvas");
    private lost = false;
    constructor() {
      if (fakeGL.fail) throw new Error("Error creating WebGL context.");
      rendered.live++;
      rendered.peak = Math.max(rendered.peak, rendered.live);
    }
    setPixelRatio() {}
    setSize() {}
    render(scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
      rendered.count++;
      rendered.camera = camera;
      rendered.scene = scene;
    }
    dispose() {
      rendered.log.push("renderer.dispose");
    }
    forceContextLoss() {
      rendered.log.push("renderer.forceContextLoss");
      if (this.lost) return;
      this.lost = true;
      rendered.live = Math.max(0, rendered.live - 1);
    }
  }
  return { ...actual, WebGLRenderer: FakeRenderer };
}

// The sphere's mesh in the last rendered scene.
export function renderedMesh(): THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial> {
  const mesh = rendered.scene?.children[0];
  if (!mesh) throw new Error("nothing rendered");
  return mesh as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
}

// Every element reports this size; change it and fire a resize to "turn the phone".
export function stubLayout(size: { w: number; h: number }) {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => size.w);
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => size.h);
}

// OrbitControls captures the first pointer; jsdom lacks the methods.
export function stubPointerCapture() {
  const proto = Element.prototype as unknown as Record<string, unknown>;
  const names = ["setPointerCapture", "releasePointerCapture"];
  const saved = names.map((name) => Object.getOwnPropertyDescriptor(proto, name));
  for (const name of names) proto[name] = () => {};
  return () => {
    names.forEach((name, i) => {
      const d = saved[i];
      if (d) Object.defineProperty(proto, name, d);
      else delete proto[name];
    });
  };
}

export function pointer(
  el: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  id: number,
  x: number,
  y: number,
  pointerType: "touch" | "mouse" = "touch"
) {
  act(() => {
    el.dispatchEvent(
      new PointerEvent(type, { pointerId: id, pointerType, clientX: x, clientY: y, button: 0, bubbles: true, cancelable: true })
    );
  });
}

// Two fingers spread symmetrically around (cx, cy) from `from` to `to` px apart.
export function pinch(el: Element, cx: number, cy: number, from: number, to: number) {
  pointer(el, "pointerdown", 1, cx - from / 2, cy);
  pointer(el, "pointerdown", 2, cx + from / 2, cy);
  for (let step = 1; step <= 4; step++) {
    const d = from + ((to - from) * step) / 4;
    pointer(el, "pointermove", 1, cx - d / 2, cy);
    pointer(el, "pointermove", 2, cx + d / 2, cy);
  }
  pointer(el, "pointerup", 2, cx + to / 2, cy);
  pointer(el, "pointerup", 1, cx - to / 2, cy);
}

export function wheel(el: Element, deltaY: number, ctrlKey = false) {
  const e = new WheelEvent("wheel", { deltaY, ctrlKey, bubbles: true, cancelable: true });
  act(() => {
    el.dispatchEvent(e);
  });
  return e;
}

// Replaces requestAnimationFrame, so a test steps the render loop itself: run() runs the frames
// queued so far, as one browser frame.
export function manualFrames() {
  let queue = new Map<number, FrameRequestCallback>();
  let next = 1;
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    queue.set(next, cb);
    return next++;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
    queue.delete(id);
  });
  return {
    run() {
      const due = [...queue.values()];
      queue = new Map();
      act(() => due.forEach((cb) => cb(performance.now())));
    },
  };
}
