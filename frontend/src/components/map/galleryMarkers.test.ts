import { describe, expect, it } from "vitest";
import { CURRENT_MARKER_ICON, MARKER_COLORS, galleryMarkerIcon, markerColor } from "./galleryMarkers";

// Real Leaflet: an icon is only its options until a marker draws it.

describe("markerColor", () => {
  it.each([
    { confidence: 1, want: MARKER_COLORS.sure },
    { confidence: 0.95, want: MARKER_COLORS.sure },
    // The bound itself is still sure.
    { confidence: 0.9, want: MARKER_COLORS.sure },
    { confidence: 0.899, want: MARKER_COLORS.unsure },
    { confidence: 0.5, want: MARKER_COLORS.unsure },
    { confidence: 0, want: MARKER_COLORS.unsure },
    { confidence: null, want: MARKER_COLORS.sure },
    { confidence: undefined, want: MARKER_COLORS.sure },
  ])("is $want for a confidence of $confidence", ({ confidence, want }) => {
    expect(markerColor({ gps_confidence: confidence })).toBe(want);
  });

  it("is the sure colour for an item that carries no confidence at all", () => {
    expect(markerColor({})).toBe(MARKER_COLORS.sure);
  });

  it("keeps the three colours apart", () => {
    expect(MARKER_COLORS).toEqual({ sure: "#3b82f6", unsure: "#f97316", current: "#22c55e" });
  });
});

describe("galleryMarkerIcon", () => {
  it("draws a 12 px dot in the item's colour, anchored at its centre", () => {
    const sure = galleryMarkerIcon({ gps_confidence: 1 });
    expect(sure.options.html).toContain("width:12px;height:12px");
    expect(sure.options.html).toContain(`background:${MARKER_COLORS.sure}`);
    expect(sure.options.iconSize).toEqual([12, 12]);
    expect(sure.options.iconAnchor).toEqual([6, 6]);
    // No Leaflet class: its default would draw a white box behind the dot.
    expect(sure.options.className).toBe("");

    const unsure = galleryMarkerIcon({ gps_confidence: 0.4 });
    expect(unsure.options.html).toContain("width:12px;height:12px");
    expect(unsure.options.html).toContain(`background:${MARKER_COLORS.unsure}`);
    expect(unsure.options.iconSize).toEqual([12, 12]);
    expect(unsure.options.iconAnchor).toEqual([6, 6]);
  });

  it("gives the same icon object for the same colour", () => {
    const sure = galleryMarkerIcon({ gps_confidence: 1 });
    expect(galleryMarkerIcon({ gps_confidence: 1 })).toBe(sure);
    expect(galleryMarkerIcon({ gps_confidence: 0.9 })).toBe(sure);
    expect(galleryMarkerIcon({ gps_confidence: null })).toBe(sure);
    expect(galleryMarkerIcon({ gps_confidence: undefined })).toBe(sure);
    expect(galleryMarkerIcon({})).toBe(sure);

    const unsure = galleryMarkerIcon({ gps_confidence: 0.5 });
    expect(galleryMarkerIcon({ gps_confidence: 0 })).toBe(unsure);
    expect(galleryMarkerIcon({ gps_confidence: 0.899 })).toBe(unsure);
    expect(unsure).not.toBe(sure);
  });

  it("draws an element of its own for every marker that shares it", () => {
    const icon = galleryMarkerIcon({ gps_confidence: 1 });
    const first = icon.createIcon();
    const second = icon.createIcon();
    expect(second).not.toBe(first);
    expect(first.querySelector("div")).not.toBeNull();
    expect(second.querySelector("div")).not.toBeNull();
  });
});

describe("CURRENT_MARKER_ICON", () => {
  it("is a larger green dot, anchored at its centre", () => {
    expect(CURRENT_MARKER_ICON.options.html).toContain("width:16px;height:16px");
    expect(CURRENT_MARKER_ICON.options.html).toContain(`background:${MARKER_COLORS.current}`);
    expect(CURRENT_MARKER_ICON.options.iconSize).toEqual([16, 16]);
    expect(CURRENT_MARKER_ICON.options.iconAnchor).toEqual([8, 8]);
    expect(CURRENT_MARKER_ICON.options.className).toBe("");
  });

  it("is neither of the gallery's other icons", () => {
    expect(CURRENT_MARKER_ICON).not.toBe(galleryMarkerIcon({ gps_confidence: 1 }));
    expect(CURRENT_MARKER_ICON).not.toBe(galleryMarkerIcon({ gps_confidence: 0.5 }));
  });
});
