import type { FullConfig } from "@playwright/test";

// `next dev` compiles a route the first time it is asked for. Under a parallel suite on a cold cache (always so in CI) that
// first compile can take longer than an assertion waits: a client-side navigation then sits on its server request while the
// test already expects the new URL (shortcuts-editor.spec.ts: "Change shortcuts" stayed on /workspace while /settings
// compiled). Ask for every route once, one after another, before any test starts, so tests only ever meet compiled routes.
const ROUTES = [
  "/login",
  "/auth/callback",
  "/onboarding",
  "/home",
  "/workspace",
  "/workspace/fix/f_bill_sqli",
  "/repo/repo_docs",
  "/security",
  "/security/repo_docs",
  "/reports/repo_docs",
  "/history",
  "/settings",
  "/legal/privacy",
  "/legal/terms",
  "/legal/security",
  "/legal/acceptable-use",
  "/this/does/not-exist",
];

export default async function globalSetup(config: FullConfig) {
  const base = config.projects[0].use.baseURL!;
  const get = (url: string) => fetch(new URL(url, base), { signal: AbortSignal.timeout(180_000) });
  const seen = new Set<string>();
  for (const route of ROUTES) {
    // The status does not matter (the 404 route answers 404): the compile happens before the answer. The page's own
    // scripts are asked for too, so its client code is compiled as well, not only its server part.
    const html = await (await get(route)).text();
    for (const [, src] of html.matchAll(/<script[^>]+src="([^"]+)"/g)) {
      if (seen.has(src)) continue;
      seen.add(src);
      await (await get(src)).arrayBuffer();
    }
  }
}
