/** True when this build talks to the real API (NEXT_PUBLIC_API_URL set), false in mock mode. next.config.ts replaces it with
 * a literal at build time (compiler.define), so a live build leaves out every mock-only branch: mock mode never reaches it. */
declare const LIVE: boolean;
