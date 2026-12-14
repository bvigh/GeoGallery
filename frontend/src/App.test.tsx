import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api } from "@/api/client";
import { BACK_DEPTH_KEY } from "@/lib/history";
import App from "@/App";

vi.mock("@/api/client", () => ({
  api: {
    me: vi.fn(),
    logout: vi.fn(),
    getSettings: vi.fn(async () => ({
      camera_timezone: null,
      videos_start_muted: null,
      defaults: { camera_timezone: "UTC", videos_start_muted: false },
    })),
  },
}));
// Pages that throw while rendering, as a Leaflet or three.js error in a fullscreen view would.
const crash = vi.hoisted(() => ({ map: false, game: false }));
// The map page also says how its videos would start.
vi.mock("@/pages/MapPage", async () => {
  const { useVideosStartMuted } = await import("@/lib/videoSound");
  return {
    MapPage: ({ active }: { active: boolean }) => {
      const startMuted = useVideosStartMuted();
      if (crash.map) throw new Error("map crashed");
      return <div data-testid="map-page" data-active={String(active)} data-videos-start-muted={String(startMuted)} />;
    },
  };
});
vi.mock("@/pages/LibraryPage", () => ({ LibraryPage: () => <div data-testid="library-page" /> }));
vi.mock("@/pages/TripsPage", () => ({ TripsPage: () => null }));
// As the real page, it opens the album's grid and the gallery over it that the URL names, or the
// saved slideshow, when it mounts, each a view with a URL of its own.
vi.mock("@/pages/AlbumsPage", async () => {
  const { useState } = await import("react");
  const { useCloseOnBack } = await import("@/lib/history");
  const { currentRoute, galleryRoute, routeUrl } = await import("@/lib/routes");
  function View({ name, url, onClose }: { name: string; url: string; onClose: () => void }) {
    useCloseOnBack(onClose, true, url);
    return <div data-testid={name} />;
  }
  return {
    AlbumsPage: () => {
      const [route] = useState(currentRoute);
      const [grid, setGrid] = useState(route.collectionId !== null);
      const [gallery, setGallery] = useState(route.itemId !== null);
      const [slideshow, setSlideshow] = useState(route.tab === "albums" && !!route.slideshow);
      return (
        <div data-testid="albums-page">
          {grid && (
            <View
              name="album-grid"
              url={routeUrl(galleryRoute("albums", route.collectionId))}
              onClose={() => {
                setGrid(false);
                setGallery(false);
              }}
            />
          )}
          {grid && gallery && <View name="album-gallery" url={routeUrl(route)} onClose={() => setGallery(false)} />}
          {slideshow && <View name="album-slideshow" url={routeUrl(route)} onClose={() => setSlideshow(false)} />}
        </div>
      );
    },
  };
});
vi.mock("@/pages/GamePage", () => ({
  GamePage: () => {
    if (crash.game) throw new Error("game crashed");
    return <div data-testid="game-page" />;
  },
}));
vi.mock("@/pages/UploadPage", () => ({ UploadPage: () => null }));
vi.mock("@/pages/SettingsPage", () => ({ SettingsPage: () => null }));
vi.mock("@/pages/AdminPage", () => ({ AdminPage: () => null }));

const mockApi = api as unknown as {
  me: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
  getSettings: ReturnType<typeof vi.fn>;
};

// The URL picks the tab, so every test starts on the map's.
beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

const ALBUM = "0b6f3c1e-5d1a-4c47-9a8e-2f0d7b9c4e11";
const ITEM = "7c2e9d40-1b3a-4f6e-8d5c-a9e1f0b2c3d4";
const SHOW = "5a4e3d2c-1b0a-4f9e-8d7c-6b5a4f3e2d1c";

function currentTab(): string[] {
  return within(screen.getByRole("navigation"))
    .getAllByRole("button")
    .filter((b) => b.getAttribute("aria-current") === "page")
    .map((b) => b.textContent ?? "");
}

function url(): string {
  return window.location.pathname + window.location.search;
}

const depth = () => (window.history.state as Record<string, unknown> | null)?.[BACK_DEPTH_KEY] ?? 0;

// The browser's back button: resolves once the popstate has been handled.
async function back() {
  await act(async () => {
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    window.history.back();
    await popped;
  });
}

describe("App logout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
  });

  it("shows an error when logout fails", async () => {
    mockApi.logout.mockRejectedValue(new Error("boom"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "Logout" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Logout failed, try again");
  });

  it("shows no error when logout succeeds", async () => {
    mockApi.logout.mockResolvedValue(undefined);
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "Logout" }));
    await waitFor(() => expect(mockApi.logout).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Logout failed, try again")).not.toBeInTheDocument();
  });
});

describe("App tabs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
  });

  it("shows the Library tab after Map and the Albums tab after Trips, and opens their pages", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation");
    const labels = within(nav).getAllByRole("button").map((b) => b.textContent);
    expect(labels).toEqual(["Map", "Library", "Trips", "Albums", "Game", "Upload", "Settings"]);
    expect(screen.queryByTestId("albums-page")).not.toBeInTheDocument();

    await userEvent.click(within(nav).getByRole("button", { name: "Albums" }));
    expect(screen.getByTestId("albums-page")).toBeInTheDocument();
    await userEvent.click(within(nav).getByRole("button", { name: "Library" }));
    expect(screen.getByTestId("library-page")).toBeInTheDocument();
    expect(screen.queryByTestId("albums-page")).not.toBeInTheDocument();
  });

  // Below lg the labels are visually hidden, so each tab keeps its label as its name and tooltip.
  it("keeps every tab reachable by name, with a tooltip and a decorative icon", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation");
    for (const name of ["Map", "Library", "Trips", "Albums", "Game", "Upload", "Settings"]) {
      const tab = within(nav).getByRole("button", { name });
      expect(tab).toHaveAttribute("title", name);
      expect(within(tab).getByText(name)).toHaveClass("sr-only", "lg:not-sr-only");
      expect(tab.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    }
    expect(within(nav).queryByRole("button", { name: "Admin" })).not.toBeInTheDocument();
  });

  it("shows the Admin tab to admins", async () => {
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "admin" });
    render(<App />);
    const nav = await screen.findByRole("navigation");
    expect(within(nav).getByRole("button", { name: "Admin" })).toHaveAttribute("title", "Admin");
  });

  it("marks only the active tab as the current page", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation");
    const current = () =>
      within(nav)
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-current") === "page")
        .map((b) => b.textContent);
    expect(current()).toEqual(["Map"]);

    await userEvent.click(within(nav).getByRole("button", { name: "Game" }));
    expect(current()).toEqual(["Game"]);
    expect(within(nav).getByRole("button", { name: "Map" })).not.toHaveAttribute("aria-current");
  });
});

describe("App header", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
  });

  it("keeps the Logout name and tooltip when the button is icon-only", async () => {
    render(<App />);
    const logout = await screen.findByRole("button", { name: "Logout" });
    expect(logout).toHaveAttribute("title", "Logout");
    expect(within(logout).getByText("Logout")).toHaveClass("sr-only", "lg:not-sr-only");
  });

  it("shows the user's name only from lg up, falling back to the email", async () => {
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: null, role: "user" });
    render(<App />);
    expect(await screen.findByText("a@b.c")).toHaveClass("hidden", "lg:inline");
  });

  // A long name or email once squeezed the scrollbar-less tab strip on desktop, clipping the last
  // tabs. From lg the nav keeps its width and the name truncates, with the full name as tooltip.
  it("truncates a long name instead of squeezing the tabs from lg up", async () => {
    const long = "alexandra.konstantinopoulou@long-company-domain.example";
    mockApi.me.mockResolvedValue({ id: "u1", email: long, display_name: null, role: "admin" });
    render(<App />);
    const nav = await screen.findByRole("navigation");
    expect(nav).toHaveClass("lg:shrink-0");
    const name = screen.getByText(long);
    expect(name).toHaveClass("min-w-0", "truncate");
    expect(name).toHaveAttribute("title", long);
    expect(name.parentElement).toHaveClass("ml-auto", "min-w-0");
  });

  // Seven 44px tabs plus Logout need ~384px; at 40px a user's seven fit a 360px phone. An admin's
  // eight do not, and the strip scrolls sideways (below).
  it("narrows the touch tabs below sm only, and never Logout", async () => {
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "admin" });
    render(<App />);
    const nav = await screen.findByRole("navigation");
    for (const tab of within(nav).getAllByRole("button")) {
      expect(tab).toHaveClass("touch:min-h-11", "touch:min-w-10", "sm:touch:min-w-11");
      expect(tab).not.toHaveClass("touch:min-w-11");
    }
    const logout = screen.getByRole("button", { name: "Logout" });
    expect(logout).toHaveClass("touch:min-h-11", "touch:min-w-11");
    expect(logout).not.toHaveClass("touch:min-w-10");
  });

  // h-screen is taller than a phone's visible area, so the page would scroll the header away.
  // h-dvh alone would leave no height (and a blank map) where dvh is unsupported; #root sets
  // 100% then 100dvh, so the shell takes h-full from it.
  it("sizes the shell from #root and lets the tab strip scroll on its own", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation");
    const shell = nav.closest("header")!.parentElement!;
    expect(shell).toHaveClass("h-full", "overflow-clip-safe");
    expect(shell).not.toHaveClass("h-screen", "h-dvh", "overflow-clip");
    expect(nav).toHaveClass("min-w-0", "overflow-x-auto");
  });

  // overflow-hidden still scrolls on focus() / scrollIntoView(), which slid the map page up.
  // A clipped flex item needs min-h-0, or it grows to its content and the pages stop scrolling.
  it("clips <main> so script cannot scroll it, while it still shrinks to the shell", async () => {
    render(<App />);
    const main = (await screen.findByRole("main")) as HTMLElement;
    expect(main).toHaveClass("min-h-0", "flex-1", "overflow-clip-safe");
    expect(main).not.toHaveClass("overflow-hidden", "overflow-clip");
  });
});

describe("App URL", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "admin" });
  });

  it.each([
    ["/", "Map"],
    ["/library", "Library"],
    ["/trips", "Trips"],
    ["/albums", "Albums"],
    ["/game", "Game"],
    ["/upload", "Upload"],
    ["/settings", "Settings"],
    ["/admin", "Admin"],
  ])("opens the tab of %s", async (path, tab) => {
    window.history.replaceState(null, "", path);
    render(<App />);
    await screen.findByRole("navigation");
    expect(currentTab()).toEqual([tab]);
    expect(url()).toBe(path);
  });

  it.each([
    ["an unknown path", "/nowhere/else", "/", "Map"],
    ["a trailing slash", "/albums/", "/albums", "Albums"],
    ["a malformed album ID", "/albums/not-an-id?item=" + ITEM, "/albums", "Albums"],
    ["a malformed item ID", `/albums/${ALBUM}?item=nope`, `/albums/${ALBUM}`, "Albums"],
    ["an upper-case ID and other parameters", `/albums/${ALBUM.toUpperCase()}?x=1&item=${ITEM}`, `/albums/${ALBUM}?item=${ITEM}`, "Albums"],
    ["a challenge link", `/game/${ALBUM.toUpperCase()}?item=${ITEM}`, `/game/${ALBUM}`, "Game"],
    ["a malformed challenge ID", "/game/not-an-id", "/game", "Game"],
    ["a Library item in upper case", `/library/x?item=${ITEM.toUpperCase()}`, `/library?item=${ITEM}`, "Library"],
    ["a malformed Library item", "/library?item=nope", "/library", "Library"],
  ])("opens %s as its canonical URL", async (_name, path, canonical, tab) => {
    window.history.replaceState(null, "", path);
    render(<App />);
    await screen.findByRole("navigation");
    expect(currentTab()).toEqual([tab]);
    expect(url()).toBe(canonical);
  });

  it("opens the map for /admin without the admin role", async () => {
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
    window.history.replaceState(null, "", "/admin");
    render(<App />);
    await screen.findByRole("navigation");
    expect(currentTab()).toEqual(["Map"]);
    expect(url()).toBe("/");
  });

  it("gives each tab opened an entry with its URL, and back returns to the previous tab", async () => {
    render(<App />);
    const nav = await screen.findByRole("navigation");
    const length = window.history.length;

    await userEvent.click(within(nav).getByRole("button", { name: "Library" }));
    expect(url()).toBe("/library");
    await userEvent.click(within(nav).getByRole("button", { name: "Albums" }));
    expect(url()).toBe("/albums");
    await userEvent.click(within(nav).getByRole("button", { name: "Game" }));
    expect(url()).toBe("/game");
    expect(window.history.length).toBe(length + 3);
    // The tab that is already open adds nothing.
    await userEvent.click(within(nav).getByRole("button", { name: "Game" }));
    expect(window.history.length).toBe(length + 3);

    await back();
    expect(currentTab()).toEqual(["Albums"]);
    expect(screen.getByTestId("albums-page")).toBeInTheDocument();
    await back();
    expect(currentTab()).toEqual(["Library"]);
    expect(screen.getByTestId("library-page")).toBeInTheDocument();
    expect(url()).toBe("/library");
    await back();
    expect(currentTab()).toEqual(["Map"]);
    expect(url()).toBe("/");
  });

  // The page then opens them on those entries, so back closes the gallery to the grid, and the
  // grid before leaving the tab.
  it("puts an album's grid and the gallery over it from a link on entries of their own above their tab's", async () => {
    window.history.replaceState(null, "", `/albums/${ALBUM}?item=${ITEM}`);
    render(<App />);
    await screen.findByRole("navigation");
    expect(url()).toBe(`/albums/${ALBUM}?item=${ITEM}`);
    expect(depth()).toBe(2);
    expect(screen.getByTestId("album-gallery")).toBeInTheDocument();

    await back();
    expect(screen.queryByTestId("album-gallery")).not.toBeInTheDocument();
    expect(screen.getByTestId("album-grid")).toBeInTheDocument();
    expect(url()).toBe(`/albums/${ALBUM}`);
    expect(depth()).toBe(1);

    await back();
    expect(screen.queryByTestId("album-grid")).not.toBeInTheDocument();
    expect(url()).toBe("/albums");
    expect(depth()).toBe(0);
    expect(currentTab()).toEqual(["Albums"]);
  });

  it("puts an album's grid from its link on an entry of its own above its tab's", async () => {
    window.history.replaceState(null, "", `/albums/${ALBUM}`);
    render(<App />);
    await screen.findByRole("navigation");
    expect(screen.getByTestId("album-grid")).toBeInTheDocument();
    expect(depth()).toBe(1);

    await back();
    expect(url()).toBe("/albums");
    expect(depth()).toBe(0);
    expect(currentTab()).toEqual(["Albums"]);
  });

  // The Library page then opens its gallery on that entry, over the page.
  it("puts a Library gallery from a link on an entry of its own above the Library tab's", async () => {
    window.history.replaceState(null, "", `/library?item=${ITEM}`);
    render(<App />);
    await screen.findByRole("navigation");
    expect(currentTab()).toEqual(["Library"]);
    expect(url()).toBe(`/library?item=${ITEM}`);
    expect(depth()).toBe(1);
    window.history.go(-1);
    await waitFor(() => expect(url()).toBe("/library"));
    expect(depth()).toBe(0);
  });

  // The Game page then opens the challenge on that entry, as the Albums page opens a gallery.
  it("puts a challenge from a link on an entry of its own above the Game tab's", async () => {
    window.history.replaceState(null, "", `/game/${ALBUM}`);
    render(<App />);
    await screen.findByRole("navigation");
    expect(url()).toBe(`/game/${ALBUM}`);
    expect(depth()).toBe(1);
    expect(currentTab()).toEqual(["Game"]);

    await back();
    expect(url()).toBe("/game");
    expect(depth()).toBe(0);
    expect(currentTab()).toEqual(["Game"]);
  });

  // The Albums page then opens the slideshow on that entry, alone over the page: back returns to the
  // album list, not to the album's grid.
  it.each([
    ["played", `/albums/${ALBUM}/slideshows/${SHOW}`],
    ["in its editor", `/albums/${ALBUM}/slideshows/${SHOW}/edit`],
  ])("puts a saved slideshow %s from a link on an entry of its own above the Albums tab's", async (_name, link) => {
    window.history.replaceState(null, "", link);
    render(<App />);
    await screen.findByRole("navigation");
    expect(currentTab()).toEqual(["Albums"]);
    expect(url()).toBe(link);
    expect(depth()).toBe(1);
    expect(screen.getByTestId("album-slideshow")).toBeInTheDocument();
    expect(screen.queryByTestId("album-grid")).not.toBeInTheDocument();

    await back();
    expect(screen.queryByTestId("album-slideshow")).not.toBeInTheDocument();
    expect(url()).toBe("/albums");
    expect(depth()).toBe(0);
    expect(currentTab()).toEqual(["Albums"]);
  });

  it("keeps the entry a reload finds under a saved slideshow's", async () => {
    window.history.replaceState(null, "", "/albums");
    window.history.pushState({ [BACK_DEPTH_KEY]: 1 }, "", `/albums/${ALBUM}/slideshows/${SHOW}/edit`);
    const length = window.history.length;
    render(<App />);
    await screen.findByRole("navigation");
    expect(window.history.length).toBe(length);
    expect(url()).toBe(`/albums/${ALBUM}/slideshows/${SHOW}/edit`);
    expect(depth()).toBe(1);
    expect(screen.getByTestId("album-slideshow")).toBeInTheDocument();
    await back();
    expect(url()).toBe("/albums");
    expect(depth()).toBe(0);
  });

  it("keeps the entries a reload finds under a gallery's and its grid's", async () => {
    window.history.replaceState(null, "", "/albums");
    window.history.pushState({ [BACK_DEPTH_KEY]: 1 }, "", `/albums/${ALBUM}`);
    window.history.pushState({ [BACK_DEPTH_KEY]: 2 }, "", `/albums/${ALBUM}?item=${ITEM}`);
    const length = window.history.length;
    render(<App />);
    await screen.findByRole("navigation");
    expect(window.history.length).toBe(length);
    expect(url()).toBe(`/albums/${ALBUM}?item=${ITEM}`);
    expect(depth()).toBe(2);
    await back();
    expect(url()).toBe(`/albums/${ALBUM}`);
    await back();
    expect(url()).toBe("/albums");
  });
});

describe("App map tab", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
  });

  // Unmounting the map would throw away its markers and reload them all on the next visit.
  it("keeps the map page mounted, hidden, while another tab is open", async () => {
    render(<App />);
    const mapPage = await screen.findByTestId("map-page");
    expect(mapPage).toHaveAttribute("data-active", "true");
    expect(mapPage.parentElement).not.toHaveClass("hidden");

    const nav = screen.getByRole("navigation");
    await userEvent.click(within(nav).getByRole("button", { name: "Albums" }));
    expect(screen.getByTestId("map-page")).toBe(mapPage);
    expect(mapPage).toHaveAttribute("data-active", "false");
    expect(mapPage.parentElement).toHaveClass("hidden");

    await userEvent.click(within(nav).getByRole("button", { name: "Map" }));
    expect(screen.getByTestId("map-page")).toBe(mapPage);
    expect(mapPage).toHaveAttribute("data-active", "true");
    expect(mapPage.parentElement).not.toHaveClass("hidden");
  });

  // A link to another tab must not load every located item behind it.
  it("mounts the map page on its first visit when the app opens on another tab", async () => {
    window.history.replaceState(null, "", "/albums");
    render(<App />);
    const nav = await screen.findByRole("navigation");
    expect(screen.queryByTestId("map-page")).not.toBeInTheDocument();

    await userEvent.click(within(nav).getByRole("button", { name: "Map" }));
    const mapPage = screen.getByTestId("map-page");
    expect(mapPage).toHaveAttribute("data-active", "true");

    await userEvent.click(within(nav).getByRole("button", { name: "Albums" }));
    expect(screen.getByTestId("map-page")).toBe(mapPage);
    expect(mapPage).toHaveAttribute("data-active", "false");
  });
});

describe("App error boundaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
    // React and the boundary both log the error, and jsdom reports React's development rethrow
    // as an uncaught window error unless it is cancelled.
    vi.spyOn(console, "error").mockImplementation(() => {});
    window.addEventListener("error", cancel);
  });

  afterEach(() => {
    crash.map = false;
    crash.game = false;
    window.removeEventListener("error", cancel);
    vi.restoreAllMocks();
  });

  function cancel(e: ErrorEvent) {
    e.preventDefault();
  }

  it("shows a fallback for a page that throws, keeping the header and the other tabs", async () => {
    crash.game = true;
    render(<App />);
    const nav = await screen.findByRole("navigation");
    await userEvent.click(within(nav).getByRole("button", { name: "Game" }));

    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");
    expect(screen.getByRole("main")).toContainElement(screen.getByRole("alert"));
    expect(screen.getByRole("button", { name: "Logout" })).toBeInTheDocument();

    await userEvent.click(within(nav).getByRole("button", { name: "Albums" }));
    expect(screen.getByTestId("albums-page")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // A fresh boundary when the tab is opened again.
    crash.game = false;
    await userEvent.click(within(nav).getByRole("button", { name: "Game" }));
    expect(screen.getByTestId("game-page")).toBeInTheDocument();
  });

  it("mounts the page again on Try again", async () => {
    crash.game = true;
    render(<App />);
    const nav = await screen.findByRole("navigation");
    await userEvent.click(within(nav).getByRole("button", { name: "Game" }));
    expect(screen.getByRole("alert")).toBeInTheDocument();

    crash.game = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByTestId("game-page")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the other tabs working when the map page throws", async () => {
    crash.map = true;
    render(<App />);
    const nav = await screen.findByRole("navigation");
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong");

    await userEvent.click(within(nav).getByRole("button", { name: "Albums" }));
    expect(screen.getByTestId("albums-page")).toBeInTheDocument();
    // The map's fallback stays in the hidden map container.
    expect(screen.getByRole("alert", { hidden: true }).parentElement).toHaveClass("hidden");
  });
});

describe("App video sound", () => {
  const settings = (muted: boolean | null) => ({
    camera_timezone: null,
    videos_start_muted: muted,
    defaults: { camera_timezone: "UTC", videos_start_muted: false },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockApi.me.mockResolvedValue({ id: "u1", email: "a@b.c", display_name: "Alice", role: "user" });
  });

  it.each([
    ["the user's choice, muted", settings(true), "true"],
    ["the user's choice, with sound", settings(false), "false"],
    ["the server's default", settings(null), "false"],
  ])("loads the setting once signed in, and the pages' videos start as it says: %s", async (_name, answer, want) => {
    mockApi.getSettings.mockResolvedValue(answer);
    render(<App />);
    const map = await screen.findByTestId("map-page");
    await waitFor(() => expect(map).toHaveAttribute("data-videos-start-muted", want));
    expect(mockApi.getSettings).toHaveBeenCalledTimes(1);
  });

  it("starts videos muted until the setting is known, and when it cannot be", async () => {
    let fail: (e: Error) => void = () => {};
    mockApi.getSettings.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<App />);
    const map = await screen.findByTestId("map-page");
    expect(map).toHaveAttribute("data-videos-start-muted", "true");

    await act(async () => fail(new Error("GET /me/settings failed: 500")));
    expect(map).toHaveAttribute("data-videos-start-muted", "true");
    expect(warn).toHaveBeenCalledWith("Could not load the video sound setting:", expect.any(Error));
    warn.mockRestore();
  });

  it("asks for no setting before the user has signed in", async () => {
    mockApi.me.mockResolvedValue(null);
    render(<App />);
    expect(await screen.findByRole("link", { name: "Sign in" })).toBeInTheDocument();
    expect(mockApi.getSettings).not.toHaveBeenCalled();
  });
});
