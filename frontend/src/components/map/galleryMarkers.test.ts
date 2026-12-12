import { describe, expect, it } from "vitest";
import { CURRENT_MARKER_ICON, MARKER_COLORS, markerColor } from "./galleryMarkers";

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

describe("CURRENT_MARKER_ICON", () => {
  it("is a larger green dot, anchored at its centre", () => {
    expect(CURRENT_MARKER_ICON.options.html).toContain("width:16px;height:16px");
    expect(CURRENT_MARKER_ICON.options.html).toContain(`background:${MARKER_COLORS.current}`);
    expect(CURRENT_MARKER_ICON.options.iconSize).toEqual([16, 16]);
    expect(CURRENT_MARKER_ICON.options.iconAnchor).toEqual([8, 8]);
    expect(CURRENT_MARKER_ICON.options.className).toBe("");
  });
});
