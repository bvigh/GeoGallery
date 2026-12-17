import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { E2E_DIR, authFile } from "./support";

// A subtitle file's whole way, of which jsdom has only the first half: the server turns the file
// into WebVTT, the browser's own text track reads that and times its cues against a playing video,
// and the app draws them. Both videos are a minute of one dark colour, VP9 in MP4: ingest keeps them
// as they are, and Playwright's Chromium, which has no H.264, decodes them.
const FLAT = readFileSync(path.join(E2E_DIR, "fixtures", "clip.mp4"));
const SPHERE = readFileSync(path.join(E2E_DIR, "fixtures", "sphere.mp4"));

// A SubRip file as many editors still save it: commas in the times, Windows line ends, and
// Windows-1250, where ő is the byte F5 (the other accents here are the same in Latin-1).
const HUNGARIAN = Buffer.from(
  (
    "1\r\n00:00:00,000 --> 00:00:30,000\r\nElső sor\r\n<i>második</i> sor, élesben\r\n\r\n" +
    "2\r\n00:00:30,000 --> 00:01:00,000\r\nUtolsó szavak\r\n"
  ).replaceAll("ő", "\xf5"),
  "latin1"
);
const vtt = (text: string) => `WEBVTT\n\n00:00.000 --> 01:00.000\n${text}\n`;

async function mediaIds(request: APIRequestContext, prefix: string): Promise<{ id: string; media_type: string }[]> {
  const res = await request.get("/api/media?owner=mine&limit=5000");
  expect(res.status()).toBe(200);
  const items: { id: string; filename: string; media_type: string }[] = await res.json();
  return items.filter((item) => item.filename.startsWith(prefix));
}

const trackModes = (video: Locator) =>
  video.evaluate((v: HTMLVideoElement) => Array.from(v.textTracks, (t) => `${t.language}:${t.mode}`).join(" "));

// Puts a video that has loaded at a time, paused, so that what is due stays due.
async function holdAt(video: Locator, seconds: number) {
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2);
  await video.evaluate((v: HTMLVideoElement, t) => {
    v.pause();
    v.currentTime = t;
  }, seconds);
}

// How many near-white pixels the browser draws over the video, with the rest of the page and the
// video's own controls out of sight. The picture is one dark colour, so each is a piece of a cue that
// the browser drew.
async function cuePixels(page: Page, video: Locator): Promise<number> {
  const alone = await page.addStyleTag({ content: "body * { visibility: hidden } video { visibility: visible !important }" });
  await video.evaluate((v: HTMLVideoElement) => (v.controls = false));
  const shot = await video.screenshot();
  await video.evaluate((v: HTMLVideoElement) => (v.controls = true));
  await alone.evaluate((el) => (el as HTMLElement).remove());
  return page.evaluate(async (png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const context = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    let white = 0;
    for (let i = 0; i < data.length; i += 4) if (Math.min(data[i], data[i + 1], data[i + 2]) > 200) white++;
    return white;
  }, shot.toString("base64"));
}

test("alice adds subtitles to a video; they are shown over it and over a 360° video, to bob too", async ({ browser }) => {
  const stamp = Date.now();
  const prefix = `subtitles-e2e-${stamp}-`;
  const aliceContext = await browser.newContext({ storageState: authFile("alice") });
  const bobContext = await browser.newContext({ storageState: authFile("bob") });
  const alice = await aliceContext.newPage();
  const bob = await bobContext.newPage();
  let albumId: string | null = null;
  try {
    // Setup through the API: the two videos, in capture order by their names, in an album bob is a
    // member of.
    for (const [name, buffer] of [["20250601_100000", FLAT], ["20250601_110000", SPHERE]] as const) {
      const res = await alice.request.post("/api/media/upload", {
        multipart: { files: { name: `${prefix}${name}.mp4`, mimeType: "video/mp4", buffer } },
      });
      expect(res.status()).toBe(200);
    }
    const items = await mediaIds(alice.request, prefix);
    const flat = items.find((item) => item.media_type === "video")!.id;
    const sphere = items.find((item) => item.media_type === "video_360")!.id;
    const album = await alice.request.post("/api/albums", { data: { name: `Videos ${stamp}` } });
    expect(album.status()).toBe(201);
    albumId = (await album.json()).id;
    const bobId: string = (await (await bob.request.get("/api/auth/me")).json()).id;
    expect((await alice.request.post(`/api/albums/${albumId}/members`, { data: { user_id: bobId } })).status()).toBe(204);
    const added = await alice.request.post(`/api/albums/${albumId}/media`, { data: { media_ids: [flat, sphere] } });
    expect(await added.json()).toEqual({ added: 2 });

    // From the gallery's toolbar: the language comes from the file's name.
    await alice.goto(`/albums/${albumId}?item=${flat}`);
    const video = alice.locator("video");
    await expect(video).toBeVisible();
    await alice.getByRole("button", { name: "Subtitles", exact: true }).click();
    const dialog = alice.getByRole("dialog", { name: "Subtitles", exact: true });
    await expect(dialog.getByText("This video has no subtitles yet.")).toBeVisible();
    await dialog
      .getByLabel("Subtitle file")
      .setInputFiles({ name: "clip.hu.srt", mimeType: "application/x-subrip", buffer: HUNGARIAN });
    await expect(dialog.getByLabel("Language")).toHaveValue("hu");
    await dialog.getByRole("button", { name: "Add subtitles" }).click();
    await expect(dialog.getByText("Added the Hungarian subtitles: 2 subtitles.")).toBeVisible();
    await alice.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // Shown at once, each cue in its time, its accents read as Windows-1250.
    const subtitles = alice.getByTestId("subtitles");
    await holdAt(video, 10);
    await expect(subtitles).toContainText("Első sor");
    await expect(subtitles).toContainText("második sor, élesben");
    await expect(subtitles.locator("i")).toHaveText("második");
    await holdAt(video, 40);
    await expect(subtitles).toContainText("Utolsó szavak");
    await expect(subtitles).not.toContainText("Első sor");

    // The track is on in the browser too, so its captions menu is right, but the browser draws
    // nothing: the app does. Without the app's mark on the video it would, so the check can tell.
    expect(await trackModes(video)).toBe("hu:showing");
    expect(await cuePixels(alice, video)).toBe(0);
    await video.evaluate((v) => v.removeAttribute("data-app-subtitles"));
    await expect.poll(() => cuePixels(alice, video)).toBeGreaterThan(0);
    await video.evaluate((v) => v.setAttribute("data-app-subtitles", ""));

    // C turns them off and on again.
    await alice.keyboard.press("c");
    await expect(subtitles).not.toContainText("Utolsó szavak");
    expect(await trackModes(video)).toBe("hu:disabled");
    await alice.keyboard.press("c");
    await expect(subtitles).toContainText("Utolsó szavak");

    // So does the browser's own captions menu, which changes the tracks' modes. Again until it holds:
    // in the first second after a video's tracks are in, the app takes such a change for one the
    // browser made by itself, and undoes it.
    await expect(async () => {
      await video.evaluate((v: HTMLVideoElement) => (v.textTracks[0].mode = "disabled"));
      await expect(subtitles).toContainText("Subtitles off", { timeout: 500 });
    }).toPass({ timeout: 5000 });
    await expect(subtitles).not.toContainText("Utolsó szavak");
    await alice.keyboard.press("c");
    await expect(subtitles).toContainText("Utolsó szavak");

    // The 360° video, whose <video> is on no page: the same overlay over its sphere, in the language
    // chosen before, and a captions button in the player's own bar.
    for (const [language, text] of [["en", "Look left"], ["hu", "Nézz balra"]]) {
      const res = await alice.request.put(`/api/media/${sphere}/subtitles/${language}`, {
        headers: { "Content-Type": "text/vtt" },
        data: vtt(text),
      });
      expect(await res.json()).toMatchObject({ language, cues: 1 });
    }
    await alice.getByRole("button", { name: "Next", exact: true }).click();
    await expect(alice.locator("canvas").first()).toBeVisible();
    await expect(video).toHaveCount(0);
    await expect(subtitles).toContainText("Nézz balra");
    await alice.getByRole("button", { name: "Subtitles: Hungarian" }).click();
    await expect(subtitles).not.toContainText("Nézz balra");
    await alice.getByRole("button", { name: "Subtitles: off" }).click();
    await expect(subtitles).toContainText("Look left");

    // Bob, a member of the album, sees them and cannot change them.
    await bob.goto(`/albums/${albumId}?item=${flat}`);
    await holdAt(bob.locator("video"), 10);
    await expect(bob.getByTestId("subtitles")).toContainText("Első sor");
    await expect(bob.getByRole("button", { name: "Close gallery" })).toBeVisible();
    await expect(bob.getByRole("button", { name: "Subtitles", exact: true })).toHaveCount(0);

    // Deleted, they are gone from the player behind the dialog.
    await alice.getByRole("button", { name: "Previous", exact: true }).click();
    await holdAt(video, 10);
    await expect(subtitles).toContainText("Első sor");
    await alice.getByRole("button", { name: "Subtitles", exact: true }).click();
    alice.once("dialog", (confirm) => confirm.accept());
    await dialog.getByRole("button", { name: "Delete Hungarian subtitles" }).click();
    await expect(dialog.getByText("This video has no subtitles yet.")).toBeVisible();
    await expect(subtitles).toHaveCount(0);
  } finally {
    // Teardown through the API, also for a test that failed half-way.
    if (albumId) await alice.request.delete(`/api/albums/${albumId}`).catch(() => {});
    for (const { id } of await mediaIds(alice.request, prefix).catch(() => [])) {
      await alice.request.delete(`/api/media/${id}`).catch(() => {});
    }
    await aliceContext.close();
    await bobContext.close();
  }
});
