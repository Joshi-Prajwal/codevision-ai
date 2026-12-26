"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronRight, CircleX, RotateCw } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/cn";
import { setFeedbackPrefill } from "@/lib/diagnostics";
import { Button } from "./Button";

export function ErrorState({
  title = "Something went wrong",
  description,
  details,
  onRetry,
  className,
  focusOnMount = true,
  reportable = true,
}: {
  title?: string;
  description?: string;
  details?: string;
  onRetry?: () => void;
  className?: string;
  /** Move keyboard/screen-reader focus to the error when it appears. */
  focusOnMount?: boolean;
  /** "Report this problem": opens Send feedback with what failed filled in (off where nobody is signed in). */
  reportable?: boolean;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusOnMount) ref.current?.focus({ preventScroll: true });
  }, [focusOnMount]);
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className={cn("flex animate-fade flex-col items-center justify-center gap-3 px-6 py-10 text-center outline-none", className)}
    >
      <span className="flex size-10 items-center justify-center rounded-field border border-error/30 bg-error/10 text-error">
        <CircleX size={20} aria-hidden />
      </span>
      <div className="max-w-80">
        <p className="text-body font-medium">{title}</p>
        {description && <p className="mt-1 text-callout text-muted">{description}</p>}
      </div>
      {onRetry && (
        <Button size="sm" icon={RotateCw} onClick={onRetry}>
          Retry
        </Button>
      )}
      {reportable && (
        <Link
          href="/settings?section=feedback"
          onClick={() => setFeedbackPrefill([title, description, details].filter(Boolean).join(" — "))}
          className="text-callout text-link underline-offset-2 hover:underline"
        >
          Report this problem
        </Link>
      )}
      {details && (
        <div className="w-full max-w-md text-left">
          <button
            type="button"
            aria-expanded={showDetails}
            onClick={() => setShowDetails((v) => !v)}
            className="flex items-center gap-1 text-callout text-muted hover:text-text"
          >
            <ChevronRight size={12} className={cn("transition-transform", showDetails && "rotate-90")} aria-hidden />
            Details
          </button>
          {showDetails && (
            <pre className="mt-2 overflow-auto rounded-md border border-border bg-sunken p-3 font-mono text-caption text-muted">{details}</pre>
          )}
        </div>
      )}
    </div>
  );
}
