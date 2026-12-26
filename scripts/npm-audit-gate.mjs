// The CI dependency audit for frontend/. Runs `npm audit --json`, retrying when the npm registry's audit service is
// down, and gates on high or critical advisories. A registry outage is told apart from an advisory by the output: a
// finished audit always prints a report with `metadata.vulnerabilities`; an outage prints npm's error object instead.
//   node scripts/npm-audit-gate.mjs prod        production dependencies: fails on high or critical; when the service
//                                               stays down, sets the step output registry_unavailable=true and passes
//                                               so the workflow's OSV-Scanner fallback runs
//   node scripts/npm-audit-gate.mjs dev         all dependencies, report only: never fails
//   node scripts/npm-audit-gate.mjs osv FILE    the fallback: judges OSV-Scanner's JSON for frontend/package-lock.json
//                                               the same way (production dependencies, high or critical)
// Advisories in KNOWN were reviewed and are accepted, each only for its package, only while nothing but the listed
// packages depends on it, and only until its `until` date; any other high or critical advisory still fails the gate.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const frontend = join(dirname(fileURLToPath(import.meta.url)), "..", "frontend");
const RETRY_DELAYS_S = [30, 60]; // three attempts in all
const ATTEMPT_TIMEOUT_MS = 120_000;
const GATING = new Set(["high", "critical"]);
// What npm prints when it could not reach the audit service (no report): an HTTP 5xx, a network error, or its own
// "audit endpoint returned an error" (which it also says for a 4xx such as a registry without the audit endpoint).
const REGISTRY_ERROR =
  /\b5\d\d [A-Z]|ENOAUDIT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network timeout|audit endpoint returned an error/;

// Reviewed advisories: none now. An entry is { id, package, only: [dependents], severity, reviewed, until, why }, is listed in
// docs/security/exceptions.md too, and stops applying after `until`: the gate then fails until it is reviewed again.
export const KNOWN = [];

const advisoryId = (text) => text.match(/\b(GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4})\b/i)?.[1];

// The KNOWN entry that accepts this advisory of this package here, if any (and still in date on `today`, YYYY-MM-DD).
function knownEntry(id, finding, today, known) {
  const base = finding.name.replace(/(.)@[^@/]+$/, "$1"); // OSV names carry the version
  const dependents = finding.dependents ?? []; // unknown dependents accept nothing
  return known.find(
    (k) => k.id.toUpperCase() === id.toUpperCase() && k.package === base && today <= k.until && dependents.length > 0 && dependents.every((d) => k.only.includes(d)),
  );
}

// Splits gating findings into accepted (every advisory known, or inherited only from accepted packages) and failing.
export function judge(findings, extra = [], today = new Date().toISOString().slice(0, 10), known = KNOWN) {
  const gates = (f) => GATING.has(f.severity) || extra.includes(f.severity);
  const fullyKnown = new Map();
  const isKnown = (f, seen = new Set()) => {
    if (fullyKnown.has(f.name)) return fullyKnown.get(f.name);
    if (seen.has(f.name)) return false;
    seen.add(f.name);
    const ok = f.advisories.every((a) => {
      if (a.startsWith("via ")) {
        const from = findings.find((g) => g.name === a.slice(4));
        return Boolean(from && isKnown(from, seen));
      }
      const id = advisoryId(a);
      return Boolean(id && knownEntry(id, f, today, known));
    });
    fullyKnown.set(f.name, ok);
    return ok;
  };
  const gating = findings.filter(gates);
  return { accepted: gating.filter((f) => isKnown(f)), failing: gating.filter((f) => !isKnown(f)) };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// One npm audit run -> { kind: "report", report } | { kind: "registry", reason } | { kind: "unknown" }.
export function classify({ stdout, stderr, error }) {
  const json = parseJson(stdout ?? "");
  if (typeof json?.metadata?.vulnerabilities === "object") return { kind: "report", report: json };
  if (error?.code === "ETIMEDOUT") return { kind: "registry", reason: `no answer within ${ATTEMPT_TIMEOUT_MS / 1000} s` };
  if (json?.statusCode >= 500) return { kind: "registry", reason: json.message ?? `HTTP ${json.statusCode}` };
  const match = `${json?.message ?? ""}\n${stderr ?? ""}`.match(REGISTRY_ERROR);
  if (match) return { kind: "registry", reason: json?.message || match[0] };
  return { kind: "unknown" };
}

// Every vulnerable package in an npm audit report, with its advisories. (Its dependents come from the lockfile: the
// report's `effects` lists only the dependents that are themselves flagged.)
export function npmFindings(report) {
  return Object.values(report.vulnerabilities ?? {}).map((v) => ({
    name: v.name,
    severity: v.severity,
    advisories: v.via.map((via) => (typeof via === "string" ? `via ${via}` : `${via.url} ${via.title}`)),
  }));
}

// The production packages in the lockfile that depend on `name` (the project itself counts as its own name).
export function lockDependents(lock, name) {
  const out = new Set();
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (entry.dev) continue;
    const deps = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
    if (name in deps) out.add(entry.name ?? (path ? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length) : "(the project)"));
  }
  return [...out];
}

const RANK = ["unknown", "low", "moderate", "high", "critical"];

function osvSeverity(vuln, groups) {
  const label = vuln.database_specific?.severity?.toLowerCase();
  if (RANK.includes(label)) return label;
  const score = Number(groups.find((g) => g.ids.includes(vuln.id))?.max_severity);
  if (!score) return "unknown"; // e.g. a malicious-package report, which carries no score
  return score >= 9 ? "critical" : score >= 7 ? "high" : score >= 4 ? "moderate" : "low";
}

// The production packages in OSV-Scanner's JSON. "Production" follows the lockfile the way `npm audit --omit=dev`
// does: a package counts unless every copy of it is flagged `dev`.
export function osvFindings(osv, lock) {
  if (!Array.isArray(osv?.results)) throw new Error("OSV-Scanner's output has no results list");
  const prod = new Set();
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path || entry.dev) continue;
    prod.add(`${entry.name ?? path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length)}@${entry.version}`);
  }
  return osv.results
    .flatMap((r) => r.packages ?? [])
    .filter((p) => prod.has(`${p.package.name}@${p.package.version}`))
    .map((p) => {
      const severities = p.vulnerabilities.map((v) => osvSeverity(v, p.groups ?? []));
      return {
        name: `${p.package.name}@${p.package.version}`,
        // An advisory without any severity is treated as gating rather than waved through.
        severity: severities.includes("unknown") ? "unknown" : severities.reduce((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a)),
        advisories: p.vulnerabilities.map((v, i) => `${[v.id, ...(v.aliases ?? [])].join(" ")} (${severities[i]}) ${v.summary ?? ""}`.trim()),
        dependents: lockDependents(lock, p.package.name),
      };
    });
}

function print(findings) {
  if (!findings.length) console.log("No advisories.");
  for (const f of findings) console.log(`${f.severity.padEnd(9)} ${f.name}\n${f.advisories.map((a) => `            ${a}`).join("\n")}`);
}

// Fails (exit 1) when any finding gates and isn't accepted by KNOWN; `extra` adds severities that gate too.
function gate(findings, where, extra = []) {
  print(findings);
  const { accepted, failing } = judge(findings, extra);
  for (const f of accepted) {
    const reasons = KNOWN.filter((k) => f.advisories.some((a) => advisoryId(a)?.toUpperCase() === k.id.toUpperCase())).map((k) => `${k.id}: ${k.why} (reviewed ${k.reviewed}, until ${k.until})`);
    console.log(`::warning::${f.name}: accepted ${f.severity} advisories, see docs/known-limits.md${reasons.length ? `: ${reasons.join("; ")}` : " (inherited from accepted packages)"}`);
  }
  if (failing.length) {
    console.log(`::error::${failing.length} package(s) with high or critical advisories in ${where}: ${failing.map((f) => f.name).join(", ")}`);
    process.exit(1);
  }
  console.log(`No high or critical advisories in ${where}${accepted.length ? " beyond the reviewed ones above" : ""}.`);
}

async function audit(args) {
  for (let attempt = 1; ; attempt++) {
    const run = spawnSync("npm", ["audit", ...args, "--audit-level=high", "--json"], {
      shell: process.platform === "win32", // npm is npm.cmd there
      cwd: frontend,
      encoding: "utf8",
      timeout: ATTEMPT_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    const result = classify(run);
    if (result.kind !== "registry") return { ...result, run };
    console.log(`npm audit attempt ${attempt}: the registry's audit service failed (${result.reason})`);
    const delay = RETRY_DELAYS_S[attempt - 1];
    if (delay === undefined) return { ...result, run };
    console.log(`retrying in ${delay} s`);
    await sleep(delay * 1000);
  }
}

async function main([mode, file]) {
  if (mode === "prod") {
    const { kind, report, run } = await audit(["--omit=dev"]);
    if (kind === "report") {
      const lock = JSON.parse(readFileSync(join(frontend, "package-lock.json"), "utf8"));
      const findings = npmFindings(report).map((f) => ({ ...f, dependents: lockDependents(lock, f.name) }));
      return gate(findings, "production dependencies");
    }
    if (kind === "registry") {
      console.log("The npm audit service stayed unavailable: the OSV-Scanner fallback step checks the lockfile instead.");
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "registry_unavailable=true\n");
      return;
    }
    console.log(run.stdout, run.stderr, run.error ?? "");
    console.log(`::error::npm audit failed without a report or a registry error (exit ${run.status}); see the log above`);
    process.exit(1);
  }
  if (mode === "dev") {
    const { kind, report, run } = await audit(["--include=dev"]);
    if (kind === "report") {
      const findings = npmFindings(report);
      print(findings);
      if (findings.some((f) => GATING.has(f.severity)))
        console.log("::warning::npm audit reported high or critical advisories in dev-only dependencies (see the log above); they do not ship");
    } else if (kind === "registry") {
      console.log("::warning::The npm audit service was unavailable after 3 attempts; the dev-dependency report was skipped");
    } else {
      console.log(run.stdout, run.stderr, run.error ?? "");
      console.log(`::warning::npm audit of dev dependencies failed (exit ${run.status}); see the log above`);
    }
    return;
  }
  if (mode === "osv" && file) {
    const osv = JSON.parse(readFileSync(file, "utf8"));
    const lock = JSON.parse(readFileSync(join(frontend, "package-lock.json"), "utf8"));
    return gate(osvFindings(osv, lock), "production dependencies (OSV-Scanner)", ["unknown"]);
  }
  console.log("usage: node scripts/npm-audit-gate.mjs prod | dev | osv OSV_JSON");
  process.exit(2);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  main(args).catch((err) => {
    if (args[0] === "dev") return console.log(`::warning::The dev-dependency report could not run: ${err.message}`);
    console.log(`::error::The dependency audit could not run: ${err.message}`);
    process.exit(1);
  });
}
