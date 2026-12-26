import type { NextConfig } from "next";

// A build with an API URL is live: mock mode (the mock service layer and its fixtures, for development and the e2e suite)
// is left out of it. LIVE becomes a literal, so every mock-only branch is dropped, and @/mocks resolves to an empty module.
const live = Boolean(process.env.NEXT_PUBLIC_API_URL);
const https = (process.env.NEXT_PUBLIC_API_URL ?? "").startsWith("https://");

// On every path, static files included. The Content-Security-Policy needs a nonce per page, so src/proxy.ts sets that one.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // The microphone is the assistant's dictation, for this origin only.
  { key: "Permissions-Policy", value: "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(self), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "Cross-Origin-Resource-Policy", value: "same-site" },
  { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
  ...(https ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }] : []),
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  // No image goes through the optimizer: the app uses plain <img> and its own SVG icon, so the endpoint stays closed.
  images: { unoptimized: true, dangerouslyAllowSVG: false, remotePatterns: [] },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  compiler: { define: { LIVE: live } },
  turbopack: live ? { resolveAlias: { "@/mocks": "./src/mocks/none.ts" } } : {},
  // The e2e suite runs its own dev server (mock mode, port 3100) beside the live one, so it needs its own build folder.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // The dev badge sits over the activity rail's Settings link (bottom-left); every corner of
  // the app shell is interactive. Compile/runtime errors still surface.
  devIndicators: false,
  // Browsers still probe /favicon.ico; serve the app's SVG icon (src/app/icon.svg) instead of a 404.
  async rewrites() {
    return [{ source: "/favicon.ico", destination: "/icon.svg" }];
  },
};

export default nextConfig;
