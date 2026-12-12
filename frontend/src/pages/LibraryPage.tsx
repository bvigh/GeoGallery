import { useEffect, useRef, useState } from "react";
import type { Album, FilterState, Trip } from "@/types";
import { api } from "@/api/client";
import { FilterPanel } from "@/components/map/FilterPanel";
import { MediaGrid, type MediaGridHandle, type MediaParams } from "@/components/grid/MediaGrid";
import { MediaGalleryOverlay, type TimesChangedHint } from "@/components/MediaGalleryOverlay";
import { activeFilterCount, emptyFilters, filterParams, retargetTripIds } from "@/lib/filters";
import { useHistoryChange } from "@/lib/history";
import { currentRoute } from "@/lib/routes";

// The gallery open over the grid: the item it opened on, and the filters' params it lists, as they
// were when it opened.
interface Gallery {
  itemId: string;
  params: MediaParams;
}

// The URL names the gallery's item only; filters stay out of the URL, so a link or a reload opens
// it over the whole library.
function galleryFromUrl(): Gallery | null {
  const route = currentRoute();
  return route.tab === "library" && route.itemId !== null ? { itemId: route.itemId, params: {} } : null;
}

// Everything the caller can read (their own items and those of the albums they are in), newest
// first, in a grid under the Map's filters. A cell opens the gallery on its item, over the same
// list, at /library?item=<id>; closing the gallery shows that item in the grid.
export function LibraryPage() {
  const [filters, setFilters] = useState<FilterState>(emptyFilters);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [albums, setAlbums] = useState<Album[]>([]);
  const [gallery, setGallery] = useState<Gallery | null>(galleryFromUrl);
  const gridHandle = useRef<MediaGridHandle>(null);
  const params = filterParams(filters);
  // As last rendered, for back and forward, which report before the gallery they closed has rendered.
  const galleryRef = useRef(gallery);
  galleryRef.current = gallery;
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const tripsRef = useRef(trips);
  tripsRef.current = trips;

  // The filter panel's trips and albums; without them it lists none.
  useEffect(() => {
    api
      .get<Trip[]>("/trips")
      .then((data) => setTrips(data ?? []))
      .catch((e) => console.error("Failed to load trips:", e));
    api
      .listAlbums()
      .then(setAlbums)
      .catch((e) => console.error("Failed to load albums:", e));
  }, []);

  // Forward onto the gallery's entry after back closed it: open it again on the URL's item, under
  // the filters set now. It takes that entry over, as this runs before history is brought in line.
  useHistoryChange(() => {
    const route = currentRoute();
    if (route.tab !== "library" || route.itemId === null || galleryRef.current !== null) return;
    const itemId = route.itemId;
    setGallery((open) => open ?? { itemId, params: paramsRef.current });
  });

  // A time change ran trip detection, which gives every trip nobody edited a new ID: ticked trips
  // move to their successors, as on the Map (retargetTripIds), or the grid would ask for trips that
  // are gone and go empty. The open gallery's params follow, so its own refresh does not either.
  const followTimeChange = (hint: TimesChangedHint) => {
    gridHandle.current?.reload();
    const before = tripsRef.current;
    api
      .get<Trip[]>("/trips")
      .then((data) => {
        const fresh = data ?? [];
        setTrips(fresh);
        const prev = filtersRef.current;
        // The gallery's hint names the item's new trip, not its old one.
        const tripIds = retargetTripIds(prev.tripIds, null, hint.tripId, before, fresh);
        if (tripIds === prev.tripIds) return;
        const next = { ...prev, tripIds };
        setFilters(next);
        setGallery((open) => open && { ...open, params: filterParams(next) });
      })
      .catch((e) => console.error("Failed to load trips:", e));
  };

  const filtered = activeFilterCount(filters) > 0;

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-4 pb-2 pt-4 sm:px-6">
        <h1 className="text-xl font-semibold">Library</h1>
        <FilterPanel
          trips={trips}
          albums={albums}
          filters={filters}
          onChange={setFilters}
          activeCount={activeFilterCount(filters)}
          placement="inline"
        />
      </div>
      <MediaGrid
        ref={gridHandle}
        params={params}
        label="Library"
        onOpen={(item) => setGallery({ itemId: item.id, params })}
        covered={gallery !== null}
        emptyText={filtered ? "No items match the filters." : "No media yet. Upload some to get started."}
        className="flex-1"
      />
      {gallery && (
        <MediaGalleryOverlay
          title="Library"
          params={gallery.params}
          route={{ tab: "library", collectionId: null }}
          initialItemId={gallery.itemId}
          onClose={(lastItemId) => {
            setGallery(null);
            if (lastItemId !== null) gridHandle.current?.focusItem(lastItemId);
          }}
          onItemDropped={() => gridHandle.current?.reload()}
          // The grid is newest first, and a changed time moves its item.
          onTimesChanged={followTimeChange}
        />
      )}
    </div>
  );
}
