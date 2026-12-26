import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn } from "./fixtures";

const card = (page: Page) => page.getByRole("group", { name: "GitHub connection" });

// Settings → Connections never says Connected for a token GitHub rejects (live: GET /github/status; mock: ?state=github-revoked).

test("a working GitHub connection says Connected", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=connections");
  await expect(page.getByRole("heading", { level: 2, name: "Connections" })).toBeVisible();
  await expect(card(page).getByText("Connected", { exact: true })).toBeVisible();
  await expect(card(page).getByText("Reconnect needed")).toHaveCount(0);
});

test("a rejected token says Reconnect needed, with the button, and never Connected", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=connections&state=github-revoked");
  await expect(card(page).getByText("Reconnect needed")).toBeVisible();
  await expect(card(page).getByText("Connected", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "GitHub rejected the access token" })).toBeVisible();
  const reconnect = page.getByRole("button", { name: "Reconnect GitHub" });
  await expect(reconnect).toBeVisible();
  await reconnect.focus();
  await expect(reconnect).toBeFocused();
});

test("sign-in methods: Disconnect never removes the last way to sign in, and Connect adds one back", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=connections");
  const list = page.getByRole("list", { name: "Sign-in methods" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await list.getByRole("button", { name: "Disconnect Google" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  // GitHub is now the only way in: no Disconnect is offered for it.
  await expect(list.getByText("Only way to sign in")).toBeVisible();
  await expect(list.getByRole("button", { name: /Disconnect/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Connect Google" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
});
