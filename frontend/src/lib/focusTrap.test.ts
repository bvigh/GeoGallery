import { afterEach, describe, expect, it, vi } from "vitest";
import { isTextField, keepTabInside } from "@/lib/focusTrap";

// A view (tabindex -1, as the fullscreen views are) with the given markup inside, and a button
// behind it on the page.
function setup(inner: string) {
  const behind = document.createElement("button");
  behind.textContent = "behind";
  const root = document.createElement("div");
  root.tabIndex = -1;
  root.innerHTML = inner;
  document.body.append(behind, root);
  return { root, behind };
}

function trap(root: HTMLElement, shiftKey = false): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: "Tab", shiftKey, cancelable: true });
  keepTabInside(e, root);
  return e;
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("keepTabInside", () => {
  it("wraps Tab from the last control to the first, and Shift+Tab from the first to the last", () => {
    const { root } = setup('<button id="a">a</button><a id="b" href="/x">b</a><input id="c" />');
    const [a, c] = [root.querySelector<HTMLElement>("#a")!, root.querySelector<HTMLElement>("#c")!];

    c.focus();
    const forward = trap(root);
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(a);

    const back = trap(root, true);
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(c);
  });

  it("leaves a Tab between two controls inside to the browser", () => {
    const { root } = setup('<button id="a">a</button><button id="b">b</button>');
    root.querySelector<HTMLElement>("#a")!.focus();
    expect(trap(root).defaultPrevented).toBe(false);
  });

  it("brings the focus in from the page behind, and Shift+Tab from the view itself to the last control", () => {
    const { root, behind } = setup('<button id="a">a</button><button id="b">b</button>');
    behind.focus();
    expect(trap(root).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(root.querySelector("#a"));

    root.focus();
    trap(root, true);
    expect(document.activeElement).toBe(root.querySelector("#b"));
  });

  it("skips disabled controls and elements taken out of the tab order", () => {
    const { root } = setup(
      '<button id="a">a</button><button id="off" disabled>off</button><div tabindex="-1" id="out"></div>',
    );
    const a = root.querySelector<HTMLElement>("#a")!;
    a.focus();
    trap(root);
    expect(document.activeElement).toBe(a);
  });

  it("counts a video with controls, whose timeline a keyboard user seeks on", () => {
    const { root } = setup('<button id="a">a</button><video controls></video><video></video>');
    const [withControls, without] = Array.from(root.querySelectorAll("video"));
    // jsdom cannot focus a video; a browser can.
    const focusWith = vi.spyOn(withControls, "focus");
    const focusWithout = vi.spyOn(without, "focus");
    root.querySelector<HTMLElement>("#a")!.focus();
    trap(root, true);
    expect(focusWith).toHaveBeenCalledTimes(1);
    expect(focusWithout).not.toHaveBeenCalled();
  });

  it("keeps the focus where it is in a view with nothing to focus", () => {
    const { root } = setup("<p>nothing</p>");
    root.focus();
    expect(trap(root).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(root);
  });

  it("does nothing without a view", () => {
    const { behind } = setup("");
    behind.focus();
    const e = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    keepTabInside(e, null);
    expect(e.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(behind);
  });

  // jsdom focuses a control in a hidden box; a browser does not. So what counts here is which
  // control the trap picks, and that it takes the Tab at the last one a browser can reach.
  const VISIBLE = '<button id="a">a</button><button id="b">b</button>';
  it.each([
    ["after the visible ones", `${VISIBLE}<div hidden><button>h</button></div>`],
    ["before the visible ones", `<div hidden><button>h</button></div>${VISIBLE}`],
    [
      "on both sides, one control hidden itself and one deep in its box",
      `<button hidden>h</button>${VISIBLE}<div hidden><p><a href="/x">h</a></p></div>`,
    ],
  ])(
    "leaves out controls inside a hidden box: Tab from the last visible control wraps to the first, Shift+Tab from the first goes to the last visible one (the box %s)",
    (_name, markup) => {
      const { root, behind } = setup(markup);
      const [a, b] = [root.querySelector<HTMLElement>("#a")!, root.querySelector<HTMLElement>("#b")!];

      b.focus();
      const forward = trap(root);
      expect(forward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(a);

      const back = trap(root, true);
      expect(back.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(b);

      // From the page behind, the focus comes in on the first control a browser can focus.
      behind.focus();
      trap(root);
      expect(document.activeElement).toBe(a);
    },
  );

  it("keeps the focus where it is in a view whose only controls are in a hidden box", () => {
    const { root } = setup('<div hidden><button id="h">h</button></div>');
    root.focus();
    expect(trap(root).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(root);
  });

  it("still counts a control when only something beside it is hidden", () => {
    const { root } = setup('<button id="a">a</button><p hidden>note</p><button id="b">b</button>');
    const [a, b] = [root.querySelector<HTMLElement>("#a")!, root.querySelector<HTMLElement>("#b")!];
    b.focus();
    trap(root);
    expect(document.activeElement).toBe(a);
    trap(root, true);
    expect(document.activeElement).toBe(b);
  });
});

describe("isTextField", () => {
  it.each([
    ["an input", "<input />", true],
    ["a range input", '<input type="range" />', true],
    ["a text area", "<textarea></textarea>", true],
    ["a select", "<select></select>", true],
    ["an editable element", '<div contenteditable="true"></div>', true],
    ["a button", "<button>b</button>", false],
    ["a video", "<video controls></video>", false],
  ])("%s", (_name, markup, expected) => {
    const { root } = setup(markup);
    const element = root.firstElementChild!;
    // jsdom does not compute isContentEditable.
    if (element.hasAttribute("contenteditable")) Object.defineProperty(element, "isContentEditable", { value: true });
    expect(isTextField(element)).toBe(expected);
  });

  it("is false without a target", () => {
    expect(isTextField(null)).toBe(false);
  });
});
