import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api, ApiError, SLIDESHOW_ITEMS_CHANGED, SLIDESHOW_STALE } from "@/api/client";
import type { MediaItem } from "@/types";

function response(status: number, body: unknown = {}) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

describe("api client", () => {
  let assign: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    assign = vi.fn();
    fetchMock = vi.fn();
    vi.stubGlobal("location", { pathname: "/trips", search: "?x=1", origin: "http://localhost", assign });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("redirects to login with return_to on 401", async () => {
    fetchMock.mockResolvedValue(response(401));
    await expect(api.get("/media")).rejects.toBeInstanceOf(ApiError);
    expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
  });

  it("redirects on 401 from helpers that ignore errors", async () => {
    fetchMock.mockResolvedValue(response(401));
    await api.updateLocation("m1", 1, 2);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("does not redirect on other errors", async () => {
    fetchMock.mockResolvedValue(response(500));
    await expect(api.get("/media")).rejects.toMatchObject({ status: 500, message: "GET /media failed: 500" });
    expect(assign).not.toHaveBeenCalled();
  });

  it("me() returns null on 401 without redirecting", async () => {
    fetchMock.mockResolvedValue(response(401));
    await expect(api.me()).resolves.toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  it("me() returns the current user", async () => {
    const user = { id: "u1", email: "a@example.test", display_name: "Alice", role: "user" };
    fetchMock.mockResolvedValue(response(200, user));
    await expect(api.me()).resolves.toEqual(user);
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/me", {});
  });

  it("logout() posts and follows redirect_url", async () => {
    fetchMock.mockResolvedValue(response(200, { redirect_url: "https://idp.example/logout?x=1" }));
    await api.logout();
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });
    expect(assign).toHaveBeenCalledWith("https://idp.example/logout?x=1");
  });

  it("createToken() sends name and expires_in_days", async () => {
    fetchMock.mockResolvedValue(response(201, { id: "t1", token: "gg_pat_x" }));
    await api.createToken("cron", 30);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/tokens");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ name: "cron", expires_in_days: 30 });
  });

  it("adminSetDisabled() accepts a 204 without a body", async () => {
    fetchMock.mockResolvedValue({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });
    await expect(api.adminSetDisabled("u2", true)).resolves.toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/admin/users/u2");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ disabled: true });
  });

  it("adminCreateInvite() returns the invite url", async () => {
    fetchMock.mockResolvedValue(response(201, { url: "http://localhost:5173/api/auth/login?invite=abc" }));
    await expect(api.adminCreateInvite("user")).resolves.toBe("http://localhost:5173/api/auth/login?invite=abc");
  });

  it("uploadGpsTracks() posts every file as a multipart files part", async () => {
    const result = { inserted: 2, skipped: 0, empty: [], failed: [] };
    fetchMock.mockResolvedValue(response(200, result));
    const files = [new File(["<gpx/>"], "walk.gpx"), new File(["$GPRMC"], "drive.nmea")];
    await expect(api.uploadGpsTracks(files)).resolves.toEqual(result);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/gps-tracks/upload");
    expect(init.method).toBe("POST");
    expect((init.body as FormData).getAll("files").map((f) => (f as File).name)).toEqual(["walk.gpx", "drive.nmea"]);
  });

  it("uploadGpsTracks() throws an ApiError with the status", async () => {
    fetchMock.mockResolvedValue(response(413, {}));
    await expect(api.uploadGpsTracks([new File(["x"], "big.json")])).rejects.toMatchObject({ status: 413 });
  });

  it("upload() posts the form data and returns uploaded names", async () => {
    fetchMock.mockResolvedValue(response(200, { uploaded: ["a.jpg"] }));
    const form = new FormData();
    await expect(api.upload(form)).resolves.toEqual({ uploaded: ["a.jpg"] });
    expect(fetchMock).toHaveBeenCalledWith("/api/media/upload", { method: "POST", body: form });
  });

  it("listTokens() returns the token list", async () => {
    const tokens = [{ id: "t1", name: "cron" }];
    fetchMock.mockResolvedValue(response(200, tokens));
    await expect(api.listTokens()).resolves.toEqual(tokens);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/tokens");
  });

  it("upload() sends album_id as a query param when given", async () => {
    fetchMock.mockResolvedValue(response(200, { uploaded: ["a.jpg"], skipped: ["b.jpg"], album_added: 2 }));
    const form = new FormData();
    await expect(api.upload(form, "a1")).resolves.toEqual({ uploaded: ["a.jpg"], skipped: ["b.jpg"], album_added: 2 });
    expect(fetchMock).toHaveBeenCalledWith("/api/media/upload?album_id=a1", { method: "POST", body: form });
  });

  it("upload() sends the upload's camera zone as a query param when given", async () => {
    fetchMock.mockResolvedValue(response(200, { uploaded: ["a.jpg"] }));
    const form = new FormData();
    await api.upload(form, undefined, "America/New_York");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/media/upload?camera_timezone=America%2FNew_York", { method: "POST", body: form });
    await api.upload(form, "a1", "Asia/Tokyo");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/media/upload?album_id=a1&camera_timezone=Asia%2FTokyo", { method: "POST", body: form });
  });

  it("upload() rejects with the status when the album is not found", async () => {
    fetchMock.mockResolvedValue(response(404));
    await expect(api.upload(new FormData(), "a1")).rejects.toMatchObject({ status: 404 });
  });

  it("knownHashes() posts the hashes and returns the known map", async () => {
    fetchMock.mockResolvedValue(response(200, { known: { h1: "m1" } }));
    await expect(api.knownHashes(["h1", "h2"])).resolves.toEqual({ h1: "m1" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/media/known-hashes");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ hashes: ["h1", "h2"] });
  });

  describe("listMedia()", () => {
    // A page of GET /api/media: its items, and the next page's cursor unless it is the last.
    function page(ids: string[], next?: string) {
      return { ...response(200, ids.map((id) => ({ id }))), headers: new Headers(next ? { "X-Next-Cursor": next } : {}) };
    }
    const ids = (items: MediaItem[]) => items.map((m) => m.id);

    it("follows the cursor to the page that names none, in pages of the largest size", async () => {
      fetchMock.mockResolvedValueOnce(page(["m1", "m2"], "c1")).mockResolvedValueOnce(page(["m3"], "c2")).mockResolvedValueOnce(page(["m4"]));
      const onPage = vi.fn();

      const items = await api.listMedia({ album_id: "a1", media_type: ["photo", "video"], owner: "" }, { onPage });

      expect(ids(items)).toEqual(["m1", "m2", "m3", "m4"]);
      expect(onPage.mock.calls.map(([p]) => ids(p))).toEqual([["m1", "m2"], ["m3"], ["m4"]]);
      // The filters stay the same on every page; only the cursor moves.
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "/api/media?album_id=a1&media_type=photo&media_type=video&limit=5000",
        "/api/media?album_id=a1&media_type=photo&media_type=video&limit=5000&cursor=c1",
        "/api/media?album_id=a1&media_type=photo&media_type=video&limit=5000&cursor=c2",
      ]);
    });

    it("takes a page without a cursor as the last, however full", async () => {
      fetchMock.mockResolvedValueOnce(page(Array.from({ length: 5000 }, (_, i) => `m${i}`)));
      await expect(api.listMedia({})).resolves.toHaveLength(5000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends the cursor as it came", async () => {
      fetchMock.mockResolvedValueOnce(page(["m1"], "MjAyNC0wNS0wMlQxMjowMDowMlog_-")).mockResolvedValueOnce(page(["m2"]));
      await api.listMedia({});
      expect(fetchMock.mock.calls[1][0]).toBe("/api/media?limit=5000&cursor=MjAyNC0wNS0wMlQxMjowMDowMlog_-");
    });

    it("rejects with the status of a page that failed", async () => {
      fetchMock.mockResolvedValueOnce(page(["m1"], "c1")).mockResolvedValueOnce(response(500));
      const onPage = vi.fn();
      await expect(api.listMedia({}, { onPage })).rejects.toMatchObject({ status: 500, message: "GET /media failed: 500" });
      expect(onPage).toHaveBeenCalledTimes(1);
      expect(assign).not.toHaveBeenCalled();
    });

    it("redirects to login on 401", async () => {
      fetchMock.mockResolvedValue(response(401));
      await expect(api.listMedia({})).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });

    it("passes the signal to each request and asks for no page after an abort", async () => {
      const list = new AbortController();
      fetchMock.mockResolvedValueOnce(page(["m1"], "c1")).mockResolvedValueOnce(page(["m2"]));
      const onPage = vi.fn(() => list.abort());

      await expect(api.listMedia({}, { onPage, signal: list.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1]).toEqual({ signal: list.signal });
    });

    it("hands over no page that arrives after an abort", async () => {
      const list = new AbortController();
      let answer!: (res: unknown) => void;
      fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      const onPage = vi.fn();

      const listed = api.listMedia({}, { onPage, signal: list.signal });
      list.abort();
      answer(page(["m1"], "c1"));

      await expect(listed).rejects.toMatchObject({ name: "AbortError" });
      expect(onPage).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("listMediaPage()", () => {
    function page(items: unknown[] | null, next?: string) {
      return { ...response(200, items), headers: new Headers(next ? { "X-Next-Cursor": next } : {}) };
    }
    const tile = { url: "https://s3.example/tiles/m1.webp", width: 640, height: 480 };

    it("asks for one page of the filters with tiles, and names the next page's cursor", async () => {
      fetchMock.mockResolvedValueOnce(page([{ id: "m1", tile, duration_sec: null }], "c2"));
      const signal = new AbortController().signal;

      const got = await api.listMediaPage(
        { trip_id: ["t1", "t2"], owner: "mine" },
        { limit: 200, include: "tile", signal }
      );

      expect(got).toEqual({ items: [{ id: "m1", tile, duration_sec: null }], nextCursor: "c2" });
      expect(fetchMock).toHaveBeenCalledWith("/api/media?trip_id=t1&trip_id=t2&owner=mine&limit=200&include=tile", {
        signal,
      });
    });

    it("asks for the page after a cursor, as it came, and names none after the last", async () => {
      fetchMock.mockResolvedValueOnce(page([{ id: "m2" }]));
      const got = await api.listMediaPage({ album_id: "a1" }, { cursor: "MjAy_-", limit: 200, include: "tile" });
      expect(got.nextCursor).toBeNull();
      expect(fetchMock.mock.calls[0][0]).toBe("/api/media?album_id=a1&limit=200&include=tile&cursor=MjAy_-");
    });

    it("asks without tiles when not told to, and takes a null body as no items", async () => {
      fetchMock.mockResolvedValueOnce(page(null));
      await expect(api.listMediaPage({}, { limit: 50 })).resolves.toEqual({ items: [], nextCursor: null });
      expect(fetchMock.mock.calls[0][0]).toBe("/api/media?limit=50");
    });

    it("rejects with the status of a failed page, and redirects to login on 401", async () => {
      fetchMock.mockResolvedValueOnce(response(400));
      await expect(api.listMediaPage({}, { limit: 600, include: "tile" })).rejects.toMatchObject({
        status: 400,
        message: "GET /media failed: 400",
      });
      expect(assign).not.toHaveBeenCalled();

      fetchMock.mockResolvedValueOnce(response(401));
      await expect(api.listMediaPage({}, { limit: 200 })).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });

    it("rejects when aborted", async () => {
      const list = new AbortController();
      fetchMock.mockImplementationOnce((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) =>
          init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
        )
      );
      const got = api.listMediaPage({}, { limit: 200, signal: list.signal });
      list.abort();
      await expect(got).rejects.toMatchObject({ name: "AbortError" });
    });
  });

  describe("getMediaUrls()", () => {
    it("gives the original's URL and the preview's", async () => {
      fetchMock.mockResolvedValueOnce(response(200, { url: "https://s3.example/o", preview_url: "https://s3.example/p" }));
      await expect(api.getMediaUrls("m1")).resolves.toEqual({ url: "https://s3.example/o", preview_url: "https://s3.example/p" });
      expect(fetchMock.mock.calls[0][0]).toBe("/api/media/m1/url");
    });

    it("gives no preview until the server made one, or from a backend without previews", async () => {
      fetchMock.mockResolvedValueOnce(response(200, { url: "https://s3.example/o", preview_url: null }));
      await expect(api.getMediaUrls("m1")).resolves.toEqual({ url: "https://s3.example/o", preview_url: null });
      fetchMock.mockResolvedValueOnce(response(200, { url: "https://s3.example/o" }));
      await expect(api.getMediaUrls("m1")).resolves.toEqual({ url: "https://s3.example/o", preview_url: null });
    });

    it("rejects with the status of a refusal", async () => {
      fetchMock.mockResolvedValueOnce(response(404));
      await expect(api.getMediaUrls("gone")).rejects.toMatchObject({ status: 404 });
    });
  });

  describe("albums", () => {
    const sampleAlbum = { id: "a1", name: "Iceland", owner_id: "u1", is_owner: true };
    const noBody = () => ({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });

    it.each([
      {
        name: "listAlbums()",
        call: () => api.listAlbums(),
        reply: response(200, [sampleAlbum]),
        url: "/api/albums",
        method: undefined,
        body: undefined,
        want: [sampleAlbum],
      },
      {
        name: "createAlbum()",
        call: () => api.createAlbum("Iceland"),
        reply: response(201, sampleAlbum),
        url: "/api/albums",
        method: "POST",
        body: { name: "Iceland" },
        want: sampleAlbum,
      },
      {
        name: "renameAlbum() accepts a 204",
        call: () => api.renameAlbum("a1", "Iceland 2025"),
        reply: noBody(),
        url: "/api/albums/a1",
        method: "PATCH",
        body: { name: "Iceland 2025" },
        want: undefined,
      },
      {
        name: "deleteAlbum()",
        call: () => api.deleteAlbum("a1"),
        reply: noBody(),
        url: "/api/albums/a1",
        method: "DELETE",
        body: undefined,
        want: undefined,
      },
      {
        name: "listAlbumMembers()",
        call: () => api.listAlbumMembers("a1"),
        reply: response(200, [{ user_id: "u1", is_owner: true }]),
        url: "/api/albums/a1/members",
        method: undefined,
        body: undefined,
        want: [{ user_id: "u1", is_owner: true }],
      },
      {
        name: "addAlbumMember() sends user_id",
        call: () => api.addAlbumMember("a1", "u2"),
        reply: noBody(),
        url: "/api/albums/a1/members",
        method: "POST",
        body: { user_id: "u2" },
        want: undefined,
      },
      {
        name: "removeAlbumMember()",
        call: () => api.removeAlbumMember("a1", "u2"),
        reply: noBody(),
        url: "/api/albums/a1/members/u2",
        method: "DELETE",
        body: undefined,
        want: undefined,
      },
      {
        name: "addToAlbum() with media ids",
        call: () => api.addToAlbum("a1", { mediaIds: ["m1", "m2"] }),
        reply: response(200, { added: 2 }),
        url: "/api/albums/a1/media",
        method: "POST",
        body: { media_ids: ["m1", "m2"] },
        want: { added: 2 },
      },
      {
        name: "addToAlbum() with a trip",
        call: () => api.addToAlbum("a1", { tripId: "t1" }),
        reply: response(200, { added: 7 }),
        url: "/api/albums/a1/media",
        method: "POST",
        body: { trip_id: "t1" },
        want: { added: 7 },
      },
      {
        name: "removeFromAlbum() with media ids",
        call: () => api.removeFromAlbum("a1", { mediaIds: ["m1"] }),
        reply: response(200, { removed: 1 }),
        url: "/api/albums/a1/media/remove",
        method: "POST",
        body: { media_ids: ["m1"] },
        want: { removed: 1 },
      },
      {
        name: "removeFromAlbum() with a trip",
        call: () => api.removeFromAlbum("a1", { tripId: "t1" }),
        reply: response(200, { removed: 3 }),
        url: "/api/albums/a1/media/remove",
        method: "POST",
        body: { trip_id: "t1" },
        want: { removed: 3 },
      },
      {
        name: "mediaAlbums()",
        call: () => api.mediaAlbums("m1"),
        reply: response(200, [{ id: "a1", name: "Iceland" }]),
        url: "/api/media/m1/albums",
        method: undefined,
        body: undefined,
        want: [{ id: "a1", name: "Iceland" }],
      },
      {
        name: "listUsers()",
        call: () => api.listUsers(),
        reply: response(200, [{ id: "u2", display_name: "Bob", email: null }]),
        url: "/api/users",
        method: undefined,
        body: undefined,
        want: [{ id: "u2", display_name: "Bob", email: null }],
      },
    ])("$name", async ({ call, reply, url, method, body, want }) => {
      fetchMock.mockResolvedValue(reply);
      await expect(call()).resolves.toEqual(want);
      const [gotUrl, init] = fetchMock.mock.calls[0];
      expect(gotUrl).toBe(url);
      expect(init.method).toBe(method);
      if (body === undefined) {
        expect(init.body).toBeUndefined();
      } else {
        expect(init.headers).toEqual({ "Content-Type": "application/json" });
        expect(JSON.parse(init.body)).toEqual(body);
      }
    });

    it.each([
      { name: "listAlbums()", call: () => api.listAlbums() },
      { name: "listAlbumMembers()", call: () => api.listAlbumMembers("a1") },
      { name: "mediaAlbums()", call: () => api.mediaAlbums("m1") },
      { name: "listUsers()", call: () => api.listUsers() },
    ])("$name turns a null list into []", async ({ call }) => {
      fetchMock.mockResolvedValue(response(200, null));
      await expect(call()).resolves.toEqual([]);
    });

    it("listAlbums() asks for the albums every one of memberIds is in, with the signal that cancels it", async () => {
      fetchMock.mockResolvedValue(response(200, [sampleAlbum]));
      const signal = new AbortController().signal;
      await expect(api.listAlbums({ memberIds: ["u2", "u3"], signal })).resolves.toEqual([sampleAlbum]);
      expect(fetchMock).toHaveBeenCalledWith("/api/albums?member_id=u2&member_id=u3", { signal });
    });

    it("listAlbums() without memberIds asks for every album", async () => {
      fetchMock.mockResolvedValue(response(200, [sampleAlbum]));
      await expect(api.listAlbums({ memberIds: [] })).resolves.toEqual([sampleAlbum]);
      expect(fetchMock).toHaveBeenCalledWith("/api/albums", { signal: undefined });
    });

    it("listAlbums() rejects with the status when a player is gone", async () => {
      fetchMock.mockResolvedValue(response(404));
      await expect(api.listAlbums({ memberIds: ["u9"] })).rejects.toMatchObject({
        status: 404,
        message: "GET /albums failed: 404",
      });
      expect(assign).not.toHaveBeenCalled();
    });

    it("listAlbums() lets an abort reach the caller", async () => {
      const aborted = new DOMException("Aborted", "AbortError");
      fetchMock.mockRejectedValue(aborted);
      await expect(api.listAlbums({ memberIds: ["u2"], signal: new AbortController().signal })).rejects.toBe(aborted);
    });

    it.each([
      { name: "renameAlbum() as a member", call: () => api.renameAlbum("a1", "x"), status: 403, message: "PATCH /albums/a1 failed: 403" },
      { name: "addAlbumMember() for an unknown user", call: () => api.addAlbumMember("a1", "u9"), status: 404, message: "POST /albums/a1/members failed: 404" },
      { name: "removeAlbumMember() for the owner", call: () => api.removeAlbumMember("a1", "u1"), status: 400, message: "DELETE /albums/a1/members/u1 failed: 400" },
      { name: "removeFromAlbum() for a foreign item", call: () => api.removeFromAlbum("a1", { mediaIds: ["m9"] }), status: 403, message: "POST /albums/a1/media/remove failed: 403" },
      { name: "deleteAlbum() for a non-member", call: () => api.deleteAlbum("a9"), status: 404, message: "DELETE /albums/a9 failed: 404" },
    ])("$name rejects with the status", async ({ call, status, message }) => {
      fetchMock.mockResolvedValue(response(status));
      await expect(call()).rejects.toMatchObject({ status, message });
      expect(assign).not.toHaveBeenCalled();
    });

    it("redirects to login on 401", async () => {
      fetchMock.mockResolvedValue(response(401));
      await expect(api.addToAlbum("a1", { tripId: "t1" })).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });

  describe("provenance", () => {
    const signal = new AbortController().signal;

    it("mediaProvenance() fetches the item's provenance", async () => {
      const body = { item: { id: "m1" } };
      fetchMock.mockResolvedValue(response(200, body));
      await expect(api.mediaProvenance("m1")).resolves.toEqual(body);
      expect(fetchMock.mock.calls[0][0]).toBe("/api/media/m1/provenance");
    });

    it("mediaProvenanceFile() passes the abort signal to fetch", async () => {
      const body = { basis: "reread_now" };
      fetchMock.mockResolvedValue(response(200, body));
      await expect(api.mediaProvenanceFile("m1", signal)).resolves.toEqual(body);
      expect(fetchMock).toHaveBeenCalledWith("/api/media/m1/provenance/file", { signal });
    });

    it("mediaProvenanceFile() lets an abort reach the caller", async () => {
      const aborted = new DOMException("Aborted", "AbortError");
      fetchMock.mockRejectedValue(aborted);
      await expect(api.mediaProvenanceFile("m1", signal)).rejects.toBe(aborted);
    });

    it("runMatcher() posts without a body and ignores the reply", async () => {
      fetchMock.mockResolvedValue(response(200, { ok: true }));
      await expect(api.runMatcher()).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledWith("/api/gps-matcher/run", { method: "POST" });
    });

    it.each([
      {
        name: "mediaProvenance() for a foreign item",
        call: () => api.mediaProvenance("m9"),
        status: 404,
        message: "GET /media/m9/provenance failed: 404",
      },
      {
        name: "mediaProvenanceFile() when storage fails",
        call: () => api.mediaProvenanceFile("m1", signal),
        status: 502,
        message: "GET /media/m1/provenance/file failed: 502",
      },
      {
        name: "mediaProvenanceFile() on a timeout",
        call: () => api.mediaProvenanceFile("m1", signal),
        status: 504,
        message: "GET /media/m1/provenance/file failed: 504",
      },
      {
        name: "runMatcher() when the matcher stops",
        call: () => api.runMatcher(),
        status: 500,
        message: "POST /gps-matcher/run failed: 500",
      },
    ])("$name rejects with the status", async ({ call, status, message }) => {
      fetchMock.mockResolvedValue(response(status));
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, message });
      expect(assign).not.toHaveBeenCalled();
    });

    it.each([
      { name: "mediaProvenance()", call: () => api.mediaProvenance("m1") },
      { name: "mediaProvenanceFile()", call: () => api.mediaProvenanceFile("m1", signal) },
      { name: "runMatcher()", call: () => api.runMatcher() },
    ])("$name redirects to login on 401", async ({ call }) => {
      fetchMock.mockResolvedValue(response(401));
      await expect(call()).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });

  describe("checks", () => {
    it.each([
      { name: "checks()", call: (signal?: AbortSignal) => api.checks(signal), url: "/api/checks" },
      {
        name: "checksAgreement() from the first file",
        call: (signal?: AbortSignal) => api.checksAgreement(0, signal),
        url: "/api/checks/agreement?from=0",
      },
      {
        name: "checksAgreement() from where the last request stopped",
        call: (signal?: AbortSignal) => api.checksAgreement(1500, signal),
        url: "/api/checks/agreement?from=1500",
      },
    ])("$name fetches with the signal that cancels it", async ({ call, url }) => {
      const body = { generated_at: "2000-01-01T00:00:00Z" };
      const signal = new AbortController().signal;
      fetchMock.mockResolvedValue(response(200, body));
      await expect(call(signal)).resolves.toEqual(body);
      expect(fetchMock).toHaveBeenCalledWith(url, { signal });
    });

    it("checks() works without a signal", async () => {
      fetchMock.mockResolvedValue(response(200, {}));
      await api.checks();
      expect(fetchMock).toHaveBeenCalledWith("/api/checks", { signal: undefined });
    });

    it.each([
      { name: "checks() on the server's time limit", call: () => api.checks(), status: 504, message: "GET /checks failed: 504" },
      { name: "checks() for a token", call: () => api.checks(), status: 403, message: "GET /checks failed: 403" },
      {
        name: "checksAgreement() when the database fails",
        call: () => api.checksAgreement(0),
        status: 500,
        message: "GET /checks/agreement failed: 500",
      },
      {
        name: "checksAgreement() while the server runs other comparisons",
        call: () => api.checksAgreement(300),
        status: 503,
        message: "GET /checks/agreement failed: 503",
      },
      { name: "checksAgreement() on a bad index", call: () => api.checksAgreement(-1), status: 400, message: "GET /checks/agreement failed: 400" },
    ])("$name rejects with the status", async ({ call, status, message }) => {
      fetchMock.mockResolvedValue(response(status));
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, message });
      expect(assign).not.toHaveBeenCalled();
    });

    it.each([
      { name: "checks()", call: () => api.checks() },
      { name: "checksAgreement()", call: () => api.checksAgreement(0) },
    ])("$name redirects to login on 401", async ({ call }) => {
      fetchMock.mockResolvedValue(response(401));
      await expect(call()).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });

    it("lets an abort reach the caller", async () => {
      const aborted = new DOMException("Aborted", "AbortError");
      fetchMock.mockRejectedValue(aborted);
      await expect(api.checksAgreement(0, new AbortController().signal)).rejects.toBe(aborted);
    });
  });

  describe("adminStorage", () => {
    it("fetches the report with the signal that cancels it", async () => {
      const body = { items: 1, bytes: 1234, unknown_items: 0, track_points: 0, users: [], albums: [] };
      const signal = new AbortController().signal;
      fetchMock.mockResolvedValue(response(200, body));
      await expect(api.adminStorage(signal)).resolves.toEqual(body);
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/storage", { signal });
    });

    it.each([
      { name: "on the server's time limit", status: 504 },
      { name: "for a user who is not an admin", status: 403 },
      { name: "when the database fails", status: 500 },
    ])("rejects with the status $name", async ({ status }) => {
      fetchMock.mockResolvedValue(response(status));
      const error = await api.adminStorage().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, message: `GET /admin/storage failed: ${status}` });
      expect(assign).not.toHaveBeenCalled();
    });

    it("redirects to login on 401", async () => {
      fetchMock.mockResolvedValue(response(401));
      await expect(api.adminStorage()).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });

    it("lets an abort reach the caller", async () => {
      const aborted = new DOMException("Aborted", "AbortError");
      fetchMock.mockRejectedValue(aborted);
      await expect(api.adminStorage(new AbortController().signal)).rejects.toBe(aborted);
    });
  });

  describe("myStorage", () => {
    it("fetches the caller's own storage with the signal that cancels it", async () => {
      const body = { items: 1, bytes: 1234, unknown_items: 0, trips: [], no_trip: { items: 1, bytes: 1234, unknown_items: 0 }, albums: [] };
      const signal = new AbortController().signal;
      fetchMock.mockResolvedValue(response(200, body));
      await expect(api.myStorage(signal)).resolves.toEqual(body);
      expect(fetchMock).toHaveBeenCalledWith("/api/me/storage", { signal });
    });

    it("rejects with the status", async () => {
      fetchMock.mockResolvedValue(response(500));
      const error = await api.myStorage().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 500, message: "GET /me/storage failed: 500" });
    });

    it("redirects to login on 401", async () => {
      fetchMock.mockResolvedValue(response(401));
      await expect(api.myStorage()).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });

  describe("camera clock rules", () => {
    const input = {
      make: "Panasonic",
      model: "DC-TZ200",
      utc_offset_min: 120,
      starts_on: "2018-07-01",
      ends_on: null,
      note: "",
    };
    const rule = { ...input, id: "r1", created_at: "2026-11-01T10:00:00Z", updated_at: "2026-11-01T10:00:00Z" };
    const camera = { make: "Panasonic", model: "DC-TZ200", items: 595, first_taken_at: null, last_taken_at: null };
    const noBody = () => ({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });

    it.each([
      {
        name: "listCameraClockRules()",
        call: () => api.listCameraClockRules(),
        reply: response(200, [rule]),
        url: "/api/camera-clock-rules",
        method: undefined,
        body: undefined,
        want: [rule],
      },
      {
        name: "createCameraClockRule()",
        call: () => api.createCameraClockRule(input),
        reply: response(201, rule),
        url: "/api/camera-clock-rules",
        method: "POST",
        body: input,
        want: rule,
      },
      {
        name: "updateCameraClockRule() replaces the rule",
        call: () => api.updateCameraClockRule("r1", input),
        reply: response(200, rule),
        url: "/api/camera-clock-rules/r1",
        method: "PUT",
        body: input,
        want: rule,
      },
      {
        name: "deleteCameraClockRule() accepts a 204",
        call: () => api.deleteCameraClockRule("r1"),
        reply: noBody(),
        url: "/api/camera-clock-rules/r1",
        method: "DELETE",
        body: undefined,
        want: undefined,
      },
      {
        name: "listCameras()",
        call: () => api.listCameras(),
        reply: response(200, [camera]),
        url: "/api/cameras",
        method: undefined,
        body: undefined,
        want: [camera],
      },
    ])("$name", async ({ call, reply, url, method, body, want }) => {
      fetchMock.mockResolvedValue(reply);
      await expect(call()).resolves.toEqual(want);
      const [gotUrl, init] = fetchMock.mock.calls[0];
      expect(gotUrl).toBe(url);
      expect(init.method).toBe(method);
      if (body === undefined) {
        expect(init.body).toBeUndefined();
      } else {
        expect(init.headers).toEqual({ "Content-Type": "application/json" });
        expect(JSON.parse(init.body)).toEqual(body);
      }
    });

    it.each([
      { name: "listCameraClockRules()", call: () => api.listCameraClockRules() },
      { name: "listCameras()", call: () => api.listCameras() },
    ])("$name turns a null list into []", async ({ call }) => {
      fetchMock.mockResolvedValue(response(200, null));
      await expect(call()).resolves.toEqual([]);
    });

    it.each([
      { name: "createCameraClockRule()", call: () => api.createCameraClockRule(input), message: "POST /camera-clock-rules failed: 400" },
      { name: "updateCameraClockRule()", call: () => api.updateCameraClockRule("r1", input), message: "PUT /camera-clock-rules/r1 failed: 400" },
    ])("$name carries the reason of a 400", async ({ call, message }) => {
      fetchMock.mockResolvedValue({ ...response(400), text: async () => "utc_offset_min must be a multiple of 15\n" });
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 400, message, reason: "utc_offset_min must be a multiple of 15" });
    });

    it("has no reason for a 400 with an empty or unreadable body", async () => {
      fetchMock.mockResolvedValueOnce({ ...response(400), text: async () => "  " });
      await expect(api.createCameraClockRule(input)).rejects.toMatchObject({ status: 400, reason: null });
      fetchMock.mockResolvedValueOnce({ ...response(400), text: async () => { throw new Error("gone"); } });
      await expect(api.createCameraClockRule(input)).rejects.toMatchObject({ status: 400, reason: null });
    });

    it.each([
      { name: "createCameraClockRule()", call: () => api.createCameraClockRule(input), reason: "at most 100 camera clock rules" },
      { name: "updateCameraClockRule()", call: () => api.updateCameraClockRule("r1", input), reason: "overlaps another rule for this camera" },
    ])("$name carries the reason of a 409, which tells an overlap from the cap", async ({ call, reason }) => {
      fetchMock.mockResolvedValue({ ...response(409), text: async () => reason + "\n" });
      await expect(call()).rejects.toMatchObject({ status: 409, reason });
    });

    it.each([
      { name: "a foreign rule", call: () => api.updateCameraClockRule("r9", input), status: 404, message: "PUT /camera-clock-rules/r9 failed: 404" },
      { name: "a delete of a foreign rule", call: () => api.deleteCameraClockRule("r9"), status: 404, message: "DELETE /camera-clock-rules/r9 failed: 404" },
    ])("rejects $name with the status and no reason", async ({ call, status, message }) => {
      const text = vi.fn(async () => "overlaps another rule for this camera");
      fetchMock.mockResolvedValue({ ...response(status), text });
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, message, reason: null });
      expect(text).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    });

    it("redirects to login on 401", async () => {
      fetchMock.mockResolvedValue(response(401));
      await expect(api.createCameraClockRule(input)).rejects.toBeInstanceOf(ApiError);
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });

  it("revokeToken() sends DELETE and rejects on failure", async () => {
    fetchMock.mockResolvedValueOnce({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });
    await expect(api.revokeToken("t1")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("/api/tokens/t1", { method: "DELETE" });

    fetchMock.mockResolvedValueOnce(response(404));
    await expect(api.revokeToken("t2")).rejects.toMatchObject({ status: 404 });
  });

  describe("settings", () => {
    const settings = {
      camera_timezone: "Asia/Tokyo",
      videos_start_muted: null,
      defaults: { camera_timezone: "Europe/Warsaw", videos_start_muted: false },
    };

    it("getSettings() reads the caller's settings", async () => {
      fetchMock.mockResolvedValue(response(200, settings));
      await expect(api.getSettings()).resolves.toEqual(settings);
      expect(fetchMock.mock.calls[0][0]).toBe("/api/me/settings");
    });

    it("updateSettings() sends a PATCH with the changes only", async () => {
      fetchMock.mockResolvedValue(response(200, { ...settings, camera_timezone: null }));
      await expect(api.updateSettings({ camera_timezone: null })).resolves.toMatchObject({ camera_timezone: null });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("/api/me/settings");
      expect(init).toMatchObject({ method: "PATCH", headers: { "Content-Type": "application/json" } });
      expect(JSON.parse(init.body)).toEqual({ camera_timezone: null });
    });

    it("updateSettings() sends the video sound", async () => {
      fetchMock.mockResolvedValue(response(200, { ...settings, videos_start_muted: true }));
      await expect(api.updateSettings({ videos_start_muted: true })).resolves.toMatchObject({ videos_start_muted: true });
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ videos_start_muted: true });
    });

    it("updateSettings() carries the reason of a 400", async () => {
      fetchMock.mockResolvedValue({ ...response(400), text: async () => 'camera_timezone: unknown time zone "Mars/Olympus"\n' });
      await expect(api.updateSettings({ camera_timezone: "Mars/Olympus" })).rejects.toMatchObject({
        status: 400,
        message: "PATCH /me/settings failed: 400",
        reason: 'camera_timezone: unknown time zone "Mars/Olympus"',
      });
    });

    it("updateSettings() has no reason for other failures", async () => {
      const text = vi.fn(async () => "db error");
      fetchMock.mockResolvedValue({ ...response(500), text });
      await expect(api.updateSettings({ camera_timezone: null })).rejects.toMatchObject({ status: 500, reason: null });
      expect(text).not.toHaveBeenCalled();
    });
  });

  describe("capture times", () => {
    const setResult = { taken_at: "2019-03-13T17:28:15Z", trip_id: "t1", followup_failed: false };
    const shiftResult = { shifted: 2, undated: 1, trips: [{ id: "t1", items: 2 }], followup_failed: false };

    it.each([
      {
        name: "setTakenAt() with an IANA zone",
        call: () => api.setTakenAt("m1", "2019-03-13T18:28:15", { zone: "Europe/Warsaw" }),
        reply: response(200, setResult),
        url: "/api/media/m1/taken-at",
        method: "PATCH",
        body: { wall: "2019-03-13T18:28:15", zone: "Europe/Warsaw" },
        want: setResult,
      },
      {
        name: "setTakenAt() with a fixed offset",
        call: () => api.setTakenAt("m1", "2019-03-13T19:28:15", { utcOffsetMin: 120 }),
        reply: response(200, setResult),
        url: "/api/media/m1/taken-at",
        method: "PATCH",
        body: { wall: "2019-03-13T19:28:15", utc_offset_min: 120 },
        want: setResult,
      },
      {
        name: "setTakenAt() with a negative offset",
        call: () => api.setTakenAt("m1", "2019-03-13T13:58:15", { utcOffsetMin: -210 }),
        reply: response(200, setResult),
        url: "/api/media/m1/taken-at",
        method: "PATCH",
        body: { wall: "2019-03-13T13:58:15", utc_offset_min: -210 },
        want: setResult,
      },
      {
        name: "shiftTimes()",
        call: () => api.shiftTimes(["m1", "m2", "m3"], -3600),
        reply: response(200, shiftResult),
        url: "/api/media/shift-time",
        method: "POST",
        body: { media_ids: ["m1", "m2", "m3"], delta_seconds: -3600 },
        want: shiftResult,
      },
    ])("$name", async ({ call, reply, url, method, body, want }) => {
      fetchMock.mockResolvedValue(reply);
      await expect(call()).resolves.toEqual(want);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [gotUrl, init] = fetchMock.mock.calls[0];
      expect(gotUrl).toBe(url);
      expect(init.method).toBe(method);
      expect(init.headers).toEqual({ "Content-Type": "application/json" });
      expect(JSON.parse(init.body)).toEqual(body);
    });

    it.each([
      {
        name: "setTakenAt()",
        call: () => api.setTakenAt("m1", "2025-03-30T02:30:00", { zone: "Europe/Warsaw" }),
        message: "PATCH /media/m1/taken-at failed: 400",
        reason: "2025-03-30T02:30:00 does not exist in Europe/Warsaw: the clocks skipped it",
      },
      {
        name: "shiftTimes()",
        call: () => api.shiftTimes(["m1"], 400_000_000_000),
        message: "POST /media/shift-time failed: 400",
        reason: "delta_seconds is too large",
      },
    ])("$name carries the reason of a 400", async ({ call, message, reason }) => {
      fetchMock.mockResolvedValue({ ...response(400), text: async () => reason + "\n" });
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 400, message, reason });
    });

    it("has no reason for a 400 with an empty or unreadable body", async () => {
      fetchMock.mockResolvedValueOnce({ ...response(400), text: async () => " \n" });
      await expect(api.shiftTimes(["m1"], 60)).rejects.toMatchObject({ status: 400, reason: null });
      fetchMock.mockResolvedValueOnce({ ...response(400), text: async () => { throw new Error("gone"); } });
      await expect(api.setTakenAt("m1", "2019-03-13T18:28:15", { utcOffsetMin: 0 })).rejects.toMatchObject({
        status: 400,
        reason: null,
      });
    });

    it.each([
      { name: "setTakenAt() on a foreign item", call: () => api.setTakenAt("m9", "2019-03-13T18:28:15", { zone: "UTC" }), status: 404, message: "PATCH /media/m9/taken-at failed: 404" },
      { name: "shiftTimes() with a foreign item", call: () => api.shiftTimes(["m1", "m9"], 60), status: 404, message: "POST /media/shift-time failed: 404" },
      { name: "setTakenAt() on a server error", call: () => api.setTakenAt("m1", "2019-03-13T18:28:15", { zone: "UTC" }), status: 500, message: "PATCH /media/m1/taken-at failed: 500" },
      { name: "shiftTimes() on a body too large", call: () => api.shiftTimes(["m1"], 60), status: 413, message: "POST /media/shift-time failed: 413" },
    ])("rejects $name with the status and no reason", async ({ call, status, message }) => {
      const text = vi.fn(async () => "not for the user");
      fetchMock.mockResolvedValue({ ...response(status), text });
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, message, reason: null });
      expect(text).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    });

    it.each([
      { name: "setTakenAt()", call: () => api.setTakenAt("m1", "2019-03-13T18:28:15", { zone: "UTC" }) },
      { name: "shiftTimes()", call: () => api.shiftTimes(["m1"], 60) },
    ])("$name redirects to login on 401", async ({ call }) => {
      fetchMock.mockResolvedValue(response(401));
      await expect(call()).rejects.toMatchObject({ status: 401 });
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });

  describe("challenges", () => {
    const summary = { id: "c1", name: "Family five", is_owner: true, played: 0, finished: false };
    const noBody = () => ({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });
    const scored = { actual_lat: 47.5, actual_lng: 19, distance_km: 3.2, total_score: 4800 };

    it.each([
      {
        name: "listChallenges()",
        call: () => api.listChallenges(),
        reply: response(200, [summary]),
        url: "/api/challenges",
        method: undefined,
        body: undefined,
        want: [summary],
      },
      {
        name: "createChallenge() with the Game's filters in the query",
        call: () => api.createChallenge("Family five", ["u2", "u3"], { owner: "mine", album_id: ["a1", "a2"], from_date: "" }),
        reply: response(201, summary),
        url: "/api/challenges?owner=mine&album_id=a1&album_id=a2",
        method: "POST",
        body: { name: "Family five", member_ids: ["u2", "u3"] },
        want: summary,
      },
      {
        name: "createChallenge() alone and without filters",
        call: () => api.createChallenge("Solo", [], {}),
        reply: response(201, summary),
        url: "/api/challenges",
        method: "POST",
        body: { name: "Solo", member_ids: [] },
        want: summary,
      },
      {
        name: "guessChallenge() with a date",
        call: () => api.guessChallenge("c1", 3, { lat: 47.2, lng: 19.1 }, "2024-05-11"),
        reply: response(200, scored),
        url: "/api/challenges/c1/guess",
        method: "POST",
        body: { position: 3, guess_lat: 47.2, guess_lng: 19.1, guess_date: "2024-05-11" },
        want: scored,
      },
      {
        name: "guessChallenge() without a date",
        call: () => api.guessChallenge("c1", 1, { lat: -33.9, lng: 151.2 }, ""),
        reply: response(200, scored),
        url: "/api/challenges/c1/guess",
        method: "POST",
        body: { position: 1, guess_lat: -33.9, guess_lng: 151.2, guess_date: "" },
        want: scored,
      },
      {
        name: "deleteChallenge()",
        call: () => api.deleteChallenge("c1"),
        reply: noBody(),
        url: "/api/challenges/c1",
        method: "DELETE",
        body: undefined,
        want: undefined,
      },
      {
        name: "leaveChallenge() accepts a 204",
        call: () => api.leaveChallenge("c1"),
        reply: noBody(),
        url: "/api/challenges/c1/leave",
        method: "POST",
        body: undefined,
        want: undefined,
      },
    ])("$name", async ({ call, reply, url, method, body, want }) => {
      fetchMock.mockResolvedValue(reply);
      await expect(call()).resolves.toEqual(want);
      const [gotUrl, init] = fetchMock.mock.calls[0];
      expect(gotUrl).toBe(url);
      expect(init.method).toBe(method);
      if (body === undefined) {
        expect(init.body).toBeUndefined();
      } else {
        expect(init.headers).toEqual({ "Content-Type": "application/json" });
        expect(JSON.parse(init.body)).toEqual(body);
      }
    });

    it("listChallenges() turns a null list into []", async () => {
      fetchMock.mockResolvedValue(response(200, null));
      await expect(api.listChallenges()).resolves.toEqual([]);
    });

    it("getChallenge() passes the abort signal to fetch", async () => {
      const signal = new AbortController().signal;
      const body = { ...summary, members: [], round: null, results: [] };
      fetchMock.mockResolvedValue(response(200, body));
      await expect(api.getChallenge("c1", signal)).resolves.toEqual(body);
      expect(fetchMock).toHaveBeenCalledWith("/api/challenges/c1", { signal });
    });

    it("getChallenge() rejects with the abort", async () => {
      const abort = new DOMException("aborted", "AbortError");
      fetchMock.mockRejectedValue(abort);
      await expect(api.getChallenge("c1", new AbortController().signal)).rejects.toBe(abort);
    });

    it.each([
      { status: 409, reason: "Only 3 located items match the filters and can be seen by every player. A challenge needs 5." },
      { status: 400, reason: "a challenge has at most 20 players" },
    ])("createChallenge() carries the reason of a $status", async ({ status, reason }) => {
      fetchMock.mockResolvedValue({ ...response(status), text: async () => reason + "\n" });
      const error = await api.createChallenge("x", ["u2"], { owner: "mine" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, reason, message: `POST /challenges?owner=mine failed: ${status}` });
      expect(assign).not.toHaveBeenCalled();
    });

    it("createChallenge() has no reason for an unknown player or a server error", async () => {
      const text = vi.fn(async () => "user not found");
      fetchMock.mockResolvedValue({ ...response(404), text });
      await expect(api.createChallenge("x", ["u9"], {})).rejects.toMatchObject({ status: 404, reason: null });
      fetchMock.mockResolvedValue({ ...response(500), text });
      await expect(api.createChallenge("x", [], {})).rejects.toMatchObject({ status: 500, reason: null });
      expect(text).not.toHaveBeenCalled();
    });

    it.each([
      { name: "getChallenge() for someone who does not play", call: () => api.getChallenge("c9"), status: 404, message: "GET /challenges/c9 failed: 404" },
      { name: "guessChallenge() on a round guessed before", call: () => api.guessChallenge("c1", 1, { lat: 1, lng: 2 }, ""), status: 409, message: "POST /challenges/c1/guess failed: 409" },
      { name: "guessChallenge() on a round that is gone", call: () => api.guessChallenge("c1", 2, { lat: 1, lng: 2 }, ""), status: 404, message: "POST /challenges/c1/guess failed: 404" },
      { name: "deleteChallenge() as a player", call: () => api.deleteChallenge("c1"), status: 403, message: "DELETE /challenges/c1 failed: 403" },
      { name: "leaveChallenge() as the owner", call: () => api.leaveChallenge("c1"), status: 400, message: "POST /challenges/c1/leave failed: 400" },
    ])("$name rejects with the status", async ({ call, status, message }) => {
      fetchMock.mockResolvedValue(response(status));
      await expect(call()).rejects.toMatchObject({ status, message });
      expect(assign).not.toHaveBeenCalled();
    });

    it.each([
      { name: "getChallenge()", call: () => api.getChallenge("c1") },
      { name: "guessChallenge()", call: () => api.guessChallenge("c1", 1, { lat: 1, lng: 2 }, "") },
      { name: "leaveChallenge()", call: () => api.leaveChallenge("c1") },
    ])("$name redirects to login on 401", async ({ call }) => {
      fetchMock.mockResolvedValue(response(401));
      await expect(call()).rejects.toMatchObject({ status: 401 });
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });

  describe("slideshows", () => {
    const summary = { id: "s1", album_id: "a1", name: "Lake", is_author: true, entry_count: 2, length_s: 10 };
    const show = { ...summary, album_name: "Summer", version: 3, entries: [] };
    const noBody = () => ({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });
    const input = {
      version: 3,
      name: "Lake",
      photo_s: 5,
      transition: "fade" as const,
      auto_motion: true,
      video_sound: true,
      trail: true,
      entries: [{ media_id: "m1", duration_s: null, clip_start_s: null, clip_end_s: null, sound: null, motion: null }],
    };

    it.each([
      {
        name: "listSlideshows()",
        call: () => api.listSlideshows("a1"),
        reply: response(200, [summary]),
        url: "/api/albums/a1/slideshows",
        method: undefined,
        body: undefined,
        want: [summary],
      },
      {
        name: "createSlideshow() with the filters in the query and the trip in the body",
        call: () =>
          api.createSlideshow("a1", {
            name: "Lake",
            trip_id: "t1",
            from_date: "2024-05-01",
            to_date: "2024-05-31",
            media_types: ["photo", "video"],
            owner: "mine",
          }),
        reply: response(201, show),
        url: "/api/albums/a1/slideshows?from_date=2024-05-01&to_date=2024-05-31&media_type=photo&media_type=video&owner=mine",
        method: "POST",
        body: { name: "Lake", trip_id: "t1" },
        want: show,
      },
      {
        name: "createSlideshow() of all the album's items",
        call: () => api.createSlideshow("a1", { name: "Everything" }),
        reply: response(201, show),
        url: "/api/albums/a1/slideshows",
        method: "POST",
        body: { name: "Everything" },
        want: show,
      },
      {
        name: "saveSlideshow()",
        call: () => api.saveSlideshow("s1", input),
        reply: response(200, { ...show, version: 4, dropped: 0 }),
        url: "/api/slideshows/s1",
        method: "PUT",
        body: input,
        want: { ...show, version: 4, dropped: 0 },
      },
      {
        name: "deleteSlideshow() accepts a 204",
        call: () => api.deleteSlideshow("s1"),
        reply: noBody(),
        url: "/api/slideshows/s1",
        method: "DELETE",
        body: undefined,
        want: undefined,
      },
    ])("$name", async ({ call, reply, url, method, body, want }) => {
      fetchMock.mockResolvedValue(reply);
      await expect(call()).resolves.toEqual(want);
      const [gotUrl, init] = fetchMock.mock.calls[0];
      expect(gotUrl).toBe(url);
      expect(init.method).toBe(method);
      if (body === undefined) {
        expect(init.body).toBeUndefined();
      } else {
        expect(init.headers).toEqual({ "Content-Type": "application/json" });
        expect(JSON.parse(init.body)).toEqual(body);
      }
    });

    it("listSlideshows() turns a null list into [] and passes the abort signal", async () => {
      const signal = new AbortController().signal;
      fetchMock.mockResolvedValue(response(200, null));
      await expect(api.listSlideshows("a1", signal)).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledWith("/api/albums/a1/slideshows", { signal });
    });

    it("getSlideshow() asks for tiles only when told to, with the abort signal", async () => {
      const signal = new AbortController().signal;
      fetchMock.mockResolvedValue(response(200, show));
      await expect(api.getSlideshow("s1")).resolves.toEqual(show);
      await expect(api.getSlideshow("s1", { includeTiles: true, signal })).resolves.toEqual(show);
      expect(fetchMock.mock.calls).toEqual([
        ["/api/slideshows/s1", { signal: undefined }],
        ["/api/slideshows/s1?include=tile", { signal }],
      ]);
    });

    it.each([
      { status: 409, reason: "This selection has 1,450 items. A slideshow holds at most 1,000." },
      { status: 400, reason: "trip_id and album_id do not go in the query" },
    ])("createSlideshow() carries the reason of a $status", async ({ status, reason }) => {
      fetchMock.mockResolvedValue({ ...response(status), text: async () => reason + "\n" });
      await expect(api.createSlideshow("a1", { name: "x" })).rejects.toMatchObject({ status, reason });
    });

    it("createSlideshow() has no reason for a 404", async () => {
      const text = vi.fn(async () => "trip not found");
      fetchMock.mockResolvedValue({ ...response(404), text });
      await expect(api.createSlideshow("a1", { name: "x", trip_id: "t9" })).rejects.toMatchObject({ status: 404, reason: null });
      expect(text).not.toHaveBeenCalled();
    });

    it.each([
      { body: { error: "stale_version", version: 7 }, reason: SLIDESHOW_STALE },
      { body: { error: "items_changed" }, reason: SLIDESHOW_ITEMS_CHANGED },
      { body: "not json", reason: null },
      { body: { error: 7 }, reason: null },
    ])("saveSlideshow() puts a 409's code in the reason: $reason", async ({ body, reason }) => {
      const json = typeof body === "string" ? async () => { throw new SyntaxError(body); } : async () => body;
      fetchMock.mockResolvedValue({ status: 409, ok: false, json });
      await expect(api.saveSlideshow("s1", input)).rejects.toMatchObject({ status: 409, reason });
    });

    it("saveSlideshow() carries a 400's plain-text reason, and none for other statuses", async () => {
      fetchMock.mockResolvedValue({ ...response(400), text: async () => "entry 3: duration_s must be 0.5 to 600 seconds\n" });
      await expect(api.saveSlideshow("s1", input)).rejects.toMatchObject({
        status: 400,
        reason: "entry 3: duration_s must be 0.5 to 600 seconds",
        message: "PUT /slideshows/s1 failed: 400",
      });
      const text = vi.fn(async () => "only the slideshow's author can change it");
      for (const status of [403, 404, 500]) {
        fetchMock.mockResolvedValue({ ...response(status), text });
        await expect(api.saveSlideshow("s1", input)).rejects.toMatchObject({ status, reason: null });
      }
      expect(text).not.toHaveBeenCalled();
    });

    it.each([
      { name: "listSlideshows()", call: () => api.listSlideshows("a1") },
      { name: "getSlideshow()", call: () => api.getSlideshow("s1") },
      { name: "saveSlideshow()", call: () => api.saveSlideshow("s1", input) },
      { name: "deleteSlideshow()", call: () => api.deleteSlideshow("s1") },
    ])("$name redirects to login on 401", async ({ call }) => {
      fetchMock.mockResolvedValue(response(401));
      await expect(call()).rejects.toMatchObject({ status: 401 });
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });

    it("deleteSlideshow() rejects with a 403 for another member", async () => {
      fetchMock.mockResolvedValue(response(403));
      await expect(api.deleteSlideshow("s1")).rejects.toMatchObject({ status: 403, message: "DELETE /slideshows/s1 failed: 403" });
    });
  });

  describe("subtitles", () => {
    const track = { language: "pt-BR", cues: 512, updated_at: "2026-12-17T08:30:00.5Z" };
    const file = new File(["WEBVTT"], "clip.pt-BR.vtt");

    it("listSubtitles() reads the video's tracks, with the abort signal", async () => {
      const { signal } = new AbortController();
      fetchMock.mockResolvedValue(response(200, [track]));
      await expect(api.listSubtitles("m1", signal)).resolves.toEqual([track]);
      expect(fetchMock).toHaveBeenCalledWith("/api/media/m1/subtitles", { signal });
      fetchMock.mockResolvedValue(response(200, null));
      await expect(api.listSubtitles("m1")).resolves.toEqual([]);
    });

    it("subtitlesUrl() is another one for each version of a track", () => {
      expect(api.subtitlesUrl("m1", track)).toBe("/api/media/m1/subtitles/pt-BR?v=2026-12-17T08%3A30%3A00.5Z");
    });

    it("putSubtitles() sends the file as it is", async () => {
      fetchMock.mockResolvedValue(response(200, track));
      await expect(api.putSubtitles("m1", "pt-BR", file)).resolves.toEqual(track);
      expect(fetchMock).toHaveBeenCalledWith("/api/media/m1/subtitles/pt-BR", { method: "PUT", body: file });
    });

    it.each([
      { status: 400, reason: "This file holds no subtitles. It must be a SubRip (.srt) or WebVTT (.vtt) file." },
      { status: 413, reason: "A subtitle file can be at most 2 MB." },
    ])("putSubtitles() carries the reason of a $status", async ({ status, reason }) => {
      fetchMock.mockResolvedValue({ ...response(status), text: async () => reason + "\n" });
      await expect(api.putSubtitles("m1", "en", file)).rejects.toMatchObject({
        status,
        reason,
        message: `PUT /media/m1/subtitles/en failed: ${status}`,
      });
    });

    it("putSubtitles() has no reason for other failures", async () => {
      const text = vi.fn(async () => "not found");
      for (const status of [404, 500, 502]) {
        fetchMock.mockResolvedValue({ ...response(status), text });
        await expect(api.putSubtitles("m1", "en", file)).rejects.toMatchObject({ status, reason: null });
      }
      expect(text).not.toHaveBeenCalled();
    });

    it("deleteSubtitles() accepts a 204 and rejects with the status of a refusal", async () => {
      fetchMock.mockResolvedValue({ status: 204, ok: true, json: async () => { throw new Error("no body"); } });
      await expect(api.deleteSubtitles("m1", "en")).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledWith("/api/media/m1/subtitles/en", { method: "DELETE" });
      fetchMock.mockResolvedValue(response(404));
      await expect(api.deleteSubtitles("m1", "en")).rejects.toMatchObject({ status: 404 });
    });

    it.each([
      { name: "listSubtitles()", call: () => api.listSubtitles("m1") },
      { name: "putSubtitles()", call: () => api.putSubtitles("m1", "en", file) },
      { name: "deleteSubtitles()", call: () => api.deleteSubtitles("m1", "en") },
    ])("$name redirects to login on 401", async ({ call }) => {
      fetchMock.mockResolvedValue(response(401));
      await expect(call()).rejects.toMatchObject({ status: 401 });
      expect(assign).toHaveBeenCalledWith("/api/auth/login?return_to=" + encodeURIComponent("/trips?x=1"));
    });
  });
});
