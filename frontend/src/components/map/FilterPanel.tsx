import { useId, useRef, useState, type ReactNode } from "react";
import type { Album, FilterState, MediaItem, Trip } from "@/types";
import { emptyFilters } from "@/lib/filters";
import { matchesSearch, SEARCH_MIN_ITEMS } from "@/lib/search";
import { groupTripsByYear } from "@/lib/trips";
import { SearchInput } from "@/components/SearchInput";
import { cn } from "@/lib/utils";

const ALL_MEDIA_TYPES: MediaItem["media_type"][] = ["photo", "video", "photo_360", "video_360"];

const OWNER_OPTIONS: { value: FilterState["owner"]; label: string }[] = [
  { value: "all", label: "All" },
  { value: "mine", label: "Mine" },
  { value: "shared", label: "Shared with me" },
];

interface Props {
  trips: Trip[];
  albums: Album[];
  filters: FilterState;
  onChange: (f: FilterState) => void;
  activeCount: number;
}

function SectionTitle({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="mb-1 text-xs font-medium text-muted-foreground uppercase tracking-wide">
      {children}
    </p>
  );
}

function Checkbox({
  checked,
  onChange,
  label,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  hint?: string;
}) {
  return (
    <label className="flex items-center gap-2 text-sm cursor-pointer touch:min-h-11">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="shrink-0 rounded touch:h-5 touch:w-5"
      />
      {label}
      {hint && <span className="text-xs text-muted-foreground"> {hint}</span>}
    </label>
  );
}

function toggle<T>(list: T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

// What "Select all" says: how many collections the query matches, ticked or not.
function selectAllLabel(matches: number): string {
  return matches === 1 ? "Select the 1 match" : `Select all ${matches} matches`;
}

// Trips and albums are one filter: the backend matches media in any ticked collection.
// Ticked collections stay listed while searching, so they can always be unticked.
// Trips spanning more than one year sit under collapsible year headers, only the newest
// open by default. A search opens every year with a visible trip and hides the others,
// without touching the user's own choices, which come back when the query is cleared.
//
// Two actions sit under the search field. "Select all" ticks every trip and album the query
// matches, keeping the ticks there were. It needs a query: ticking every collection would
// filter out nothing but the media in none, which is surprising. It never ticks Unassigned,
// which would turn "media in these trips" into "media in no trip" as well. "Clear" unticks
// every trip and album and leaves the other filters as they are, unlike "Reset filters".
function Collections({ trips, albums, filters, onChange }: Pick<Props, "trips" | "albums" | "filters" | "onChange">) {
  const [typed, setTyped] = useState("");
  const [expandedByUser, setExpandedByUser] = useState<ReadonlyMap<string, boolean>>(new Map());
  const titleId = useId();
  const sectionRef = useRef<HTMLDivElement>(null);
  const searchShown = trips.length + albums.length >= SEARCH_MIN_ITEMS;
  // A query only counts while its field is there to show it: the New challenge dialog can narrow
  // the albums below the field's threshold.
  const query = searchShown ? typed : "";
  const searching = query.trim() !== "";
  const tripMatches = (t: Trip) => matchesSearch(query, t.name, t.start_date, t.end_date);
  const albumMatches = (a: Album) => matchesSearch(query, a.name, a.owner_name);
  const tripVisible = (t: Trip) => filters.tripIds.includes(t.id) || tripMatches(t);
  const visibleTrips = trips.filter(tripVisible);
  const yearGroups = groupTripsByYear(trips);
  const showUnassigned = filters.tripIds.includes("unassigned") || matchesSearch(query, "Unassigned");
  const visibleAlbums = albums.filter((a) => filters.albumIds.includes(a.id) || albumMatches(a));
  const matchingTrips = searching ? trips.filter(tripMatches) : [];
  const matchingAlbums = searching ? albums.filter(albumMatches) : [];
  const tripsToTick = matchingTrips.filter((t) => !filters.tripIds.includes(t.id)).map((t) => t.id);
  const albumsToTick = matchingAlbums.filter((a) => !filters.albumIds.includes(a.id)).map((a) => a.id);
  const canSelectAll = tripsToTick.length + albumsToTick.length > 0;
  const ticked = filters.tripIds.length + filters.albumIds.length;
  // Both buttons are gone once clicked: the focus waits on the section, and the next Tab goes
  // on from its top, instead of falling to the page.
  const keepFocus = () => sectionRef.current?.focus({ preventScroll: true });
  const selectAll = () => {
    keepFocus();
    onChange({
      ...filters,
      tripIds: [...filters.tripIds, ...tripsToTick],
      albumIds: [...filters.albumIds, ...albumsToTick],
    });
  };
  const clear = () => {
    keepFocus();
    onChange({ ...filters, tripIds: [], albumIds: [] });
  };
  const tripsShown = trips.length > 0 && (showUnassigned || visibleTrips.length > 0);
  const tripCheckbox = (trip: Trip) => (
    <Checkbox
      key={trip.id}
      checked={filters.tripIds.includes(trip.id)}
      onChange={() => onChange({ ...filters, tripIds: toggle(filters.tripIds, trip.id) })}
      label={trip.name}
    />
  );

  return (
    <div ref={sectionRef} role="group" aria-labelledby={titleId} tabIndex={-1}>
      <SectionTitle id={titleId}>Collections</SectionTitle>
      {searchShown && <SearchInput value={typed} onChange={setTyped} label="Search collections" className="mb-2" />}
      {(canSelectAll || ticked > 0) && (
        <div className="mb-2 flex flex-wrap gap-x-4 text-xs">
          {canSelectAll && (
            <button type="button" onClick={selectAll} className="text-primary hover:underline touch:min-h-11">
              {selectAllLabel(matchingTrips.length + matchingAlbums.length)}
            </button>
          )}
          {ticked > 0 && (
            <button type="button" onClick={clear} className="text-primary hover:underline touch:min-h-11">
              Clear {ticked} selected
            </button>
          )}
        </div>
      )}
      {/* On touch and on short screens the whole panel scrolls instead: a finger on a list nested
          in a scrolling panel would scroll only the list. */}
      <div className="space-y-2 max-h-56 overflow-y-auto touch:max-h-none touch:overflow-y-visible short:max-h-none short:overflow-y-visible">
        {tripsShown && (
          <div role="group" aria-label="Trips" className="space-y-1">
            <p className="text-xs text-muted-foreground">Trips</p>
            {showUnassigned && (
              <Checkbox
                checked={filters.tripIds.includes("unassigned")}
                onChange={() => onChange({ ...filters, tripIds: toggle(filters.tripIds, "unassigned") })}
                label="Unassigned"
              />
            )}
            {yearGroups.length > 1
              ? yearGroups.map((group, i) => {
                  const key = group.year ?? "none";
                  const shown = group.trips.filter(tripVisible);
                  if (searching && shown.length === 0) return null;
                  const userOpen = expandedByUser.get(key) ?? i === 0;
                  const open = searching || userOpen;
                  const selected = group.trips.filter((t) => filters.tripIds.includes(t.id)).length;
                  return (
                    <div key={key} className="space-y-1">
                      <button
                        type="button"
                        aria-expanded={open}
                        disabled={searching}
                        onClick={() => setExpandedByUser((m) => new Map(m).set(key, !userOpen))}
                        className="flex w-full items-center gap-1 text-left text-sm hover:text-foreground disabled:cursor-default touch:min-h-11"
                      >
                        <span aria-hidden="true" className="w-3 text-xs text-muted-foreground">
                          {open ? "▾" : "▸"}
                        </span>
                        {group.year ?? "No date"}{" "}
                        <span className="text-xs text-muted-foreground">
                          ({group.trips.length}){selected > 0 && ` · ${selected} selected`}
                        </span>
                      </button>
                      {open && <div className="space-y-1 pl-4">{shown.map(tripCheckbox)}</div>}
                    </div>
                  );
                })
              : visibleTrips.map(tripCheckbox)}
          </div>
        )}
        {visibleAlbums.length > 0 && (
          <div role="group" aria-label="Albums" className="space-y-1">
            <p className="text-xs text-muted-foreground">Albums</p>
            {visibleAlbums.map((album) => (
              <Checkbox
                key={album.id}
                checked={filters.albumIds.includes(album.id)}
                onChange={() => onChange({ ...filters, albumIds: toggle(filters.albumIds, album.id) })}
                label={album.name}
                hint={album.is_owner ? undefined : `by ${album.owner_name ?? "another user"}`}
              />
            ))}
          </div>
        )}
        {!tripsShown && visibleAlbums.length === 0 && (
          <p className="text-sm text-muted-foreground">No matching trips or albums</p>
        )}
      </div>
    </div>
  );
}

// Every filter of the Map and the Game, without a frame of its own: the panel below, and the New
// challenge dialog, which sits in a form (so no button here may submit one).
export function FilterFields({ trips, albums, filters, onChange, activeCount }: Props) {
  const ownerRadioName = useId();

  return (
    <>
      <fieldset>
        <legend className="mb-1 text-xs font-medium text-muted-foreground uppercase tracking-wide">
          Show
        </legend>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {OWNER_OPTIONS.map((option) => (
            <label key={option.value} className="flex items-center gap-1.5 text-sm cursor-pointer touch:min-h-11">
              <input
                type="radio"
                name={ownerRadioName}
                value={option.value}
                checked={filters.owner === option.value}
                onChange={() => onChange({ ...filters, owner: option.value })}
                className="touch:h-5 touch:w-5"
              />
              {option.label}
            </label>
          ))}
        </div>
      </fieldset>

      <div>
        <SectionTitle>Date range</SectionTitle>
        <div className="space-y-1">
          <input
            type="date"
            aria-label="From date"
            value={filters.fromDate}
            onChange={(e) => onChange({ ...filters, fromDate: e.target.value })}
            className="w-full rounded border px-2 py-1 text-sm touch:min-h-11"
          />
          <input
            type="date"
            aria-label="To date"
            value={filters.toDate}
            onChange={(e) => onChange({ ...filters, toDate: e.target.value })}
            className="w-full rounded border px-2 py-1 text-sm touch:min-h-11"
          />
        </div>
      </div>

      {(trips.length > 0 || albums.length > 0) && (
        <Collections trips={trips} albums={albums} filters={filters} onChange={onChange} />
      )}

      <div>
        <SectionTitle>Media type</SectionTitle>
        <div className="space-y-1">
          {ALL_MEDIA_TYPES.map((type) => (
            <Checkbox
              key={type}
              checked={filters.mediaTypes.includes(type)}
              onChange={() => onChange({ ...filters, mediaTypes: toggle(filters.mediaTypes, type) })}
              label={type}
            />
          ))}
        </div>
      </div>

      {activeCount > 0 && (
        <button
          type="button"
          onClick={() => onChange(emptyFilters)}
          className="w-full rounded border px-2 py-1 text-sm hover:bg-muted touch:min-h-11"
        >
          Reset filters
        </button>
      )}
    </>
  );
}

// placement "corner" (the map): in the positioned parent's top left corner. The panel reaches at
// most 1rem above the bottom of the parent and scrolls inside: a phone held sideways leaves it only
// ~300 px. The column is as tall as the parent but lets the pointer through beside the toggle and
// the panel. z-[900]: on a phone, the open panel covers the map page's item sheet (z-[800])
// instead of hiding under it.
// placement "inline" (the Library's header): the toggle in the flow, the panel dropping down over
// what is below it, as tall as the screen leaves room for.
export function FilterPanel({
  trips,
  albums,
  filters,
  onChange,
  activeCount,
  placement = "corner",
}: Props & { placement?: "corner" | "inline" }) {
  const [open, setOpen] = useState(false);
  const inline = placement === "inline";

  return (
    <div
      className={cn(
        "pointer-events-none z-[900] flex flex-col items-start gap-1",
        inline ? "relative" : "absolute bottom-4 left-4 top-4"
      )}
    >
      <button
        onClick={() => setOpen((o) => !o)}
        className="pointer-events-auto flex shrink-0 items-center gap-1 rounded-lg border bg-background px-3 py-1.5 text-sm shadow-lg hover:bg-muted touch:min-h-11"
        aria-expanded={open}
      >
        ≡ Filters
        {activeCount > 0 && (
          <span className="ml-1 rounded-full bg-primary px-1.5 py-0.5 text-xs text-white leading-none">
            {activeCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className={cn(
            "pointer-events-auto flex min-h-0 w-[min(18rem,calc(100vw-2rem))] flex-col rounded-lg border bg-background shadow-lg sm:w-64",
            inline &&
              "absolute left-0 top-full mt-1 max-h-[calc(100vh-9rem)] supports-[height:100dvh]:max-h-[calc(100dvh-9rem)]"
          )}
        >
          <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-3">
            <FilterFields trips={trips} albums={albums} filters={filters} onChange={onChange} activeCount={activeCount} />
          </div>
          {/* On a phone the panel covers most of the map; this closes it without reaching back
              up to the toggle. Outside the scrolling part, so it is always in view. */}
          <div className="hidden shrink-0 border-t p-2 touch:block">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="w-full rounded bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground touch:min-h-11"
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
