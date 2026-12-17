import { createElement, StrictMode, type ElementType, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import L from "leaflet";
import { CURRENT_MARKER_ICON, MARKER_COLORS } from "@/components/map/galleryMarkers";
import { TOP_MARKER_Z_INDEX_OFFSET } from "@/components/map/markers";
import type { SlideshowEntry } from "@/types";
import { makeEntry } from "./slideshowTestUtils";
import { SlideshowMap, type SlideshowMapProps } from "./SlideshowMap";

interface CircleProps {
  center: [number, number];
  radius: number;
  renderer: unknown;
  interactive: boolean;
  pathOptions: { color: string; weight: number; fillColor: string; fillOpacity: number };
}

interface MarkerProps {
  position: [number, number];
  icon: unknown;
  zIndexOffset: number;
  interactive: boolean;
  keyboard: boolean;
  opacity: number;
}

interface LineProps {
  positions: [number, number][];
  renderer: unknown;
  interactive: boolean;
  pathOptions: { color: string; weight: number; opacity: number };
  eventHandlers?: { add?: (e: { target: unknown }) => void };
}

// What the tests see of react-leaflet. By default it is a fake: one map for every useMap() call,
// with a size, so the controller moves it at once, and layer components that record what they
// were given (each draws an element that carries its props, and CircleMarker counts its renders).
// The tests that set `real` run on react-leaflet itself, and find the map it made in `realMap`.
const leaflet = vi.hoisted(() => {
  const state = {
    real: false,
    realMap: null as L.Map | null,
    circleRenders: 0,
    renderers: new Set<unknown>(),
    marker: null as MarkerProps | null,
    line: null as LineProps | null,
    map: {
      flyTo: vi.fn(),
      setView: vi.fn(),
      fitBounds: vi.fn(),
      getSize: () => ({ x: 288, y: 192 }),
      on: vi.fn(),
      off: vi.fn(),
      invalidateSize: vi.fn(),
      getContainer: () => document.createElement("div"),
      keyboard: { disable: vi.fn() },
      attributionControl: { setPrefix: vi.fn() },
    },
    reset() {
      state.real = false;
      state.realMap = null;
      state.circleRenders = 0;
      state.renderers.clear();
      state.marker = null;
      state.line = null;
    },
  };
  return state;
});

vi.mock("react-leaflet", async () => {
  const actual = await vi.importActual<typeof import("react-leaflet")>("react-leaflet");

  // The fake component, or react-leaflet's own while `real` is set.
  function either<P extends object>(fake: (props: P) => ReactNode, own: unknown) {
    return (props: P) => (leaflet.real ? createElement(own as ElementType, props) : fake(props));
  }

  return {
    MapContainer: either(
      ({ children, className }: { children: ReactNode; className?: string }) => (
        <div data-testid="map" className={className}>
          {children}
        </div>
      ),
      actual.MapContainer,
    ),
    TileLayer: either(() => null, actual.TileLayer),
    CircleMarker: either(({ center, radius, renderer, interactive, pathOptions }: CircleProps) => {
      leaflet.circleRenders += 1;
      leaflet.renderers.add(renderer);
      return (
        <span
          data-testid="dot"
          data-center={center.join(",")}
          data-radius={radius}
          data-interactive={String(interactive)}
          data-stroke={pathOptions.color}
          data-weight={pathOptions.weight}
          data-fill={pathOptions.fillColor}
          data-fill-opacity={pathOptions.fillOpacity}
        />
      );
    }, actual.CircleMarker),
    Marker: either((props: MarkerProps) => {
      leaflet.marker = props;
      return (
        <span
          data-testid="current"
          data-position={props.position.join(",")}
          data-z-index-offset={props.zIndexOffset}
          data-interactive={String(props.interactive)}
          data-keyboard={String(props.keyboard)}
          data-opacity={props.opacity}
        />
      );
    }, actual.Marker),
    Polyline: either((props: LineProps) => {
      leaflet.line = props;
      leaflet.renderers.add(props.renderer);
      return (
        <span
          data-testid="line"
          data-positions={props.positions.map((p) => p.join(",")).join(" ")}
          data-interactive={String(props.interactive)}
          data-color={props.pathOptions.color}
          data-weight={props.pathOptions.weight}
          data-opacity={props.pathOptions.opacity}
        />
      );
    }, actual.Polyline),
    useMap: () => {
      const map = (leaflet.real ? actual.useMap : () => leaflet.map)();
      if (leaflet.real) leaflet.realMap = map as L.Map;
      return map;
    },
    useMapEvents: (handlers: L.LeafletEventHandlerFnMap) =>
      (leaflet.real ? actual.useMapEvents : () => null)(handlers),
  };
});

// A walk through Iceland and on to Vienna and Budapest: two entries have no position, and the
// matcher was unsure of one.
const entries: SlideshowEntry[] = [
  makeEntry("airport"),
  makeEntry("reykjavik", { lat: 64.1, lng: -21.9 }),
  makeEntry("vik", { lat: 63.4, lng: -19, gps_confidence: 0.5 }),
  makeEntry("flight"),
  makeEntry("vienna", { lat: 48.2, lng: 16.4, gps_confidence: 0.95 }),
  makeEntry("budapest", { lat: 47.5, lng: 19.05, gps_confidence: null }),
];
const REYKJAVIK = 1;
const VIK = 2;
const FLIGHT = 3;
const VIENNA = 4;
const BUDAPEST = 5;

function renderMap(over: Partial<SlideshowMapProps> = {}, { strict = false } = {}) {
  const props: SlideshowMapProps = { entries, index: REYKJAVIK, trailFrom: REYKJAVIK, trail: true, animate: true, ...over };
  const result = render(<SlideshowMap {...props} />, strict ? { wrapper: StrictMode } : undefined);
  return {
    container: result.container,
    update: (next: Partial<SlideshowMapProps>) => result.rerender(<SlideshowMap {...props} {...next} />),
  };
}

const dots = () => screen.queryAllByTestId("dot");
const current = () => screen.queryByTestId("current");
const line = () => screen.queryByTestId("line");
const flights = () => leaflet.map.flyTo.mock.calls.map((call) => call[0]);

beforeEach(() => {
  vi.clearAllMocks();
  leaflet.reset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SlideshowMap", () => {
  describe("the dots", () => {
    it("are one per entry with a position, where the entry was taken", () => {
      renderMap();
      expect(dots().map((dot) => dot.dataset.center)).toEqual(["64.1,-21.9", "63.4,-19", "48.2,16.4", "47.5,19.05"]);
    });

    it("have the gallery's colours: orange where the matcher was less sure than 0.9, else blue", () => {
      renderMap();
      expect(dots().map((dot) => dot.dataset.fill)).toEqual([
        MARKER_COLORS.sure,
        MARKER_COLORS.unsure,
        MARKER_COLORS.sure,
        MARKER_COLORS.sure,
      ]);
      expect(MARKER_COLORS.sure).toBe("#3b82f6");
      expect(MARKER_COLORS.unsure).toBe("#f97316");
    });

    it("are small filled circles with a white edge", () => {
      renderMap();
      for (const dot of dots()) {
        expect(dot.dataset.radius).toBe("5");
        expect(dot.dataset.stroke).toBe("#fff");
        expect(dot.dataset.weight).toBe("2");
        expect(dot.dataset.fillOpacity).toBe("1");
      }
    });

    it("take no click", () => {
      renderMap();
      for (const dot of dots()) expect(dot.dataset.interactive).toBe("false");
    });

    it("are drawn on one canvas, which the line shares", () => {
      renderMap({ index: VIENNA });
      expect(line()).toBeInTheDocument();
      expect(leaflet.renderers.size).toBe(1);
      const [renderer] = [...leaflet.renderers];
      expect(renderer).toBeInstanceOf(L.Canvas);
      // Wider than the map, so the dots around it are there while it flies.
      expect((renderer as L.Canvas).options.padding).toBe(0.5);
    });

    it("are not rendered again when the show moves on", () => {
      const { update } = renderMap();
      expect(leaflet.circleRenders).toBe(4);

      update({ index: VIK });
      update({ index: FLIGHT });
      update({ index: BUDAPEST });
      update({ index: REYKJAVIK - 1, trailFrom: 0 });
      expect(leaflet.circleRenders).toBe(4);
      expect(dots()).toHaveLength(4);
    });

    it("are not rendered again for a host that renders with the same entries", () => {
      const { update } = renderMap();
      update({ trail: false });
      update({ animate: false });
      update({});
      expect(leaflet.circleRenders).toBe(4);
    });

    it("follow another list of entries", () => {
      const { update } = renderMap();
      update({ entries: [makeEntry("only", { lat: 1, lng: 2 }), makeEntry("nowhere")], index: 0, trailFrom: 0 });
      expect(dots().map((dot) => dot.dataset.center)).toEqual(["1,2"]);
    });
  });

  describe("the entry on show", () => {
    it("is the gallery's green marker, above every dot", () => {
      renderMap({ index: REYKJAVIK });
      expect(screen.getAllByTestId("current")).toHaveLength(1);
      expect(current()).toHaveAttribute("data-position", "64.1,-21.9");
      expect(current()).toHaveAttribute("data-z-index-offset", "1000");
      expect(TOP_MARKER_Z_INDEX_OFFSET).toBe(1000);
      expect(leaflet.marker?.icon).toBe(CURRENT_MARKER_ICON);
      expect(current()).toHaveAttribute("data-opacity", "1");
    });

    it("takes no click and no focus", () => {
      renderMap();
      expect(current()).toHaveAttribute("data-interactive", "false");
      expect(current()).toHaveAttribute("data-keyboard", "false");
    });

    it("moves with the show", () => {
      const { update } = renderMap({ index: REYKJAVIK });
      update({ index: VIK });
      expect(current()).toHaveAttribute("data-position", "63.4,-19");
      update({ index: BUDAPEST });
      expect(current()).toHaveAttribute("data-position", "47.5,19.05");
      expect(screen.getAllByTestId("current")).toHaveLength(1);
    });

    it("stays on the last entry that had a position, dimmed, while the entry on show has none", () => {
      const { update } = renderMap({ index: VIK });
      update({ index: FLIGHT });
      expect(current()).toHaveAttribute("data-position", "63.4,-19");
      expect(current()).toHaveAttribute("data-opacity", "0.45");

      update({ index: VIENNA });
      expect(current()).toHaveAttribute("data-position", "48.2,16.4");
      expect(current()).toHaveAttribute("data-opacity", "1");
    });

    it("is not there before the first entry with a position", () => {
      renderMap({ index: 0, trailFrom: 0 });
      expect(current()).not.toBeInTheDocument();
      expect(dots()).toHaveLength(4);
    });

    it("keeps its position object while it stays, so the marker is not moved again", () => {
      const { update } = renderMap({ index: VIK });
      const position = leaflet.marker?.position;

      update({ index: FLIGHT });
      update({ index: FLIGHT, trail: false });
      expect(leaflet.marker?.position).toBe(position);
    });
  });

  describe("the map's view", () => {
    it("flies to each located entry as it comes on show, once", () => {
      const { update } = renderMap({ index: REYKJAVIK });
      expect(flights()).toEqual([[64.1, -21.9]]);
      expect(leaflet.map.flyTo).toHaveBeenLastCalledWith([64.1, -21.9], 13, { animate: true, duration: 0.8 });

      update({ index: VIK });
      update({ index: VIK, trailFrom: 0 });
      expect(flights()).toEqual([
        [64.1, -21.9],
        [63.4, -19],
      ]);

      update({ index: VIENNA });
      update({ index: BUDAPEST });
      expect(flights()).toEqual([
        [64.1, -21.9],
        [63.4, -19],
        [48.2, 16.4],
        [47.5, 19.05],
      ]);
      expect(leaflet.map.setView).not.toHaveBeenCalled();
      expect(leaflet.map.fitBounds).not.toHaveBeenCalled();
    });

    it("stays where it is on an entry without a position", () => {
      const { update } = renderMap({ index: VIK });
      expect(leaflet.map.flyTo).toHaveBeenCalledTimes(1);

      update({ index: FLIGHT });
      expect(leaflet.map.flyTo).toHaveBeenCalledTimes(1);
      expect(leaflet.map.setView).not.toHaveBeenCalled();
      expect(leaflet.map.fitBounds).not.toHaveBeenCalled();
    });

    it("flies back to an entry stepped back to", () => {
      const { update } = renderMap({ index: VIENNA });
      update({ index: FLIGHT });
      // The marker went back to Vík, so the map does too.
      expect(flights()).toEqual([
        [48.2, 16.4],
        [63.4, -19],
      ]);
    });

    it("shows every dot before the first entry with a position", () => {
      renderMap({ index: 0, trailFrom: 0 });
      expect(leaflet.map.fitBounds).toHaveBeenCalledTimes(1);
      const bounds = leaflet.map.fitBounds.mock.calls[0][0] as L.LatLngBounds;
      expect(
        bounds.equals(
          L.latLngBounds([
            [47.5, -21.9],
            [64.1, 19.05],
          ]),
        ),
      ).toBe(true);
      expect(leaflet.map.flyTo).not.toHaveBeenCalled();
      expect(leaflet.map.setView).not.toHaveBeenCalled();
    });

    it("jumps instead of flying when it must not animate", () => {
      const { update } = renderMap({ index: REYKJAVIK, animate: false });
      expect(leaflet.map.setView).toHaveBeenCalledTimes(1);
      expect(leaflet.map.setView).toHaveBeenLastCalledWith([64.1, -21.9], 13, { animate: false });

      update({ index: VIK, animate: false });
      update({ index: VIENNA, animate: false });
      expect(leaflet.map.setView).toHaveBeenCalledTimes(3);
      expect(leaflet.map.setView).toHaveBeenLastCalledWith([48.2, 16.4], 13, { animate: false });
      expect(leaflet.map.flyTo).not.toHaveBeenCalled();
    });

    it("fits every dot without animation when it must not animate", () => {
      renderMap({ index: 0, trailFrom: 0, animate: false });
      expect(leaflet.map.fitBounds).toHaveBeenCalledTimes(1);
      expect(leaflet.map.fitBounds.mock.calls[0][1]).toStrictEqual({ padding: [40, 40], animate: false });
      expect(leaflet.map.flyTo).not.toHaveBeenCalled();
    });
  });

  describe("the line", () => {
    it("runs through the located entries from where the show started to the entry on show, in order", () => {
      renderMap({ trailFrom: REYKJAVIK, index: VIENNA });
      expect(line()).toHaveAttribute("data-positions", "64.1,-21.9 63.4,-19 48.2,16.4");
    });

    it("has exactly the entries' own positions", () => {
      renderMap({ trailFrom: 0, index: BUDAPEST });
      expect(leaflet.line?.positions).toEqual(
        [REYKJAVIK, VIK, VIENNA, BUDAPEST].map((i) => [entries[i].item.lat, entries[i].item.lng]),
      );
    });

    it("grows with the show", () => {
      const { update } = renderMap({ trailFrom: REYKJAVIK, index: VIK });
      expect(line()).toHaveAttribute("data-positions", "64.1,-21.9 63.4,-19");

      // An entry without a position adds nothing.
      update({ trailFrom: REYKJAVIK, index: FLIGHT });
      expect(line()).toHaveAttribute("data-positions", "64.1,-21.9 63.4,-19");

      update({ trailFrom: REYKJAVIK, index: BUDAPEST });
      expect(line()).toHaveAttribute("data-positions", "64.1,-21.9 63.4,-19 48.2,16.4 47.5,19.05");
    });

    it("starts at the entry the show was opened on, not at the first", () => {
      renderMap({ trailFrom: VIK, index: BUDAPEST });
      expect(line()).toHaveAttribute("data-positions", "63.4,-19 48.2,16.4 47.5,19.05");
    });

    it("is green, and takes no click", () => {
      renderMap({ index: VIENNA });
      expect(line()).toHaveAttribute("data-color", MARKER_COLORS.current);
      expect(line()).toHaveAttribute("data-weight", "3");
      expect(line()).toHaveAttribute("data-opacity", "0.8");
      expect(line()).toHaveAttribute("data-interactive", "false");
    });

    it("is not drawn when the show has no line", () => {
      renderMap({ trail: false, index: BUDAPEST });
      expect(line()).not.toBeInTheDocument();
      // The dots and the marker are.
      expect(dots()).toHaveLength(4);
      expect(current()).toBeInTheDocument();
    });

    it("is not drawn with one position", () => {
      const { update } = renderMap({ trailFrom: REYKJAVIK, index: REYKJAVIK });
      expect(line()).not.toBeInTheDocument();

      // An entry without a position before it adds none.
      update({ trailFrom: 0, index: REYKJAVIK });
      expect(line()).not.toBeInTheDocument();

      update({ trailFrom: 0, index: VIK });
      expect(line()).toBeInTheDocument();
    });

    it("is not drawn before the first entry with a position", () => {
      renderMap({ trailFrom: 0, index: 0 });
      expect(line()).not.toBeInTheDocument();
    });

    it("is sent under the dots when it is added to the map", () => {
      renderMap({ index: VIENNA });
      const bringToBack = vi.fn();
      leaflet.line?.eventHandlers?.add?.({ target: { bringToBack } });
      expect(bringToBack).toHaveBeenCalledTimes(1);
    });

    it("keeps its positions, style and handlers while nothing of it changes, so the line is not redrawn", () => {
      const { update } = renderMap({ index: VIENNA });
      const before = leaflet.line!;

      update({ index: VIENNA, animate: false });
      expect(leaflet.line?.positions).toBe(before.positions);
      expect(leaflet.line?.pathOptions).toBe(before.pathOptions);
      expect(leaflet.line?.eventHandlers).toBe(before.eventHandlers);

      update({ index: BUDAPEST });
      expect(leaflet.line?.positions).not.toBe(before.positions);
      expect(leaflet.line?.pathOptions).toBe(before.pathOptions);
      expect(leaflet.line?.eventHandlers).toBe(before.eventHandlers);
    });
  });

  describe("without a located entry", () => {
    it("renders nothing", () => {
      const { container } = renderMap({ entries: [makeEntry("a"), makeEntry("b")], index: 0, trailFrom: 0 });
      expect(container).toBeEmptyDOMElement();
      expect(leaflet.map.keyboard.disable).not.toHaveBeenCalled();
      expect(leaflet.map.fitBounds).not.toHaveBeenCalled();
    });

    it("renders nothing for an empty show", () => {
      const { container } = renderMap({ entries: [], index: 0, trailFrom: 0 });
      expect(container).toBeEmptyDOMElement();
    });

    it("counts an entry with half a position as unlocated", () => {
      const { container } = renderMap({
        entries: [makeEntry("a", { lat: 47.5, lng: null }), makeEntry("b", { lat: null, lng: 19 })],
        index: 0,
        trailFrom: 0,
      });
      expect(container).toBeEmptyDOMElement();
    });
  });

  describe("the corner map itself", () => {
    it("starts small, in the corner, clear of the bar", () => {
      const { container } = renderMap();
      const root = container.firstElementChild as HTMLElement;
      expect(root).toHaveAttribute("data-size", "small");
      // The bar is two rows high on a phone and one from sm on and on a phone held sideways.
      expect(root).toHaveClass("bottom-[6.5rem]", "sm:bottom-16", "short:bottom-16");
      expect(root).not.toHaveClass("bottom-4");
      expect(screen.getByRole("button", { name: "Enlarge map" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Hide map" })).toBeInTheDocument();
    });

    it("says which size the viewer gives it, for what stands beside it", () => {
      const onSizeChange = vi.fn();
      renderMap({ onSizeChange });
      expect(onSizeChange).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Enlarge map" }));
      expect(onSizeChange).toHaveBeenLastCalledWith("large");
      fireEvent.click(screen.getByRole("button", { name: "Hide map" }));
      expect(onSizeChange).toHaveBeenLastCalledWith("hidden");
      expect(onSizeChange).toHaveBeenCalledTimes(2);
    });

    it("turns Leaflet's own keys off, so the arrows step the show after a click on the map", () => {
      const { update } = renderMap();
      expect(leaflet.map.keyboard.disable).toHaveBeenCalledTimes(1);

      update({ index: VIK });
      update({ index: VIENNA });
      expect(leaflet.map.keyboard.disable).toHaveBeenCalledTimes(1);
    });

    it("puts everything it draws inside the map", () => {
      renderMap({ index: VIENNA });
      const map = screen.getByTestId("map");
      for (const el of [...dots(), current()!, line()!]) expect(map).toContainElement(el);
    });

    it("asks the server nothing", () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      try {
        const { update } = renderMap({ index: 0, trailFrom: 0 });
        for (let index = 1; index < entries.length; index++) update({ index, trailFrom: 0 });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  // Real Leaflet in jsdom: nothing is painted, but the map's layers are what the show gave it.
  describe("on a real Leaflet map", () => {
    type DrawOrder = { layer: L.Layer; next: DrawOrder | null } | null;

    beforeEach(() => {
      leaflet.real = true;
      // jsdom has no 2D context. Leaflet's canvas only needs one that takes its calls.
      const context = new Proxy({}, { get: () => () => undefined, set: () => true });
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
    });

    function renderRealMap(over: Partial<SlideshowMapProps> = {}, options?: { strict: boolean }) {
      const view = renderMap(over, options);
      const map = leaflet.realMap!;
      function layers<T extends L.Layer>(kind: new (...args: never[]) => T): T[] {
        const found: T[] = [];
        map.eachLayer((layer) => {
          if (layer instanceof kind) found.push(layer);
        });
        return found;
      }
      return {
        ...view,
        map,
        circles: () => layers(L.CircleMarker),
        lines: () => layers(L.Polyline),
        markers: () => layers(L.Marker),
        // The order in which the canvas draws its layers, bottom first. Leaflet keeps it in a
        // private list and has no public way to read it.
        drawn(renderer: L.Renderer) {
          const order: L.Layer[] = [];
          for (let at = (renderer as unknown as { _drawFirst: DrawOrder })._drawFirst; at; at = at.next) {
            order.push(at.layer);
          }
          return order;
        },
      };
    }

    it("draws the dots and the line on one canvas, and only the entry on show as an element", () => {
      const { container, map, circles, lines, markers } = renderRealMap({ index: VIENNA });

      expect(circles()).toHaveLength(4);
      expect(lines()).toHaveLength(1);
      expect(markers()).toHaveLength(1);

      const renderer = circles()[0].options.renderer!;
      expect(renderer).toBeInstanceOf(L.Canvas);
      expect(map.hasLayer(renderer)).toBe(true);
      for (const layer of [...circles(), ...lines()]) expect(layer.options.renderer).toBe(renderer);

      expect(container.querySelectorAll("canvas")).toHaveLength(1);
      expect(container.querySelector(".leaflet-overlay-pane svg")).toBeNull();
      expect(container.querySelectorAll(".leaflet-marker-icon")).toHaveLength(1);
    });

    it("gives the dots their places, their colours and no click", () => {
      const { circles } = renderRealMap();
      expect(circles().map((dot) => [dot.getLatLng().lat, dot.getLatLng().lng])).toEqual([
        [64.1, -21.9],
        [63.4, -19],
        [48.2, 16.4],
        [47.5, 19.05],
      ]);
      expect(circles().map((dot) => dot.options.fillColor)).toEqual([
        MARKER_COLORS.sure,
        MARKER_COLORS.unsure,
        MARKER_COLORS.sure,
        MARKER_COLORS.sure,
      ]);
      for (const dot of circles()) {
        expect(dot.getRadius()).toBe(5);
        expect(dot.options.interactive).toBe(false);
      }
    });

    it("keeps the same dots on the map as the show moves on", () => {
      const { circles, update } = renderRealMap({ index: REYKJAVIK });
      const before = circles();

      update({ index: VIK });
      update({ index: BUDAPEST });
      expect(circles()).toHaveLength(4);
      circles().forEach((dot, i) => expect(dot).toBe(before[i]));
    });

    it("draws the line under the dots, though it is added after them", () => {
      const { circles, lines, drawn, update } = renderRealMap({ index: REYKJAVIK });
      expect(lines()).toHaveLength(0);

      update({ index: VIK });
      const [trail] = lines();
      expect(trail.getLatLngs()).toEqual([L.latLng(64.1, -21.9), L.latLng(63.4, -19)]);
      const order = drawn(circles()[0].options.renderer!);
      expect(order).toHaveLength(5);
      expect(order[0]).toBe(trail);

      // It grows in place.
      update({ index: VIENNA });
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toBe(trail);
      expect(trail.getLatLngs()).toHaveLength(3);
      expect(drawn(circles()[0].options.renderer!)[0]).toBe(trail);
    });

    it("has every layer once, the line still under the dots, when React mounts it twice in development", () => {
      const { container, circles, lines, markers, drawn } = renderRealMap({ index: VIENNA }, { strict: true });
      expect(circles()).toHaveLength(4);
      expect(lines()).toHaveLength(1);
      expect(markers()).toHaveLength(1);

      const order = drawn(circles()[0].options.renderer!);
      expect(order).toHaveLength(5);
      expect(order[0]).toBe(lines()[0]);
      expect(container.querySelectorAll("canvas")).toHaveLength(1);
      expect(container.querySelectorAll(".leaflet-marker-icon")).toHaveLength(1);
    });

    it("moves one green marker that takes no click and no focus", () => {
      const { container, markers, update } = renderRealMap({ index: VIK });
      const [marker] = markers();
      const icon = container.querySelector<HTMLElement>(".leaflet-marker-icon")!;
      expect(marker.getLatLng()).toEqual(L.latLng(63.4, -19));
      expect(marker.options.icon).toBe(CURRENT_MARKER_ICON);
      expect(icon).not.toHaveClass("leaflet-interactive");
      expect(icon).not.toHaveAttribute("tabindex");
      expect(marker.options.opacity).toBe(1);

      update({ index: FLIGHT });
      expect(markers()).toHaveLength(1);
      expect(markers()[0]).toBe(marker);
      expect(marker.getLatLng()).toEqual(L.latLng(63.4, -19));
      expect(icon.style.opacity).toBe("0.45");

      update({ index: VIENNA });
      expect(markers()).toHaveLength(1);
      expect(markers()[0]).toBe(marker);
      expect(marker.getLatLng()).toEqual(L.latLng(48.2, 16.4));
      expect(container.querySelector(".leaflet-marker-icon")).toBe(icon);
      expect(icon.style.opacity).toBe("1");
    });

    it("has Leaflet's keyboard handler off, and the map out of the tab order", () => {
      const { map } = renderRealMap();
      expect(map.keyboard.enabled()).toBe(false);
      // Leaflet makes its container a tab stop for those keys; without them it is one with no
      // name and nothing to do.
      expect(map.getContainer().tabIndex).toBe(-1);
    });
  });
});
