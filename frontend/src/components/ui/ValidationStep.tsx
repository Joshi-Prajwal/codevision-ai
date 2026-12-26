import { CircleCheck, CircleDashed, CircleX, LoaderCircle } from "lucide-react";
import { cn } from "@/lib/cn";
import type { ValidationStep as Step, ValidationStatus } from "@/lib/types";

const meta: Record<ValidationStatus, { icon: typeof CircleCheck; className: string; label: string }> = {
  pending: { icon: CircleDashed, className: "text-dim", label: "Pending" },
  running: { icon: LoaderCircle, className: "text-muted animate-spin", label: "Running" },
  passed: { icon: CircleCheck, className: "text-success", label: "Passed" },
  failed: { icon: CircleX, className: "text-error", label: "Failed" },
};

/** One step of a sandbox validation run. Render inside an <ol>. */
export function ValidationStep({ step, last }: { step: Step; last?: boolean }) {
  const m = meta[step.status];
  return (
    <li className="relative flex gap-3 pb-3 last:pb-0">
      {!last && <span className="absolute top-5 bottom-0 left-[7.5px] w-px bg-border" aria-hidden />}
      <m.icon size={16} className={cn("relative mt-0.5", m.className)} aria-label={m.label} />
      <div className="min-w-0 flex-1">
        <p className={cn("text-body", step.status === "pending" ? "text-muted" : "text-text")}>{step.label}</p>
        {step.log && (
          <p className="mt-1 truncate rounded-sm bg-sunken px-2 py-1 font-mono text-caption text-muted" title={step.log}>
            {step.log}
          </p>
        )}
      </div>
    </li>
  );
}
