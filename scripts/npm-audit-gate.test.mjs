// Checks how npm-audit-gate.mjs tells a registry outage from a finished audit. The npm outputs are trimmed from real
// npm 11 runs (against a local server answering 503, one that never answers, and a closed port).
// Run: node --test scripts/npm-audit-gate.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { KNOWN, classify, judge, lockDependents, npmFindings, osvFindings } from "./npm-audit-gate.mjs";

const URI = "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk";
const npmError = (message, extra = {}) => JSON.stringify({ message, ...extra, error: { summary: "", detail: "" } });
const ENDPOINT_ERROR = "npm error audit endpoint returned an error\n";

const report = (vulnerabilities, counts) =>
  JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities,
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0, ...counts } },
  });
const DOMPURIFY_LOW = {
  dompurify: {
    name: "dompurify",
    severity: "low",
    via: [{ title: "DOMPurify: IN_PLACE ...", url: "https://github.com/advisories/GHSA-p98j-92pf-mc4p", severity: "low" }],
  },
};
const HIGH = {
  ...DOMPURIFY_LOW,
  "path-to-regexp": {
    name: "path-to-regexp",
    severity: "high",
    via: [{ title: "ReDoS", url: "https://github.com/advisories/GHSA-xxxx-yyyy-zzzz", severity: "high" }],
  },
  express: { name: "express", severity: "high", via: ["path-to-regexp"] },
};

test("a 503 from the audit endpoint is a registry error", () => {
  const out = npmError(`503 Service Unavailable - POST ${URI}`, { method: "POST", uri: URI, statusCode: 503, body: "<html>" });
  const stderr = `npm warn audit 503 Service Unavailable - POST ${URI}\n${ENDPOINT_ERROR}`;
  assert.equal(classify({ stdout: out, stderr, status: 1 }).kind, "registry");
  // and from stderr alone, in case the JSON is missing
  assert.equal(classify({ stdout: "", stderr, status: 1 }).kind, "registry");
});

test("network failures are registry errors", () => {
  for (const message of [
    `network timeout at: ${URI}`,
    `request to ${URI} failed, reason: connect ECONNREFUSED 127.0.0.1:443`,
    `request to ${URI} failed, reason: read ECONNRESET`,
    `request to ${URI} failed, reason: connect ETIMEDOUT 104.16.0.35:443`,
  ])
    assert.equal(classify({ stdout: npmError(message), stderr: ENDPOINT_ERROR, status: 1 }).kind, "registry", message);
  assert.equal(classify({ stdout: "", stderr: "npm error code ENOAUDIT\n", status: 1 }).kind, "registry");
  // the attempt killed by the script's own timeout
  assert.equal(classify({ stdout: "", stderr: "", status: null, error: { code: "ETIMEDOUT" } }).kind, "registry");
});

test("a finished audit is a report, whatever its exit code", () => {
  const clean = classify({ stdout: report({}, {}), stderr: "", status: 0 });
  assert.equal(clean.kind, "report");
  assert.deepEqual(npmFindings(clean.report), []);

  const lows = classify({ stdout: report(DOMPURIFY_LOW, { low: 1, total: 1 }), stderr: "", status: 0 });
  assert.deepEqual(npmFindings(lows.report).map((f) => f.severity), ["low"]);

  // npm exits 1 when a high advisory is found and may warn on stderr: still a report, never a registry error
  const high = classify({ stdout: report(HIGH, { low: 1, high: 2, total: 3 }), stderr: ENDPOINT_ERROR, status: 1 });
  assert.equal(high.kind, "report");
  const gating = npmFindings(high.report).filter((f) => f.severity === "high");
  assert.deepEqual(gating.map((f) => f.name), ["path-to-regexp", "express"]);
  assert.match(gating[0].advisories[0], /GHSA-xxxx-yyyy-zzzz/);
  assert.equal(gating[1].advisories[0], "via path-to-regexp");
});

test("any other failure is unknown, not an outage", () => {
  const enolock = JSON.stringify({ error: { code: "ENOLOCK", summary: "This command requires an existing lockfile." } });
  assert.equal(classify({ stdout: enolock, stderr: "npm error code ENOLOCK\n", status: 1 }).kind, "unknown");
  assert.equal(classify({ stdout: null, stderr: null, status: null, error: { code: "ENOENT" } }).kind, "unknown");
});

test("the OSV fallback gates production packages on high, critical or no severity", () => {
  const lock = {
    packages: {
      "": { name: "codevision-frontend" },
      "node_modules/braces": { version: "3.0.3", dev: true },
      "node_modules/dompurify": { version: "3.4.15" },
      "node_modules/@scope/pkg": { version: "1.0.0", devOptional: true },
      "node_modules/a/node_modules/evil": { version: "0.0.1" },
    },
  };
  const pkg = (name, version, vulnerabilities, groups = []) => ({ package: { name, version, ecosystem: "npm" }, vulnerabilities, groups });
  const osv = {
    results: [
      {
        packages: [
          pkg("braces", "3.0.3", [{ id: "GHSA-vfj7-8cjw-p6xm", database_specific: { severity: "HIGH" } }]),
          pkg("dompurify", "3.4.15", [
            { id: "GHSA-6688-9rhm-gjv2", database_specific: { severity: "LOW" } },
            { id: "GHSA-p98j-92pf-mc4p", database_specific: { severity: "LOW" } },
          ]),
          pkg("@scope/pkg", "1.0.0", [{ id: "CVE-1" }], [{ ids: ["CVE-1"], max_severity: "9.8" }]),
          pkg("evil", "0.0.1", [{ id: "MAL-2026-1" }]),
        ],
      },
    ],
  };
  const findings = osvFindings(osv, lock);
  // braces is dev-only (like npm audit --omit=dev); a devOptional package still counts as production
  assert.deepEqual(
    findings.map((f) => [f.name, f.severity]),
    [["dompurify@3.4.15", "low"], ["@scope/pkg@1.0.0", "critical"], ["evil@0.0.1", "unknown"]],
  );
  assert.deepEqual(osvFindings({ results: [] }, lock), []);
  assert.throws(() => osvFindings({}, lock), /no results list/);
});

// ── Reviewed advisories (KNOWN) ──────────────────────────────────────────────

const LOCK = {
  packages: {
    "": { name: "codevision-frontend", dependencies: { "monaco-editor": "^0.57.0", next: "16.4.2" } },
    "node_modules/monaco-editor": { version: "0.57.0", dependencies: { dompurify: "3.4.15", marked: "14.0.0" } },
    "node_modules/dompurify": { version: "3.4.15" },
  },
};
const advisory = (id, severity) => ({ title: `DOMPurify ${id}`, url: `https://github.com/advisories/${id}`, severity });
// The shape npm audit --omit=dev prints: dompurify critical, monaco-editor flagged through it.
const MONACO = {
  dompurify: {
    name: "dompurify",
    severity: "critical",
    via: ["GHSA-p98j-92pf-mc4p", "GHSA-6688-9rhm-gjv2", "GHSA-c6gr-qvv4-5v3f"].map((id) => advisory(id, "low")).concat([advisory("GHSA-cg2g-xh64-v4q7", "critical"), advisory("GHSA-mrv2-3pqr-j5jr", "high")]),
  },
  "monaco-editor": { name: "monaco-editor", severity: "critical", via: ["dompurify"] },
};
const withDependents = (findings, lock = LOCK) => findings.map((f) => ({ ...f, dependents: lockDependents(lock, f.name) }));
const findingsOf = (vulns, lock) => withDependents(npmFindings(JSON.parse(report(vulns, {}))), lock);

// What a reviewed list looks like: every advisory of MONACO, for DOMPurify inside monaco-editor only, until a date.
const REVIEWED = MONACO.dompurify.via.map((a) => ({ id: a.url.split("/").pop(), package: "dompurify", only: ["monaco-editor"], severity: a.severity, reviewed: "2026-10-23", until: "2026-12-23", why: "a mode monaco never sets" }));
const judged = (findings, today, extra = []) => judge(findings, extra, today, REVIEWED);

test("every entry in KNOWN says what it accepts, why and until when", () => {
  for (const k of KNOWN) {
    assert.match(k.id, /^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/);
    assert.ok(k.package && k.only.length && k.why && k.reviewed <= k.until, k.id);
  }
});

test("reviewed advisories are accepted, and without a review they fail", () => {
  const { accepted, failing } = judged(findingsOf(MONACO), "2026-10-23");
  assert.deepEqual(failing, []);
  assert.deepEqual(accepted.map((f) => f.name).sort(), ["dompurify", "monaco-editor"]);
  assert.deepEqual(judge(findingsOf(MONACO), [], "2026-10-23", []).failing.map((f) => f.name).sort(), ["dompurify", "monaco-editor"]);
});

test("any other high or critical advisory still fails, beside the accepted ones", () => {
  const { accepted, failing } = judged(findingsOf({ ...MONACO, ...HIGH, dompurify: MONACO.dompurify }), "2026-10-23");
  assert.deepEqual(failing.map((f) => f.name), ["path-to-regexp", "express"]);
  assert.deepEqual(accepted.map((f) => f.name).sort(), ["dompurify", "monaco-editor"]);
});

test("a new DOMPurify advisory is not accepted, nor anything inheriting it", () => {
  const vulns = { ...MONACO, dompurify: { ...MONACO.dompurify, via: [...MONACO.dompurify.via, advisory("GHSA-aaaa-bbbb-cccc", "critical")] } };
  const { failing } = judged(findingsOf(vulns), "2026-10-23");
  assert.deepEqual(failing.map((f) => f.name).sort(), ["dompurify", "monaco-editor"]);
});

test("an acceptance stops at its review date", () => {
  assert.deepEqual(judged(findingsOf(MONACO), "2026-12-23").failing, []);
  assert.deepEqual(judged(findingsOf(MONACO), "2026-12-24").failing.map((f) => f.name).sort(), ["dompurify", "monaco-editor"]);
});

test("an acceptance holds only while monaco-editor is DOMPurify's only dependent", () => {
  const lock = structuredClone(LOCK);
  lock.packages[""].dependencies.dompurify = "^3.4.0"; // the app itself starts using DOMPurify
  assert.deepEqual(judged(findingsOf(MONACO, lock), "2026-10-23").failing.map((f) => f.name).sort(), ["dompurify", "monaco-editor"]);
  // findings without known dependents accept nothing
  assert.equal(judged(npmFindings(JSON.parse(report(MONACO, {}))), "2026-10-23").accepted.length, 0);
});

test("the OSV fallback accepts the same advisories by id or alias, and only those", () => {
  const osv = (vulns) => ({ results: [{ packages: [{ package: { name: "dompurify", version: "3.4.15", ecosystem: "npm" }, vulnerabilities: vulns, groups: [] }] }] });
  const known = [
    { id: "GHSA-cg2g-xh64-v4q7", database_specific: { severity: "CRITICAL" } },
    { id: "CVE-2026-0001", aliases: ["GHSA-mrv2-3pqr-j5jr"], database_specific: { severity: "HIGH" } },
  ];
  assert.deepEqual(judged(osvFindings(osv(known), LOCK), "2026-10-23", ["unknown"]).failing, []);
  const unknown = [...known, { id: "GHSA-aaaa-bbbb-cccc", database_specific: { severity: "HIGH" } }];
  assert.deepEqual(judged(osvFindings(osv(unknown), LOCK), "2026-10-23", ["unknown"]).failing.map((f) => f.name), ["dompurify@3.4.15"]);
});
