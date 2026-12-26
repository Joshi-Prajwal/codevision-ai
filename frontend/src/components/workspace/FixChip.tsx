import { Ban, CircleCheck, GitMerge, GitPullRequest, GitPullRequestClosed, TriangleAlert, Undo2, Wand2, Waypoints, X, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui";
import type { AfterMerge, FixStatus } from "@/lib/types";

type Tone = "neutral" | "success" | "warning" | "error";

/** What became of a finding's suggested fix, as a small chip. A replaced suggestion shows nothing. `suggested` is the panel's name for `proposed`. */
const META: Partial<Record<FixStatus | "suggested", { label: string; tone: Tone; icon: LucideIcon }>> = {
  proposed: { label: "Suggested", tone: "neutral", icon: Wand2 },
  suggested: { label: "Suggested", tone: "neutral", icon: Wand2 },
  approved: { label: "Approved", tone: "success", icon: CircleCheck },
  pr_opened: { label: "PR opened", tone: "success", icon: GitPullRequest },
  merged: { label: "Merged", tone: "neutral", icon: GitMerge },
  closed: { label: "Closed", tone: "neutral", icon: GitPullRequestClosed },
  reverted: { label: "Reverted", tone: "warning", icon: Undo2 },
  discarded: { label: "Discarded", tone: "neutral", icon: Ban },
  rejected: { label: "Rejected", tone: "neutral", icon: X },
  no_fix: { label: "No automatic fix", tone: "warning", icon: TriangleAlert },
  failed: { label: "Fix failed", tone: "error", icon: TriangleAlert },
};

const BROADER = { label: "Needs broader change", tone: "warning", icon: Waypoints } as const;
const AFTER_MERGE = {
  present: { label: "Merged · still present", tone: "warning", icon: GitMerge },
  unverified: { label: "Merged · not verified", tone: "neutral", icon: GitMerge },
} as const;

/** `broader`: a no-fix that needs a broader change. `afterMerge`: what is known about the finding once its fix was merged. */
export function FixChip({ status, broader, afterMerge, className }: { status: FixStatus | "suggested"; broader?: boolean; afterMerge?: AfterMerge["state"]; className?: string }) {
  const m = status === "no_fix" && broader ? BROADER : afterMerge ? AFTER_MERGE[afterMerge] : META[status];
  return m ? (
    <Badge tone={m.tone} icon={m.icon} className={className}>
      {m.label}
    </Badge>
  ) : null;
}
