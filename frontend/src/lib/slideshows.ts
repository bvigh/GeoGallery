import { ApiError } from "@/api/client";
import { formatCount } from "@/lib/numbers";
import { MAX_ENTRIES, MAX_NAME_CHARS } from "@/lib/slideshowEdit";
import { formatDuration } from "@/lib/time";
import type { SavedSlideshow, SlideshowEntry, SlideshowSettings, SlideshowSummary } from "@/types";

// The words of the saved slideshows' list, views and confirmations (#103), all pure.

// Why a slideshow from a link or the list did not open: the server answers 404 for both, so the
// sentence cannot tell them apart.
export const SLIDESHOW_UNAVAILABLE =
  "That slideshow is not available: it was deleted, or you are not a member of its album.";

// A 404 on making one: the album was deleted or the caller left it, or the trip got a new ID (trip
// detection gives every trip nobody edited one after each upload) or is not theirs.
export const SLIDESHOW_SOURCE_GONE = "The album or the trip is no longer available.";

function plural(n: number, one: string, many: string): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

// A slideshow's length as the list and the views show it: "45 s", "4 min 30 s", "1 h 5 min".
export function formatLength(seconds: number): string {
  return formatDuration(Math.max(0, seconds));
}

export function entriesLabel(n: number): string {
  return plural(n, "entry", "entries");
}

// What the list says of a slideshow under its name: whose it is, its entries and its length. The
// server adds up the photos and the clips whose length it knows, so a show of videos it has not
// measured yet comes to 0, which is no length to show.
export function slideshowFacts(show: Pick<SlideshowSummary, "is_author" | "owner_name" | "entry_count" | "length_s">): string {
  const by = show.is_author ? "Yours" : `by ${show.owner_name ?? "another member"}`;
  if (show.entry_count === 0) return `${by} · No entries`;
  const length = show.length_s > 0 ? formatLength(show.length_s) : "length not known yet";
  return `${by} · ${entriesLabel(show.entry_count)} · ${length}`;
}

// The album card's button: older backends send no count.
export function slideshowsButtonLabel(count: number | undefined): string {
  return `Slideshows (${formatCount(count ?? 0)})`;
}

// A member's own items and slideshows, as a confirmation names them: a count that could not be had
// (null) is named without a number, and nothing is said of a count of 0. one: the words name a
// single thing ("1 slideshow"), for the verb after them.
function contributions(items: number | null, slideshows: number | null): { text: string; one: boolean } | null {
  const parts: string[] = [];
  if (items === null) parts.push("items");
  else if (items > 0) parts.push(plural(items, "item", "items"));
  if (slideshows === null) parts.push("slideshows");
  else if (slideshows > 0) parts.push(plural(slideshows, "slideshow", "slideshows"));
  if (parts.length === 0) return null;
  return { text: parts.join(" and "), one: parts.length === 1 && (items === 1 || slideshows === 1) };
}

// Leaving takes the caller's items and slideshows out of the album.
export function leaveConfirmMessage(albumName: string, ownItems: number | null, ownSlideshows: number | null): string {
  const what = contributions(ownItems, ownSlideshows);
  if (what === null) return `Leave "${albumName}"? You will lose access to its items.`;
  return `Leave "${albumName}"? Your ${what.text} will be removed from the album, and you will lose access to it.`;
}

// The owner removing a member takes that member's items and slideshows out of the album.
export function removeMemberConfirmMessage(
  memberName: string,
  albumName: string,
  items: number | null,
  slideshows: number | null,
): string {
  const what = contributions(items, slideshows);
  if (what === null) return `Remove ${memberName} from "${albumName}"? ${memberName} loses access to it.`;
  const verb = what.one ? "leaves" : "leave";
  return `Remove ${memberName} from "${albumName}"? ${memberName}'s ${what.text} ${verb} the album, and ${memberName} loses access to it.`;
}

// The album's owner may delete another member's slideshow, so the confirmation names whose it is.
export function deleteSlideshowConfirmMessage(show: Pick<SlideshowSummary, "name" | "is_author" | "owner_name">): string {
  const whose = show.is_author ? "the slideshow" : `${show.owner_name ?? "another member"}'s slideshow`;
  return `Delete ${whose} "${show.name}"? Its items stay in the album.`;
}

// Why making a slideshow was refused. A 400 and a 409 carry the server's reason (none of the
// album's items matches, or more than a slideshow holds), shown as it is.
export function createSlideshowError(err: unknown): string {
  if (err instanceof ApiError && (err.status === 400 || err.status === 409) && err.reason) return err.reason;
  if (err instanceof ApiError && err.status === 404) return SLIDESHOW_SOURCE_GONE;
  return "Could not make the slideshow.";
}

// Why the Trips page's "Make a slideshow…" makes nothing of this trip, said before the album is
// chosen: the server would refuse a trip without items, or with more than a slideshow holds, only
// after the trip was added to the album (and a new album made for it). The card's count is the
// caller's items in the trip, which are what the slideshow is made of; a count that changed since
// the list was loaded still gets the server's 409. null: the trip can be made into one.
export function tripSlideshowRefusal(tripName: string, items: number): string | null {
  if (items <= 0) return `"${tripName}" has no items to show in a slideshow.`;
  if (items > MAX_ENTRIES) {
    return `"${tripName}" has ${formatCount(items)} items. A slideshow holds at most ${formatCount(MAX_ENTRIES)}.`;
  }
  return null;
}

// The name a trip's slideshow is made under: the trip's, trimmed and cut to what a slideshow's name
// holds, counted in code points as the server counts characters, else the album's. A trip's name
// has no length limit and may be spaces only, and the server would refuse such a name only after
// the trip was added to the album.
export function tripSlideshowName(tripName: string, albumName: string): string {
  const name = Array.from(tripName.trim()).slice(0, MAX_NAME_CHARS).join("").trim();
  return name !== "" ? name : albumName;
}

// The Trips page's "Make a slideshow…": the trip goes into the album first, then the slideshow is
// made of the album's items in that trip. The notice follows both steps.
export function makingTripSlideshowMessage(tripName: string, albumName: string): string {
  return `Making a slideshow of "${tripName}" in "${albumName}"…`;
}

// Said whether or not the editor opened: it is how the slideshow is found again later.
export function madeTripSlideshowMessage(showName: string, albumName: string): string {
  return `Made the slideshow "${showName}" in "${albumName}". Find it under the album's Slideshows on the Albums page.`;
}

// A slideshow made from an album's list after the list was closed: the Albums page does not open it
// over whatever the user went on to, and says where it is instead.
export function madeSlideshowMessage(showName: string, albumName: string): string {
  return `Made the slideshow "${showName}" in "${albumName}". Find it under the album's Slideshows.`;
}

// Why no slideshow was made. A refusal after the add leaves the trip's items in the album, so the
// sentence says they are there; a 400's or a 409's reason (the trip has no item, or more than a
// slideshow holds) is shown as the server gives it.
export function tripSlideshowError(tripName: string, albumName: string, step: "add" | "make", err: unknown): string {
  const gone = err instanceof ApiError && err.status === 404;
  if (step === "add") {
    const text = `Could not add "${tripName}" to "${albumName}", so no slideshow was made`;
    return gone ? `${text}: the album or the trip is no longer available.` : `${text}.`;
  }
  const text = `"${tripName}" is in "${albumName}", but the slideshow was not made`;
  if (err instanceof ApiError && (err.status === 400 || err.status === 409) && err.reason) {
    return `${text}: ${err.reason}`;
  }
  return gone ? `${text}: the album or the trip is no longer available.` : `${text}.`;
}

// Why a slideshow could not be deleted from the list.
export function deleteSlideshowError(name: string, err: unknown): string {
  if (err instanceof ApiError && err.status === 403) {
    return `Could not delete "${name}": only its author or the album's owner can delete it.`;
  }
  return `Could not delete "${name}".`;
}

// A stored slideshow as the player plays it.
export function playerEntries(show: SavedSlideshow): SlideshowEntry[] {
  return show.entries.map(({ item, duration_s, clip_start_s, clip_end_s, sound, motion }) => ({
    item,
    duration_s,
    clip_start_s,
    clip_end_s,
    sound,
    motion,
  }));
}

export function playerSettings(show: SavedSlideshow): SlideshowSettings {
  const { photo_s, transition, auto_motion, video_sound, trail } = show;
  return { photo_s, transition, auto_motion, video_sound, trail };
}
