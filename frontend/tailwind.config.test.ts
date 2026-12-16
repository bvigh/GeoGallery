// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import { describe, expect, it } from "vitest";
import config from "./tailwind.config.js";
import {
  FOCUS_RING,
  FRAME_AROUND,
  FRAME_EDGE,
  MEDIA_BOX,
  PREVIEW_COLUMN,
  SPHERE_STAGE,
  STAGE_COLUMN,
} from "./src/components/slideshow/editor/stage";

const indexCss = fileURLToPath(new URL("./src/index.css", import.meta.url));

// Builds src/index.css with the project config, scanning only the given classes.
async function build(classes: string): Promise<string> {
  const result = await postcss([tailwindcss({ ...config, content: [{ raw: classes }] })]).process(
    readFileSync(indexCss, "utf8"),
    { from: indexCss }
  );
  return result.css;
}

// The position of a class's rule in the stylesheet; a later rule wins over an earlier one.
function position(css: string, selector: string): number {
  const at = css.indexOf(`${selector} {`);
  expect(at, `${selector} is generated`).toBeGreaterThanOrEqual(0);
  return at;
}

describe("tailwind variants", () => {
  it("emits short: after sm:, md: and lg:, so a sideways phone's override wins", async () => {
    const css = await build("sm:p-2 md:p-4 lg:p-6 short:p-1");
    expect(css).toContain(`@media ${config.theme.extend.screens.short.raw} {`);
    const short = position(css, ".short\\:p-1");
    for (const sel of [".sm\\:p-2", ".md\\:p-4", ".lg\\:p-6"]) {
      expect(position(css, sel)).toBeLessThan(short);
    }
  });

  it("emits touch: and mouse: as pointer media queries, before the screens", async () => {
    const css = await build("touch:min-w-10 sm:touch:min-w-11 mouse:hidden");
    // [^@]*: Tailwind merges the rule into index.css's own (pointer: coarse) block when adjacent.
    expect(css).toMatch(/@media \(pointer: coarse\) \{[^@]*\.touch\\:min-w-10 \{/);
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.mouse\\:hidden \{/);
    // The header's tabs are 40px wide on phones and 44px from sm up.
    expect(position(css, ".touch\\:min-w-10")).toBeLessThan(position(css, ".sm\\:touch\\:min-w-11"));
  });

  // The cost of the raw short screen, documented in tailwind.config.js. If these start producing
  // CSS, the comment there (and CLAUDE.md) is out of date.
  it("generates no max-* or arbitrary min-[…] screen variants", async () => {
    const css = await build("max-sm:hidden max-md:flex min-[400px]:block sm:max-lg:hidden");
    expect(css).not.toMatch(/max-sm|max-md|min-\\\[400px\\\]|max-lg/);
  });
});

describe("Leaflet controls on touch", () => {
  // The rules in index.css that size every map's zoom buttons and the popup's close button for a
  // finger. Only under (pointer: coarse): a mouse keeps Leaflet's sizes.
  it("makes the zoom and popup close buttons 44 px only for a coarse pointer", async () => {
    const css = await build("");
    const coarse = [...css.matchAll(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
    for (const button of ["a.leaflet-control-zoom-in", "a.leaflet-control-zoom-out", "a.leaflet-popup-close-button"]) {
      const at = coarse.indexOf(button);
      expect(at, `${button} is sized under (pointer: coarse)`).toBeGreaterThanOrEqual(0);
      const rule = coarse.slice(at, coarse.indexOf("}", at));
      expect(rule).toMatch(/width: 44px;[\s\S]*height: 44px;/);
    }
    expect(coarse).toMatch(/\.leaflet-popup-content \{\s*margin-right: 44px;/);
    // Outside the media query, nothing overrides Leaflet.
    const outside = css.replace(/@media \(pointer: coarse\) \{[\s\S]*?\n\}/g, "");
    expect(outside).not.toContain("leaflet-control-zoom-in");
    expect(outside).not.toContain("leaflet-popup-close-button");
  });
});

describe("overflow-clip-safe", () => {
  // Browsers without overflow: clip (iOS Safari < 16) drop the second declaration and keep hidden.
  it("declares overflow: hidden before overflow: clip", async () => {
    const css = await build("overflow-clip-safe");
    expect(css).toMatch(/\.overflow-clip-safe \{\s*overflow: hidden;\s*overflow: clip;?\s*\}/);
  });
});

describe("the slideshow editor's 360° stage on a phone", () => {
  // The touch-action each rule for the sphere's canvas sets, in stylesheet order (a later rule wins
  // where both apply), with the media query it sits in ("" for none).
  function canvasRules(css: string): { media: string; value: string }[] {
    const rules: { media: string; value: string }[] = [];
    let media = "";
    for (const line of css.split("\n")) {
      const opened = /^@media (.*) \{$/.exec(line);
      if (opened) media = opened[1];
      else if (line === "}") media = "";
      if (/ canvas \{$/.test(line)) rules.push({ media, value: "" });
      const value = /^\s*touch-action: (.*);$/.exec(line);
      if (value && rules.length > 0 && rules[rules.length - 1].value === "") rules[rules.length - 1].value = value[1];
    }
    return rules;
  }

  // OrbitControls writes touch-action: none on the canvas itself, inline: only an !important rule
  // wins over it, and only one on the canvas counts (an ancestor's touch-action narrows the
  // canvas's, never widens it).
  it("lets a vertical swipe on the sphere scroll the column wherever it scrolls, and keeps every touch from sm on", async () => {
    const css = await build(SPHERE_STAGE);
    expect(canvasRules(css)).toEqual([
      // A phone held upright: the column scrolls.
      { media: "", value: "pan-y !important" },
      // From sm on the stage sits beside the panel: the column scrolls only in a short window, by a
      // swipe beside the picture or on the controls.
      { media: "(min-width: 640px)", value: "none !important" },
      // A phone held sideways (wider than sm) stacks again, in a scrolling column; after sm, so it wins.
      { media: config.theme.extend.screens.short.raw, value: "pan-y !important" },
    ]);
  });
});

describe("the slideshow editor's Preview column from sm on", () => {
  // Everything inside the stylesheet's (min-width: 640px) blocks: the sm: rules.
  const smRules = (css: string) =>
    [...css.matchAll(/@media \(min-width: 640px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");

  // The clip editor and the camera path's row sit under the picture's box and do not shrink: with
  // nothing to stop it, the box gave them its height until a short window showed no picture at all.
  it("keeps the picture's box at least 12rem tall, and scrolls the column when the controls under it do not fit", async () => {
    const stage = await build([MEDIA_BOX, STAGE_COLUMN].join(" "));
    expect(stage).toMatch(/\.min-h-48 \{\s*min-height: 12rem;\s*\}/);
    // Nothing lifts the floor from sm on: the box and the column around it take what they need.
    expect(smRules(stage)).not.toContain("min-height");
    // But a phone held sideways, whose box is 70vh of its short screen; after sm, so it wins.
    expect(position(stage, ".short\\:min-h-0")).toBeGreaterThan(position(stage, ".sm\\:flex-1"));

    const column = await build(PREVIEW_COLUMN);
    expect(smRules(column)).toMatch(/\.sm\\:overflow-y-auto \{\s*overflow-y: auto;/);
    // A phone's column, held either way, scrolls as a whole, the Preview inside it.
    expect(position(column, ".short\\:overflow-visible")).toBeGreaterThan(position(column, ".sm\\:overflow-y-auto"));
  });
});

describe("the slideshow editor's stage frame", () => {
  // Tailwind drops a class it cannot read without a word, and the preview's shape would then not
  // show: the grey around the frame, the line along its edge and its focus ring.
  it("makes the grey box, the frame's edge and its focus ring", async () => {
    const css = await build([FRAME_AROUND, FRAME_EDGE, FOCUS_RING].join(" "));
    expect(css).toMatch(/\.bg-neutral-800 \{[^}]*background-color: rgb\(38 38 38 /);
    expect(css).toMatch(/\.ring-1 \{[^}]*--tw-ring-shadow: var\(--tw-ring-inset\) 0 0 0 calc\(1px \+ var\(--tw-ring-offset-width\)\)/);
    expect(css).toMatch(/\.ring-white\\\/40 \{\s*--tw-ring-color: rgb\(255 255 255 \/ 0\.4\);/);
    // White inside black, laid over the frame, letting the pointer through to it.
    expect(css).toMatch(/--tw-shadow: inset 0 0 0 2px #fff,inset 0 0 0 4px #000;/);
    for (const selector of [".pointer-events-none", ".absolute", ".inset-0", ".z-10"]) position(css, selector);
    // Hidden until the frame before it (the peer) has the keyboard's focus.
    expect(css).toMatch(/\.opacity-0 \{\s*opacity: 0;/);
    expect(css).toMatch(/\.peer:focus-visible ~ \.peer-focus-visible\\:opacity-100 \{\s*opacity: 1;/);
  });
});
