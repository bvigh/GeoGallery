import { useEffect } from "react";
import { useMap } from "react-leaflet";
import L from "leaflet";

interface Props {
  // The located items. The map is fitted to them when the current item has no position.
  items: readonly { lat: number | null; lng: number | null }[];
  currentItem: { id: string; lat: number | null; lng: number | null };
  // False makes every move a jump, for a host that must not animate (reduced motion).
  animate?: boolean;
}

// Keeps the corner map of a gallery on its current item: a child of the map that moves it whenever
// another item becomes current, and renders nothing.
export function GalleryMapController({ items, currentItem, animate = true }: Props): null {
  const map = useMap();
  useEffect(() => {
    function show(animated: boolean) {
      if (currentItem.lat !== null && currentItem.lng !== null) {
        if (animated) map.flyTo([currentItem.lat, currentItem.lng], 13, { animate: true, duration: 0.8 });
        else map.setView([currentItem.lat, currentItem.lng], 13, { animate: false });
      } else if (items.length > 0) {
        const bounds = L.latLngBounds(items.map((m) => [m.lat!, m.lng!] as [number, number]));
        // animate: true would force an animation Leaflet otherwise skips for a far jump.
        map.fitBounds(bounds, animated ? { padding: [40, 40] } : { padding: [40, 40], animate: false });
      }
    }
    // Leaflet's cached size, which flyTo and fitBounds use: a window resize while the map is hidden
    // (display: none) caches 0×0. flyTo then throws on NaN maths and fitBounds sets zoom to Infinity.
    const sized = () => {
      const size = map.getSize();
      return size.x > 0 && size.y > 0;
    };
    if (sized()) {
      show(animate);
      return;
    }
    // Hidden, or mounted hidden: invalidateSize fires 'resize' once the map is shown and measured.
    // Moving to another item replaces the listener, so only the latest target applies.
    const onResize = () => {
      if (!sized()) return;
      map.off("resize", onResize);
      show(false);
    };
    map.on("resize", onResize);
    return () => {
      map.off("resize", onResize);
    };
    // Only another item moves the map: a host passes a new list on every render, which would
    // otherwise start a flight each time.
  }, [currentItem.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
