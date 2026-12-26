# Settings

Generated from `frontend/src/lib/settings/registry.ts` by `npm run settings:sync`; do not edit by hand.
Every setting is stored per user on the server (`GET`/`PUT /settings`) and applies at once. The settings editor
(Settings → Settings) and the settings JSON show every setting below except the internal ones.

## Editor

| Key | Default | Allowed | Description |
|---|---|---|---|
| `editor.fontFamily` | `"jetbrains"` | `jetbrains`, `system` | **Font family.** The code font in the editor, diffs and logs. |
| `editor.fontSize` | `13` | 11–18 | **Font size.** Code font size in pixels; the line height follows it. |
| `editor.fontLigatures` | `false` | true / false | **Font ligatures.** Join character pairs such as => and != into ligatures where the font has them. |
| `editor.wordWrap` | `"off"` | `off`, `on` | **Word wrap.** Wrap long lines at the editor's width instead of scrolling sideways. |
| `editor.minimap.enabled` | `true` | true / false | **Minimap.** Show the minimap: a small overview of the file at the editor's right edge. |
| `editor.lineNumbers` | `"on"` | `on`, `off`, `relative` | **Line numbers.** Line numbers in the editor's gutter. |
| `editor.renderWhitespace` | `"selection"` | `none`, `boundary`, `selection`, `trailing`, `all` | **Render whitespace.** When to draw spaces and tabs as visible marks. |
| `editor.tabSize` | `4` | 1–8 | **Tab size.** Columns one tab takes. Used when the file's own indentation can't be detected. |
| `editor.insertSpaces` | `true` | true / false | **Insert spaces.** Pressing Tab inserts spaces. Used when the file's own indentation can't be detected. |
| `editor.detectIndentation` | `true` | true / false | **Detect indentation.** Follow each file's own tab size and spaces or tabs, instead of the two settings above. |
| `editor.cursorStyle` | `"line"` | `line`, `line-thin`, `block`, `block-outline`, `underline`, `underline-thin` | **Cursor style.** The shape of the text cursor. |
| `editor.cursorBlinking` | `"blink"` | `blink`, `smooth`, `phase`, `expand`, `solid` | **Cursor blinking.** How the text cursor blinks. Reduce motion turns blinking off. |
| `editor.smoothScrolling` | `true` | true / false | **Smooth scrolling.** Animate scrolling in the editor. Reduce motion turns it off. |
| `editor.stickyScroll.enabled` | `false` | true / false | **Sticky scroll.** Keep the enclosing function and class lines at the top of the editor while you scroll. |
| `editor.bracketPairColorization.enabled` | `true` | true / false | **Bracket pair colours.** Colour matching brackets by nesting level. |
| `workbench.editor.enablePreview` | `true` | true / false | **Preview editors.** One click on a file, a search result or a finding opens it in a preview tab, with its title in italics, that the next such click replaces. Double-clicking, editing, saving or Keep Open makes it a normal tab. |

## Workbench

| Key | Default | Allowed | Description |
|---|---|---|---|
| `workbench.breadcrumbs.enabled` | `true` | true / false | **Breadcrumbs.** Show the file path and current symbol above the editor. |
| `workbench.findings.autoOpen` | `true` | true / false | **Open the findings panel on start.** Open the AI panel's findings when a repository with open findings is shown. |
| `workbench.layout.sidebarVisible` | `true` | true / false | **Primary sidebar.** Show the primary sidebar (explorer, search, source control, pull requests). |
| `workbench.layout.secondaryVisible` | `true` | true / false | **Secondary panel.** Show the secondary panel (the assistant and findings). |
| `workbench.layout.panelVisible` | `false` | true / false | **Bottom panel.** Show the bottom panel (problems, terminal, logs). |
| `workbench.layout.panelMaximized` | `false` | true / false | **Maximise the bottom panel.** Give the bottom panel the editor's height while it is open. |
| `workbench.layout.sidebarSide` | `"left"` | `left`, `right` | **Primary sidebar side.** Which side of the editor the primary sidebar sits on. |
| `workbench.layout.secondarySide` | `"right"` | `left`, `right` | **Secondary panel side.** Which side of the editor the secondary panel sits on. |
| `workbench.reopenLastRepository` | `true` | true / false | **Reopen the last repository.** On start, show the repository you had open last time. |
| `workbench.dateFormat` | `"relative"` | `relative`, `absolute` | **Date format.** How times are written in lists. Always in your local time zone. |
| `workbench.tourDone` | `false` | true / false | **Guided tour seen.** The first-run tour was finished or skipped (Help → Take the tour replays it). _(internal: not in the editor or the JSON)_ |

## Appearance

| Key | Default | Allowed | Description |
|---|---|---|---|
| `workbench.colorTheme` | `"system"` | `dark`, `light`, `system` | **Colour theme.** System follows your operating system's light or dark appearance; Dark or Light keeps one. |
| `workbench.glassEffect` | `40` | 0, 10, 20, 30, 40, 50, 70, 100 | **Glass effect.** How strong the frosted-glass look of the shell, menus and dialogs is, from 0 % (fully solid) to 100 %. Code, diffs, the terminal and long text stay solid at every level. Reduced transparency and high contrast turn it off. |
| `workbench.reduceMotion` | `false` | true / false | **Reduce motion.** Turn off animations, as the operating system's reduced-motion setting does. |

## Analysis

| Key | Default | Allowed | Description |
|---|---|---|---|
| `analysis.defaultEngines` | `["review","security"]` | list of `review`, `security` | **Default scan engines.** The engines a new scan runs: the review engine, the security engine, or both. |
| `analysis.severityToShow` | `"info"` | `info`, `low`, `medium`, `high`, `critical` | **Severity to show.** The workspace shows findings at or above this severity. Reports always include everything. |
| `analysis.rulePack` | `true` | true / false | **Deterministic rule pack.** Run CodeVision's deterministic rules after the engines. |
| `analysis.liveTargetTesting` | `false` | true / false | **Live target testing.** Let the security engine test a live URL of your own app. Off by default; turning it on needs your confirmation. |

## Assistant

| Key | Default | Allowed | Description |
|---|---|---|---|
| `assistant.enabled` | `true` | true / false | **Chat assistant.** Show the chat assistant (Beta). |
| `assistant.autoModes` | `true` | true / false | **Allow auto modes.** Let a session switch to Assisted auto or Full auto. Off keeps every session in Manual. |
| `assistant.defaultApprovalMode` | `"manual"` | `manual`, `assisted`, `full` | **Default approval mode.** The mode a new session asks for. Anything above Manual still asks for your confirmation in that session; pull requests always wait for your click. |
| `assistant.tokenBudget` | `30000` | 2000–200000 | **Token budget per session.** Tokens one session may spend. The server's own ceiling applies when it is lower. |
| `assistant.prCap` | `3` | 1–10 | **Pull requests per session.** Pull requests one session may prepare. Each still waits for your approval click. |

## Git

| Key | Default | Allowed | Description |
|---|---|---|---|
| `git.defaultBranch` | `"main"` | text, up to 200 characters | **Default branch to review.** Used when a pull request has no base set. |
| `git.autoUpdateAfterMerge` | `true` | true / false | **Update after a fix is merged.** Start "Update to latest" by itself when Refresh from GitHub sees a CodeVision fix merged. |
| `git.pullRequestScans` | `[]` | list of up to 200 repositories | **Scan pull requests.** Repositories whose pull requests are scanned automatically. |
| `git.localClonePaths` | `{}` | "owner/name" → absolute folder path | **Local clone paths.** Where each repository is cloned on your computer, for Open in VS Code. Never sent to GitHub. _(per repository)_ |

## Notifications

| Key | Default | Allowed | Description |
|---|---|---|---|
| `notifications.scanCompleted` | `true` | true / false | **Scan completed.** Notify when a scan finishes. |
| `notifications.criticalFinding` | `true` | true / false | **Critical finding.** Notify when a scan finds something critical. |
| `notifications.validationDone` | `true` | true / false | **Validation done.** Notify when a sandbox validation run finishes. |

## Privacy

| Key | Default | Allowed | Description |
|---|---|---|---|
| `privacy.defaultMode` | `"cloud"` | `cloud`, `hybrid`, `local` | **Default privacy mode.** Where code may be analysed for a new public repository. A private repository always asks. |
| `privacy.cloudFallback` | `false` | true / false | **Hybrid: allow cloud steps for private code.** In Hybrid mode, let the verifier and fix proposals send masked excerpts of a private repository to a service approved for private code. |
| `privacy.untrustedNoticeSeen` | `[]` | list of up to 200 repositories | **Untrusted-code notice read for.** Repositories whose untrusted-code notice was dismissed. The status bar's Sandbox item shows the notice any time. _(internal: not in the editor or the JSON)_ |
| `privacy.googleSignIn` | `true` | true / false | **Google sign-in.** Kept from earlier settings; sign-in methods are managed under Connections. _(internal: not in the editor or the JSON)_ |

## Keyboard

| Key | Default | Allowed | Description |
|---|---|---|---|
| `keyboard.bindings` | `[]` | edited in the keyboard shortcuts editor | **Keyboard shortcuts.** Your rebindings, edited in the keyboard shortcuts editor. _(internal: not in the editor or the JSON)_ |
