// Home leads with what needs action: one plain sentence from the real numbers, and the action that answers it.
import type { DashboardStats } from "./types";

export interface Headline {
  /** One sentence, from data only. */
  text: string;
  /** What answers it, when something needs doing. */
  action?: "review";
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The sentence for Home.
 * - `scanning`: scans in progress now; `reviewed`: at least one scan has finished with results.
 * Honest states: still scanning (nothing finished yet), never scanned, nothing to review, or what needs review.
 */
export function homeHeadline(stats: DashboardStats, scanning: number, reviewed: boolean): Headline {
  if (!reviewed && scanning > 0) return { text: `Scanning ${plural(scanning, "repository", "repositories")}. Findings appear as each scan finishes.` };
  if (!reviewed) return { text: "No scan has finished yet. Add or re-scan a repository to see its findings." };
  if (stats.critical > 0)
    return { text: `${plural(stats.critical, "critical finding", "critical findings")} in ${plural(stats.criticalRepos, "repository", "repositories")}.`, action: "review" };
  if (stats.openFindings > 0) return { text: `${plural(stats.openFindings, "open finding", "open findings")}, none critical.`, action: "review" };
  return { text: "Nothing to review: no open findings." };
}
