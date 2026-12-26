import type { ExportFormat, Finding } from "./types";

// Mock mode only: the sample findings as a download, in the shapes the server's exports use. Marked as samples in the
// file name and inside the file. Live exports come from the server and are never built here.

const LEVEL = { critical: "error", high: "error", medium: "warning", low: "note", info: "note" } as const;
const TIER = { deterministic: "Deterministic", ai: "AI suggestion", validated: "Validated" } as const;
const COLUMNS = ["id", "engine", "evidence_tier", "severity", "category", "title", "file", "status", "corroborated_by"];
const ruleIds = (f: Finding) => (f.corroboratedBy ?? []).map((r) => r.ruleId);

const cell = (v: string) => {
  const guarded = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
};

export function findingsExport(format: ExportFormat, repoName: string, commit: string, findings: Finding[]): string {
  if (format === "csv") {
    return [COLUMNS.join(","), ...findings.map((f) => [f.id, f.engine, TIER[f.evidence], f.severity, f.category, f.title, f.filePath, f.status, ruleIds(f).join("; ")].map((v) => cell(String(v))).join(","))].join("\r\n");
  }
  if (format === "json") {
    return JSON.stringify(
      {
        sample: true,
        scan: { repository: repoName, commit },
        findings: findings.map((f) => ({ id: f.id, engine: f.engine, evidenceTier: TIER[f.evidence], severity: f.severity, title: f.title, file: f.filePath, status: f.status, corroboratedBy: ruleIds(f) })),
      },
      null,
      2,
    );
  }
  const run = (engine: "review" | "security") => ({
    tool: { driver: { name: engine === "review" ? "CodeVision.ai Code Review" : "CodeVision.ai Security", rules: [] } },
    versionControlProvenance: [{ repositoryUri: `https://github.com/${repoName}`, revisionId: commit }],
    results: findings
      .filter((f) => f.engine === engine)
      .map((f) => ({
        ruleId: `codevision/${engine}/${f.category}`,
        level: LEVEL[f.severity],
        message: { text: f.title },
        locations: [{ physicalLocation: { artifactLocation: { uri: f.filePath, uriBaseId: "%SRCROOT%" }, region: { startLine: 1 } } }],
        properties: { engine, evidenceTier: TIER[f.evidence], severity: f.severity, status: f.status, ...(ruleIds(f).length && { corroboratedBy: ruleIds(f) }), sample: true },
      })),
  });
  return JSON.stringify({ $schema: "https://json.schemastore.org/sarif-2.1.0.json", version: "2.1.0", runs: [run("review"), run("security")] }, null, 2);
}
