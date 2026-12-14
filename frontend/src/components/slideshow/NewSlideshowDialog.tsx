import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api } from "@/api/client";
import { createSlideshowError } from "@/lib/slideshows";
import type { NewSlideshowInput, SavedSlideshow, Trip } from "@/types";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// slideshows.name has the album name's CHECK: 1 to 200 characters.
const MAX_NAME_LENGTH = 200;

// 16px text on touch: iOS zooms the page into a smaller focused field and stays zoomed.
const FIELD_CLASS = "w-full rounded-md border bg-background px-2 py-1 touch:min-h-11 touch:py-2 touch:text-base";
const CHOICE_CLASS = "flex cursor-pointer items-center gap-2 touch:min-h-11";

type Source = "all" | "trip" | "dates";

type TripsLoad = { status: "loading" } | { status: "failed" } | { status: "ready"; trips: Trip[] };

// A browser submits a form on Enter in a radio button or a date field too: only the name field and
// the button make the slideshow.
function keepEnterFromSubmitting(e: KeyboardEvent<HTMLElement>) {
  if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault();
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  // The album the slideshow is made in; its name is the slideshow's until the user types another.
  album: { id: string; name: string } | null;
  // The slideshow as made: its host opens the editor on it. Called even when the dialog was closed
  // while the server worked, since the slideshow exists by then.
  onCreated: (show: SavedSlideshow) => void;
}

// Makes a slideshow of an album's items (#103): its name, and which of the album's items it starts
// with, by capture time. The editor then takes over.
export function NewSlideshowDialog({ open, onOpenChange, album, onCreated }: Props) {
  const radioName = useId();
  const [name, setName] = useState("");
  const [source, setSource] = useState<Source>("all");
  const [tripId, setTripId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [trips, setTrips] = useState<TripsLoad>({ status: "loading" });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One request however often the button is pressed: state would let a second click through
  // before the render that disables the button.
  const sending = useRef(false);
  // Bumped on every opening and closing, so an answer for an earlier opening changes nothing on
  // screen.
  const generation = useRef(0);

  // Each opening starts afresh, named after the album, and lists the caller's trips: only their own
  // trips can choose items.
  useEffect(() => {
    const gen = ++generation.current;
    if (!open) return;
    setName((album?.name ?? "").slice(0, MAX_NAME_LENGTH));
    setSource("all");
    setTripId("");
    setFrom("");
    setTo("");
    setError(null);
    setSubmitting(false);
    setTrips({ status: "loading" });
    api
      .get<Trip[] | null>("/trips")
      .then((list) => {
        if (gen !== generation.current) return;
        const all = list ?? [];
        setTrips({ status: "ready", trips: all });
        setTripId((chosen) => chosen || (all[0]?.id ?? ""));
      })
      .catch((e) => {
        console.error("Failed to load trips:", e);
        if (gen === generation.current) setTrips({ status: "failed" });
      });
  }, [open, album?.name]);

  // Why the form cannot be sent yet, said under it; null when it can.
  let refusal: string | null = null;
  if (name.trim() === "") refusal = "Give the slideshow a name.";
  else if (source === "trip" && tripId === "") refusal = "Choose one of your trips.";
  else if (source === "dates" && from === "" && to === "") refusal = "Choose a first day, a last day or both.";
  else if (source === "dates" && from !== "" && to !== "" && from > to) refusal = "The first day is after the last.";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!album || refusal !== null || sending.current) return;
    const input: NewSlideshowInput = { name: name.trim() };
    if (source === "trip") input.trip_id = tripId;
    if (source === "dates") {
      if (from) input.from_date = from;
      if (to) input.to_date = to;
    }
    const gen = generation.current;
    sending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const show = await api.createSlideshow(album.id, input);
      onCreated(show);
      if (gen === generation.current) onOpenChange(false);
    } catch (err) {
      console.error("Failed to make the slideshow:", err);
      if (gen === generation.current) setError(createSlideshowError(err));
    } finally {
      sending.current = false;
      if (gen === generation.current) setSubmitting(false);
    }
  };

  const tripList = trips.status === "ready" ? trips.trips : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="break-words">New slideshow</DialogTitle>
          <DialogDescription>
            It starts with the album's items you choose here, in the order they were taken, and opens in the editor.
            Every member of the album can watch it; only you can change it. A slideshow holds at most 1,000 items.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4 text-sm">
          <label className="block">
            <span className="mb-1 block font-medium">Name</span>
            <input
              required
              maxLength={MAX_NAME_LENGTH}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className={FIELD_CLASS}
            />
          </label>

          <fieldset className="space-y-2" onKeyDown={keepEnterFromSubmitting}>
            <legend className="mb-1 font-medium">Which items</legend>
            <label className={CHOICE_CLASS}>
              <input
                type="radio"
                name={radioName}
                className="shrink-0 touch:h-5 touch:w-5"
                checked={source === "all"}
                onChange={() => setSource("all")}
              />
              All of the album's items
            </label>
            <label className={CHOICE_CLASS}>
              <input
                type="radio"
                name={radioName}
                className="shrink-0 touch:h-5 touch:w-5"
                checked={source === "trip"}
                onChange={() => setSource("trip")}
              />
              One of my trips
            </label>
            {source === "trip" && (
              <div className="space-y-1 pl-6">
                {trips.status === "loading" ? (
                  <p className="text-muted-foreground">Loading your trips…</p>
                ) : trips.status === "failed" ? (
                  <p className="text-red-500">Could not load your trips.</p>
                ) : tripList.length === 0 ? (
                  <p className="text-muted-foreground">You have no trips.</p>
                ) : (
                  <>
                    <select
                      aria-label="Trip"
                      value={tripId}
                      onChange={(e) => setTripId(e.target.value)}
                      className={FIELD_CLASS}
                    >
                      {tripList.map((trip) => (
                        <option key={trip.id} value={trip.id}>
                          {trip.name}
                        </option>
                      ))}
                    </select>
                    <p className="text-muted-foreground">
                      The trip's items that are in the album. Add the trip to the album first to have all of them.
                    </p>
                  </>
                )}
              </div>
            )}
            <label className={CHOICE_CLASS}>
              <input
                type="radio"
                name={radioName}
                className="shrink-0 touch:h-5 touch:w-5"
                checked={source === "dates"}
                onChange={() => setSource("dates")}
              />
              A date range
            </label>
            {source === "dates" && (
              <div className="grid grid-cols-2 gap-2 pl-6">
                <label className="block">
                  <span className="mb-1 block">From</span>
                  <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={FIELD_CLASS} />
                </label>
                <label className="block">
                  <span className="mb-1 block">To</span>
                  <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={FIELD_CLASS} />
                </label>
              </div>
            )}
          </fieldset>

          {error ? (
            <p role="alert" className="text-red-500">
              {error}
            </p>
          ) : (
            refusal && name.trim() !== "" && <p className="text-muted-foreground">{refusal}</p>
          )}
          <DialogFooter>
            <button
              type="submit"
              disabled={submitting || refusal !== null}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50 touch:min-h-11"
            >
              {submitting ? "Making…" : "Make slideshow"}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
