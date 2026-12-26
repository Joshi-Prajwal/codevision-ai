import { defineConfig } from "@playwright/test";

// The live-mode harness: `npm run test:e2e:live`. Serves the live build that scripts/live-bundle.mts made (an API URL that
// goes nowhere: https://api.example.invalid) and answers that API inside the browser (e2e-live/), so live screens render
// without any server or real data. Proves on rendered pages what the bundle check proves on the files: no mock mode.
const PORT = 3210;
export default defineConfig({
  testDir: "./e2e-live",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 2,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: process.env.PW_CHANNEL ?? "chrome",
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `node node_modules/next/dist/bin/next start --port ${PORT}`,
    env: { NEXT_DIST_DIR: ".next-live-check" },
    url: `http://localhost:${PORT}/login`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
