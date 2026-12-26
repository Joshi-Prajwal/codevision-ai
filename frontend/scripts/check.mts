// Mock-data + core-logic check. Run: npm run check  (Node ≥ 22.18 strips TS types natively)
import assert from "node:assert/strict";
import { approvedFixes, files, findings, queue, repos, resolvedSecurityFindings, shopfront, synthesize } from "../src/mocks/index.ts";
import { fixSnippets } from "../src/lib/report.ts";
import { checkRepoUrl } from "../src/lib/repoUrl.ts";
import { editDistance, routeHint } from "../src/lib/routeHint.ts";
import { byCategory, gradeOf, posture, postureScore, toSarif, toolFor } from "../src/lib/security.ts";
import { buildOverview } from "../src/lib/overview.ts";
import { isUniqueAnchor, locateAnchor } from "../src/lib/anchor.ts";
import { clockTime, localDateTime, localDay, localizeTimes, localWithOffset, setDateFormat, timeAgo, utcOffset } from "../src/lib/format.ts";
import { advanceQueue, CONCURRENCY, mockCounts, stageFor } from "../src/lib/queue.ts";
import { liveStats } from "../src/lib/stats.ts";
import { totalFindings } from "../src/lib/format.ts";
import { staleCopies } from "./settings.mts";
import { EDITABLE, REGISTRY, SETTING, invalidReason, jsonSchema, migrateFlat } from "../src/lib/settings/registry.ts";
import { githubDevLink, githubPermalink, vscodeLink } from "../src/lib/links.ts";
import { effectiveGlass, glassOverride, GLASS_DEFAULT, GLASS_STEPS } from "../src/lib/glass.ts";
import { failures as glassFailures, model as glassModel, solidFailures, STEPS as GLASS_MODEL_STEPS } from "./glass-contrast.mts";
import { replaceDomPurify } from "./copy-monaco.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SHORTCUTS, bindingsOf, chordOf, clashes, commandFor, monacoKeybinding, reservedReason, sequenceStarts } from "../src/lib/shortcuts.ts";

// Every finding maps to exactly one place; every fix applies cleanly.
for (const f of findings) {
  const file = files[f.repoId].find((x) => x.path === f.filePath);
  assert.ok(file, `${f.id}: missing file ${f.filePath}`);
  assert.ok(isUniqueAnchor(file.content, f.anchor), `${f.id}: anchor not found exactly once`);
  if (f.fix) {
    assert.equal(f.fix.filePath, f.filePath, `${f.id}: fix targets another file`);
    assert.ok(isUniqueAnchor(file.content, f.fix.before), `${f.id}: fix.before not found exactly once`);
  }
  // Rule 4: nothing is Validated without a passed sandbox run with an artifact.
  if (f.evidence === "validated") {
    assert.equal(f.validation?.status, "passed", `${f.id}: validated without passed run`);
    assert.ok(f.validation?.artifact, `${f.id}: validated without artifact`);
  }
}

// Anchor → exact line/column.
const sqli = findings.find((f) => f.id === "f_bill_sqli")!;
const invoiceFile = files[sqli.repoId].find((x) => x.path === sqli.filePath)!;
assert.deepEqual(locateAnchor(invoiceFile.content, sqli.anchor), { startLine: 13, startCol: 5, endLine: 13, endCol: 98 });
assert.equal(locateAnchor("a\nbc\nd", "c\nd")?.endCol, 2);
assert.equal(locateAnchor("abc", "zz"), null);

// Queue: at most CONCURRENCY jobs run at once, queued jobs start in order, every stage is reached.
let jobs = structuredClone(queue);
const seen = new Set<string>();
const started: string[] = [];
for (let i = 0; i < 400; i++) {
  const before = new Set(jobs.filter((j) => j.status !== "queued").map((j) => j.id));
  jobs = advanceQueue(jobs, 5);
  jobs.filter((j) => !before.has(j.id) && j.status !== "queued").forEach((j) => started.push(j.id));
  const running = jobs.filter((j) => ["cloning", "reviewing", "security", "validating"].includes(j.status)).length;
  assert.ok(running <= CONCURRENCY, `${running} jobs running (max ${CONCURRENCY})`);
  jobs.forEach((j) => seen.add(j.status));
}
assert.ok(jobs.every((j) => ["done", "failed", "cancelled"].includes(j.status)), "queue did not drain");
assert.ok(jobs.filter((j) => j.status === "done").every((j) => j.counts), "finished job without counts");
assert.deepEqual(started, queue.filter((j) => j.status === "queued").map((j) => j.id), "queued jobs started out of order");
for (const s of ["cloning", "reviewing", "security", "validating"]) assert.ok(seen.has(s), `stage ${s} never reached`);

// Mock finding counts are never negative (regression: signed shift on a >2^31 hash).
for (const seed of ["job_pgmeta", "job_dashweb", "job_repo_acme_labs_shopfront_1790000000000", "x".repeat(40)]) {
  assert.ok(Object.values(mockCounts(seed)).every((n) => Number.isInteger(n) && n >= 0), `negative count for ${seed}`);
}

// A finished job reports the counts its results produce (dashboard row == overview total).
{
  const result = { critical: 3, high: 14, medium: 41, low: 29, info: 11 };
  const job = { ...structuredClone(queue[0]), status: "validating" as const, progress: 99, resultCounts: result, counts: undefined };
  const [done] = advanceQueue([job], 5);
  assert.equal(done.status, "done");
  assert.deepEqual(done.counts, result);
}

// Engine-aware stages: a review-only scan never shows "security", and vice versa.
assert.equal(stageFor(60, ["review"]), "reviewing");
assert.equal(stageFor(30, ["security"]), "security");
assert.equal(stageFor(64, ["review", "security"]), "security");

// Generated findings (authored shopfront + synthesized): every anchor/fix maps to one line of its file.
const checkGenerated = (label: string, gen: { findings: typeof findings; files: { path: string; content: string }[] }) => {
  for (const f of gen.findings) {
    const file = gen.files.find((x) => x.path === f.filePath);
    assert.ok(file && isUniqueAnchor(file.content, f.anchor), `${label} ${f.id}: anchor not unique in ${f.filePath}`);
    if (f.fix) assert.ok(isUniqueAnchor(file!.content, f.fix.before), `${label} ${f.id}: fix.before not unique`);
    assert.notEqual(f.evidence, "validated", `${label} ${f.id}: generated finding claims Validated without a sandbox run`);
  }
};
checkGenerated("shopfront", shopfront);

// Scan Overview for shopfront reproduces the design's numbers.
const ov = buildOverview(
  { repoId: shopfront.REPO_ID, branch: "main", commit: "e41a9c2", finishedAt: new Date().toISOString(), ...shopfront.scanFacts },
  shopfront.findings,
);
assert.equal(ov.total, 98);
assert.deepEqual(ov.counts, { critical: 3, high: 14, medium: 41, low: 29, info: 11 });
assert.equal(ov.groups.bugs.total, 23);
assert.deepEqual([ov.groups.bugs.counts.high, ov.groups.bugs.counts.medium], [4, 19]);
assert.equal(ov.groups.smells.total, 64);
assert.equal(ov.groups.security.total, 11);
assert.deepEqual([ov.groups.security.counts.critical, ov.groups.security.counts.high], [3, 5]);
assert.equal(ov.suggestedFixes, 18);
assert.deepEqual(
  ov.topFiles.map((f) => `${f.path}:${f.total}`),
  ["app/api/checkout/route.ts:9", "lib/db/catalog.ts:6", "middleware.ts:6", "lib/auth/session.ts:6", "components/cart/CartDrawer.tsx:5"],
);
assert.deepEqual([ov.health.score, ov.health.label], [38, "At risk"]);
assert.match(ov.health.summary, /^3 critical injection paths and an exposed secret pull the score down\./);
assert.equal(ov.languages.reduce((n, l) => n + l.loc, 0), 48200);

// Synthesized results match the requested counts exactly, for every language.
for (const lang of ["TypeScript", "Python", "Go", "Rust"]) {
  const want = { critical: 1, high: 4, medium: 7, low: 3, info: 2 };
  const gen = synthesize(`repo_check_${lang}`, lang, want);
  checkGenerated(lang, gen);
  assert.deepEqual(buildOverview({ repoId: "x", branch: "main", commit: "0", finishedAt: "", durationSec: 1, filesScanned: 1, languages: [] }, gen.findings).counts, want);
}

// Security posture: grades, trend and SARIF come from findings alone.
{
  assert.deepEqual([gradeOf(95), gradeOf(72), gradeOf(63), gradeOf(10)], ["A", "B−", "C", "F"]);
  assert.equal(postureScore([], 8), 100);
  const sqli = findings.find((f) => f.id === "f_bill_sqli")!;
  assert.ok(postureScore([sqli], 1) < postureScore([{ ...sqli, evidence: "deterministic" }], 1), "validated findings must weigh more");
  const row = (f: (typeof findings)[number]) => ({ finding: f, repoId: f.repoId, repoName: "x", line: null, tool: toolFor(f, "Python") });
  const rows = [...findings.filter((f) => f.engine === "security"), ...resolvedSecurityFindings].map(row);
  const p = posture(rows, repos.length);
  assert.ok(p.delta > 0, "fixes resolved this week should raise the score vs last week");
  assert.equal(byCategory(rows.filter((r) => r.finding.status === "open")).reduce((n, [, c]) => n + c, 0), rows.filter((r) => r.finding.status === "open").length);
  assert.ok(resolvedSecurityFindings.every((f) => f.status !== "open" && f.resolvedAt && f.evidence !== "validated"), "resolved history must be closed and unvalidated");
  const sarif = toSarif(rows);
  assert.equal(sarif.runs.reduce((n, r) => n + r.results.length, 0), rows.length);
  assert.equal(toolFor(sqli, "Python"), "strix"); // sandbox-validated → strix
}

// Final report: seeded approvals apply cleanly in order; before/after snippets number lines as in the file.
{
  const work = structuredClone(files);
  for (const a of approvedFixes) {
    const f = findings.find((x) => x.id === a.findingId);
    assert.ok(f?.fix, `${a.findingId}: approved fix missing`);
    const file = work[f.repoId].find((x) => x.path === f.fix!.filePath)!;
    assert.ok(file.content.includes(f.fix.before), `${a.findingId}: fix.before gone after earlier approvals`);
    file.content = file.content.replace(f.fix.before, () => f.fix!.after);
  }
  const s = fixSnippets("a\nb\nc\nd\ne", "c", "x\ny");
  assert.deepEqual(s.before.map((l) => `${l.n}${l.changed ? "*" : ""}`), ["1", "2", "3*", "4"]);
  assert.deepEqual(s.after.map((l) => `${l.n}${l.changed ? "*" : ""}${l.text}`), ["1a", "2b", "3*x", "4*y", "5d"]);
  // Same-length replacements only flag the lines that differ (unchanged lines stay context).
  const same = fixSnippets("x\nimport a\n\ndef f():\n    return a()", "import a\n\ndef f():\n    return a()", "import b\n\ndef f():\n    return b()");
  assert.deepEqual(same.after.filter((l) => l.changed).map((l) => l.n), [2, 5]);
}

// Paste-Any-Repo URL check: specific outcomes for each case.
{
  const kind = (u: string) => {
    const r = checkRepoUrl(u);
    return r.ok ? `ok:${r.owner}/${r.name}` : r.kind;
  };
  assert.equal(kind("github.com/northwind-labs/docs-portal"), "ok:northwind-labs/docs-portal");
  assert.equal(kind("https://www.github.com/tokio-rs/axum.git"), "ok:tokio-rs/axum");
  assert.equal(kind("https://github.com/tokio-rs/axum/tree/main/axum/src"), "ok:tokio-rs/axum");
  assert.equal(kind("git@github.com:supabase/postgres-meta.git"), "ok:supabase/postgres-meta");
  assert.equal(kind("github.com/northwind-labs"), "owner-only");
  assert.equal(kind("https://github.com/northwind-labs/"), "owner-only");
  assert.equal(kind("gitlab.com/acme/api"), "host");
  assert.equal(kind("orders-api"), "malformed");
  assert.equal(kind("github.com/acme/orders api"), "malformed");
  assert.equal(kind(""), "empty");
  // Adversarial inputs: lookalike hosts, IPs, credentials, odd schemes, script URLs.
  assert.equal(kind("https://github.com.evil.io/acme/api"), "host");
  assert.equal(kind("https://github.com@evil.io/acme/api"), "host");
  assert.equal(kind("https://evil.io/github.com/acme/api"), "host");
  assert.equal(kind("https://raw.githubusercontent.com/acme/api/main/x"), "host");
  assert.equal(kind("http://140.82.112.3/acme/api"), "host");
  assert.equal(kind("https://ghp_abc123@github.com/acme/api"), "malformed");
  assert.equal(kind("ftp://github.com/acme/api"), "malformed");
  assert.equal(kind("javascript:alert(1)"), "malformed");
  assert.equal(kind("<img src=x onerror=alert(1)>"), "malformed");
  assert.equal(kind("HTTPS://GITHUB.COM/Acme/API/?tab=readme#top"), "ok:Acme/API");
  assert.equal(kind("https://github.com/acme/api.git/"), "ok:acme/api");
  assert.equal(kind("github.com/acme/api'; DROP TABLE repos;--"), "malformed");
}

// One number on every surface (live): a finding a rule confirmed is one finding, counted once. The queue shows the job's
// counts (from the server), the KPIs add up the latest reviewed scans, and the overview, Problems and AI panel count the open
// findings the server returns for that scan. Dismissed and resolved findings count nowhere; only-a-rule findings count once.
{
  const base = findings.find((f) => f.repoId === "repo_billing")!;
  const make = (id: string, over: Partial<typeof base>) => ({ ...structuredClone(base), id, fix: undefined, validation: undefined, corroboratedBy: undefined, ...over });
  const server = [
    make("ai", { evidence: "ai", severity: "high", corroboratedBy: [{ ruleId: "py-sql-string", title: "SQL built from strings", message: "m", cwe: "CWE-89" }] }),
    make("ruleOnly", { evidence: "deterministic", severity: "medium", ruleId: "py-bare-except" }),
    make("validated", { evidence: "ai", severity: "critical", corroboratedBy: [{ ruleId: "py-jwt-no-verify", title: "t", message: "m" }, { ruleId: "secret-literal", title: "t", message: "m" }] }),
    make("dismissed", { status: "dismissed", severity: "high" }),
    make("resolved", { status: "resolved", severity: "low" }),
  ];
  const open = server.filter((f) => f.status === "open");
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const f of open) counts[f.severity]++; // what the API returns as the job's counts (open findings of that scan)
  const repo = { ...structuredClone(repos[0]), id: "r1" };
  const job = { id: "j1", repoId: "r1", branch: "main", commit: "abc1234", status: "done" as const, progress: 100, queuedAt: "2026-10-01T00:00:00Z", engines: ["review" as const], liveTargetPermission: false, counts, review: { status: "done" } };
  const meta = { repoId: "r1", branch: "main", commit: "abc1234", finishedAt: "2026-10-01T00:00:00Z", durationSec: 1, filesScanned: 3, languages: [] };
  const seen = {
    queue: totalFindings(job.counts),
    kpi: liveStats([repo], [job as never]).openFindings,
    overview: buildOverview(meta, server).total,
    problems: server.filter((f) => f.status === "open").length,
    aiPanel: server.filter((f) => f.status === "open").length,
  };
  assert.deepEqual(new Set(Object.values(seen)).size, 1, `counts differ: ${JSON.stringify(seen)}`);
  assert.equal(seen.queue, 3, "a corroborated finding was counted twice, or a dismissed/resolved one counted");
  assert.deepEqual(server.filter((f) => f.corroboratedBy?.length).map((f) => f.evidence), ["ai", "ai"], "corroboration must not change the tier");
}

// 404 "Did you mean": typos in a path resolve to a real route.
{
  const known = repos.map((r) => ({ id: r.id, fullName: r.fullName, name: r.name }));
  const h = routeHint("/repos/acme/payments-api/findngs", known);
  assert.deepEqual(h, { label: "/…/findings", href: "/workspace", repoId: "repo_payments" });
  assert.equal(routeHint("/securty", known)?.href, "/security");
  assert.equal(routeHint("/acme/payments-api/reprts", known)?.href, "/reports/repo_payments");
  assert.equal(routeHint("/totally/unrelated", known), null);
  // A real word that is not a route names where it lives, not the same path again.
  assert.deepEqual(routeHint("/dashboard", known), { label: "/home", href: "/home", repoId: undefined });
  assert.equal(routeHint("/dashbaord", known)?.label, "/dashboard");
  assert.equal(editDistance("findngs", "findings"), 1);
}

// Times: shown in the viewer's zone (stored values are UTC). Pinned zones, a half-hour offset and the day boundary.
{
  const late = "2026-10-08T22:40:00Z"; // the next day in India and New Zealand, the same day in California
  assert.equal(localDateTime(late, "UTC"), "2026-10-08 22:40");
  assert.equal(localDateTime(late, "Asia/Kolkata"), "2026-10-09 04:10");
  assert.equal(localDateTime(late, "America/Los_Angeles"), "2026-10-08 15:40");
  assert.equal(localDay(late, "Pacific/Auckland"), "2026-10-09");
  assert.equal(utcOffset(late, "Asia/Kolkata"), "UTC+05:30");
  assert.equal(utcOffset(late, "America/Los_Angeles"), "UTC-07:00");
  assert.equal(localWithOffset(late, "UTC"), "2026-10-08 22:40 (UTC+00:00)");
  const msg = "AI unavailable until 2026-10-08T22:40Z (first key available again)";
  const before = Date.parse("2026-10-08T17:00:00Z"); // 22:30 on 8 Oct in India, 10:00 in California
  assert.equal(localizeTimes(msg, before, "America/Los_Angeles"), "AI unavailable until 15:40 (first key available again)");
  assert.equal(localizeTimes(msg, before, "Asia/Kolkata"), "AI unavailable until 9 Oct 04:10 (first key available again)"); // past midnight there
  assert.equal(localizeTimes("no time here", before), "no time here");
  // Whatever zone this run is in (TZ=...): the default is the process's own zone, never UTC by accident.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(clockTime(late), clockTime(late, zone));
  assert.ok(!/UTC|T\d\d:\d\d/.test(localizeTimes(msg, before)));
}

// Settings registry: unique keys, defaults that pass their own rules, the flat names map onto real keys, a schema that
// covers every editable key, and generated copies (API and docs) that match the registry.
{
  assert.equal(new Set(REGISTRY.map((d) => d.key)).size, REGISTRY.length, "settings: duplicate key");
  for (const d of REGISTRY) {
    assert.match(d.key, /^[a-z]+(\.[A-Za-z]+)+$/, `settings: ${d.key} isn't "category.name"`);
    assert.equal(invalidReason(d, d.default), null, `settings: ${d.key}'s default fails its own rules`);
    assert.ok(d.title && d.description, `settings: ${d.key} needs a title and a description`);
  }
  const migrated = migrateFlat({ editorFontSize: 15, notify: { scanCompleted: false, criticalFinding: true, validationDone: true }, minSeverity: "high", theme: "light" });
  assert.deepEqual(migrated, { "editor.fontSize": 15, "notifications.scanCompleted": false, "notifications.criticalFinding": true, "notifications.validationDone": true, "analysis.severityToShow": "high", "workbench.colorTheme": "light" });
  for (const k of Object.keys(migrated)) assert.ok(SETTING[k], `settings: ${k} (migrated) isn't in the registry`);
  assert.deepEqual(Object.keys((jsonSchema().properties as object)).sort(), EDITABLE.map((d) => d.key).sort());
  assert.equal(invalidReason(SETTING["editor.fontSize"], 40), "must be a whole number from 11 to 18");
  assert.equal(invalidReason(SETTING["git.localClonePaths"], { "octo/tiny": "relative/path" })?.includes("absolute"), true);
  // Settings → Workbench → Date format: absolute writes the local date and time; relative is the default.
  const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString();
  assert.equal(timeAgo(tenMinutesAgo), "10m ago");
  setDateFormat("absolute");
  assert.equal(timeAgo(tenMinutesAgo), localDateTime(tenMinutesAgo));
  setDateFormat("relative");
  const stale = staleCopies();
  assert.deepEqual(stale, [], `settings: generated copies are out of date (run npm run settings:sync): ${stale.join(", ")}`);
}

// Keyboard shortcuts: key presses become chords, the user's bindings replace the defaults, clashes are found, the user's
// binding wins over a default one, and keys the browser keeps are refused with the reason.
{
  const press = (code: string, mods: Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>> = {}) => ({ code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
  assert.equal(chordOf(press("KeyF", { ctrlKey: true, shiftKey: true }), false), "Mod+Shift+F");
  assert.equal(chordOf(press("KeyF", { metaKey: true, shiftKey: true }), true), "Mod+Shift+F"); // ⌘ on macOS
  assert.equal(chordOf(press("BracketRight", { altKey: true }), false), "Alt+]");
  assert.equal(chordOf(press("ShiftLeft", { shiftKey: true }), false), null); // a lone modifier
  assert.equal(new Set(SHORTCUTS.map((x) => x.id)).size, SHORTCUTS.length, "shortcuts: duplicate id");
  for (const x of SHORTCUTS) assert.equal(clashes(x.id, bindingsOf(x.id, [])[0] ?? "", []).length, 0, `shortcuts: ${x.id}'s default clashes`);
  assert.deepEqual(bindingsOf("toggle-ai", []), ["Alt+B", "Mod+Alt+B"]);
  const mine = [{ command: "toggle-ai", keys: "Mod+J" }, { command: "go-history", keys: "" }];
  assert.deepEqual(bindingsOf("toggle-ai", mine), ["Mod+J"]); // a rebinding replaces both defaults
  assert.deepEqual(bindingsOf("go-history", mine), []); // removed
  assert.deepEqual(clashes("toggle-ai", "Mod+J", mine).map((x) => x.id), ["toggle-bottom"]);
  assert.equal(commandFor("Mod+J", mine)?.id, "toggle-ai"); // the user's binding wins the clash
  assert.equal(commandFor("Mod+J", [])?.id, "toggle-bottom");
  assert.equal(commandFor("G S", [])?.id, "go-security");
  assert.deepEqual([...sequenceStarts(mine)], ["G"]);
  assert.match(reservedReason("Mod+T") ?? "", /browser keeps Mod\+T/);
  assert.match(reservedReason("Mod+3") ?? "", /browser tab 3/);
  assert.equal(reservedReason("Mod+Shift+F"), null);
  const fakeMonaco = { KeyMod: { CtrlCmd: 2048, Shift: 1024, Alt: 512, WinCtrl: 256 }, KeyCode: { KeyF: 36, F8: 66, LeftArrow: 15 } };
  assert.equal(monacoKeybinding("Mod+Shift+F", fakeMonaco), 2048 | 1024 | 36);
  assert.equal(monacoKeybinding("Alt+←", fakeMonaco), 512 | 15);
  assert.equal(monacoKeybinding("Mod+Q", fakeMonaco), null);
}

// Links to the same lines at the scanned commit: GitHub, github.dev and the developer's own clone in VS Code.
{
  const at = { owner: "octo", name: "tiny", commit: "abc1234", path: "src/my file.py", startLine: 3, endLine: 7, column: 5 };
  assert.equal(githubPermalink(at), "https://github.com/octo/tiny/blob/abc1234/src/my%20file.py#L3-L7");
  assert.equal(githubDevLink({ ...at, endLine: 3 }), "https://github.dev/octo/tiny/blob/abc1234/src/my%20file.py#L3");
  assert.equal(vscodeLink("C:\\code\\tiny\\", at), "vscode://file/C:/code/tiny/src/my%20file.py:3:5");
  assert.equal(vscodeLink("/home/me/tiny", { path: "a.py", startLine: 1 }), "vscode://file/home/me/tiny/a.py:1:1");
  assert.equal(vscodeLink("relative/tiny", at), null);
  assert.equal(vscodeLink(undefined, at), null);
}

console.log(`ok · ${findings.length} findings anchored · queue drains in order · times in ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);

// The assistant's event stream: split events are joined, a last event without its blank line is read, "done" is noticed,
// and a silent or dropped connection is an AssistantStreamError (never an endless "Generating…").
{
  const { readAssistantEvents, AssistantStreamError } = await import("../src/lib/sse.ts");
  const enc = new TextEncoder();
  const stream = (parts: string[], then: "close" | "hang" | "error" = "close") =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(enc.encode(p));
        if (then === "close") c.close();
        if (then === "error") c.error(new Error("network"));
      },
    });
  const seen: string[] = [];
  const done = await readAssistantEvents(stream(['data: {"type":"thought","text":"a', '"}\n\ndata: {"type":"message","text":"hi"}\n', '\ndata: {"type":"done","session":{}}']), (e) => seen.push(e.type));
  assert.deepEqual(seen, ["thought", "message", "done"]);
  assert.equal(done, true);
  assert.equal(await readAssistantEvents(stream(['data: {"type":"message","text":"x"}\n\n']), () => {}), false); // closed early: no "done"
  await assert.rejects(readAssistantEvents(stream(['data: {"type":"status","message":"waiting"}\n\n'], "hang"), () => {}, 50), (e: unknown) => e instanceof AssistantStreamError && e.kind === "stalled");
  await assert.rejects(readAssistantEvents(stream([], "error"), () => {}), (e: unknown) => e instanceof AssistantStreamError && e.kind === "dropped");
}

// Glass effect: the level applied for each setting and environment, and the contrast model (every text colour reaches 4.5:1
// on every glass surface, in both themes, at every slider step, against the worst backdrop that can sit behind it).
{
  const normal = { reducedTransparency: false, forcedColors: false, contrastMore: false, backdropFilter: true };
  for (const v of GLASS_STEPS) assert.equal(effectiveGlass(v, true, normal), v, `step ${v} applies as set`);
  assert.equal(effectiveGlass(GLASS_DEFAULT, false, normal), 40, "default 40 %");
  assert.equal(effectiveGlass(55, true, normal), GLASS_DEFAULT, "a value off the steps falls back to the default");
  // Reduced transparency: solid until the user picks a level themselves.
  const rt = { ...normal, reducedTransparency: true };
  assert.equal(effectiveGlass(GLASS_DEFAULT, false, rt), 0);
  assert.equal(effectiveGlass(GLASS_DEFAULT, true, rt), 40, "a level the user chose wins over the OS preference");
  assert.equal(effectiveGlass(70, false, rt), 70, "a saved non-default level is the user's choice");
  assert.match(glassOverride(GLASS_DEFAULT, false, rt) ?? "", /reduced transparency/);
  // Forced colours and browsers without backdrop-filter: always solid, whatever the setting.
  for (const v of GLASS_STEPS) {
    assert.equal(effectiveGlass(v, true, { ...normal, forcedColors: true }), 0);
    assert.equal(effectiveGlass(v, true, { ...normal, backdropFilter: false }), 0);
  }
  assert.deepEqual(GLASS_MODEL_STEPS, [...GLASS_STEPS], "the contrast model checks every slider step");
  const bad = glassFailures();
  assert.deepEqual(bad, [], bad.join("\n"));
  for (const r of glassModel()) assert.ok(r.worst[0].ratio >= 4.5 && r.worst[100].ratio >= 4.5, `${r.theme} ${r.surface}`);
  // Increase contrast: solid at every level, like forced colours, and the settings note says why.
  for (const v of GLASS_STEPS) assert.equal(effectiveGlass(v, true, { ...normal, contrastMore: true }), 0);
  assert.equal(glassOverride(100, true, { ...normal, contrastMore: true }), "Increase contrast is on, so every surface is solid.");
  // The colour roles: text 4.5:1 on every solid surface and on its own tint, white on the action blue 4.5:1, the blue and
  // the focus ring 3:1, and with Increase contrast the borders that identify controls 3:1 (both themes).
  const solid = solidFailures();
  assert.deepEqual(solid, [], solid.join("\n"));
}

// Type: only the named text styles (globals.css @theme, in rem). No px sizes in class names, none of the old px scale
// names, and no half-pixel font sizes anywhere in the app's source.
{
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src");
  const RULES: [RegExp, string][] = [
    [/(?<![\w-])text-\[\d+(?:\.\d+)?px\]/g, "a px text size (use a named style: text-body, text-callout…)"],
    [/(?:^|[\s"'`:])text-(?:2xs|xs|sm|base|lg|xl|[2-9]xl)(?![\w/-])/gm, "an old px scale name (use a named style)"],
    [/font-size:\s*\d+\.\d+px|fontSize[=:]\s*["'{]?\s*\d+\.5\b|text-\[\d+\.5(?:px|rem)\]/g, "a half-pixel font size"],
  ];
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) walk(p);
      else if (/\.(tsx?|css)$/.test(f.name))
        readFileSync(p, "utf8").split("\n").forEach((line, i) => {
          for (const [re, why] of RULES) for (const m of line.matchAll(re)) found.push(`${relative(SRC, p)}:${i + 1}: ${m[0].trim()} — ${why}`);
        });
    }
  };
  walk(SRC);
  assert.deepEqual(found, [], `type scale: ${found.length} leftover size(s)\n${found.join("\n")}`);
}

// Home's headline: one honest sentence for each state, from the numbers alone.
{
  const { homeHeadline } = await import("../src/lib/headline.ts");
  const stats = { repositories: 8, addedThisWeek: 2, openFindings: 47, openFindingsDelta: -9, critical: 3, criticalRepos: 2, fixesAwaiting: 5 };
  assert.deepEqual(homeHeadline(stats, 2, true), { text: "3 critical findings in 2 repositories.", action: "review" });
  assert.deepEqual(homeHeadline({ ...stats, critical: 1, criticalRepos: 1 }, 0, true), { text: "1 critical finding in 1 repository.", action: "review" });
  assert.deepEqual(homeHeadline({ ...stats, critical: 0, criticalRepos: 0 }, 0, true), { text: "47 open findings, none critical.", action: "review" });
  assert.deepEqual(homeHeadline({ ...stats, critical: 0, criticalRepos: 0, openFindings: 0 }, 0, true), { text: "Nothing to review: no open findings." });
  assert.deepEqual(homeHeadline({ ...stats, critical: 0, openFindings: 0 }, 1, false), { text: "Scanning 1 repository. Findings appear as each scan finishes." });
  assert.equal(homeHeadline({ ...stats, critical: 0, openFindings: 0 }, 0, false).text, "No scan has finished yet. Add or re-scan a repository to see its findings.");
}

// Keeping the workbench in step with GitHub (lib/sync.ts): the rules for an open file, the tree, and what the freshness bar may say.
{
  const { bufferVerdict, freshnessWord, mergeTree, sameSha } = await import("../src/lib/sync.ts");
  // A commit is the same commit by prefix (the app shows 7 characters, GitHub gives 40), and nothing is the same as nothing.
  assert.ok(sameSha("3ba6b77", "3ba6b77aa00cc1122334455667788990011aabbcc") && sameSha("3ba6b77aa00cc1122334455667788990011aabbcc", "3ba6b77"));
  assert.ok(!sameSha("3ba6b77", "74925c5") && !sameSha(null, "3ba6b77") && !sameSha("3ba6b77", undefined) && !sameSha("", ""));
  // An open file: clean takes the new text; unsaved edits are never overwritten; a removed file closes only when it is clean.
  assert.deepEqual(bufferVerdict({ content: "a", saved: "a" }, "a"), { kind: "same" });
  assert.deepEqual(bufferVerdict({ content: "a", saved: "a" }, "b"), { kind: "update", content: "b" });
  assert.deepEqual(bufferVerdict({ content: "mine", saved: "a" }, "b"), { kind: "changed-on-github", content: "b" });
  assert.deepEqual(bufferVerdict({ content: "mine", saved: "a" }, "a"), { kind: "same" }, "GitHub did not change what the edits were made on");
  assert.deepEqual(bufferVerdict({ content: "a", saved: "a" }, null), { kind: "deleted-clean" });
  assert.deepEqual(bufferVerdict({ content: "mine", saved: "a" }, null), { kind: "deleted-dirty" });
  // The tree keeps its identity when nothing changed, so nothing that reads it renders again.
  const tree = [{ path: "a.py", language: "python" }, { path: "b.js", language: "javascript" }];
  assert.equal(mergeTree(tree, structuredClone(tree)), tree);
  assert.notEqual(mergeTree(tree, [...tree, { path: "c.go", language: "go" }]), tree);
  assert.notEqual(mergeTree(tree, [tree[0], { path: "b.js", language: "plaintext" }]), tree);
  // The freshness bar says "up to date" only when what is shown is GitHub's head, in every state.
  const f = (o: Partial<Parameters<typeof freshnessWord>[0]>) => freshnessWord({ mode: "following", displayed: "3ba6b77", remote: "3ba6b77", updating: false, state: "current", ...o });
  assert.deepEqual(f({}), { kind: "current", text: "Following · up to date" });
  assert.equal(f({ displayed: "74925c5" }).kind, "behind", "the screen is older than GitHub: never 'up to date'");
  assert.equal(f({ displayed: "74925c5" }).text, "Behind GitHub");
  assert.equal(f({ displayed: "74925c5", updating: true }).kind, "updating");
  assert.equal(f({ displayed: null }).kind, "unknown");
  assert.equal(f({ remote: null }).kind, "unknown");
  assert.equal(f({ state: null }).kind, "unknown");
  assert.equal(f({ mode: "pinned" }).kind, "current");
  assert.equal(f({ mode: "pinned", displayed: "74925c5" }).kind, "behind");
  assert.equal(f({ state: "unavailable", displayed: "3ba6b77" }).text, "Offline");
  assert.equal(f({ state: "rate_limited", retryAt: "14:05" }).text, "Rate limited, retrying at 14:05");
  assert.equal(f({ state: "rate_limited" }).kind, "rate-limited");
  assert.equal(f({ state: "reconnect" }).kind, "reconnect");
  for (const state of ["rate_limited", "unavailable", "reconnect"] as const) assert.notEqual(f({ state }).kind, "current", `${state} never says up to date`);
}

// Go Back and Go Forward: what is recorded, what merges, what is dropped.
{
  const { NAV_CAP, emptyNav, parseNav, recordNav, renameNav, stepNav } = await import("../src/lib/navHistory.ts");
  const at = (key: string, line = 1, col = 1) => ({ key, line, col });
  const all = () => true;
  let nav = recordNav(emptyNav(), at("r:a.py"), "open");
  assert.deepEqual(nav.entries, [at("r:a.py")]);
  assert.equal(stepNav(nav, -1, all), -1, "nothing before the first place");
  // A jump within 10 lines moves the entry; further away is a new place.
  nav = recordNav(nav, at("r:a.py", 11), "user");
  assert.deepEqual(nav.entries, [at("r:a.py", 11)]);
  nav = recordNav(nav, at("r:a.py", 22), "user");
  assert.equal(nav.entries.length, 2);
  // The same file shown again keeps where you were in it.
  assert.equal(recordNav(nav, at("r:a.py"), "open"), nav);
  // Opening a file for a jump is one place, the jump's; a click of the person's own is a second one.
  const opened = recordNav(nav, at("r:b.py"), "open");
  assert.deepEqual(recordNav(opened, at("r:b.py", 40), "jump").entries.at(-1), at("r:b.py", 40));
  assert.equal(recordNav(opened, at("r:b.py", 40), "jump").entries.length, 3);
  assert.equal(recordNav(opened, at("r:b.py", 40), "user").entries.length, 4);
  // A new place after going back drops what was forward; a small move there does not.
  nav = recordNav(recordNav(nav, at("r:b.py"), "open"), at("r:c.py"), "open");
  const back = { ...nav, index: 1 };
  assert.equal(recordNav(back, at("r:a.py", 25), "user").entries.length, nav.entries.length);
  assert.deepEqual(recordNav(back, at("r:d.py"), "open").entries.map((e) => e.key), ["r:a.py", "r:a.py", "r:d.py"]);
  // Capped, keeping the newest.
  let long = emptyNav();
  for (let i = 0; i < NAV_CAP + 5; i++) long = recordNav(long, at(`r:${i}.py`), "open");
  assert.equal(long.entries.length, NAV_CAP);
  assert.equal(long.index, NAV_CAP - 1);
  assert.equal(long.entries[0].key, "r:5.py");
  // A closed file is still a place (it reopens); a deleted one is stepped over, and with only those left there is nowhere to go.
  const three = { entries: [at("r:a.py"), at("r:gone.py"), at("r:c.py")], index: 2, opened: false };
  const alive = (k: string) => k !== "r:gone.py";
  assert.equal(stepNav(three, -1, all), 1);
  assert.equal(stepNav(three, -1, alive), 0);
  assert.equal(stepNav({ ...three, index: 0 }, 1, alive), 2);
  assert.equal(stepNav(three, -1, () => false), -1);
  assert.equal(renameNav(three, "r:gone.py", "r:new.py").entries[1].key, "r:new.py");
  // A saved history is read only if it is one.
  assert.deepEqual(parseNav(three), three);
  for (const bad of [null, 3, {}, { entries: [{ key: 1 }], index: 0 }, { entries: [at("a")], index: 4 }, { entries: [at("a")], index: -1 }]) assert.deepEqual(parseNav(bad), emptyNav());
}

// One editor group's tabs: preview, pinned, what each Close closes, and where a file goes from a locked group.
{
  const { CLOSED_CAP, closeTabs, lockedTarget, openTab, otherTargets, parseMarks, pinTab, pushClosed, restoreTabs, rightTargets, savedTargets, unpinTab, unsavedAmong } = await import("../src/lib/editorTabs.ts");
  const none = { tabs: [] as string[], active: null, preview: null, pinned: [] as string[] };
  const clean = () => false;
  // A preview open fills the preview tab in place; a second one replaces it; other tabs stay.
  let g = openTab(openTab(none, "a", false, clean), "b", true, clean);
  assert.deepEqual([g.tabs, g.preview, g.active], [["a", "b"], "b", "b"]);
  g = openTab(g, "c", true, clean);
  assert.deepEqual([g.tabs, g.preview, g.active], [["a", "c"], "c", "c"]);
  // A normal open (a double-click) of the preview tab keeps it; a normal open of another file leaves the preview tab as it is.
  assert.equal(openTab(g, "c", false, clean).preview, null);
  assert.deepEqual(openTab(g, "d", false, clean).tabs, ["a", "c", "d"]);
  assert.equal(openTab(g, "d", false, clean).preview, "c");
  // A preview open of a tab already open as a normal one changes nothing but the active tab.
  assert.deepEqual(openTab(g, "a", true, clean), { ...g, active: "a" });
  // Unsaved edits are never replaced, and a file with unsaved edits never opens as a preview.
  assert.deepEqual(openTab(g, "d", true, (k) => k === "c").tabs, ["a", "c", "d"]);
  assert.equal(openTab(none, "a", true, (k) => k === "a").preview, null);
  // Closing hands over to the right, then the left; the marks go with the tabs.
  const five = { tabs: ["a", "b", "c", "d", "e"], active: "c", preview: "d", pinned: ["a"] };
  assert.equal(closeTabs(five, ["c"]).active, "d");
  assert.equal(closeTabs(five, ["c", "d", "e"]).active, "b");
  assert.equal(closeTabs(five, ["b"]).active, "c");
  assert.deepEqual(closeTabs(five, ["a", "d"]), { tabs: ["b", "c", "e"], active: "c", preview: null, pinned: [] });
  assert.deepEqual(closeTabs(five, five.tabs), { tabs: [], active: null, preview: null, pinned: [] });
  // Close All and Close Saved with clean and dirty buffers, Close Others and Close to the Right, each around pinned tabs.
  const dirty = (k: string) => k === "b";
  assert.deepEqual(savedTargets(five, clean), ["b", "c", "d", "e"]);
  assert.deepEqual(savedTargets(five, dirty), ["c", "d", "e"]);
  assert.deepEqual(otherTargets(five, "c"), ["b", "d", "e"]);
  assert.deepEqual(rightTargets(five, "c"), ["d", "e"]);
  assert.deepEqual(rightTargets({ ...five, tabs: ["a", "x", "b"], pinned: ["a", "x"] }, "a"), ["b"]);
  assert.deepEqual(unsavedAmong(five.tabs, clean, []), []);
  assert.deepEqual(unsavedAmong(five.tabs, dirty, []), ["b"]);
  assert.deepEqual(unsavedAmong(five.tabs, dirty, ["b"]), [], "open in another group: nothing is at risk");
  // Pinned tabs sit at the left, in the order pinned; pinning keeps a preview tab; unpinning puts one right after the pinned.
  const pinned = pinTab(five, "d");
  assert.deepEqual([pinned.tabs, pinned.pinned, pinned.preview], [["a", "d", "b", "c", "e"], ["a", "d"], null]);
  assert.deepEqual(unpinTab(pinned, "a").tabs, ["d", "a", "b", "c", "e"]);
  // A locked group sends a file right, then left, then to a new group; with no room for one, nowhere.
  assert.equal(lockedTarget([true], 0, 3), "new");
  assert.equal(lockedTarget([true, false], 0, 3), 1);
  assert.equal(lockedTarget([false, true], 1, 3), 0);
  assert.equal(lockedTarget([false, true, false], 1, 3), 2);
  assert.equal(lockedTarget([true, true], 1, 3), "new");
  assert.equal(lockedTarget([true, true, true], 0, 3), null);
  // Undo: the old order and active tab, with what was opened since after them. Reopen remembers the newest, once each.
  const undone = restoreTabs({ ...none, tabs: ["z"], active: "z" }, five);
  assert.deepEqual([undone.tabs, undone.active, undone.preview, undone.pinned], [["a", "b", "c", "d", "e", "z"], "c", "d", ["a"]]);
  let closed = pushClosed([], Array.from({ length: CLOSED_CAP + 2 }, (_, i) => ({ key: `f${i}`, line: i, col: 1 })));
  assert.equal(closed.length, CLOSED_CAP);
  assert.equal(closed[0].key, "f2");
  closed = pushClosed(closed, [{ key: "f2", line: 9, col: 3 }]);
  assert.equal(closed.length, CLOSED_CAP);
  assert.deepEqual(closed.at(-1), { key: "f2", line: 9, col: 3 });
  // A remembered layout's marks are read only if they name its tabs.
  assert.deepEqual(parseMarks({ tabs: ["a"], preview: "a", pinned: ["a", "b", 3] }), { preview: "a", pinned: ["a"] });
  assert.deepEqual(parseMarks({ tabs: ["a"], preview: "b", pinned: "a" }), { preview: null, pinned: [] });
}

// The editor commands' shortcuts: no two commands share keys, none is a key the browser keeps, every one is on the shortcuts page.
{
  const { SHORTCUT_SECTIONS, typesText } = await import("../src/lib/shortcuts.ts");
  const taken = SHORTCUTS.flatMap((x) => bindingsOf(x.id, []));
  assert.equal(new Set(taken).size, taken.length, "two commands share a default shortcut");
  for (const b of taken) assert.equal(reservedReason(b), null, `${b} is a key the browser keeps`);
  const editor = SHORTCUT_SECTIONS.find((s) => s.id === "editor")!.ids;
  const own = ["go-back", "go-forward", "show-opened", "close-all", "close-saved", "toggle-preview", "lock-group", "configure-editors", "reopen-closed"];
  for (const id of own) assert.ok(editor.includes(id), `${id} is not in the Editor section`);
  const listed = SHORTCUT_SECTIONS.flatMap((s) => s.ids);
  assert.equal(new Set(listed).size, listed.length, "a command is in two sections");
  assert.deepEqual(own.map((id) => bindingsOf(id, [])[0] ?? ""), ["Alt+←", "Alt+→", "Mod+Alt+E", "Mod+Alt+W", "Mod+Alt+U", "", "Mod+Alt+K", "", "Mod+Alt+R"]);
  // AltGr: a character typed with Ctrl+Alt held is text; the plain letter of the same press is the shortcut.
  const press = (code: string, key: string, altGraph = false) => ({ code, key, ctrlKey: true, altKey: true, getModifierState: (m: string) => altGraph && m === "AltGraph" });
  assert.ok(typesText(press("KeyE", "€", true)));
  assert.ok(typesText(press("KeyE", "€")));
  assert.ok(typesText(press("KeyW", "|", true)));
  assert.ok(typesText(press("KeyA", "ą", true)));
  assert.ok(!typesText(press("KeyE", "e")));
  assert.ok(!typesText(press("KeyW", "w", true)));
  assert.ok(!typesText(press("ArrowLeft", "ArrowLeft")));
  assert.ok(!typesText({ ...press("KeyE", "€"), ctrlKey: false, altKey: false }));
}

// The editor is served with the installed DOMPurify, not the older one inside monaco-editor; an unknown build stops the copy.
{
  const modules = join(dirname(fileURLToPath(import.meta.url)), "..", "node_modules");
  const vs = join(modules, "monaco-editor", "min", "vs");
  const editors = readdirSync(vs, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".js") && readFileSync(join(vs, f), "utf8").includes("SAFE_FOR_TEMPLATES"));
  assert.equal(editors.length, 1, "DOMPurify is in exactly one of monaco-editor's files");
  const source = readFileSync(join(vs, editors[0]), "utf8");
  const purify = readFileSync(join(modules, "dompurify", "dist", "purify.min.js"), "utf8");
  const { version } = JSON.parse(readFileSync(join(modules, "dompurify", "package.json"), "utf8"));
  const bundled = /\.version="(\d+\.\d+\.\d+)",\w+\.removed=\[\]/.exec(source)![1];
  const served = replaceDomPurify(source, purify);
  assert.ok(served.includes(`@license DOMPurify ${version} `), "the installed DOMPurify is in the served editor");
  assert.ok(!served.includes(`.version="${bundled}",`), `monaco-editor's own DOMPurify ${bundled} is gone`);
  assert.throws(() => replaceDomPurify(served, purify), /expected one bundled DOMPurify, found 0/);
  assert.throws(() => replaceDomPurify(source + source, purify), /found 2/);
}
