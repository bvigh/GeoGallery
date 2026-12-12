import fs from "node:fs";
import path from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import { E2E_DIR, authFile } from "./support";

test.use({ storageState: authFile("bob") });

// A slideshow runs on real animation frames, real image decodes and a real <video>: jsdom has none
// of them. The trip, its items and their files are served here, so this spec needs no upload and
// depends on no other.
const CLIP = path.join(E2E_DIR, "fixtures", "clip.webm");
const TRIP = "0a1b2c3d-0000-4000-8000-00000000e2e1";
const ID = (n: number) => `0a1b2c3d-0000-4000-8000-0000000000a${n}`;

// Four items in capture order: two photos, a video (60 s), a photo. All but the last have a place.
const ITEMS = [
  { n: 1, media_type: "photo", lat: 64.14, lng: -21.94, taken_at: "2025-06-01T10:00:00Z" },
  { n: 2, media_type: "photo", lat: 64.26, lng: -21.12, taken_at: "2025-06-01T12:00:00Z" },
  { n: 3, media_type: "video", lat: 63.42, lng: -19.01, taken_at: "2025-06-02T09:00:00Z" },
  { n: 4, media_type: "photo", lat: null, lng: null, taken_at: "2025-06-03T08:00:00Z" },
].map(({ n, ...item }) => ({
  ...item,
  id: ID(n),
  filename: item.media_type === "video" ? `clip${n}.webm` : `photo${n}.svg`,
  gps_confidence: item.lat === null ? null : 1,
  gps_source: item.lat === null ? null : "exif",
  storage_key: `media/e2e/${n}`,
  trip_id: TRIP,
  owner_id: "e2e-owner",
  owner_name: "Bob",
  camera_model: null,
}));

// A picture with a size of its own, so that it is laid out and moved as a photo is.
const picture = (n: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200" viewBox="0 0 1600 1200">` +
  `<rect width="1600" height="1200" fill="hsl(${n * 70} 60% 40%)"/>` +
  `<circle cx="800" cy="600" r="380" fill="hsl(${n * 70 + 40} 70% 60%)"/>` +
  `<text x="800" y="660" font-size="220" text-anchor="middle" fill="#fff" font-family="sans-serif">Photo ${n}</text>` +
  `</svg>`;

async function openTripGallery(page: Page) {
  await page.route("**/api/trips", (route) =>
    route.fulfill({
      json: [
        { id: TRIP, name: "Iceland", start_date: "2025-06-01", end_date: "2025-06-03", media_count: 4, cover_key: null, user_edited: true },
      ],
    })
  );
  await page.route(/\/api\/media\?/, (route) => route.fulfill({ json: ITEMS }));
  await page.route("**/api/media/*/albums", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/media/*/url", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2)!;
    const item = ITEMS.find((m) => m.id === id)!;
    return route.fulfill({ json: { url: `/e2e-slideshow/${item.filename}` } });
  });
  await page.route("**/e2e-slideshow/*.svg", (route) => {
    const n = Number(/photo(\d)\.svg/.exec(route.request().url())![1]);
    return route.fulfill({ body: picture(n), contentType: "image/svg+xml" });
  });
  // With byte ranges, as S3 serves it: without them Chromium cannot seek in a video.
  const clip = fs.readFileSync(CLIP);
  await page.route("**/e2e-slideshow/*.webm", (route) => {
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()["range"] ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Number(range[2]) : clip.length - 1;
    return route.fulfill({
      status: range ? 206 : 200,
      contentType: "video/webm",
      headers: { "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${clip.length}` } : {}) },
      body: clip.subarray(start, end + 1),
    });
  });

  // Videos start muted until the app has bob's video sound setting.
  const settings = page.waitForResponse((r) => r.url().endsWith("/api/me/settings") && r.ok());
  // The trip's link opens its grid (the items as served, without tiles); the first cell opens the
  // gallery on the first item.
  await page.goto(`/trips/${TRIP}`);
  await settings;
  const cells = page.getByRole("grid").getByRole("gridcell");
  await expect(cells).toHaveCount(4);
  await cells.first().click();
  await expect(page.getByRole("button", { name: "Play slideshow" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP}\\?item=${ID(1)}$`));
}

const show = (page: Page) => page.getByRole("dialog", { name: "Slideshow: Iceland" });
const slide = (page: Page, index: number) => show(page).locator(`[data-slide="${index}"]`);
const counter = (page: Page) => show(page).getByRole("group", { name: "Slideshow controls" }).locator(".tabular-nums");
const transformOf = (el: Locator) => el.evaluate((node: HTMLElement) => node.style.transform);

async function startShow(page: Page) {
  await page.getByRole("button", { name: "Play slideshow" }).click();
  await expect(show(page)).toBeVisible();
  await expect(show(page)).toHaveAttribute("data-phase", "running");
}

test("plays a trip's gallery: a photo moves, Space pauses it once, and the clock moves the show on", async ({ page }) => {
  await openTripGallery(page);
  await startShow(page);
  await expect(counter(page)).toHaveText("1 / 4");
  // The gallery's own viewer is gone under the show: the only picture is the slide's.
  await expect(page.locator("img[src*='e2e-slideshow']")).toHaveCount(1);

  // The automatic zoom is drawn frame by frame.
  const photo = slide(page, 0).locator("img");
  await expect(photo).toBeVisible();
  const first = await transformOf(photo);
  await expect.poll(() => transformOf(photo)).not.toBe(first);

  // Space pauses everything, exactly once, and the picture stands still.
  await page.keyboard.press("Space");
  await expect(show(page)).toHaveAttribute("data-paused", "user");
  const held = await transformOf(photo);
  await page.waitForTimeout(400);
  expect(await transformOf(photo)).toBe(held);
  await expect(counter(page)).toHaveText("1 / 4");

  await page.keyboard.press("Space");
  await expect(show(page)).toHaveAttribute("data-paused", "");
  await expect.poll(() => transformOf(photo)).not.toBe(held);

  // After the photo's five seconds the next one fades in over it, then stands alone.
  await expect(counter(page)).toHaveText("2 / 4", { timeout: 8000 });
  await expect(slide(page, 1).locator("img")).toBeVisible();
  await expect(show(page).locator("[data-slide]")).toHaveCount(1);
});

test("plays a video without the browser's controls, with Space and M, and moves on at its end", async ({ page }) => {
  await openTripGallery(page);
  await startShow(page);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(counter(page)).toHaveText("3 / 4");

  const video = slide(page, 2).locator("video");
  await expect(video).toBeVisible();
  expect(await video.evaluate((v: HTMLVideoElement) => v.controls)).toBe(false);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0)).toBe(true);
  // Opened by a click, with bob's setting (with sound): the video is not muted.
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);

  await page.keyboard.press("m");
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
  await page.keyboard.press("m");
  expect(await video.evaluate((v: HTMLVideoElement) => v.muted)).toBe(false);

  await page.keyboard.press("Space");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
  await expect(show(page)).toHaveAttribute("data-paused", "user");
  await page.keyboard.press("Space");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);

  // The show follows the video's own time: near its end, the last entry is next.
  await video.evaluate((v: HTMLVideoElement) => {
    v.currentTime = v.duration - 0.5;
  });
  await expect(counter(page)).toHaveText("4 / 4", { timeout: 8000 });
  await expect(slide(page, 3).locator("img")).toBeVisible();
});

test("returns to the gallery on the show's item, by Escape and by the back button", async ({ page }) => {
  await openTripGallery(page);
  await startShow(page);
  await page.keyboard.press("ArrowRight");
  await expect(counter(page)).toHaveText("2 / 4");

  await page.keyboard.press("Escape");
  await expect(show(page)).toBeHidden();
  // The gallery is on the item the show was on, with its own viewer back, and names it in the URL.
  await expect(page.getByRole("button", { name: "Play slideshow" })).toBeVisible();
  await expect(page.locator("img[src*='photo2.svg']")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP}\\?item=${ID(2)}$`));

  // Back closes only the show: the gallery stays.
  await startShow(page);
  await page.keyboard.press("ArrowRight");
  await expect(counter(page)).toHaveText("3 / 4");
  await page.goBack();
  await expect(show(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Play slideshow" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/trips/${TRIP}\\?item=${ID(3)}$`));
});
