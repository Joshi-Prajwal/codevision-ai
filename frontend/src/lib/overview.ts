import type {
  Finding,
  FindingCategory,
  FindingGroup,
  HealthScore,
  RiskyFile,
  ScanMeta,
  ScanOverview,
  Severity,
  SeverityCounts,
} from "./types";

// Pure: everything on the Scan Overview is derived from the repo's findings here.

const SEVERITIES: Severity[] = ["critical", "high", "medium", "low", "info"];
export const emptyCounts = (): SeverityCounts => ({ critical: 0, high: 0, medium: 0, low: 0, info: 0 });

const BUG_CATEGORIES: FindingCategory[] = ["bug", "logic", "thread-safety"];

/** Bugs / code smells come from the review engine; security findings from the security engine. */
export function groupOf(f: Finding): FindingGroup {
  if (f.engine === "security") return "security";
  return BUG_CATEGORIES.includes(f.category) ? "bugs" : "smells";
}

/** Risk weight per finding. Criticals dominate; info is informational only. */
export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 25, high: 6, medium: 2, low: 0.5, info: 0 };
const weightOf = (c: SeverityCounts) => SEVERITIES.reduce((w, s) => w + c[s] * SEVERITY_WEIGHT[s], 0);

/** File risk 0–100: saturating curve over the file's weight. */
export const fileRisk = (weight: number) => Math.round(100 * (1 - Math.exp(-weight / 25)));

/** Health 0–100: decays with total weight; any critical caps it below "fair". */
export function healthScore(counts: SeverityCounts): number {
  const score = Math.round(100 * Math.exp(-weightOf(counts) / 264));
  return counts.critical > 0 ? Math.min(score, 59) : score;
}

export function healthBand(score: number): Pick<HealthScore, "band" | "label"> {
  if (score >= 80) return { band: "healthy", label: "Healthy" };
  if (score >= 60) return { band: "fair", label: "Fair" };
  if (score >= 40) return { band: "needs-work", label: "Needs work" };
  return { band: "at-risk", label: "At risk" };
}

const CRITICAL_PHRASE: Partial<Record<FindingCategory, [string, string]>> = {
  injection: ["injection path", "injection paths"],
  xss: ["XSS sink", "XSS sinks"],
  auth: ["authentication bypass", "authentication bypasses"],
  "access-control": ["access-control gap", "access-control gaps"],
  "path-traversal": ["path traversal", "path traversals"],
  crypto: ["cryptographic flaw", "cryptographic flaws"],
  secrets: ["exposed secret", "exposed secrets"],
};

function summarize(findings: Finding[], counts: SeverityCounts, topShare: number, topN: number): string {
  if (findings.length === 0) return "No findings in this scan.";
  const criticals = findings.filter((f) => f.severity === "critical");
  const hasSecret = findings.some((f) => f.category === "secrets" && f.severity !== "critical");
  let lead: string;
  if (criticals.length > 0) {
    const cats = new Set(criticals.map((f) => f.category));
    const phrase = cats.size === 1 ? CRITICAL_PHRASE[[...cats][0]] : undefined;
    const noun = phrase ? phrase[criticals.length === 1 ? 0 : 1] : criticals.length === 1 ? "issue" : "issues";
    lead = `${criticals.length} critical ${noun}${hasSecret ? " and an exposed secret" : ""} pull the score down.`;
  } else if (counts.high > 0) {
    lead = `${counts.high} high-severity ${counts.high === 1 ? "issue pulls" : "issues pull"} the score down.`;
  } else {
    lead = "Only medium and low findings — mostly maintainability work.";
  }
  const pct = Math.round(topShare * 100);
  if (topN === 0 || pct === 0) return lead;
  if (pct >= 100) return `${lead} Fixing ${topN === 1 ? "this file" : `these ${topN} files`} clears it.`;
  return `${lead} Fixing the top ${topN} ${topN === 1 ? "file" : "files"} resolves ${pct}% of risk.`;
}

export const countFindings = (list: Finding[]) => {
  const c = emptyCounts();
  for (const f of list) c[f.severity]++;
  return c;
};

/** Top files by risk weight (ties: more findings first, then path). */
export function riskiestFiles(findings: Finding[], limit = 5): RiskyFile[] {
  const byFile = new Map<string, Finding[]>();
  for (const f of findings) byFile.set(f.filePath, [...(byFile.get(f.filePath) ?? []), f]);
  return [...byFile.entries()]
    .map(([path, list]) => {
      const counts = countFindings(list);
      const ordered = [...list].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
      const file: RiskyFile = {
        path,
        counts,
        total: list.length,
        risk: fileRisk(weightOf(counts)),
        topSeverity: ordered[0].severity,
        firstFindingId: ordered[0].id,
      };
      return file;
    })
    .sort((a, b) => weightOf(b.counts) - weightOf(a.counts) || b.total - a.total || a.path.localeCompare(b.path))
    .slice(0, limit);
}

export function buildOverview(meta: ScanMeta, allFindings: Finding[]): ScanOverview {
  const findings = allFindings.filter((f) => f.status === "open");
  const counts = countFindings(findings);
  const groups = {
    bugs: { total: 0, counts: emptyCounts() },
    smells: { total: 0, counts: emptyCounts() },
    security: { total: 0, counts: emptyCounts() },
  };
  for (const f of findings) {
    const g = groups[groupOf(f)];
    g.total++;
    g.counts[f.severity]++;
  }
  const topFiles = riskiestFiles(findings);
  const totalWeight = weightOf(counts);
  const topWeight = topFiles.reduce((w, f) => w + weightOf(f.counts), 0);
  const score = healthScore(counts);
  return {
    ...meta,
    total: findings.length,
    counts,
    groups,
    suggestedFixes: findings.filter((f) => f.fix?.status === "proposed").length,
    filesWithFindings: new Set(findings.map((f) => f.filePath)).size,
    topFiles,
    health: {
      score,
      ...healthBand(score),
      summary: summarize(findings, counts, totalWeight ? topWeight / totalWeight : 0, topFiles.length),
    },
  };
}

/** "4 high · 19 med" — the two most severe non-empty buckets. */
export function countsCaption(c: SeverityCounts): string {
  const short: Record<Severity, string> = { critical: "critical", high: "high", medium: "med", low: "low", info: "info" };
  const parts = SEVERITIES.filter((s) => c[s] > 0).slice(0, 2).map((s) => `${c[s]} ${short[s]}`);
  return parts.length ? parts.join(" · ") : "none found";
}
