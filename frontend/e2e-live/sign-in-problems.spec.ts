import { test, expect, type Page, type Route } from "@playwright/test";

// What the sign-in page says when the first call after sign-in (GET /auth/me) goes wrong: the message follows the cause, never "GitHub"
// for a server that is down or failing. The live build runs against an API answered here, at the network layer only.

const API = "https://api.example.invalid";
const ORIGIN = "http://localhost:3210";
const CORS = {
  "access-control-allow-origin": ORIGIN,
  "access-control-allow-credentials": "true",
  "access-control-expose-headers": "x-request-id",
  "access-control-allow-headers": "content-type, x-confirm-delete",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
};

/** /auth/me answers as `me` says; every other call of the API is a plain 404. */
async function meAnswers(page: Page, me: (route: Route) => Promise<void>) {
  await page.route(`${API}/**`, async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    if (new URL(route.request().url()).pathname === "/auth/me") return me(route);
    return route.fulfill({ status: 404, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify({ detail: "Not Found" }) });
  });
}

// The page's own message (Next adds a route announcer with the same role).
const alertOf = (page: Page) => page.locator("main").getByRole("alert");

test("a server that answers 503 while the schema is out of date: the server-problem message, with the reference", async ({ page }) => {
  await meAnswers(page, (route) =>
    route.fulfill({
      status: 503,
      headers: { ...CORS, "content-type": "application/json", "x-request-id": "req-7f3a21" },
      body: JSON.stringify({ code: "schema_out_of_date", detail: "The server's database needs updating. Ask the developer to run the update.", requestId: "req-7f3a21" }),
    }),
  );
  await page.goto("/auth/callback?provider=github");
  await expect(page).toHaveURL(/\/login\?/);
  await expect(alertOf(page)).toHaveText("The CodeVision server has a problem. Try again in a minute. (reference: req-7f3a21)");
  await expect(alertOf(page)).not.toContainText("GitHub");
  expect(await page.evaluate(() => document.body.innerText)).not.toMatch(/schema|database|alembic|column/i);
});

test("any 5xx counts, and the reference can come from the body when the header is not readable", async ({ page }) => {
  await meAnswers(page, (route) =>
    route.fulfill({ status: 500, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify({ code: "database_error", detail: "Something went wrong on our side. Try again.", requestId: "abc123" }) }),
  );
  await page.goto("/auth/callback?provider=google");
  await expect(alertOf(page)).toHaveText("The CodeVision server has a problem. Try again in a minute. (reference: abc123)");
  await expect(page.getByRole("radio", { name: "Google" })).toHaveAttribute("aria-checked", "true"); // the provider that was being used
});

test("a server that cannot be reached: the unreachable message", async ({ page }) => {
  await meAnswers(page, (route) => route.abort("connectionrefused"));
  await page.goto("/auth/callback?provider=github");
  await expect(alertOf(page)).toHaveText("Can't reach the CodeVision server. Check that it is running.");
  await expect(alertOf(page)).not.toContainText("GitHub");
});

test("a sign-in that really failed (no session after the hand-off, or the server's callback redirect) keeps the GitHub message", async ({ page }) => {
  await meAnswers(page, (route) => route.fulfill({ status: 401, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify({ detail: "Not signed in" }) }));
  await page.goto("/auth/callback?provider=github");
  await expect(alertOf(page)).toHaveText("Couldn't connect to GitHub. Please try again.");
  await page.goto("/login?error=github");
  await expect(alertOf(page)).toHaveText("Couldn't connect to GitHub. Please try again.");
});

test("the page offers a way back, and a made-up reference is not shown", async ({ page }) => {
  await meAnswers(page, (route) => route.abort("connectionrefused"));
  await page.goto("/login?problem=server&ref=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
  await expect(alertOf(page)).toHaveText("The CodeVision server has a problem. Try again in a minute.");
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Dismiss error" })).toBeVisible();
});
