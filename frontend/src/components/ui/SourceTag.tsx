import { cn } from "@/lib/cn";
import type { RepoSource } from "@/lib/types";

/** "your repo" (neutral) or "pasted" (info) — where a repository came from. */
export function SourceTag({ source, size = "sm", className }: { source: RepoSource; size?: "sm" | "md"; className?: string }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-xs border leading-none font-medium",
        size === "md" ? "px-1.75 py-1 text-caption" : "px-1.5 py-0.75 text-caption",
        source === "own" ? "border-border text-muted" : "border-info/30 text-info",
        className,
      )}
    >
      {source === "own" ? "your repo" : "pasted"}
    </span>
  );
}
