import { defineConfig, devices } from "@playwright/test";
import { BACKEND_URL, BASE_URL, E2E_BACKEND_ENV } from "./support";

export default defineConfig({
  testDir: ".",
  fullyParallel: true,
  reporter: "list",
  webServer: [
    {
      command: "go build -o ./.e2e/server ./cmd/server && ../scripts/e2e-reset-db.sh && ./.e2e/server",
      cwd: "../../backend",
      url: `${BACKEND_URL}/api/health`,
      reuseExistingServer: false,
      timeout: 180_000,
      env: E2E_BACKEND_ENV,
    },
    {
      command: "npx vite --port 5174 --strictPort",
      cwd: "..",
      url: BASE_URL,
      reuseExistingServer: false,
      timeout: 180_000,
      env: { VITE_API_TARGET: BACKEND_URL },
    },
  ],
  use: {
    baseURL: BASE_URL,
    ...devices["Desktop Chrome"],
    trace: "retain-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /auth\.setup\.ts$/ },
    { name: "e2e", testMatch: /.*\.e2e\.ts$/, testIgnore: /(sharing|challenge|saved-slideshow|subtitles)\.e2e\.ts$/, dependencies: ["setup"] },
    // After every other spec, never beside them: it shares alice's gps.jpg with bob, whose
    // empty-library spec must not see it, and uploads the file the upload spec expects to be new.
    { name: "sharing", testMatch: /sharing\.e2e\.ts$/, dependencies: ["e2e"] },
    // After the sharing spec, never beside it: it puts five more photos into alice's library and
    // shares them with bob, and the sharing spec counts the markers on bob's map.
    { name: "challenge", testMatch: /challenge\.e2e\.ts$/, dependencies: ["sharing"] },
    // After the challenge spec, never beside the specs before it: it shares three of alice's photos
    // with bob, whose library the empty-library spec expects empty and whose map the sharing spec
    // counts.
    { name: "saved-slideshow", testMatch: /saved-slideshow\.e2e\.ts$/, dependencies: ["challenge"] },
    // After the saved slideshow spec, for the same reason: it shares two of alice's videos with bob.
    { name: "subtitles", testMatch: /subtitles\.e2e\.ts$/, dependencies: ["saved-slideshow"] },
  ],
});
