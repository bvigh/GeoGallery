// The editor stage's layout classes, apart from the component so that tailwind.config.test.ts can
// build them and read the CSS they make.

// The box the picture fills: a fixed share of the screen on a phone, where the column scrolls, and
// what is left beside the panel from sm on, never less than 12rem: the controls under it (a clip
// editor, the camera path's row) would otherwise squeeze it to nothing in a short window, and the
// Preview column scrolls instead (PREVIEW_COLUMN). A phone held sideways stacks as one held
// upright: its few hundred pixels of height could not fit the picture and a clip editor side by
// side.
export const MEDIA_BOX =
  "relative flex h-[38vh] min-h-48 items-center justify-center overflow-clip-safe bg-black sm:h-auto sm:flex-1 short:h-[70vh] short:min-h-0 short:flex-none";

// The editor's Preview column (SlideshowEditor): the stage beside the panel from sm on, scrolling
// when the picture's 12rem and the controls under it do not fit; a phone's column, held either
// way, scrolls as a whole.
export const PREVIEW_COLUMN =
  "flex shrink-0 flex-col bg-black sm:min-h-0 sm:flex-1 sm:shrink sm:overflow-y-auto short:flex-none short:overflow-visible";

// The column of an inner stage (EditorStage): the frame's box, and under it the timeline and the
// camera path. As tall as they need from sm on, so that the box keeps its 12rem.
export const STAGE_COLUMN = "flex flex-col sm:flex-1 short:flex-none";

// The box around the frame (StageFrame), merged into MEDIA_BOX: grey, so that the frame's shape,
// the screen the entry is previewed on, shows against it.
export const FRAME_AROUND = "bg-neutral-800";

// The frame's edge, on the element around it: a 1 px line just outside the frame. It stands about
// 3.7:1 against the grey and 5:1 against the frame's black, where the black frame on the grey alone
// is about 1.4:1, so the preview's shape shows also where a picture's own black bars meet the grey.
// Where the frame meets the box, the box's clip hides it.
export const FRAME_EDGE = "ring-1 ring-white/40";

// The frame's focus ring, on an element after the frame (Tailwind's peer) that lies over it. Not
// on the frame itself: an inset shadow there would be under the slide's layer, which fills the
// frame, and an outline outside it would be cut off by the box's clip wherever the frame fills the
// box. White inside black, so it shows on any picture.
export const FOCUS_RING =
  "pointer-events-none absolute inset-0 z-10 opacity-0 peer-focus-visible:opacity-100 shadow-[inset_0_0_0_2px_#fff,inset_0_0_0_4px_#000]";

// The frame's class for a 360° entry (StageFrame), beside the classes every frame has: the sphere's
// canvas takes its own drag, wheel and pinch.
//
// The sphere's canvas takes every touch (OrbitControls gives it touch-action: none, inline). In
// the scrolling column of a phone, held either way, that would make the stage a place no swipe
// scrolls from, and held sideways the stage (70vh) is taller than what the column shows below the
// header, so the clip editor and the entry's settings under it could not be reached by touch at
// all. There a vertical swipe scrolls the column, wherever it starts, and a drag that starts
// sideways turns the view (and may then tilt it: the browser leaves the rest of a gesture it did
// not take to the page). From sm on the canvas keeps every touch: the Preview column scrolls there
// only in a short window, and a swipe beside the picture or on the controls scrolls it.
// !important: a stylesheet's normal rule loses to an inline style.
export const SPHERE_STAGE =
  "[&_canvas]:![touch-action:pan-y] sm:[&_canvas]:![touch-action:none] short:[&_canvas]:![touch-action:pan-y]";
