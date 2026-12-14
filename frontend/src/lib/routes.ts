// The app's URLs. Each tab has a path. The Library adds the item its gallery is open on; Trips and
// Albums add the trip or album whose grid is open, and the item of the gallery open over that grid;
// the Game tab adds the open challenge:
//
//   /                                   Map
//   /library  /library?item=<media id>
//   /trips    /trips/<trip id>    /trips/<trip id>?item=<media id>
//   /albums   /albums/<album id>  /albums/<album id>?item=<media id>
//             /albums/<album id>/slideshows/<slideshow id>        (plays a saved slideshow)
//             /albums/<album id>/slideshows/<slideshow id>/edit   (its editor)
//   /game     /game/<challenge id>
//   /upload  /settings  /admin
//
// A page reads its route when it mounts; src/lib/history.ts keeps the URL in step with what is
// open after that. Filters stay out of the URL: ticked trips and albums would make it longer than
// nginx takes in a request line (8 KB) and than the login cookie that carries return_to can hold.

export type Tab = "map" | "library" | "trips" | "albums" | "game" | "upload" | "settings" | "admin";

// The tabs whose galleries have a URL.
export type GalleryTab = "library" | "trips" | "albums";

// The tabs of a trip or an album: its grid has a URL of its own, under the gallery's.
export type CollectionTab = "trips" | "albums";

// A saved slideshow open over the Albums page (#103): played, or in its editor. It opens above the
// page's entry, not above the album's grid.
export interface SlideshowRoute {
  albumId: string;
  slideshowId: string;
  edit: boolean;
}

export interface Route {
  tab: Tab;
  // The trip (Trips) or album (Albums) whose grid is open, or the open challenge (Game); null
  // without one, and always on the Library.
  collectionId: string | null;
  // The current item of the gallery open over the Library or a grid; null without a gallery, or
  // when it is not known yet.
  itemId: string | null;
  // Albums only: the saved slideshow open over the page. collectionId and itemId are then null, so
  // nothing reads a slideshow's URL as a grid's.
  slideshow?: SlideshowRoute | null;
}

const PATHS: Record<Tab, string> = {
  map: "/",
  library: "/library",
  trips: "/trips",
  albums: "/albums",
  game: "/game",
  upload: "/upload",
  settings: "/settings",
  admin: "/admin",
};

const TABS = Object.keys(PATHS) as Tab[];

// Every ID the API hands out is a UUID. Anything else in an ID's place is dropped, so a mangled
// link opens the tab without asking the API about it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: string | null | undefined): string | null {
  return value && UUID.test(value) ? value.toLowerCase() : null;
}

export function tabRoute(tab: Tab): Route {
  return { tab, collectionId: null, itemId: null };
}

// A gallery's route: the Library's (collectionId null) or a trip's or an album's, on its item. With
// itemId null on Trips and Albums, the route of the collection's grid.
export function galleryRoute(tab: GalleryTab, collectionId: string | null, itemId: string | null = null): Route {
  return { tab, collectionId: tab === "library" ? null : collectionId, itemId };
}

// The Game tab with a challenge open. A challenge has no current item: the player's next round is
// the server's to say.
export function challengeRoute(challengeId: string): Route {
  return { tab: "game", collectionId: challengeId, itemId: null };
}

// A saved slideshow of an album, played or in its editor.
export function slideshowRoute(albumId: string, slideshowId: string, edit = false): Route {
  return { tab: "albums", collectionId: null, itemId: null, slideshow: { albumId, slideshowId, edit } };
}

// Lenient: an unknown path is the map, and parts that do not fit are ignored. routeUrl gives the
// canonical form.
export function parseRoute(pathname: string, search: string): Route {
  const [first = "", second, third, fourth, fifth] = pathname.split("/").filter((part) => part !== "");
  const tab = TABS.find((t) => PATHS[t] === `/${first}`) ?? "map";
  const itemId = () => uuid(new URLSearchParams(search).get("item"));
  if (tab === "library") return galleryRoute(tab, null, itemId());
  if (tab !== "trips" && tab !== "albums" && tab !== "game") return tabRoute(tab);
  const collectionId = uuid(second);
  if (collectionId === null) return tabRoute(tab);
  if (tab === "game") return challengeRoute(collectionId);
  if (tab === "albums" && third === "slideshows") {
    // A slideshow's URL that does not fit (a mangled ID, a part too many) opens the album's grid.
    const slideshowId = uuid(fourth);
    if (slideshowId !== null && (fifth === undefined || fifth === "edit")) {
      return slideshowRoute(collectionId, slideshowId, fifth === "edit");
    }
    return galleryRoute(tab, collectionId);
  }
  return galleryRoute(tab, collectionId, itemId());
}

export function routeUrl(route: Route): string {
  const path = PATHS[route.tab];
  const show = route.tab === "albums" ? route.slideshow : null;
  if (show) return `${path}/${show.albumId}/slideshows/${show.slideshowId}${show.edit ? "/edit" : ""}`;
  const item = route.itemId === null ? "" : `?item=${route.itemId}`;
  if (route.tab === "library") return path + item;
  if (route.collectionId === null) return path;
  return `${path}/${route.collectionId}${route.tab === "game" ? "" : item}`;
}

// The URLs of the views a route opens over its tab's page, outermost first: a trip's or an album's
// grid and the gallery over it, the Library's gallery, a challenge, a saved slideshow (alone, over
// the Albums page). Empty for the page alone.
export function viewUrls(route: Route): string[] {
  if (route.tab === "albums" && route.slideshow) return [routeUrl(route)];
  const urls: string[] = [];
  const page = routeUrl({ ...route, collectionId: null, itemId: null, slideshow: null });
  const collection = routeUrl({ ...route, itemId: null, slideshow: null });
  if (collection !== page) urls.push(collection);
  const full = routeUrl(route);
  if (full !== collection) urls.push(full);
  return urls;
}

export function currentRoute(): Route {
  return parseRoute(window.location.pathname, window.location.search);
}
