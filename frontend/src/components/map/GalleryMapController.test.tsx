import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import L from "leaflet";
import { GalleryMapController } from "./GalleryMapController";

// The map useMap() gives the controller. Like Leaflet, it caches a size that only invalidateSize
// measures again, and fires "resize" when that size changes. Leaflet itself is real, so the bounds
// the controller fits are real bounds.
const map = vi.hoisted(() => {
  const onResize = new Set<() => void>();
  const shownSize = { x: 288, y: 192 };
  const fake = {
    // Leaflet's cached size, and what the container measures right now.
    size: { ...shownSize },
    measured: { ...shownSize },
    flyTo: vi.fn(),
    setView: vi.fn(),
    fitBounds: vi.fn(),
    getSize: () => ({ ...fake.size }),
    invalidateSize() {
      if (fake.size.x === fake.measured.x && fake.size.y === fake.measured.y) return;
      fake.size = { ...fake.measured };
      for (const fn of [...onResize]) fn();
    },
    on: vi.fn((type: string, fn: () => void) => {
      if (type === "resize") onResize.add(fn);
    }),
    off: vi.fn((type: string, fn: () => void) => {
      if (type === "resize") onResize.delete(fn);
    }),
    listeners: () => onResize.size,
    reset() {
      onResize.clear();
      fake.size = { ...shownSize };
      fake.measured = { ...shownSize };
    },
  };
  return fake;
});

vi.mock("react-leaflet", () => ({ useMap: () => map }));

type Props = Parameters<typeof GalleryMapController>[0];

const reykjavik = { id: "reykjavik", lat: 64.1, lng: -21.9 };
const vienna = { id: "vienna", lat: 48.2, lng: 16.4 };
const nowhere = { id: "nowhere", lat: null, lng: null };
const located = [reykjavik, vienna];

// The map was hidden while the window changed size: Leaflet measured it as 0×0.
function hideMap() {
  map.size = { x: 0, y: 0 };
  map.measured = { x: 0, y: 0 };
}

// The map is on screen again and its host asked Leaflet to measure it.
function showMap(size = { x: 288, y: 192 }) {
  map.measured = size;
  act(() => {
    map.invalidateSize();
  });
}

function moves() {
  return map.flyTo.mock.calls.length + map.setView.mock.calls.length + map.fitBounds.mock.calls.length;
}

function fittedBounds(call = 0): L.LatLngBounds {
  return map.fitBounds.mock.calls[call][0] as L.LatLngBounds;
}

describe("GalleryMapController", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    map.reset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders nothing", () => {
    const { container } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("flies to a located item", () => {
    render(<GalleryMapController items={located} currentItem={reykjavik} />);

    expect(map.flyTo).toHaveBeenCalledTimes(1);
    expect(map.flyTo).toHaveBeenCalledWith([64.1, -21.9], 13, { animate: true, duration: 0.8 });
    expect(map.setView).not.toHaveBeenCalled();
    expect(map.fitBounds).not.toHaveBeenCalled();
    // A map with a size needs no resize listener.
    expect(map.on).not.toHaveBeenCalled();
  });

  it("fits the located items when the current item has no position", () => {
    render(<GalleryMapController items={located} currentItem={nowhere} />);

    expect(map.fitBounds).toHaveBeenCalledTimes(1);
    expect(fittedBounds().equals(L.latLngBounds([[48.2, -21.9], [64.1, 16.4]]))).toBe(true);
    // No animate key: true would force an animation Leaflet skips for a far jump.
    expect(map.fitBounds.mock.calls[0][1]).toStrictEqual({ padding: [40, 40] });
    expect(map.flyTo).not.toHaveBeenCalled();
    expect(map.setView).not.toHaveBeenCalled();
  });

  it("leaves the map alone when no item has a position", () => {
    render(<GalleryMapController items={[]} currentItem={nowhere} />);
    expect(moves()).toBe(0);
  });

  describe("without animation", () => {
    it("jumps to a located item", () => {
      render(<GalleryMapController items={located} currentItem={reykjavik} animate={false} />);

      expect(map.setView).toHaveBeenCalledTimes(1);
      expect(map.setView).toHaveBeenCalledWith([64.1, -21.9], 13, { animate: false });
      expect(map.flyTo).not.toHaveBeenCalled();
      expect(map.fitBounds).not.toHaveBeenCalled();
    });

    it("fits the located items at once", () => {
      render(<GalleryMapController items={located} currentItem={nowhere} animate={false} />);

      expect(map.fitBounds).toHaveBeenCalledTimes(1);
      expect(fittedBounds().equals(L.latLngBounds([[48.2, -21.9], [64.1, 16.4]]))).toBe(true);
      expect(map.fitBounds.mock.calls[0][1]).toStrictEqual({ padding: [40, 40], animate: false });
      expect(map.flyTo).not.toHaveBeenCalled();
      expect(map.setView).not.toHaveBeenCalled();
    });

    it("jumps on every later item too", () => {
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} animate={false} />);
      rerender(<GalleryMapController items={located} currentItem={vienna} animate={false} />);

      expect(map.setView).toHaveBeenCalledTimes(2);
      expect(map.setView).toHaveBeenLastCalledWith([48.2, 16.4], 13, { animate: false });
      expect(map.flyTo).not.toHaveBeenCalled();
    });
  });

  // flyTo on a 0×0 map throws (NaN maths) and fitBounds sets its zoom to Infinity.
  describe("on a map without a size", () => {
    it("does not move the map until it is measured, then jumps to the item once", () => {
      hideMap();
      render(<GalleryMapController items={located} currentItem={reykjavik} />);
      expect(moves()).toBe(0);
      expect(map.listeners()).toBe(1);

      showMap();
      // Never a flight: the map has only just appeared.
      expect(map.setView).toHaveBeenCalledTimes(1);
      expect(map.setView).toHaveBeenCalledWith([64.1, -21.9], 13, { animate: false });
      expect(map.flyTo).not.toHaveBeenCalled();
      expect(map.listeners()).toBe(0);

      // A later change of size moves nothing.
      showMap({ x: 576, y: 384 });
      expect(moves()).toBe(1);
    });

    it("fits the located items without animation once it is measured", () => {
      hideMap();
      render(<GalleryMapController items={located} currentItem={nowhere} />);
      expect(moves()).toBe(0);

      showMap();
      expect(map.fitBounds).toHaveBeenCalledTimes(1);
      expect(fittedBounds().equals(L.latLngBounds([[48.2, -21.9], [64.1, 16.4]]))).toBe(true);
      expect(map.fitBounds.mock.calls[0][1]).toStrictEqual({ padding: [40, 40], animate: false });
      expect(map.flyTo).not.toHaveBeenCalled();
    });

    it("keeps waiting through a resize that still leaves it without a size", () => {
      hideMap();
      render(<GalleryMapController items={located} currentItem={reykjavik} />);

      // One side measured, the other still 0.
      showMap({ x: 288, y: 0 });
      expect(moves()).toBe(0);
      expect(map.listeners()).toBe(1);

      showMap();
      expect(map.setView).toHaveBeenCalledTimes(1);
    });

    it("shows only the latest item when the item changed meanwhile", () => {
      hideMap();
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      rerender(<GalleryMapController items={located} currentItem={vienna} />);
      expect(moves()).toBe(0);
      expect(map.listeners()).toBe(1);

      showMap();
      expect(map.setView).toHaveBeenCalledTimes(1);
      expect(map.setView).toHaveBeenCalledWith([48.2, 16.4], 13, { animate: false });
    });

    it("flies again for the next item once the map has a size", () => {
      hideMap();
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      showMap();
      expect(map.flyTo).not.toHaveBeenCalled();

      rerender(<GalleryMapController items={located} currentItem={vienna} />);
      expect(map.flyTo).toHaveBeenCalledTimes(1);
      expect(map.flyTo).toHaveBeenCalledWith([48.2, 16.4], 13, { animate: true, duration: 0.8 });
    });

    it("stops listening when it unmounts", () => {
      hideMap();
      const { unmount } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      unmount();
      expect(map.listeners()).toBe(0);

      showMap();
      expect(moves()).toBe(0);
    });
  });

  describe("moves only when the item changes", () => {
    it("flies to each item that becomes current", () => {
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      rerender(<GalleryMapController items={located} currentItem={vienna} />);
      rerender(<GalleryMapController items={located} currentItem={reykjavik} />);

      expect(map.flyTo.mock.calls.map((call) => call[0])).toEqual([
        [64.1, -21.9],
        [48.2, 16.4],
        [64.1, -21.9],
      ]);
    });

    it("stays put when the same item renders again with a new list or a new position", () => {
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      expect(moves()).toBe(1);

      // What a host passes on any render of its own: equal lists that are new arrays.
      rerender(<GalleryMapController items={[...located]} currentItem={{ ...reykjavik }} />);
      rerender(<GalleryMapController items={[vienna]} currentItem={reykjavik} />);
      // The item's own position changed (a location saved).
      rerender(<GalleryMapController items={located} currentItem={{ ...reykjavik, lat: 65, lng: -18 }} />);
      expect(moves()).toBe(1);
    });

    it("stays put when only the animation is turned off, and jumps on the next item", () => {
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      rerender(<GalleryMapController items={located} currentItem={reykjavik} animate={false} />);
      expect(moves()).toBe(1);

      rerender(<GalleryMapController items={located} currentItem={vienna} animate={false} />);
      expect(map.flyTo).toHaveBeenCalledTimes(1);
      expect(map.setView).toHaveBeenCalledTimes(1);
      expect(map.setView).toHaveBeenCalledWith([48.2, 16.4], 13, { animate: false });
    });

    it("moves to an item that takes the place of another at the same position", () => {
      const twin: Props["currentItem"] = { ...reykjavik, id: "twin" };
      const { rerender } = render(<GalleryMapController items={located} currentItem={reykjavik} />);
      rerender(<GalleryMapController items={located} currentItem={twin} />);
      expect(map.flyTo).toHaveBeenCalledTimes(2);
    });

    it("fits the same bounds again for the next item without a position", () => {
      const alsoNowhere = { id: "also-nowhere", lat: null, lng: null };
      const { rerender } = render(<GalleryMapController items={located} currentItem={nowhere} />);
      rerender(<GalleryMapController items={located} currentItem={alsoNowhere} />);
      expect(map.fitBounds).toHaveBeenCalledTimes(2);
      expect(fittedBounds(1).equals(fittedBounds(0))).toBe(true);
    });
  });
});
