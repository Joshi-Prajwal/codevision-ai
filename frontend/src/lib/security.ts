// Security Center math: categories, posture score + grade, tier counts and SARIF export.
// Pure functions over findings, so the mock and the real API produce the same numbers.

import type { Evidence, Finding, SecurityRow, Severity } from "./types";

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];
export const TOOLS = ["semgrep", "bandit", "gitleaks", "strix", "built-in", "rules"] as const;

const CATEGORY_LABEL: Record<string, string> = {
  injection: "Injection",
  xss: "XSS",
  "path-traversal": "Path traversal",
  auth: "Authentication",
  "access-control": "Access control",
  crypto: "Crypto",
  secrets: "Secrets",
  misconfiguration: "Misconfiguration",
  ssrf: "SSRF",
  deserialization: "Deserialization",
  csrf: "CSRF",
  xxe: "XXE",
  redirect: "Open redirect",
  upload: "File upload",
  dependency: "Vulnerable dependency",
  vulnerability: "Vulnerability",
  // review engine
  bug: "Bugs",
  logic: "Logic",
  "code-smell": "Code smell",
  performance: "Performance",
  maintainability: "Maintainability",
  "thread-safety": "Concurrency",
  "security-smell": "Security smell",
};

/** Display category ("type"); SSRF is an injection by model but reads better on its own. */
export const categoryOf = (f: Finding) => (f.cwe === "CWE-918" ? "SSRF" : (CATEGORY_LABEL[f.category] ?? "Other"));

/** Which tool in the security engine reported a finding. Sandbox-proven and agent findings come from strix. */
export function toolFor(f: Finding, language: string): string {
  if (f.evidence === "validated" || f.evidence === "ai") return "strix";
  if (f.category === "secrets") return "gitleaks";
  return language === "Python" ? "bandit" : "semgrep";
}

// ── Posture ──────────────────────────────────────────────────

const WEIGHT: Record<Severity, number> = { critical: 10, high: 5, medium: 2, low: 0.5, info: 0 };

/**
 * 0–100: open risk per repository, decayed so one critical hurts but never zeroes a
 * large estate. Findings proven in the sandbox weigh a quarter more.
 */
export function postureScore(open: Finding[], repoCount: number): number {
  const penalty = open.reduce((n, f) => n + WEIGHT[f.severity] * (f.evidence === "validated" ? 1.25 : 1), 0);
  return Math.round(100 * Math.exp(-penalty / (Math.max(1, repoCount) * 30)));
}

const GRADES: [number, string][] = [
  [90, "A"], [85, "A−"], [80, "B+"], [75, "B"], [70, "B−"], [65, "C+"], [60, "C"], [55, "C−"], [45, "D"],
];
export const gradeOf = (score: number) => GRADES.find(([min]) => score >= min)?.[1] ?? "F";
export const scoreTone = (score: number) => (score >= 80 ? "text-success" : score >= 60 ? "text-warning" : "text-error");

export interface Posture {
  score: number;
  grade: string;
  /** Change vs 7 days ago: findings resolved this week were still open then. */
  delta: number;
}

export function posture(rows: SecurityRow[], repoCount: number, now = Date.now()): Posture {
  const open = rows.filter((r) => r.finding.status === "open").map((r) => r.finding);
  const weekAgo = now - 7 * 24 * 3600 * 1000;
  const reopened = rows
    .filter((r) => r.finding.status !== "open" && r.finding.resolvedAt && new Date(r.finding.resolvedAt).getTime() > weekAgo)
    .map((r) => r.finding);
  const score = postureScore(open, repoCount);
  return { score, grade: gradeOf(score), delta: score - postureScore([...open, ...reopened], repoCount) };
}

// ── Counts ───────────────────────────────────────────────────

export function countBy<K extends string>(rows: SecurityRow[], key: (r: SecurityRow) => K): Map<K, number> {
  const m = new Map<K, number>();
  for (const r of rows) m.set(key(r), (m.get(key(r)) ?? 0) + 1);
  return m;
}

/** Open findings per category, largest first. */
export const byCategory = (open: SecurityRow[]) =>
  [...countBy(open, (r) => categoryOf(r.finding))].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

export const tierCounts = (rows: SecurityRow[]): Record<Evidence, number> => ({
  validated: rows.filter((r) => r.finding.evidence === "validated").length,
  ai: rows.filter((r) => r.finding.evidence === "ai").length,
  deterministic: rows.filter((r) => r.finding.evidence === "deterministic").length,
});

// ── SARIF 2.1.0 export ───────────────────────────────────────

const SARIF_LEVEL: Record<Severity, "error" | "warning" | "note"> = { critical: "error", high: "error", medium: "warning", low: "note", info: "note" };

export function toSarif(rows: SecurityRow[]) {
  const byTool = [...new Set(rows.map((r) => r.tool))];
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: byTool.map((tool) => ({
      tool: { driver: { name: tool, informationUri: "https://codevision.ai" } },
      results: rows
        .filter((r) => r.tool === tool)
        .map((r) => ({
          ruleId: r.finding.ruleId ?? r.finding.cwe ?? r.finding.category,
          level: SARIF_LEVEL[r.finding.severity],
          message: { text: r.finding.title },
          properties: {
            severity: r.finding.severity,
            evidence: r.finding.evidence,
            status: r.finding.status,
            cwe: r.finding.cwe,
            cvss: r.finding.cvss,
            repository: r.repoName,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: r.finding.filePath },
                ...(r.line ? { region: { startLine: r.line } } : {}),
              },
            },
          ],
        })),
    })),
  };
}
