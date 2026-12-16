// The editor's small control buttons under the stage and in the panel (the clip editor's, the camera
// path's): a border, 44 px on touch, and a look of their own while aria-disabled, which keeps them
// focusable.
export const CONTROL_BUTTON =
  "inline-flex items-center justify-center gap-1 rounded-md border px-2 py-1 text-sm hover:bg-muted aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent touch:min-h-11 touch:min-w-11";
