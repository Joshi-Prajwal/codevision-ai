import type { HistoryEntry, Repo, SeverityCounts } from "../lib/types";
import { ago } from "./ago.ts";

// Past reviews (older than a day) for the History page. Each repository's latest scan is
// added live by the API from the queue/scan state, so recent rows always match the reports.

/** Small deterministic PRNG so the history is identical on every load. */
function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY = 60 * 24;

/** Reviews per repo over the last 30 days (busier repos are reviewed more often). */
const CADENCE: Record<string, number> = {
  repo_payments: 9,
  repo_billing: 8,
  repo_dashweb: 6,
  repo_ledger: 5,
  repo_docs: 5,
  repo_cache: 4,
  repo_axum: 4,
  repo_pgmeta: 4,
};

export function generateHistory(repos: Repo[]): HistoryEntry[] {
  const rand = mulberry32(0x5eed);
  const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const hex = () => Array.from({ length: 7 }, () => "0123456789abcdef"[int(0, 15)]).join("");
  const entries: HistoryEntry[] = [];
  for (const repo of repos) {
    const n = CADENCE[repo.id] ?? 3;
    for (let i = 0; i < n; i++) {
      // Spread across days 2–30, newest first per repo.
      const day = 2 + Math.floor(((i + rand()) / n) * 28);
      const critical = rand() < 0.28 ? int(1, 2) : 0;
      const counts: SeverityCounts = { critical, high: int(0, 5), medium: int(1, 8), low: int(0, 4), info: int(0, 2) };
      const findings = counts.critical + counts.high + counts.medium + counts.low;
      entries.push({
        id: `hist_${repo.id.slice(5)}_${i + 1}`,
        repoId: repo.id,
        repoFullName: repo.fullName,
        branch: repo.branches[rand() < 0.65 ? 0 : int(0, repo.branches.length - 1)],
        commit: hex(),
        startedAt: ago(day * DAY + int(0, DAY - 1)),
        durationSec: int(95, 470),
        status: "done",
        counts,
        fixesApproved: int(0, Math.min(findings, 7)),
      });
    }
  }
  return entries.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
