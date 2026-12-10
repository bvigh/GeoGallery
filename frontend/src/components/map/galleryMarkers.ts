import L from "leaflet";

// The dots of a gallery's corner map: blue for an item whose location is sure, orange for one the
// matcher was less sure of, and green for the item on screen (as the marker a map is about
// everywhere in the app).
export const MARKER_COLORS = { sure: "#3b82f6", unsure: "#f97316", current: "#22c55e" } as const;

// Orange only for a confidence that is a number below 0.9: an item without one counts as sure.
export function markerColor(item: { gps_confidence?: number | null }): string {
  const confidence = item.gps_confidence;
  return typeof confidence === "number" && confidence < 0.9 ? MARKER_COLORS.unsure : MARKER_COLORS.sure;
}

export const CURRENT_MARKER_ICON: L.DivIcon = L.divIcon({
  className: "",
  html: `<div style="width:16px;height:16px;border-radius:50%;background:${MARKER_COLORS.current};border:2px solid white;box-shadow:0 2px 6px rgba(0,0,0,0.5)"></div>`,
  iconSize: [16, 16],
  iconAnchor: [8, 8],
});

function dot(color: string): L.DivIcon {
  return L.divIcon({
    className: "",
    html: `<div style="width:12px;height:12px;border-radius:50%;background:${color};border:2px solid white;box-shadow:0 1px 3px rgba(0,0,0,.4)"></div>`,
    iconSize: [12, 12],
    iconAnchor: [6, 6],
  });
}

// One icon per colour, made once and shared by every marker of that colour. react-leaflet calls
// setIcon whenever a marker's icon prop is another object, so an icon made per call would rebuild
// every marker's element on every render of the map's host.
const SURE_ICON = dot(MARKER_COLORS.sure);
const UNSURE_ICON = dot(MARKER_COLORS.unsure);

export function galleryMarkerIcon(item: { gps_confidence?: number | null }): L.DivIcon {
  return markerColor(item) === MARKER_COLORS.unsure ? UNSURE_ICON : SURE_ICON;
}
