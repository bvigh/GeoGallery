import { memo, useEffect, useMemo } from "react";
import L from "leaflet";
import { CircleMarker, Marker, Polyline, useMap } from "react-leaflet";
import { GalleryMapController } from "@/components/map/GalleryMapController";
import { CURRENT_MARKER_ICON, MARKER_COLORS, markerColor } from "@/components/map/galleryMarkers";
import { MiniMapOverlay, type MiniMapSize } from "@/components/map/MiniMapOverlay";
import { TOP_MARKER_Z_INDEX_OFFSET } from "@/components/map/markers";
import { mapFocus, trailPositions } from "@/lib/slideshow";
import type { SlideshowEntry } from "@/types";

export interface SlideshowMapProps {
  entries: readonly SlideshowEntry[];
  // The entry on show.
  index: number;
  // The lowest entry shown since the show started: where the line begins.
  trailFrom: number;
  // Whether the line is drawn at all.
  trail: boolean;
  // False makes the map jump to each entry (reduced motion).
  animate: boolean;
  // The size chosen with the map's buttons.
  onSizeChange?: (size: MiniMapSize) => void;
}

// An entry that has a position, as the map draws it. index: its place in the show.
interface Dot {
  index: number;
  lat: number;
  lng: number;
  color: string;
}

function locatedDots(entries: readonly SlideshowEntry[]): Dot[] {
  const dots: Dot[] = [];
  entries.forEach((entry, index) => {
    const { lat, lng } = entry.item;
    if (lat !== null && lng !== null) dots.push({ index, lat, lng, color: markerColor(entry.item) });
  });
  return dots;
}

// Module constants: react-leaflet restyles a path, and registers its handlers again, whenever
// these props are other objects than on the render before.
const TRAIL_STYLE: L.PathOptions = { color: MARKER_COLORS.current, weight: 3, opacity: 0.8 };
// A canvas draws its layers in the order they were added, and the line is added after the dots:
// sent to the back, it runs under them and not across them.
const TRAIL_EVENTS: L.LeafletEventHandlerFnMap = {
  add: (e) => (e.target as L.Polyline).bringToBack(),
};

// One dot per located entry, drawn on the shared canvas: the gallery's own map has an element per
// item, which a flight from entry to entry would move one by one on every frame. Dots take no
// click and no focus. Memoised, so a step of the show renders none of them again.
const Dots = memo(function Dots({ dots, renderer }: { dots: readonly Dot[]; renderer: L.Renderer }) {
  return (
    <>
      {dots.map((dot) => (
        <CircleMarker
          key={dot.index}
          center={[dot.lat, dot.lng]}
          radius={5}
          renderer={renderer}
          interactive={false}
          pathOptions={{ color: "#fff", weight: 2, fillColor: dot.color, fillOpacity: 1 }}
        />
      ))}
    </>
  );
});

// What the show draws on its map; a child of the map.
function ShowOnMap({
  entries,
  dots,
  index,
  trailFrom,
  trail,
  animate,
}: SlideshowMapProps & { dots: readonly Dot[] }) {
  const map = useMap();
  // A click on a Leaflet map gives it the focus, and its own arrow keys then pan it. Off, so the
  // arrows go on stepping the show after a click on the map. The map is then no stop for Tab
  // either: it would be one with no name and nothing to do.
  useEffect(() => {
    map.keyboard.disable();
    map.getContainer().tabIndex = -1;
  }, [map]);

  const canvas = useMemo(() => L.canvas({ padding: 0.5 }), []);

  // The green marker stays on the last entry that had a position, dimmed while the entry on show
  // has none, and the map stays there too. Before the first located entry there is none, and the
  // map shows every dot.
  const { at, dimmed } = mapFocus(entries, index);
  const position = useMemo<[number, number] | null>(() => {
    const item = at >= 0 ? entries[at].item : null;
    return item && item.lat !== null && item.lng !== null ? [item.lat, item.lng] : null;
  }, [entries, at]);
  const currentItem = position
    ? { id: String(at), lat: position[0], lng: position[1] }
    : { id: "none", lat: null, lng: null };

  // Only the entries' own positions, in show order: never a GPS track.
  const line = useMemo(
    () => (trail ? trailPositions(entries, trailFrom, index) : []),
    [trail, entries, trailFrom, index],
  );

  return (
    <>
      <GalleryMapController items={dots} currentItem={currentItem} animate={animate} />
      <Dots dots={dots} renderer={canvas} />
      {line.length >= 2 && (
        <Polyline
          positions={line}
          renderer={canvas}
          interactive={false}
          pathOptions={TRAIL_STYLE}
          eventHandlers={TRAIL_EVENTS}
        />
      )}
      {position && (
        <Marker
          position={position}
          icon={CURRENT_MARKER_ICON}
          zIndexOffset={TOP_MARKER_Z_INDEX_OFFSET}
          interactive={false}
          keyboard={false}
          opacity={dimmed ? 0.45 : 1}
        />
      )}
    </>
  );
}

// The show's corner map: where every entry was taken, the entry on show in green, and a line
// through the entries shown so far. It reads the entries only and asks the server nothing.
// Nothing is rendered for a show without a located entry.
export function SlideshowMap({ onSizeChange, ...props }: SlideshowMapProps) {
  const { entries } = props;
  const dots = useMemo(() => locatedDots(entries), [entries]);
  if (dots.length === 0) return null;
  return (
    // Clear of the bar's band, which is two rows high on a phone. A fixed offset, not one that
    // follows the bar: nothing moves when the bar hides.
    <MiniMapOverlay
      defaultSize="small"
      className="bottom-[6.5rem] sm:bottom-16 short:bottom-16"
      onSizeChange={onSizeChange}
    >
      <ShowOnMap {...props} dots={dots} />
    </MiniMapOverlay>
  );
}
