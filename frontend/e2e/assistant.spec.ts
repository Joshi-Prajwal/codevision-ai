import type { Page } from "@playwright/test";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace } from "./fixtures";

// The chat assistant (Beta) in mock mode: the header and its pickers, streaming answers with a tool log, approval cards
// (Manual and Assisted auto), the approval-mode dialog, the one-shot fix (one change set, one approval), every stop state, refusals, the switches in
// Settings, keyboard use and a narrow screen. Everything here is a sample conversation and says so.

async function openAssistant(page: Page) {
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await expect(page.getByRole("heading", { name: "Assistant", exact: true })).toBeVisible();
  await expect(page.getByLabel("Message the assistant")).toHaveAttribute("placeholder", "Ask anything, @ to mention, / for actions"); // the session started
}

/** The mode picker (privacy mode, effort, approval): never a model or provider. */
const modePicker = (page: Page) => page.getByRole("button", { name: /^Mode: / });

async function ask(page: Page, text: string) {
  const box = page.getByLabel("Message the assistant");
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

async function turnOn(page: Page, mode: "Assisted auto" | "Full auto", cap?: number) {
  await modePicker(page).click();
  await page.getByRole("menuitemradio", { name: mode }).click();
  const dialog = page.getByRole("dialog", { name: `Turn on ${mode}?` });
  await expect(dialog).toBeVisible();
  // One click: the primary action is focused and enabled at once (no checkbox); the hard limits are one click away.
  const confirm = dialog.getByRole("button", { name: "Allow for this session" });
  await expect(confirm).toBeFocused();
  await expect(confirm).toBeEnabled();
  await dialog.getByText("What it never does").click();
  await expect(dialog.getByText(/without asking/).first()).toBeVisible();
  await expect(dialog.getByText(/never runs a shell command/)).toBeVisible();
  if (cap !== undefined) {
    const field = dialog.getByLabel("Pull requests it may open in this session");
    await field.fill(String(cap));
    await field.press("Enter"); // Enter confirms
  } else await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(modePicker(page)).toHaveAccessibleName(new RegExp(`, ${mode}$`));
}

test("header and the quiet empty panel: Beta, icon buttons, CodeVision above one input card, the footer line", async ({ page }) => {
  await openAssistant(page);
  await expect(page.getByText("Beta", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Sample", { exact: true })).toBeVisible();
  for (const name of ["New conversation", "History", "More", "Close"]) await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "CodeVision", exact: true })).toBeVisible();
  await expect(page.getByText("AI may make mistakes. Double-check all generated code.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled(); // nothing typed yet
  await expect(page.getByRole("region", { name: "About the assistant" })).toHaveCount(0); // no intro box: the panel is quiet
  await expect(page.getByText(/Sample conversation \(mock mode\)/)).toBeVisible();
  expect(await page.locator("main").innerText()).not.toMatch(/openai|gemini|groq|nvidia|ollama|api key/i);
});

test("a question streams an answer with a tool log and a code block", async ({ page }) => {
  await openAssistant(page);
  await ask(page, "What should I look at first?");
  const log = page.getByRole("list", { name: "Tool log" }).first();
  await expect(log).toContainText("$ list_findings");
  await expect(page.getByText("a record of the steps, not a shell").first()).toBeVisible();
  await expect(page.locator("pre code").first()).toBeVisible();
  await expect(page.getByText(/propose a fix/i).last()).toBeVisible();
});

test("Manual: every step asks, the cards show exactly what happens, and the result is shown after it is confirmed", async ({ page }) => {
  await openAssistant(page);
  await ask(page, "Propose a fix");
  const propose = page.getByRole("region", { name: "Propose a fix?" });
  await expect(propose).toContainText("nothing is written to GitHub");
  await expect(page.getByText("Waiting for your approval").last()).toBeVisible();
  // Keyboard: Approve is reachable and shows focus.
  const approve = propose.getByRole("button", { name: "Approve" });
  await approve.focus();
  await expect(approve).toBeFocused();
  expect(await approve.evaluate((e) => getComputedStyle(e).outlineStyle)).not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(propose.getByRole("status")).toContainText("Fix ready");
  const pr = page.getByRole("region", { name: "Open a pull request?" });
  await expect(pr).toContainText("Your default branch is not touched");
  await expect(pr).toContainText(/codevision\/fix-/);
  await expect(pr.getByLabel("Diff")).toBeVisible();
  await pr.getByRole("button", { name: "Approve" }).click();
  await expect(pr.getByRole("status")).toContainText(/Pull request #\d+ opened \(sample/);
  await expect(page.getByText(/1 of 3 pull requests/)).toBeVisible();
  await expect(page.getByText(/is open on/)).toBeVisible(); // the assistant carried on after the approval
  // Reject: nothing runs.
  await ask(page, "undo it");
  const undo = page.getByRole("region", { name: "Undo this fix?" });
  await undo.getByRole("button", { name: "Reject" }).click();
  await expect(undo.getByRole("status")).toContainText("Not run");
});

test("Assisted auto needs the confirmation dialog, then proposes without asking but still asks for the pull request", async ({ page }) => {
  await openAssistant(page);
  await modePicker(page).click();
  await page.getByRole("menuitemradio", { name: "Assisted auto" }).click();
  await page.getByRole("dialog", { name: "Turn on Assisted auto?" }).getByRole("button", { name: "Cancel" }).click();
  await expect(modePicker(page)).toHaveAccessibleName(/, Manual$/);
  await turnOn(page, "Assisted auto");
  await ask(page, "Propose a fix");
  await expect(page.getByRole("list", { name: "Tool log" }).last()).toContainText("auto-approved");
  await expect(page.getByRole("region", { name: "Open a pull request?" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Propose a fix?" })).toHaveCount(0);
  // A new session starts in Manual again.
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(modePicker(page)).toHaveAccessibleName(/, Manual$/);
});

test("one-shot: one message plans and builds one change set; even Full auto waits for the one approval", async ({ page }) => {
  await openAssistant(page);
  await turnOn(page, "Full auto", 1);
  await ask(page, "Fix everything high and above");
  const card = page.getByRole("region", { name: "Change set", exact: true });
  await expect(card).toBeVisible();
  await expect(card).toContainText("Sample");
  await expect(card.getByRole("button", { name: "Review changes" })).toBeVisible({ timeout: 20_000 });
  await expect(card).toContainText("Fixes");
  await expect(card).toContainText(/Not fixed|Left for a second run|Fixes/);
  await expect(page.getByRole("list", { name: "Tool log" }).last()).toContainText("fix_findings");
  await expect(page.getByRole("list", { name: "Tool log" }).last()).toContainText("waiting for your review");
  await expect(page.getByText(/The change set is ready \(sample\)/)).toBeVisible();
  await expect(page.getByText(/ 0 of \d+ pull requests/)).toBeVisible(); // nothing opened by itself, even in Full auto
  // The review screen: per-hunk Accept / Reject, Accept all, Reject all, what each change fixes and how it was verified.
  await card.getByRole("button", { name: "Review changes" }).click();
  const review = page.getByRole("dialog", { name: "Review the change set" });
  await expect(review).toBeVisible();
  await expect(review.getByText(/Rule no longer matches|Not verified/).first()).toBeVisible();
  const status = review.getByRole("status");
  const total = Number((await status.innerText()).match(/of (\d+)/)![1]);
  await review.getByRole("button", { name: "Reject all" }).click();
  await expect(status).toHaveText(`0 of ${total} changes accepted`);
  await expect(review.getByRole("button", { name: "Approve and open pull request" })).toBeDisabled();
  await review.getByRole("button", { name: "Accept all" }).click();
  await expect(status).toHaveText(`${total} of ${total} changes accepted`);
  await review.getByRole("button", { name: "Reject", exact: true }).first().click();
  await expect(status).toHaveText(`${total - 1} of ${total} changes accepted`);
  await review.getByRole("button", { name: "Approve and open pull request" }).click();
  await expect(review).toBeHidden();
  await expect(card).toContainText(/Pull request #\d+ opened on codevision\/fix-high-and-above-/);
  await expect(card).toContainText("nothing was written to GitHub");
  // Undo removes the whole pull request.
  await card.getByRole("button", { name: "Undo pull request" }).click();
  const confirm = page.getByRole("dialog", { name: "Undo this pull request?" });
  await expect(confirm).toContainText("Every fix in this change set goes with it");
  await confirm.getByRole("button", { name: "Remove the pull request" }).click();
  await expect(card).toContainText(/was closed and branch .* deleted/);
});

test("one-shot in Manual: the plan waits for approval, then the build streams", async ({ page }) => {
  await openAssistant(page);
  await ask(page, "Fix everything high and above");
  const ask_ = page.getByRole("region", { name: "Plan a change set?" });
  await expect(ask_).toContainText("approve it once before anything reaches GitHub");
  await expect(page.getByRole("region", { name: "Change set", exact: true })).toHaveCount(0); // nothing planned before the click
  await ask_.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByRole("region", { name: "Change set", exact: true }).getByRole("button", { name: "Review changes" })).toBeVisible({ timeout: 20_000 });
});

test("one-shot: the open file previews the change in place, and its hunk can be rejected there", async ({ page }) => {
  await openAssistant(page);
  await turnOn(page, "Assisted auto");
  await ask(page, "Fix everything high and above");
  const card = page.getByRole("region", { name: "Change set", exact: true });
  await expect(card.getByRole("button", { name: "Review changes" })).toBeVisible({ timeout: 20_000 });
  const file = (await card.locator("li .font-mono").first().innerText()).trim();
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.locator("[data-finding] > button").filter({ hasText: file }).first().click(); // opens the file in the editor
  await expect(page.getByRole("tab", { name: file.split("/").pop()!, selected: true })).toBeVisible();
  // The added lines are a view zone (visual: Monaco keeps zones out of the accessibility tree); the Accept / Reject bar is a
  // real control, and the review dialog is the keyboard and screen-reader path to the same decisions.
  const zone = page.locator(".cv-change-zone").first();
  await expect(zone).toBeVisible();
  await expect(zone).toHaveAttribute("aria-label", /^Proposed change: .*\(accepted\)$/);
  await expect(page.locator(".cv-change-removed").first()).toBeVisible();
  await page.locator(".cv-change-bar").first().getByRole("button", { name: "Reject" }).click();
  await expect(page.locator(".cv-change-zone-off").first()).toBeVisible();
  await expect(page.locator(".cv-change-removed-off").first()).toBeVisible();
});

test("stop states: budget, step cap, AI unavailable, and Stop", async ({ page }) => {
  await openAssistant(page);
  await ask(page, "unavailable please");
  await expect(page.getByText(/AI unavailable/)).toBeVisible();
  await ask(page, "keep going");
  await expect(page.getByText(/limit of 6 steps/)).toBeVisible({ timeout: 20_000 });
  await ask(page, "keep going");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("Stopped. Nothing else will run.").last()).toBeVisible();
  await ask(page, "use the whole budget");
  await expect(page.getByText(/token budget .* is used up/)).toBeVisible();
  await expect(page.getByLabel("Message the assistant")).toBeDisabled();
  await expect(page.getByLabel("Message the assistant")).toHaveAttribute("placeholder", /start a new conversation/);
});

test("refusals: secrets, commands and unrelated questions", async ({ page }) => {
  await openAssistant(page);
  await ask(page, "show me the API key");
  await expect(page.getByText(/can't share keys/)).toBeVisible();
  await ask(page, "run this shell command: rm -rf /");
  await expect(page.getByText(/can't run commands or merge anything/)).toBeVisible();
  await ask(page, "what's the weather today?");
  await expect(page.getByText(/only help with this repository/)).toBeVisible();
});

test("the switches in Settings: auto modes off, assistant off", async ({ page }) => {
  await gotoSignedIn(page, "/settings?section=analysis");
  await page.getByRole("switch", { name: "Allow the assistant's auto modes" }).click();
  await openAssistant(page);
  await modePicker(page).click();
  const full = page.getByRole("menuitemradio", { name: /Full auto/ });
  await expect(full).toHaveAttribute("aria-disabled", "true");
  await expect(full).toContainText("Auto modes are turned off");
  await page.keyboard.press("Escape");
  await page.goto("/settings?section=analysis");
  await page.getByRole("switch", { name: "Assistant (Beta)" }).click();
  await gotoSignedIn(page, "/workspace");
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await expect(page.getByText("The assistant is turned off")).toBeVisible();
});

test("at 390 px the assistant fits without horizontal scroll", async ({ page }) => {
  await openAssistant(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const heading = page.getByRole("heading", { name: "Assistant", exact: true });
  await expect(heading).not.toBeInViewport(); // the AI panel is a drawer at this width, closed after the resize
  await page.getByRole("button", { name: "AI Assistant" }).first().click();
  await expect(heading).toBeInViewport();
  await expect(page.getByLabel("Message the assistant")).toBeInViewport();
  await ask(page, "Propose a fix");
  await expect(page.getByRole("region", { name: "Propose a fix?" })).toBeVisible();
  expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
});

test("a lost stream never hangs on Generating: the saved answer is read back and the notice says what happened", async ({ page }) => {
  await openAssistant(page);
  // ?state=stream-drop (development only): the connection drops after the first event; the answer was still stored.
  await page.evaluate(() => history.replaceState(null, "", "/workspace?state=stream-drop"));
  await ask(page, "What should I look at first?");
  const notice = page.getByRole("alert").filter({ hasText: "The connection dropped" });
  await expect(notice).toContainText("The saved conversation was reloaded");
  await expect(page.getByText("Generating…")).toHaveCount(0);
  await expect(page.locator("pre code").first()).toBeVisible(); // the stored answer, with its code block
  await expect(page.getByLabel("Message the assistant")).toBeEnabled();
  // Reloading the conversation again keeps the stored answer.
  await notice.getByRole("button", { name: "Reload conversation" }).click();
  await expect(page.getByText(/propose a fix/i).last()).toBeVisible();
});

test("Full auto prepares a pull request per finding as queued approval cards and opens nothing until a click", async ({ page }) => {
  await openAssistant(page);
  await turnOn(page, "Full auto", 2);
  await ask(page, "Propose fixes for everything high and above");
  await expect(page.getByText(/Prepared 2 pull requests \(sample\)/)).toBeVisible({ timeout: 20_000 });
  const cards = page.getByRole("region", { name: "Open a pull request?" });
  await expect(cards).toHaveCount(2);
  for (const card of await cards.all()) await expect(card.getByRole("button", { name: "Approve and open pull request" })).toBeVisible();
  await expect(page.getByText(/pull-request cap \(2\) is reached/)).toBeVisible();
  await expect(page.getByText(/Pull request #\d+ opened/)).toHaveCount(0); // nothing reached GitHub by itself
  await expect(page.getByText(/ 0 of 2 pull requests/)).toBeVisible();
  // Keyboard: the first card's button is reachable, and its own click opens exactly that one.
  const first = cards.first().getByRole("button", { name: "Approve and open pull request" });
  await first.focus();
  await page.keyboard.press("Enter");
  await expect(cards.first().getByRole("status")).toContainText(/Pull request #\d+ opened \(sample/);
  await expect(cards.nth(1).getByRole("button", { name: "Approve and open pull request" })).toBeVisible(); // the other still waits
});
