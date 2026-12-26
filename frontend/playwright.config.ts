import { defineConfig } from "@playwright/test";

// End-to-end suite: `npm run test:e2e`. Runs against its OWN dev server (port 3100, mock mode, own
// build folder), never the one you develop against on port 3000: that one may be wired to the real
// API, and a test must never be able to reach real data. The mock state flags (?state=…) are
// development-only. Uses the locally installed Chrome, so no browser download is needed (set
// PW_CHANNEL=chromium to use Playwright's own build).
const PORT = 3100;
export default defineConfig({
  testDir: "./e2e",
  globalSetup: "./e2e/global-setup.ts",
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: process.env.PW_CHANNEL ?? "chrome",
    viewport: { width: 1440, height: 900 },
    // The theme follows the OS by default: the suite runs with a dark OS appearance (as it ran before that default), and
    // the theme tests set light or dark themselves.
    colorScheme: "dark",
    trace: "retain-on-failure",
    actionTimeout: 15_000,
    navigationTimeout: 60_000,
  },
  webServer: {
    command: `npm run dev -- --port ${PORT}`,
    // The suite runs on mock data: force mock auth even if .env.local sets the API URL.
    env: { NEXT_PUBLIC_API_URL: "", NEXT_DIST_DIR: ".next-e2e" },
    url: `http://localhost:${PORT}/login`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
