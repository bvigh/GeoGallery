import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type APIRequestContext, type Locator } from "@playwright/test";
import { E2E_DIR, authFile } from "./support";

const FIXTURE = readFileSync(path.join(E2E_DIR, "fixtures", "gps.jpg"));
const ITEMS = 3;

// A copy of gps.jpg that the library takes as another file: bytes after the JPEG's end change its
// size, and with it its hash. Longer tails than the challenge spec's copies, so a copy that spec
// failed to delete is never this spec's duplicate.
function variant(n: number): Buffer {
  return Buffer.concat([FIXTURE, Buffer.alloc(n + 16, 0x5a)]);
}

async function mediaIds(request: APIRequestContext, prefix: string): Promise<string[]> {
  const res = await request.get("/api/media?owner=mine&limit=5000");
  expect(res.status()).toBe(200);
  const items: { id: string; filename: string }[] = await res.json();
  return items.filter((item) => item.filename.startsWith(prefix)).map((item) => item.id);
}

// The slideshow's entries as stored, in show order, by media ID.
async function storedOrder(request: APIRequestContext, id: string): Promise<{ version: number; order: string[] }> {
  const res = await request.get(`/api/slideshows/${id}`);
  expect(res.status()).toBe(200);
  const show: { version: number; entries: { media_id: string }[] } = await res.json();
  return { version: show.version, order: show.entries.map((e) => e.media_id) };
}

type Keyframe = Record<string, number>;

// One entry's camera path as stored, by its media ID (the show holds each item once); null
// without one.
async function storedMotion(request: APIRequestContext, id: string, mediaId: string): Promise<Keyframe[] | null> {
  const res = await request.get(`/api/slideshows/${id}`);
  expect(res.status()).toBe(200);
  const show: { entries: { media_id: string; motion: Keyframe[] | null }[] } = await res.json();
  const entry = show.entries.find((e) => e.media_id === mediaId);
  expect(entry).toBeDefined();
  return entry!.motion;
}

// The transform the stage's slide moves a flat picture by.
const transformOf = (el: Locator) => el.evaluate((node: HTMLElement) => node.style.transform);

test("alice makes a slideshow in an album and reorders it; bob, a member, plays it but cannot edit it", async ({ browser }) => {
  const stamp = Date.now();
  const prefix = `saved-slideshow-e2e-${stamp}-`;
  const albumName = `Slideshow album ${stamp}`;
  const name = `Saved slideshow e2e ${stamp}`;
  const aliceContext = await browser.newContext({ storageState: authFile("alice") });
  const bobContext = await browser.newContext({ storageState: authFile("bob") });
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  let albumId: string | null = null;
  let showId: string | null = null;
  try {
    // Setup through the API: three of alice's photos in an album bob is a member of.
    for (let n = 0; n < ITEMS; n++) {
      const res = await alice.request.post("/api/media/upload", {
        multipart: { files: { name: `${prefix}${n}.jpg`, mimeType: "image/jpeg", buffer: variant(n) } },
      });
      expect(res.status()).toBe(200);
    }
    const ids = await mediaIds(alice.request, prefix);
    expect(ids).toHaveLength(ITEMS);
    const album = await alice.request.post("/api/albums", { data: { name: albumName } });
    expect(album.status()).toBe(201);
    albumId = (await album.json()).id;
    const bobId: string = (await (await bob.request.get("/api/auth/me")).json()).id;
    expect((await alice.request.post(`/api/albums/${albumId}/members`, { data: { user_id: bobId } })).status()).toBe(204);
    const added = await alice.request.post(`/api/albums/${albumId}/media`, { data: { media_ids: ids } });
    expect(await added.json()).toEqual({ added: ITEMS });

    // Alice makes the slideshow from the album card's Slideshows: every item of the album, by
    // capture time. The editor opens on it, at its own URL.
    await alice.goto("/albums");
    await alice.getByRole("button", { name: `Slideshows (0) of ${albumName}`, exact: true }).click();
    const list = alice.getByRole("dialog", { name: `Slideshows of "${albumName}"` });
    await expect(list.getByText("No slideshows yet.", { exact: false })).toBeVisible();
    await list.getByRole("button", { name: "New slideshow…" }).click();
    const newShow = alice.getByRole("dialog", { name: "New slideshow" });
    // Named after the album until the author types another name.
    const nameField = newShow.getByRole("textbox", { name: "Name" });
    await expect(nameField).toHaveValue(albumName);
    await nameField.fill(name);
    await expect(newShow.getByRole("radio", { name: "All of the album's items" })).toBeChecked();
    const created = alice.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === `/api/albums/${albumId}/slideshows`,
    );
    await newShow.getByRole("button", { name: "Make slideshow" }).click();
    expect((await created).status()).toBe(201);
    showId = (await (await created).json()).id;
    const before = await storedOrder(alice.request, showId!);
    expect([...before.order].sort()).toEqual([...ids].sort());

    const editor = alice.getByRole("dialog", { name: `Edit slideshow: ${name}` });
    await expect(editor).toBeVisible();
    await expect(newShow).toHaveCount(0);
    await expect(list).toHaveCount(0);
    await expect(alice).toHaveURL(new RegExp(`/albums/${albumId}/slideshows/${showId}/edit$`));
    await expect(editor.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();

    // The strip lists the entries in show order. Alt+→ moves the selected first entry one later;
    // its tile, and the focus, follow it to the second place.
    const strip = editor.getByRole("listbox", { name: "Entries" });
    const tiles = strip.getByRole("option");
    await expect(tiles).toHaveCount(ITEMS);
    const keys = await tiles.evaluateAll((els) => els.map((el) => el.getAttribute("data-key")));
    await tiles.first().click();
    await expect(tiles.first()).toBeFocused();
    await expect(tiles.first()).toHaveAttribute("aria-selected", "true");
    const saved = alice.waitForResponse(
      (r) => r.request().method() === "PUT" && new URL(r.url()).pathname === `/api/slideshows/${showId}`,
    );
    await alice.keyboard.press("Alt+ArrowRight");
    await expect.poll(() => tiles.evaluateAll((els) => els.map((el) => el.getAttribute("data-key")))).toEqual([
      keys[1],
      keys[0],
      keys[2],
    ]);
    await expect(tiles.nth(1)).toBeFocused();
    await expect(tiles.nth(1)).toHaveAttribute("aria-label", /^2: photo, /);

    // Saved by itself a second later, and stored in the new order.
    expect((await saved).status()).toBe(200);
    await expect(editor.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();
    expect(await storedOrder(alice.request, showId!)).toEqual({
      version: before.version + 1,
      order: [before.order[1], before.order[0], before.order[2]],
    });

    // A camera path for the entry on the stage, a flat photo: Set start view stores the whole
    // picture at the start of its slide; the wheel, turned up four times over a point up and left
    // of the frame's middle, zooms in about it; Set end view stores that view at the slide's end.
    // The wheel only moves the view on the stage: the buttons are what store it.
    const active = before.order[0];
    const preview = editor.getByRole("region", { name: "Preview" });
    const frame = preview.getByRole("group", { name: /^photo, / });
    const picture = frame.locator("img");
    const setStart = preview.getByRole("button", { name: "Set start view", exact: true });
    // Refused (aria-disabled, which Playwright counts as disabled) until the picture is in.
    await expect(setStart).toBeEnabled();
    await setStart.click();
    const box = (await frame.boundingBox())!;
    // "Your screen" on Desktop Chrome's 1920×1080 screen: a 16:9 frame. The square photo, zoomed in
    // past 16/9, overflows it across as well as down, so the view moves left as well as up.
    expect(box.width / box.height, "the frame's shape").toBeCloseTo(16 / 9, 1);
    await alice.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
    for (let turn = 0; turn < 4; turn++) {
      const shown = await transformOf(picture);
      await alice.mouse.wheel(0, -100);
      // Each turn is drawn before the next.
      await expect.poll(() => transformOf(picture)).not.toBe(shown);
    }
    await preview.getByRole("button", { name: "Set end view", exact: true }).click();

    // Saved by itself a second after the last store: exactly the four numbers of a flat keyframe
    // each, the whole picture at t 0, and at t 1 the view the wheel zoomed to. A pixel wheel's turn
    // of 100 px zooms by 2^(0.003 × 100) whatever the frame's shape: four make about 2.30.
    await expect
      .poll(async () => (await storedMotion(alice.request, showId!, active))?.length ?? 0, { timeout: 10_000 })
      .toBe(2);
    const motion = (await storedMotion(alice.request, showId!, active))!;
    expect(motion.map((k) => Object.keys(k).sort())).toEqual([
      ["t", "x", "y", "zoom"],
      ["t", "x", "y", "zoom"],
    ]);
    expect(motion[0]).toEqual({ t: 0, x: 0.5, y: 0.5, zoom: 1 });
    expect(motion[1].t).toBe(1);
    expect(motion[1].zoom).toBeGreaterThan(2.2);
    expect(motion[1].zoom).toBeLessThan(2.4);
    expect(motion[1].x).toBeLessThan(0.5);
    expect(motion[1].y).toBeLessThan(0.5);
    // About the cursor, as the frame measures it: the point of the picture under it stays there. The
    // square photo fills the frame's height, and the frame shows 1/zoom of that height centred on y,
    // so 30% of the way down the frame is y + (0.3 − 0.5) / zoom of the way down the picture: still
    // 0.3, to a pixel or two. Across, the picture was narrower than the frame for the first two
    // turns, and centred, so x only says which way the view moved.
    expect(motion[1].y + (0.3 - 0.5) / motion[1].zoom, "the picture's point under the cursor").toBeCloseTo(0.3, 2);
    // Shown at that zoom, and laid out larger than it is shown: Chromium draws lines across a photo
    // with an HDR gain map that its transform enlarges. The page's base styles hold an <img> to its
    // box's width, which would undo the larger layout, and only a browser can tell.
    const drawn = await picture.evaluate((img: HTMLElement) => ({
      laidOut: img.offsetWidth / img.parentElement!.offsetWidth,
      shown: img.getBoundingClientRect().width / img.parentElement!.getBoundingClientRect().width,
    }));
    expect(drawn.laidOut, "the photo's layout, in frame widths").toBeCloseTo(4, 2);
    expect(drawn.shown, "the photo on screen, in frame widths").toBeCloseTo(motion[1].zoom, 2);
    // The entry's tile says so, and nothing is left unsaved.
    await expect(tiles.nth(1)).toHaveAttribute("aria-label", /^2: photo, .*own camera path$/);
    await expect(editor.getByRole("status").filter({ hasText: /^Saved$/ })).toBeVisible();

    // The preview's shape changes the frame alone: 9:16, a phone held upright. It is not stored,
    // so nothing waits to be saved and the path stays as it was.
    await preview.getByRole("radio", { name: "9:16", exact: true }).check();
    await expect
      .poll(async () => {
        const shape = await frame.boundingBox();
        return shape ? shape.width / shape.height : 0;
      })
      .toBeCloseTo(9 / 16, 1);
    expect(await editor.locator("[data-save-status]").getAttribute("data-save-status")).toBe("saved");
    expect(await storedMotion(alice.request, showId!, active)).toEqual(motion);

    // Escape closes the editor, with nothing left unsaved; the card counts the slideshow.
    await alice.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
    await expect(alice).toHaveURL(/\/albums$/);
    await expect(alice.getByRole("button", { name: `Slideshows (1) of ${albumName}`, exact: true })).toBeVisible();

    // Bob opens the slideshow's link: the player, on the first of its three entries. Space pauses
    // it, and the bar offers Play.
    await bob.goto(`/albums/${albumId}/slideshows/${showId}`);
    const player = bob.getByRole("dialog", { name: `Slideshow: ${name}` });
    await expect(player).toHaveAttribute("data-phase", "running");
    const controls = player.getByRole("group", { name: "Slideshow controls" });
    await expect(controls.locator(".tabular-nums")).toHaveText(`1 / ${ITEMS}`);
    await bob.keyboard.press("Space");
    await expect(player).toHaveAttribute("data-paused", "user");
    await expect(controls.getByRole("button", { name: "Play", exact: true })).toBeVisible();

    // Escape returns to his Albums page, where the slideshow is his to play but not to change.
    await bob.keyboard.press("Escape");
    await expect(player).toHaveCount(0);
    await expect(bob).toHaveURL(/\/albums$/);
    await bob.getByRole("button", { name: `Slideshows (1) of ${albumName}`, exact: true }).click();
    const bobList = bob.getByRole("dialog", { name: `Slideshows of "${albumName}"` });
    await expect(bobList.getByRole("list", { name: "Slideshows" }).getByRole("listitem")).toHaveCount(1);
    await expect(bobList.getByRole("button", { name: `Play ${name}`, exact: true })).toBeVisible();
    await expect(bobList.getByRole("button", { name: `Edit ${name}`, exact: true })).toHaveCount(0);
    await expect(bobList.getByRole("button", { name: `Delete ${name}`, exact: true })).toHaveCount(0);
  } finally {
    // Teardown through the API, also for a test that failed half-way.
    if (showId) await alice.request.delete(`/api/slideshows/${showId}`).catch(() => {});
    if (albumId) await alice.request.delete(`/api/albums/${albumId}`).catch(() => {});
    for (const id of await mediaIds(alice.request, prefix).catch(() => [])) {
      await alice.request.delete(`/api/media/${id}`).catch(() => {});
    }
    await aliceContext.close();
    await bobContext.close();
  }
});
