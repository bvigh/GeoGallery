import { describe, expect, it } from "vitest";
import { challengeRoute, galleryRoute, parseRoute, routeUrl, tabRoute, viewUrls, type Route } from "@/lib/routes";

const TRIP = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
const ITEM = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";

describe("parseRoute", () => {
  it.each<[string, string, Route]>([
    ["/", "", tabRoute("map")],
    ["/library", "", tabRoute("library")],
    ["/library", `?item=${ITEM}`, galleryRoute("library", null, ITEM)],
    ["/trips", "", tabRoute("trips")],
    ["/albums", "", tabRoute("albums")],
    ["/game", "", tabRoute("game")],
    ["/upload", "", tabRoute("upload")],
    ["/settings", "", tabRoute("settings")],
    ["/admin", "", tabRoute("admin")],
    [`/trips/${TRIP}`, "", galleryRoute("trips", TRIP)],
    [`/trips/${TRIP}`, `?item=${ITEM}`, galleryRoute("trips", TRIP, ITEM)],
    [`/albums/${TRIP}`, `?item=${ITEM}`, galleryRoute("albums", TRIP, ITEM)],
    [`/game/${TRIP}`, "", challengeRoute(TRIP)],
  ])("reads %s%s", (pathname, search, route) => {
    expect(parseRoute(pathname, search)).toEqual(route);
  });

  it.each<[string, string, string, Route]>([
    ["an unknown path", "/photos", "", tabRoute("map")],
    ["a tab in another case", "/Trips", "", tabRoute("map")],
    ["a trailing slash", "/albums/", "", tabRoute("albums")],
    ["doubled slashes", `//albums//${TRIP}`, "", galleryRoute("albums", TRIP)],
    ["a malformed ID", "/albums/42", `?item=${ITEM}`, tabRoute("albums")],
    ["a malformed item", `/albums/${TRIP}`, "?item=42", galleryRoute("albums", TRIP)],
    ["upper-case IDs", `/albums/${TRIP.toUpperCase()}`, `?item=${ITEM.toUpperCase()}`, galleryRoute("albums", TRIP, ITEM)],
    ["parts after the ID", `/trips/${TRIP}/more`, `?x=1&item=${ITEM}`, galleryRoute("trips", TRIP, ITEM)],
    ["an ID on a tab without views", `/upload/${TRIP}`, `?item=${ITEM}`, tabRoute("upload")],
    ["an item on a challenge, which has none", `/game/${TRIP}`, `?item=${ITEM}`, challengeRoute(TRIP)],
    ["a malformed challenge ID", "/game/42", "", tabRoute("game")],
    ["an upper-case challenge ID", `/game/${TRIP.toUpperCase()}`, "", challengeRoute(TRIP)],
    ["an item without a gallery", "/albums", `?item=${ITEM}`, tabRoute("albums")],
    ["a malformed Library item", "/library", "?item=42", tabRoute("library")],
    ["an ID on the Library, which has no collections", `/library/${TRIP}`, `?item=${ITEM}`, galleryRoute("library", null, ITEM)],
  ])("reads %s leniently", (_name, pathname, search, route) => {
    expect(parseRoute(pathname, search)).toEqual(route);
  });
});

describe("routeUrl", () => {
  it.each<[Route, string]>([
    [tabRoute("map"), "/"],
    [tabRoute("library"), "/library"],
    [galleryRoute("library", null, ITEM), `/library?item=${ITEM}`],
    // The Library has no collections: an ID given for one is not written.
    [galleryRoute("library", TRIP, ITEM), `/library?item=${ITEM}`],
    [tabRoute("trips"), "/trips"],
    // An item needs its trip's or album's grid.
    [{ tab: "trips", collectionId: null, itemId: ITEM }, "/trips"],
    [tabRoute("admin"), "/admin"],
    [galleryRoute("trips", TRIP), `/trips/${TRIP}`],
    [galleryRoute("albums", TRIP, ITEM), `/albums/${TRIP}?item=${ITEM}`],
    [tabRoute("game"), "/game"],
    [challengeRoute(TRIP), `/game/${TRIP}`],
  ])("writes %o as %s", (route, url) => {
    expect(routeUrl(route)).toBe(url);
  });

  it("reads back what it writes", () => {
    for (const route of [
      tabRoute("upload"),
      tabRoute("library"),
      galleryRoute("library", null, ITEM),
      galleryRoute("albums", TRIP),
      galleryRoute("trips", TRIP, ITEM),
      challengeRoute(TRIP),
    ]) {
      const url = new URL(routeUrl(route), "http://localhost");
      expect(parseRoute(url.pathname, url.search)).toEqual(route);
    }
  });
});

describe("viewUrls", () => {
  it.each<[string, Route, string[]]>([
    ["a page alone", tabRoute("trips"), []],
    ["the map", tabRoute("map"), []],
    ["the Library alone", tabRoute("library"), []],
    ["the Library's gallery", galleryRoute("library", null, ITEM), [`/library?item=${ITEM}`]],
    ["a trip's grid", galleryRoute("trips", TRIP), [`/trips/${TRIP}`]],
    ["a trip's grid with its gallery", galleryRoute("trips", TRIP, ITEM), [`/trips/${TRIP}`, `/trips/${TRIP}?item=${ITEM}`]],
    ["an album's grid with its gallery", galleryRoute("albums", TRIP, ITEM), [`/albums/${TRIP}`, `/albums/${TRIP}?item=${ITEM}`]],
    ["a challenge", challengeRoute(TRIP), [`/game/${TRIP}`]],
  ])("lists the views of %s, outermost first", (_name, route, urls) => {
    expect(viewUrls(route)).toEqual(urls);
  });
});
