import { expect, test } from "@playwright/test";

// The headers the app sends, on a page and on a static file. The other specs prove the app still works under this policy: any script,
// style or worker it blocked would be a console error, and every spec fails on those.
const prod = process.env.PW_PROD === "1";

test("a page carries the Content-Security-Policy with a fresh nonce", async ({ request }) => {
  const first = await request.get("/login");
  const second = await request.get("/login");
  const csp = first.headers()["content-security-policy"];
  expect(csp).toContain("'strict-dynamic'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp.match(/'nonce-([^']+)'/)?.[1]).not.toEqual(second.headers()["content-security-policy"].match(/'nonce-([^']+)'/)?.[1]);
  const script = csp.split(";").find((d) => d.trim().startsWith("script-src")) ?? "";
  expect(script).not.toContain("'unsafe-inline'");
  if (prod) expect(script).not.toContain("'unsafe-eval'");
});

test("every response carries the other security headers and no framework banner", async ({ request }) => {
  for (const path of ["/login", "/icon.svg", "/this/does/not-exist"]) {
    const headers = (await request.get(path)).headers();
    expect(headers["x-content-type-options"], path).toBe("nosniff");
    expect(headers["x-frame-options"], path).toBe("DENY");
    expect(headers["referrer-policy"], path).toBe("strict-origin-when-cross-origin");
    expect(headers["permissions-policy"], path).toContain("camera=()");
    expect(headers["cross-origin-opener-policy"], path).toBe("same-origin");
    expect(headers["x-powered-by"], path).toBeUndefined();
  }
});

test("the image optimizer is closed", async ({ request }) => {
  const r = await request.get("/_next/image?url=%2Ficon.svg&w=64&q=75");
  expect(r.status()).toBeGreaterThanOrEqual(400);
});

test("a page can't be framed: the policy holds in a real browser", async ({ page }) => {
  await page.goto("/login");
  const blocked = await page.evaluate(async () => {
    const frame = document.createElement("iframe");
    frame.src = "/login";
    document.body.append(frame);
    await new Promise((done) => setTimeout(done, 400));
    try {
      return frame.contentDocument === null || frame.contentDocument.body === null || frame.contentDocument.body.innerText.length === 0;
    } catch {
      return true;
    }
  });
  expect(blocked).toBe(true);
});
