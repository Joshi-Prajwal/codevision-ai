// A live build carries no mock mode: builds the frontend with a placeholder API URL (into .next-live-check, which lint and
// git ignore) and fails if its output contains a mock fixture, a sample marker or a mock-only switch (?state=, ?mock=, ?limits=,
// ?feedback=, ?ai=). It is built with NEXT_PUBLIC_E2E=1 as well, the switch the e2e suite's own production build uses: setting it
// must not let any of that into a build that has an API URL. Run by `npm run check`.
//   node scripts/live-bundle.mts                 build, then scan
//   node scripts/live-bundle.mts --no-build      scan the last build
//   node scripts/live-bundle.mts --control DIR   scan DIR (a mock-mode production build) and require every mock-only switch to be
//                                                found there: proves the scan can fail
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { account, githubRepos, repos, user } from "../src/mocks/index.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const control = process.argv.includes("--control") ? join(root, process.argv[process.argv.indexOf("--control") + 1] ?? "") : null;
const out = control ?? join(root, ".next-live-check");

if (!control && !process.argv.includes("--no-build")) {
  const tsconfig = join(root, "tsconfig.json");
  const before = readFileSync(tsconfig, "utf8");
  rmSync(out, { recursive: true, force: true });
  try {
    execFileSync(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "build"], {
      cwd: root,
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, NEXT_DIST_DIR: ".next-live-check", NEXT_PUBLIC_API_URL: "https://api.example.invalid", NEXT_PUBLIC_E2E: "1", NEXT_TELEMETRY_DISABLED: "1" },
    });
  } finally {
    if (readFileSync(tsconfig, "utf8") !== before) writeFileSync(tsconfig, before); // next build adds its folder's types
  }
}

// The query switches only mock mode reads (the minified call keeps its string literal): a live build must have none of them.
const switches = [".get(\"state\")", ".get(\"mock\")", ".get(\"limits\")", ".get(\"feedback\")", ".get(\"ai\")", "__cvMock"];

// Sample data and states that exist only in the mock service layer: the control build has to contain every one.
const mockOnly = ["Sample data", "stream-drop", "github-revoked", "fb_a1c2e3", "Sam Rivera", "Free beta"];

// What only mock mode has: the fixtures' names and the labels it puts on sample data, and the removed demo features.
const markers = [
  ...new Set([...repos.map((r) => r.fullName), ...githubRepos.map((r) => r.fullName), user.name, user.email ?? "", account.workspace]),
  "Sample data",
  "mock mode",
  "Sample reply",
  "cv-mock-",
  "Pre-scanned",
  "Try a sample",
  "Demo project",
  "codevision-demo",
  "stream-drop",
  "github-revoked",
  "fb_a1c2e3",
  "Sam Rivera",
  "Free beta",
  "cvMockSignIns",
  ...switches,
].filter(Boolean);

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== "cache" && name !== "types") yield* files(path);
    } else if (!name.endsWith(".map")) yield path;
  }
}

if (!existsSync(join(out, "static"))) throw new Error(`no build in ${out}`);
const found: string[] = [];
let scanned = 0;
for (const dir of ["static", "server"]) {
  for (const file of files(join(out, dir))) {
    scanned++;
    const text = readFileSync(file, "utf8");
    for (const m of markers) if (text.includes(m)) found.push(`${relative(root, file)}: ${m}`);
  }
}
if (control) {
  // A mock-mode production build: every switch has to be found, or the scan above could not tell a live build from a mock one.
  const text = [...files(join(out, "static"))].map((f) => readFileSync(f, "utf8")).join("\n");
  const required = [...switches, ...mockOnly];
  const missing = required.filter((s) => !text.includes(s));
  if (missing.length) {
    console.error(`control build is missing ${missing.join(", ")}: the scan would not notice them in a live build`);
    process.exit(1);
  }
  console.log(`ok · control: the mock build contains every mock-only switch (${switches.length}) and sample marker (${mockOnly.length}) that a live build must not`);
  process.exit(0);
}
if (found.length) {
  console.error(`A live build contains mock mode (${found.length}):\n  ${found.slice(0, 40).join("\n  ")}`);
  process.exit(1);
}
console.log(`ok · live build: ${scanned} files, none with mock fixtures or sample markers (${markers.length} checked)`);
