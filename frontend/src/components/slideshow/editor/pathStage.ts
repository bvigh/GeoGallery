// What the saved slideshow editor's stage and its camera path controls share (#104;
// docs/slideshow.md, Step 3): the shape of screen the stage previews the entry on, the stage's
// handle on the view and the playhead, and the state of a 360° video's own keyframes. The
// arithmetic of the frame is here too, pure, so it is tested without a layout.
import type { StageView } from "@/lib/cameraPath";
import type { Size } from "@/lib/zoom";
import type { CameraPath, OrientationKeyframe } from "@/types";

// ── The stage's slide ────────────────────────────────────────────────────────

// What the stage's slide is put at on each frame (useStageSlide). time: the path's time, a video's
// currentTime and a photo's fraction of its slide (the playhead). playing: whether that time runs,
// which is the only time that counts down the hold after a drag, as the show's playing time does. A
// time that moves while it does not run is a seek.
export interface StageClock {
  time(): number;
  playing(): boolean;
}

// What the slide follows: the entry's own path, and a 360° video's own keyframes (null: none, or not
// loaded). Compared by identity on every frame, so a caller keeps both objects while they stay as
// they are.
export interface StagePath {
  readonly path: CameraPath | null;
  readonly own: readonly OrientationKeyframe[] | null;
}

// The stage's hold on its slide, for the frame's gestures and keys and for the camera path controls.
// Null while there is no slide.
export interface StageSlide {
  // The view a keyframe would store now (SlideEdit.view), null without an edit API.
  view(): StageView | null;
  // Holds this view, as a drag does (SlideEdit.look).
  look(view: StageView): void;
  // Puts the slide at t at once, ending a look; with `path`, it follows that from now on (written
  // into the hook's path ref too, so the next frame does not take it back).
  snap(t: number, path?: StagePath): void;
}

// ── The preview's shape ──────────────────────────────────────────────────────

// The screen the stage shows the entry on. "screen": the author's own screen, as the slideshow
// fills it in full screen; the others are fixed shapes, 9:16 a phone held upright. Never stored:
// the editor's stage keeps it for the editing session, across entries, and a new editor starts on
// "screen".
export type PreviewShape = "screen" | "16:9" | "4:3" | "9:16";

export const PREVIEW_SHAPES: readonly { readonly shape: PreviewShape; readonly label: string }[] = [
  { shape: "screen", label: "Your screen" },
  { shape: "16:9", label: "16:9" },
  { shape: "4:3", label: "4:3" },
  { shape: "9:16", label: "9:16" },
];

const FIXED_ASPECTS: Record<Exclude<PreviewShape, "screen">, number> = {
  "16:9": 16 / 9,
  "4:3": 4 / 3,
  "9:16": 9 / 16,
};

// When nothing says what the screen is.
const FALLBACK_ASPECT = 16 / 9;

// What screenAspect reads of window.screen and the window.
export interface ScreenInfo {
  readonly screen: { readonly width: number; readonly height: number; readonly orientation?: { readonly type?: string } | null } | null;
  readonly inner: Size;
}

// The author's screen as width / height, the way it is held now. Browsers report the screen's
// size as it is turned, except Safari on an iPhone, which always reports it upright: where the
// orientation API says otherwise, the two sides swap. A screen of no size (a test's, a headless
// browser's) gives way to the window's size, and that to 16:9.
export function screenAspect(info: ScreenInfo): number {
  const s = info.screen;
  if (s && s.width > 0 && s.height > 0) {
    const type = s.orientation?.type ?? "";
    const long = Math.max(s.width, s.height);
    const short = Math.min(s.width, s.height);
    if (type.startsWith("portrait")) return short / long;
    if (type.startsWith("landscape")) return long / short;
    return s.width / s.height;
  }
  if (info.inner.width > 0 && info.inner.height > 0) return info.inner.width / info.inner.height;
  return FALLBACK_ASPECT;
}

// The browser's own ScreenInfo, read when the frame is sized.
export function browserScreen(): ScreenInfo {
  const s = typeof window !== "undefined" ? window.screen : null;
  return {
    screen: s ? { width: s.width, height: s.height, orientation: s.orientation ?? null } : null,
    inner: typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : { width: 0, height: 0 },
  };
}

// The preview's width / height.
export function previewAspect(shape: PreviewShape, info: ScreenInfo): number {
  return shape === "screen" ? screenAspect(info) : FIXED_ASPECTS[shape];
}

// The largest rectangle of this aspect that fits the box, in whole pixels (rounded down, so it
// never overflows the box). A box with no size or one of infinite size, or an aspect that is not a
// positive number, gives 0 × 0.
export function frameSize(box: Size, aspect: number): Size {
  const { width, height } = box;
  if (!(width > 0 && height > 0 && aspect > 0) || !Number.isFinite(width + height + aspect)) return { width: 0, height: 0 };
  if (box.width / box.height > aspect) {
    return { width: Math.max(1, Math.floor(box.height * aspect)), height: Math.floor(box.height) };
  }
  return { width: Math.floor(box.width), height: Math.max(1, Math.floor(box.width / aspect)) };
}

// ── The stage's handle ───────────────────────────────────────────────────────

// Why the stage cannot give a view: the picture is still loading (or the slide not drawn yet), it
// could not be loaded (its URLs, or the picture or video itself; the stage says so with Try again
// where there is one), or there is no view to give (a 360° entry without WebGL, or after the
// browser took the context).
export type PathStageBlock = "loading" | "failed" | "no-view";

// What the stage on screen tells the camera path controls about the entry it shows. The stage
// reports a new object whenever `ready`, `blocked` or `videoLength` changes, and null once it
// unmounts (another entry, the player opened over the editor). The functions read the stage's
// current state, so the object stays the same while the playhead moves.
export interface PathStage {
  // The entry it shows (EditorEntry.key): the controls act only on a stage of the active entry.
  readonly entryKey: string;
  // The view can be read and the playhead moved: the picture is in and its slide drawn.
  readonly ready: boolean;
  // Why not, while not ready.
  readonly blocked: PathStageBlock | null;
  // A video's length in seconds once the file says (else the server's), null while not known and
  // for a photo.
  readonly videoLength: number | null;
  // The view a keyframe would store now (SlideEdit.view), null while not ready.
  view(): StageView | null;
  // The playhead in path time: a photo's fraction of its slide (0..1), a video's own seconds.
  time(): number;
  // Pauses, moves the playhead to t and puts the view on the path there at once, ending a look.
  // With `motion`, the stage follows that path from now on (a change just dispatched, before the
  // render that brings it to the stage).
  goTo(t: number, motion?: CameraPath | null): void;
  // Brings the stage into view: in a phone's scrolling column, the keyframe list is below it.
  reveal(): void;
}

// ── A 360° video's own keyframes ─────────────────────────────────────────────

// The item's own keyframes (GET /api/media/{id}/keyframes, or the item's inline ones), which a
// 360° video entry without a path of its own follows. "none" for any other item. Never another
// item's: an item not asked about yet is "loading".
export type ItemKeyframes =
  | { readonly status: "none" }
  | { readonly status: "loading"; readonly mediaId: string }
  | { readonly status: "ready"; readonly mediaId: string; readonly keyframes: readonly OrientationKeyframe[] }
  | { readonly status: "failed"; readonly mediaId: string; retry(): void };
