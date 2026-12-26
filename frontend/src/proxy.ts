import { NextResponse, type NextRequest } from "next/server";

// The Content-Security-Policy, a fresh nonce for every page. This only sets headers: nothing here decides who may see what, and
// every API route checks the session itself, so a bypass of this file costs a header, never access.
//
// What the policy had to allow, and why (docs/security/audit-report.md):
//   style-src 'unsafe-inline'   React's style attributes, and the <style> elements the code editor creates at runtime
//   worker-src blob:            the code editor starts its language workers from blobs
//   img-src data: and avatars   the feedback screenshots an admin opens are data: URLs; profile pictures come from GitHub and Google
//   font-src data:              the code editor's icon font
// 'unsafe-eval' is never allowed in a production build (React's dev tools need it under `next dev`).
export function contentSecurityPolicy(nonce: string, dev: boolean, api: string): string {
  const live = api.replace(/\/$/, "");
  const socket = live.replace(/^http/, "ws");
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://avatars.githubusercontent.com https://lh3.googleusercontent.com",
    "font-src 'self' data:",
    `connect-src 'self'${live ? ` ${live} ${socket}` : ""}${dev ? " ws:" : ""}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(live.startsWith("https://") ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development", process.env.NEXT_PUBLIC_API_URL ?? "");
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy); // Next.js reads the nonce for its own scripts from this request header
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!_next/static|_next/image|monaco|favicon.ico|icon.svg).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
