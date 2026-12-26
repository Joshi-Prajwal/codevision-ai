import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  footnote,
  tone = "neutral",
  size = "md",
  className,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  /** Muted line under the actions. */
  footnote?: ReactNode;
  tone?: "neutral" | "success";
  /** "lg" for page-level states (dashboard, findings panel). */
  size?: "md" | "lg";
  className?: string;
  /** Extra content between the description and the actions (e.g. a mono context line). */
  children?: ReactNode;
}) {
  return (
    <div className={cn("flex animate-fade flex-col items-center justify-center gap-3 px-6 py-10 text-center", className)}>
      <span
        className={cn(
          "flex items-center justify-center rounded-field border",
          size === "lg" ? "mb-1 size-12" : "size-10",
          tone === "success" ? "border-success/30 bg-success/12 text-success" : "border-border bg-elevated text-muted",
        )}
      >
        <Icon size={size === "lg" ? 22 : 20} aria-hidden />
      </span>
      <div className={size === "lg" ? "max-w-lg" : "max-w-md"}>
        <p className={cn("text-balance", size === "lg" ? "text-title-2 font-semibold tracking-[-0.01em]" : "text-body font-medium")}>{title}</p>
        {children}
        {description && (
          <p className={cn("mt-1.5 leading-relaxed text-pretty text-muted", size === "lg" ? "text-body" : "text-callout")}>{description}</p>
        )}
      </div>
      {action}
      {footnote && <p className="text-caption text-dim">{footnote}</p>}
    </div>
  );
}

/** Shimmer placeholder. Loading states use skeletons, not spinners. */
export { Skeleton } from "./Skeleton";
