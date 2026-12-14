import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type APIRequestContext } from "@playwright/test";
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
