import { test, expect } from "@playwright/test";
import { authFile } from "./support";

test.use({ storageState: authFile("bob") });

test("a new user starts with an empty map, an empty library and no game rounds", async ({ page }) => {
  // The request that ran to its end. In development React mounts the page twice (StrictMode), and
  // the first mount's request is aborted, on a busy machine sometimes after its headers came: that
  // response has no body to read.
  const media = page.waitForEvent("requestfinished", (r) => new URL(r.url()).pathname === "/api/media");
  await page.goto("/");
  const response = (await (await media).response())!;
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual([]);
  await expect(page.locator(".leaflet-container")).toBeVisible();
  await expect(page.locator(".leaflet-marker-icon")).toHaveCount(0);

  // The Library's grid asks for its first page with tiles.
  const grid = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/media" && new URL(r.url()).searchParams.get("include") === "tile"
  );
  await page.getByRole("button", { name: "Library", exact: true }).click();
  expect((await grid).status()).toBe(200);
  await expect(page.getByText("No media yet. Upload some to get started.")).toBeVisible();
  await expect(page.getByRole("grid", { name: "Library" }).getByRole("gridcell")).toHaveCount(0);

  await page.getByRole("button", { name: "Game", exact: true }).click();
  await page.getByRole("button", { name: "Start Round" }).click();
  await expect(page.getByText("No geolocated media yet")).toBeVisible();
});
