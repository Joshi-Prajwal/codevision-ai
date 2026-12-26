// Counts the dashboard derives from the server's scans (live mode). Pure, so `npm run check` can test that every surface
// agrees: the queue shows each job's counts, the KPIs add up the latest reviewed scans, and the overview, Problems and AI
// panel count the open findings those scans return.

import type { DashboardStats, Repo, ScanJob } from "./types";

/** An engine stage that produced a result worth showing: it finished, or stopped early and kept its findings. */
export const stageRan = (s?: { status: string } | null) => s?.status === "done" || s?.status === "partial";
/** A scan in which at least one engine actually ran: only such a scan has findings and counts. */
export const hasResults = (j: ScanJob) => j.status === "done" && (stageRan(j.review) || stageRan(j.security));

/** Each repository's latest scan in which an engine actually ran (the one its findings come from). */
export function reviewedJobs(repos: Repo[], queue: ScanJob[]): ScanJob[] {
  return repos.flatMap((r) => queue.findLast((j) => j.repoId === r.id && hasResults(j)) ?? []);
}

/** Dashboard numbers from real repositories and their latest reviewed scans (open findings only). */
export function liveStats(repos: Repo[], queue: ScanJob[]): DashboardStats {
  const weekAgo = Date.now() - 7 * 86_400_000;
  const addedThisWeek = repos.filter((r) => new Date(r.addedAt).getTime() >= weekAgo).length;
  const counted = reviewedJobs(repos, queue).filter((j) => j.counts);
  const openFindings = counted.reduce((n, j) => n + Object.values(j.counts!).reduce((a, b) => a + b, 0), 0);
  const critical = counted.reduce((n, j) => n + j.counts!.critical, 0);
  const criticalRepos = counted.filter((j) => j.counts!.critical > 0).length;
  return { repositories: repos.length, addedThisWeek, openFindings, openFindingsDelta: 0, critical, criticalRepos, fixesAwaiting: 0 };
}
