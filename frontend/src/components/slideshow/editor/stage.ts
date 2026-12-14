// The editor stage's layout classes, apart from the component so that tailwind.config.test.ts can
// build them and read the CSS they make.

// The box the picture fills: a fixed share of the screen on a phone, where the column scrolls, and
// what is left beside the panel from sm on. A phone held sideways stacks as one held upright: its
// few hundred pixels of height could not fit the picture and a clip editor side by side.
export const MEDIA_BOX =
  "relative flex h-[38vh] min-h-48 items-center justify-center overflow-clip-safe bg-black sm:h-auto sm:min-h-0 sm:flex-1 short:h-[70vh] short:min-h-0 short:flex-none";

// The element a 360° entry's slide draws in: the whole box, named as the flat picture is, and
// empty of anything React renders, since the slide owns its children.
//
// The sphere's canvas takes every touch (OrbitControls gives it touch-action: none, inline). In
// the scrolling column of a phone, held either way, that would make the stage a place no swipe
// scrolls from, and held sideways the stage (70vh) is taller than what the column shows below the
// header, so the clip editor and the entry's settings under it could not be reached by touch at
// all. There a vertical swipe scrolls the column, wherever it starts, as on a flat picture, and a
// drag that starts sideways turns the view (and may then tilt it: the browser leaves the rest of
// a gesture it did not take to the page). From sm on the column does not scroll, and the canvas
// keeps every touch. !important: a stylesheet's normal rule loses to an inline style.
export const SPHERE_STAGE =
  "absolute inset-0 [&_canvas]:![touch-action:pan-y] sm:[&_canvas]:![touch-action:none] short:[&_canvas]:![touch-action:pan-y]";
