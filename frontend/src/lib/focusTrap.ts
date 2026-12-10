// The Tab trap of the fullscreen views (the Checks view, the evidence view, a challenge, a round's
// item full size and the slideshow). The page behind a view is covered but still in the tab order,
// so Tab and Shift+Tab wrap round inside the view, and a Tab from outside it (the focus fell to
// <body>) comes into it.

// A video's native controls take the focus too: a keyboard user seeks on its timeline.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], [tabindex]:not([tabindex="-1"])';

// Call from the view's keydown listener for a Tab. A view with nothing to focus keeps the focus
// where it is.
//
// A control inside a [hidden] box does not count: a browser cannot focus it. Taken for the view's
// first or last control, it would turn the wrap into a focus() that does nothing, and leave the
// real first or last control an inner one, from which Tab walks out to the page behind. The mini
// map keeps its corner buttons mounted in such a box while the map is hidden.
export function keepTabInside(e: KeyboardEvent, root: HTMLElement | null) {
  if (!root) return;
  const items = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.closest("[hidden]") === null,
  );
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (!first || !last) {
    e.preventDefault();
  } else if (!root.contains(active)) {
    e.preventDefault();
    first.focus();
  } else if (e.shiftKey && (active === first || active === root)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

// Whether a key goes to a field being filled in, where Escape and the views' other keys stay out.
export function isTextField(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return (
    element?.tagName === "INPUT" ||
    element?.tagName === "TEXTAREA" ||
    element?.tagName === "SELECT" ||
    element?.isContentEditable === true
  );
}
