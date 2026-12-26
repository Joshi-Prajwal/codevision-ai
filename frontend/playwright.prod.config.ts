import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

// The e2e suite against a production build instead of the dev server: `npm run test:e2e:prod`. `next dev` compiles each route
// the first time it is asked for, which under a parallel suite can outlast a wait; a production build has nothing to compile, so
// a timeout here is a real slowness. Still mock mode (no API URL) and still its own port and build folder; NEXT_PUBLIC_E2E=1 is
// what lets the ?state=… flags work in a production build (src/services/api.ts), and scripts/live-bundle.mts proves a build with
// an API URL contains none of them even with it set. Two workers: what CI runs with.
const PORT = 3100;
process.env.PW_PROD = "1"; // e2e/security-headers.spec.ts: a production build allows no unsafe-eval
export default defineConfig({
  ...base,
  workers: 2,
  webServer: {
    command: `node scripts/copy-monaco.mjs && node node_modules/next/dist/bin/next build && node node_modules/next/dist/bin/next start --port ${PORT}`,
    env: { NEXT_PUBLIC_API_URL: "", NEXT_PUBLIC_E2E: "1", NEXT_DIST_DIR: ".next-e2e-prod", NEXT_TELEMETRY_DISABLED: "1" },
    url: `http://localhost:${PORT}/login`,
    reuseExistingServer: false,
    timeout: 900_000,
  },
});
