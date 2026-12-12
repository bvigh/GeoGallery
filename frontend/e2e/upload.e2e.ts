import path from "node:path";
import { test, expect } from "@playwright/test";
import { E2E_DIR, authFile } from "./support";

test.use({ storageState: authFile("alice") });

test("an uploaded geotagged photo appears as a marker on the map, and as a tile in the Library", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await page
    .locator('input[type="file"][accept^="image/"]')
    .setInputFiles(path.join(E2E_DIR, "fixtures", "gps.jpg"));
  await page.getByRole("main").getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page.getByText("Uploaded 1 file, skipped 0, failed 0")).toBeVisible();

  await page.getByRole("button", { name: "Map", exact: true }).click();
  await expect(page.locator(".leaflet-marker-pane .leaflet-marker-icon")).toHaveCount(1);

  // The server makes the photo's tile after the upload has answered, within seconds; until then
  // the grid shows a placeholder.
  await expect
    .poll(
      async () => {
        const res = await page.request.get("/api/media?include=tile&limit=1");
        expect(res.status()).toBe(200);
        const [item] = (await res.json()) as { tile: { url: string } | null }[];
        return item?.tile?.url ?? null;
      },
      { timeout: 30_000, intervals: [500, 1000, 2000] }
    )
    .not.toBeNull();

  await page.getByRole("button", { name: "Library", exact: true }).click();
  await expect(page).toHaveURL(/\/library$/);
  const cell = page.getByRole("grid", { name: "Library" }).getByRole("gridcell");
  await expect(cell).toHaveCount(1);
  await expect(cell).toHaveAccessibleName(/^Photo, /);
  const tile = cell.locator("img");
  await expect(tile).toBeVisible();
  // Loaded and decoded: a WebP of at most 480 px on its short side.
  await expect
    .poll(() => tile.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  const size = await tile.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]);
  expect(Math.min(...size)).toBeLessThanOrEqual(480);

  // The cell opens the gallery on its item, in the URL; closing it shows that cell again.
  await cell.click();
  await expect(page.getByText("1 / 1")).toBeVisible();
  await expect(page).toHaveURL(/\/library\?item=[0-9a-f-]{36}$/);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Close gallery" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/library$/);
  await expect(cell).toBeFocused();
});
