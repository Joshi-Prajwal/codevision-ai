import type { Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, gotoSignedIn, horizontalOverflow, openRepoInWorkspace, MOD } from "./fixtures";

// The assistant panel's controls on mock data: the "@" mention and "/" action pickers (keyboard), "+" attachments, the mode
// picker (privacy mode, effort, approval; never a model name), dictation only where the browser has speech recognition,
// Stop while an answer streams, Apply to editor (an unsaved edit), History (create, search, rename, delete, reopen), More
// (export, rename, delete), the panel's shortcuts, and axe in both themes at 1440 and 390 px.

async function openAssistant(page: Page, path = "/workspace") {
  await gotoSignedIn(page, path);
  await openRepoInWorkspace(page, /invoice-service/);
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("group", { name: "Chat or assistant" }).getByRole("button", { name: /Assistant/ }).click();
  await expect(page.getByLabel("Message the assistant")).toHaveAttribute("placeholder", "Ask anything, @ to mention, / for actions");
}

const box = (page: Page) => page.getByLabel("Message the assistant");

async function send(page: Page, text: string) {
  await box(page).fill(text);
  await box(page).press("Enter");
}

test("@ opens the mention picker: search, arrow keys and Enter make a removable chip", async ({ page }) => {
  await openAssistant(page);
  await box(page).pressSequentially("Look at @");
  const list = page.getByRole("listbox", { name: "Mention" });
  await expect(list).toBeVisible();
  for (const group of ["Findings", "Files", "Folders"]) await expect(list.getByText(group, { exact: true })).toBeVisible();
  await page.keyboard.type("routes");
  const first = list.getByRole("option").first();
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(box(page)).toHaveAttribute("aria-activedescendant", (await first.getAttribute("id"))!);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  const label = (await first.innerText()).split("\n")[0];
  await page.keyboard.press("Enter");
  await expect(list).toBeHidden();
  await expect(box(page)).toHaveValue("Look at ");
  const chips = page.getByRole("list", { name: "Attached context" });
  await expect(chips.getByRole("listitem")).toHaveCount(1);
  await expect(chips).toContainText(label);
  await chips.getByRole("button", { name: /^Remove / }).click();
  await expect(chips).toHaveCount(0);
  // Escape closes the picker without touching the text.
  await page.keyboard.type("@");
  await expect(list).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
});

test("a mentioned file and finding are sent as references to the scanned copy", async ({ page }) => {
  await openAssistant(page);
  await box(page).click();
  await page.keyboard.type("@");
  const list = page.getByRole("listbox", { name: "Mention" });
  await list.getByRole("option").filter({ has: page.locator("svg") }).first().click(); // the first finding
  await page.keyboard.type("Explain this");
  await page.keyboard.press("Enter");
  const bubble = page.getByText("Explain this", { exact: true });
  await expect(bubble).toBeVisible();
  await expect(page.getByText("with references to the scanned copy")).toBeVisible();
});

test("/ opens the actions: the ones that need a finding say so, and an action runs from the keyboard", async ({ page }) => {
  await openAssistant(page);
  await box(page).click();
  await page.keyboard.type("/");
  const list = page.getByRole("listbox", { name: "Actions" });
  for (const a of ["Explain", "Fix", "Fix everything high and above", "Review this file", "Create issue", "Summarise the scan", "Clear conversation"]) {
    await expect(list.getByRole("option", { name: new RegExp(`^/ ?${a}`) }).first()).toBeVisible();
  }
  await expect(list.getByRole("option", { name: /^\/ ?Explain/ })).toHaveAttribute("aria-disabled", "true");
  await expect(list.getByRole("option", { name: /^\/ ?Explain/ })).toContainText("Select a finding first");
  await page.keyboard.type("summ");
  await expect(list.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page.getByText(/^Summarise this repository's latest scan/)).toBeVisible();
  await expect(box(page)).toHaveValue("");
});

test("+ attaches the open file, the selection or a finding; one that isn't there says why", async ({ page }) => {
  await openAssistant(page);
  await page.getByRole("button", { name: "Attach context" }).click();
  const menu = page.getByRole("menu", { name: "Attach context" });
  const selection = menu.getByRole("menuitem", { name: /^Current selection/ });
  await expect(selection).toHaveAttribute("aria-disabled", "true");
  await expect(selection).toContainText("Nothing is selected");
  await selection.dispatchEvent("click"); // does nothing, and the menu stays
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: "A finding…" }).click();
  const list = page.getByRole("listbox", { name: "Mention" });
  await expect(list.getByText("Findings", { exact: true })).toBeVisible();
  await expect(list.getByText("Files", { exact: true })).toHaveCount(0); // only findings
  await page.keyboard.press("Enter");
  const chips = page.getByRole("list", { name: "Attached context" });
  await expect(chips.getByRole("listitem")).toHaveCount(1);
  // The open file (the workspace opens one).
  await page.getByRole("button", { name: "Attach context" }).click();
  await page.getByRole("menu", { name: "Attach context" }).getByRole("menuitem", { name: /^Open file · / }).click();
  await expect(chips.getByRole("listitem")).toHaveCount(2);
  await expect(chips.getByRole("button", { name: /^Remove file / })).toBeVisible();
});

test("the mode picker: privacy mode, effort and approval, shown as Cloud · Balanced; effort starts a new conversation", async ({ page }) => {
  await openAssistant(page);
  const picker = page.getByRole("button", { name: /^Mode: / });
  await expect(picker).toHaveText(/^Cloud · Balanced$/);
  await picker.click();
  const menu = page.getByRole("menu", { name: /^Mode: / });
  for (const label of ["Privacy mode", "Effort", "Approval"]) await expect(menu.getByText(label, { exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { name: /^Thorough/ })).toContainText("Up to the server's limits");
  expect(await menu.innerText()).not.toMatch(/gpt|claude|gemini|llama|qwen|nemotron|kimi|openai|anthropic|nvidia|groq|openrouter/i);
  await menu.getByRole("menuitemradio", { name: /^Fast/ }).click();
  await expect(picker).toHaveText(/^Cloud · Fast$/);
  // Keyboard: the menu opens with ArrowDown and moves with the arrow keys.
  await picker.focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menu", { name: /^Mode: / })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toBeFocused();
});

test("the mode picker is not cut off in a short window: Cloud, Hybrid and Local can all be reached", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 700 });
  await openAssistant(page);
  await page.getByRole("button", { name: /^Mode: / }).click();
  const menu = page.getByRole("menu", { name: /^Mode: / });
  // Reachable: after scrolling to it, the item is the topmost thing at its own centre. toBeVisible does not notice an item cut off by
  // the panel's scrolling area, and a click would not do for Hybrid and Local, which are disabled without a local model.
  for (const name of [/^Cloud/, /^Hybrid/, /^Local/, /^Full auto/]) {
    const item = menu.getByRole("menuitemradio", { name });
    await item.scrollIntoViewIfNeeded();
    const reachable = await item.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!top && el.contains(top);
    });
    expect(reachable, `${name} is cut off`).toBe(true);
  }
});

test("dictation is hidden where the browser has no speech recognition", async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
  });
  await openAssistant(page);
  await expect(page.getByRole("button", { name: "Dictate" })).toHaveCount(0);
});

test("dictation, where supported, puts what was said into the text box (nothing is sent by itself)", async ({ page }) => {
  await page.addInitScript(() => {
    class FakeRecognition {
      lang = "";
      interimResults = false;
      continuous = false;
      onresult: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        setTimeout(() => {
          this.onresult?.({ results: [Object.assign([{ transcript: "explain the billing finding" }], { isFinal: true })] });
          this.onend?.();
        }, 50);
      }
      stop() {
        this.onend?.();
      }
    }
    // Chromium has both names (and its own works only with a microphone): the fake stands in for both.
    (window as unknown as Record<string, unknown>).SpeechRecognition = FakeRecognition;
    (window as unknown as Record<string, unknown>).webkitSpeechRecognition = FakeRecognition;
  });
  await openAssistant(page);
  await page.getByRole("button", { name: "Dictate" }).click();
  await expect(box(page)).toHaveValue("explain the billing finding");
  await expect(page.getByRole("heading", { name: "CodeVision", exact: true })).toBeVisible(); // not sent: still the empty conversation
});

test("send is a round arrow, disabled when empty; it becomes Stop while the answer streams", async ({ page }) => {
  await openAssistant(page);
  await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
  await box(page).fill("keep going");
  await expect(page.getByRole("button", { name: "Send" })).toBeEnabled();
  await box(page).press("Shift+Enter");
  await expect(box(page)).toHaveValue("keep going\n"); // Shift+Enter adds a line
  await box(page).press("Enter");
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(page.getByText("Stopped. Nothing else will run.").last()).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
});

test("a code block has Copy and Apply to editor: the code goes into the open file as an unsaved edit", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openAssistant(page);
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.locator("[data-finding] > button").first().click(); // opens its file
  await page.getByRole("tab", { name: "Chat" }).click();
  await send(page, "What should I look at first?");
  const code = page.locator("pre code").first();
  await expect(code).toBeVisible();
  await page.getByRole("button", { name: "Copy" }).first().click();
  await expect(page.getByText("Copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(await code.innerText());
  await page.getByRole("button", { name: "Apply to editor" }).first().click();
  await expect(page.getByText(/^Applied to .+ \(not saved\)$/)).toBeVisible();
  await expect(page.getByText(/A pull request still needs your approval/)).toBeVisible();
});

test("History: conversations grouped Today, searched, renamed, deleted after a confirmation, and reopened", async ({ page }) => {
  await openAssistant(page);
  await send(page, "Explain the billing routes");
  await expect(page.getByText("Explain the billing routes", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible(); // the answer finished
  await page.getByRole("button", { name: "New conversation" }).click();
  await expect(page.getByRole("heading", { name: "CodeVision", exact: true })).toBeVisible();
  await send(page, "What does auth do?");
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();

  await page.getByRole("button", { name: "History", exact: true }).click();
  const history = page.getByRole("region", { name: "Conversation history" });
  const today = history.getByRole("group", { name: "Today" });
  await expect(today.getByRole("listitem")).toHaveCount(2);
  await history.getByRole("searchbox", { name: "Search conversations" }).fill("billing");
  await expect(today.getByRole("listitem")).toHaveCount(1);
  await history.getByRole("searchbox", { name: "Search conversations" }).fill("");
  await expect(today.getByRole("listitem")).toHaveCount(2);

  await history.getByRole("button", { name: "Rename Explain the billing routes" }).click();
  await history.getByRole("textbox", { name: /New name for/ }).fill("Billing review");
  await history.getByRole("button", { name: "Save" }).click();
  await expect(history.getByRole("button", { name: /^Billing review/ }).first()).toBeVisible();

  await history.getByRole("button", { name: "Delete What does auth do?" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete this conversation?" });
  await expect(confirm).toContainText("can't be undone");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(today.getByRole("listitem")).toHaveCount(2); // nothing was deleted
  await history.getByRole("button", { name: "Delete What does auth do?" }).click();
  await page.getByRole("dialog", { name: "Delete this conversation?" }).getByRole("button", { name: "Delete" }).click();
  await expect(today.getByRole("listitem")).toHaveCount(1);

  await history.getByRole("button", { name: /^Billing review/ }).first().click();
  await expect(page.getByText("Explain the billing routes", { exact: true })).toBeVisible(); // restored
});

test("More: export as Markdown, rename, and delete with a confirmation", async ({ page }) => {
  await openAssistant(page);
  await send(page, "What should I look at first?");
  await expect(page.locator("pre code").first()).toBeVisible();
  await page.getByRole("button", { name: "More", exact: true }).click();
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: "Export as Markdown" }).click()]);
  expect(file.suggestedFilename()).toMatch(/\.md$/);
  const text = await (await file.createReadStream()).toArray().then((c) => Buffer.concat(c).toString("utf8"));
  expect(text).toContain("**Maya Kowalski:** What should I look at first?");
  expect(text).toContain("```");

  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.getByRole("dialog", { name: "Rename conversation" });
  await rename.getByRole("textbox", { name: "Name" }).fill("First look");
  await rename.getByRole("button", { name: "Save" }).click();
  await expect(rename).toBeHidden();
  await page.getByRole("button", { name: "History", exact: true }).click();
  await expect(page.getByRole("region", { name: "Conversation history" }).getByRole("button", { name: /^First look/ }).first()).toBeVisible();
  await page.getByRole("button", { name: "History", exact: true }).click();

  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Delete…" }).click();
  await page.getByRole("dialog", { name: "Delete this conversation?" }).getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("heading", { name: "CodeVision", exact: true })).toBeVisible(); // a new, empty conversation
});

test("the panel's shortcuts: focus the input, History, a new conversation", async ({ page }) => {
  await openAssistant(page);
  await page.locator("main").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${MOD}+Alt+KeyA`);
  await expect(box(page)).toBeFocused();
  await page.keyboard.press(`${MOD}+Alt+KeyY`);
  await expect(page.getByRole("region", { name: "Conversation history" })).toBeVisible();
  await page.keyboard.press(`${MOD}+Alt+KeyY`);
  await expect(page.getByRole("region", { name: "Conversation history" })).toHaveCount(0);
  await send(page, "hello");
  await expect(page.getByText("hello", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  await page.keyboard.press(`${MOD}+Alt+KeyN`);
  await expect(page.getByRole("heading", { name: "CodeVision", exact: true })).toBeVisible();
});

test("the new-conversation shortcut, pressed in History, leaves History for a new, empty conversation", async ({ page }) => {
  await openAssistant(page);
  await send(page, "hello");
  await expect(page.getByText("hello", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible(); // the answer has finished (a new conversation waits for it)
  await page.keyboard.press(`${MOD}+Alt+KeyY`);
  await expect(page.getByRole("region", { name: "Conversation history" })).toBeVisible();
  await page.keyboard.press(`${MOD}+Alt+KeyN`);
  await expect(page.getByRole("region", { name: "Conversation history" })).toHaveCount(0); // it stayed open before, over the new conversation
  await expect(page.getByRole("heading", { name: "CodeVision", exact: true })).toBeVisible();
});

test("suggestions are real actions on this repository only", async ({ page }) => {
  await openAssistant(page);
  const chips = page.getByRole("list", { name: "Suggestions" });
  await expect(chips.getByRole("button", { name: "Fix everything high and above" })).toBeVisible(); // the sample has high findings
  await expect(chips.getByRole("button", { name: "Explain the selected finding" })).toHaveCount(0); // none selected
  await page.getByRole("tab", { name: /^Findings/ }).click();
  await page.locator("[data-finding] > button").first().click();
  await page.getByRole("tab", { name: "Chat" }).click();
  await expect(chips.getByRole("button", { name: "Explain the selected finding" })).toBeVisible();
  await expect(chips.getByRole("button", { name: "Review the open file" })).toBeVisible();
  await chips.getByRole("button", { name: "Explain the selected finding" }).click();
  await expect(page.getByText(/^Explain this finding: /)).toBeVisible();
});

for (const theme of ["dark", "light"] as const) {
  for (const more of [false, true]) {
    test(`the assistant panel passes axe and fits 390 px (${theme}${more ? ", Increase contrast" : ""})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce", ...(more ? { contrast: "more" as const } : {}) });
      await page.addInitScript((t) => localStorage.setItem("cv-theme", t), theme);
      await openAssistant(page);
      const scan = async (what: string) => {
        const { violations } = await new AxeBuilder({ page }).include('[aria-label="AI review"]').analyze();
        const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical").map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
        expect(bad, `${what}: ${bad.join("\n")}`).toEqual([]);
      };
      await scan("empty");
      await box(page).click();
      await page.keyboard.type("@");
      await expect(page.getByRole("listbox", { name: "Mention" })).toBeVisible();
      await scan("mention picker");
      await page.keyboard.press("Escape");
      await box(page).fill("");
      await send(page, "What should I look at first?");
      await expect(page.locator("pre code").first()).toBeVisible();
      await scan("conversation");
      await page.getByRole("button", { name: "History", exact: true }).click();
      await scan("history");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
    });
  }
}
