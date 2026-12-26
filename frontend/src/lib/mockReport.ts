import type { Engine, Finding, RepoFix, Repo, ScanJob, ScanMeta, SeverityCounts, StoredReport } from "./types";
import { countFindings, healthBand, healthScore, riskiestFiles } from "./overview";

// Mock mode only: a report in the same shape the server builds from the database, assembled from the sample findings
// and marked as a sample. Live reports are never built here.

const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
const tierOf = (f: Finding) => (f.evidence === "ai" ? "ai_suggestion" : f.evidence);

export function buildSampleReport(repo: Repo, meta: ScanMeta, all: Finding[], fixes: RepoFix[], job: ScanJob | undefined, id?: string): StoredReport {
  const open = all.filter((f) => f.status === "open");
  const counts: SeverityCounts = countFindings(open);
  const score = healthScore(counts);
  const engines: Engine[] = ["review", "security"];
  const resolved = all.filter((f) => f.status === "resolved");
  const count = (s: RepoFix["status"]) => fixes.filter((x) => x.status === s).length;
  const order = Object.fromEntries(SEVERITIES.map((s, i) => [s, i]));
  const listed = [...open].sort((a, b) => order[a.severity] - order[b.severity] || a.filePath.localeCompare(b.filePath)).slice(0, 100);
  const now = new Date().toISOString();
  return {
    id: id ?? `sample_report_${repo.id}`,
    scanId: job?.id ?? `scan_${repo.id}`,
    repoId: repo.id,
    createdAt: now,
    generatedAt: now,
    header: {
      repo: repo.fullName,
      url: repo.url,
      branch: meta.branch,
      commit: meta.commit,
      scannedAt: meta.finishedAt,
      status: "done",
      trigger: "manual",
      engines: { requested: engines, ran: engines, outcomes: { review: { status: "done" }, security: { status: "done" } } },
      mode: "Incremental: 2 changed files, 5 reused",
    },
    health: { score, ...healthBand(score), complete: true, basis: null },
    healthNote: null,
    counts: {
      open: open.length,
      severity: counts,
      engine: { review: open.filter((f) => f.engine === "review").length, security: open.filter((f) => f.engine === "security").length },
      tier: { deterministic: open.filter((f) => tierOf(f) === "deterministic").length, ai_suggestion: open.filter((f) => tierOf(f) === "ai_suggestion").length, validated: open.filter((f) => tierOf(f) === "validated").length },
    },
    other: { dismissed: all.filter((f) => f.status === "dismissed").length, fixed: all.filter((f) => f.status === "fixed").length, resolved: resolved.length, reopened: 0 },
    ignored: all
      .filter((f) => f.status === "dismissed")
      .map((f) => ({ title: f.title, severity: f.severity, file: f.filePath, line: f.line ?? 1, reason: f.dismissal?.reason ?? "ignore", note: f.dismissal?.note ?? null })),
    topFiles: riskiestFiles(open, 10).map((f) => ({ path: f.path, total: f.total, counts: f.counts, risk: f.risk })),
    resolved: { count: resolved.length, items: resolved.slice(0, 50).map((f) => ({ id: f.id, title: f.title, severity: f.severity, engine: f.engine, filePath: f.filePath, resolvedAt: f.resolvedAt ?? null })) },
    fixes: {
      suggested: count("suggested") + count("approved"),
      prOpened: count("pr_opened"),
      merged: count("merged"),
      reverted: count("reverted"),
      closed: count("closed"),
      discarded: count("discarded"),
      revertOpen: fixes.filter((x) => x.status === "merged" && x.revertState === "open").length,
      items: fixes.slice(0, 50).map((x) => ({ title: x.findingTitle, file: x.filePath, status: x.status, prNumber: x.prNumber, prUrl: null, revertPrNumber: x.revertPrNumber, at: x.at })),
    },
    timings: { totalSec: meta.durationSec, waitedSec: 4, stages: { review: Math.round(meta.durationSec * 0.4), security: Math.round(meta.durationSec * 0.55) } },
    notReviewed: {
      items: [{ kind: "too_large", label: "Skipped: too large for one review", count: 1, files: ["assets/generated/bundle.js"] }],
      stages: [],
      complete: false,
    },
    findings: listed.map((f) => ({ id: f.id, title: f.title, severity: f.severity, engine: f.engine, tier: tierOf(f), file: f.filePath, line: 1, category: f.category, fix: f.fix?.status ?? null })),
    findingsShown: listed.length,
    sample: true,
  };
}
