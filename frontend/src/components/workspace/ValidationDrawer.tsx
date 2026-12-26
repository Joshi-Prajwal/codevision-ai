"use client";

import { Check, CircleDashed, LoaderCircle, RotateCw, ScrollText, Timer, X } from "lucide-react";
import { Button, Drawer } from "@/components/ui";
import { formatCount } from "@/lib/format";
import type { FixValidationStepPlan, FixValidationStepState } from "@/lib/types";
import { cn } from "@/lib/cn";
import { useApp } from "@/store/app";
import { useWorkspace, type ValidationRunState } from "@/store/workspace";

const chip: Record<FixValidationStepState, { label: string; className: string }> = {
  passed: { label: "Passed", className: "bg-success/12 text-success" },
  running: { label: "Running", className: "bg-warning/12 text-warning" },
  waiting: { label: "Waiting", className: "bg-muted/10 text-muted" },
  failed: { label: "Failed", className: "bg-error/12 text-error" },
  cancelled: { label: "Cancelled", className: "bg-muted/10 text-dim" },
};

const seconds = (s: number) => (s >= 10 ? `${Math.round(s)}s` : `${s.toFixed(1)}s`);

/** Fraction of the running step that has played (0–0.99). */
function runningFraction(v: ValidationRunState, now: number) {
  if (v.current < 0) return 0;
  return Math.min(0.99, (now - v.stepStartedAt) / v.plan.steps[v.current].playMs);
}

function StepIcon({ state }: { state: FixValidationStepState }) {
  if (state === "passed")
    return (
      <span className="flex size-6.5 items-center justify-center rounded-full border border-success/45 bg-success/14 text-success transition-colors">
        <Check size={13} strokeWidth={2.5} aria-hidden />
      </span>
    );
  if (state === "running")
    return (
      <span className="flex size-6.5 items-center justify-center rounded-full border border-warning/50 bg-warning/12 text-warning transition-colors">
        <LoaderCircle size={13} className="animate-spin" aria-hidden />
      </span>
    );
  if (state === "failed" || state === "cancelled")
    return (
      <span className="flex size-6.5 items-center justify-center rounded-full border border-border bg-hover text-dim">
        <X size={12} aria-hidden />
      </span>
    );
  return (
    <span className="flex size-6.5 items-center justify-center rounded-full border border-dashed border-border-strong text-dim">
      <CircleDashed size={12} aria-hidden />
    </span>
  );
}

function StepRow({
  n,
  step,
  state,
  last,
  fraction,
  currentFile,
}: {
  n: number;
  step: FixValidationStepPlan;
  state: FixValidationStepState;
  last: boolean;
  fraction: number;
  currentFile?: string;
}) {
  const running = state === "running";
  const detail =
    state === "passed" ? step.result
    : running && step.counter ? `${step.command} · ${formatCount(Math.round(step.counter.total * fraction))} / ${formatCount(step.counter.total)} ${step.counter.label}`
    : step.command;
  const duration = state === "passed" ? seconds(step.reportedSec) : running ? seconds(step.reportedSec * fraction) : "—";
  return (
    <li className="grid grid-cols-[26px_minmax(0,1fr)] gap-3.5">
      <div className="flex flex-col items-center pt-3.5">
        <StepIcon state={state} />
        {!last && (
          <span
            className={cn("mt-1 min-h-4.5 w-[1.5px] flex-1 transition-colors duration-220", state === "passed" ? "bg-success/45" : "bg-border")}
            aria-hidden
          />
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-1.75 pt-3.5 pb-4.5">
        <div className="flex items-center gap-2.5">
          <span className="font-mono text-caption text-dim">{String(n).padStart(2, "0")}</span>
          <span className={cn("text-body leading-tight font-semibold", state === "waiting" || state === "cancelled" ? "text-muted" : "text-text")}>
            {step.title}
          </span>
          <span className={cn("ml-auto rounded-sm px-2 py-1 text-caption leading-none font-medium transition-colors duration-180", chip[state].className)}>
            {chip[state].label}
          </span>
        </div>
        <div className="flex items-center gap-2.5 pl-7">
          <span className={cn("min-w-0 truncate font-mono text-callout leading-snug", state === "waiting" ? "text-dim" : "text-muted")} title={detail}>
            {detail}
          </span>
          <span className="ml-auto shrink-0 font-mono text-caption text-dim">{duration}</span>
        </div>
        {running && currentFile && (
          <span className="truncate pl-7 font-mono text-callout text-warning" aria-hidden>
            › {currentFile}
          </span>
        )}
      </div>
    </li>
  );
}

export function ValidationDrawer() {
  const open = useWorkspace((s) => s.validationOpen);
  const v = useWorkspace((s) => s.validation);
  const now = useWorkspace((s) => s.tick);
  const setOpen = useWorkspace((s) => s.setValidationOpen);
  const cancel = useWorkspace((s) => s.cancelValidation);
  const restart = useWorkspace((s) => s.startValidation);
  const setBottomTab = useApp((s) => s.setBottomTab);

  const fraction = v ? runningFraction(v, now) : 0;
  const counts = v
    ? {
        passed: v.states.filter((s) => s === "passed").length,
        running: v.states.filter((s) => s === "running").length,
        waiting: v.states.filter((s) => s === "waiting").length,
      }
    : { passed: 0, running: 0, waiting: 0 };
  const elapsed = v ? v.plan.steps.reduce((sum, step, i) => sum + (v.states[i] === "passed" ? step.reportedSec : i === v.current ? step.reportedSec * fraction : 0), 0) : 0;
  const currentFile = v?.plan.sampleFiles.length ? v.plan.sampleFiles[Math.floor(now / 350) % v.plan.sampleFiles.length] : undefined;

  return (
    <Drawer
      open={open}
      onClose={() => setOpen(false)}
      width={440}
      title="Validation"
      description={v ? `fix #${v.plan.fixNumber} · ${v.plan.commit} · sandbox ${v.plan.sandboxId}` : undefined}
      footer={
        v && (
          <>
            <span className="mr-auto text-caption leading-snug text-dim">
              {v.status === "running" ? "Approve unlocks when all steps pass" : v.status === "passed" ? "All steps passed — you can approve the fix" : "Run cancelled — nothing was changed"}
            </span>
            <Button
              variant="outline"
              size="sm"
              icon={ScrollText}
              onClick={() => {
                setBottomTab("security");
                setOpen(false);
              }}
            >
              View logs
            </Button>
            {v.status === "running" ? (
              <Button variant="ghost" size="sm" onClick={cancel}>
                Cancel run
              </Button>
            ) : (
              <Button variant="ghost" size="sm" icon={RotateCw} onClick={() => restart(v.findingId)}>
                Run again
              </Button>
            )}
          </>
        )
      }
    >
      {v && (
        <div className="flex flex-col">
          <div className="mx-4 mt-4 mb-1 flex flex-col gap-3 rounded-md border border-border bg-bg p-3.5" role="status" aria-live="polite">
            <div className="flex items-center gap-2 text-body font-medium">
              <span className="text-success">{counts.passed} passed</span>
              <span className="text-border" aria-hidden>·</span>
              <span className={counts.running ? "text-warning" : "text-muted"}>{counts.running} running</span>
              <span className="text-border" aria-hidden>·</span>
              <span className="text-muted">{counts.waiting} waiting</span>
              <span className="ml-auto flex items-center gap-1.25 font-mono text-caption font-normal text-dim">
                <Timer size={12} aria-hidden />
                {Math.round(elapsed)}s
              </span>
            </div>
            <div className="flex gap-0.75" aria-hidden>
              {v.states.map((st, i) => (
                <span
                  key={i}
                  className={cn(
                    "h-1 flex-1 rounded-full transition-colors duration-220",
                    st === "passed" ? "bg-success" : st === "running" ? "animate-pulse bg-warning" : "bg-border",
                  )}
                />
              ))}
            </div>
          </div>
          <ol className="flex flex-col pt-1.5 pr-7 pb-2 pl-4" aria-label="Validation steps">
            {v.plan.steps.map((step, i) => (
              <StepRow
                key={step.id}
                n={i + 1}
                step={step}
                state={v.states[i]}
                last={i === v.plan.steps.length - 1}
                fraction={i === v.current ? fraction : 0}
                currentFile={step.counter ? currentFile : undefined}
              />
            ))}
          </ol>
        </div>
      )}
    </Drawer>
  );
}
